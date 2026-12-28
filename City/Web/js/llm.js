'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const form = $('llm-form'), input = $('llm-instruction'), submit = $('llm-submit');
  const followupForm = $('llm-followup-form'), followupInput = $('llm-followup-input');
  const followupSubmit = $('llm-followup-submit'), newTask = $('llm-new-task');
  const nextRound = $('llm-next-round'), archiveButton = $('llm-archive');
  const status = $('llm-status'), clarification = $('llm-clarification');
  const followupInstruction = $('llm-followup-instruction'), choices = $('llm-choices');
  const scopePanel = $('llm-scope'), scopeStart = $('llm-scope-start'), scopeEdit = $('llm-scope-edit');
  const modelSelect = $('llm-model-select'), modelInfo = $('llm-model-info');
  const modelRetry = $('llm-model-retry');
  let modelBackend = null, modelPending = false;
  let pending = false, conversation = [], previousTurn = null;
  let needsClarification = false, preview = null;
  let checking = true, flying = false, mission = null, pollTimer;
  let archivable = false, archiving = false;
  let resetting = false, resetFailed = false, generation = 0, planningController = null;
  $('llm-image-close').onclick = () => $('llm-image-dialog').close();

  function showTraffic(execution) {
    const traffic = execution?.traffic;
    window.liveMap?.setTraffic((traffic?.targets || []).filter(record => record.events.length || record.status === 'confirmed'));
    if (traffic?.pursuit) window.pursuitView.update(traffic.pursuit);
  }

  // 根据规划与飞行状态锁定输入，防止刷新或重复点击再次派发。
  function controls() {
    for (const element of [submit, input, followupSubmit, followupInput, scopeStart, scopeEdit, ...choices.children])
      element.disabled = pending || checking || flying || resetting || resetFailed || modelPending || !modelBackend;
    form.hidden = !!mission || needsClarification || !!preview;
    $('task-presets').hidden = form.hidden;
    for (const button of $('task-presets').querySelectorAll('button')) button.disabled = input.disabled;
    const modelLocked = modelPending || pending || checking || flying || resetting || resetFailed;
    modelSelect.disabled = modelLocked || !modelBackend;
    modelSelect.setAttribute('aria-busy', String(modelPending));
    modelRetry.disabled = modelLocked;
    nextRound.hidden = !mission || !(archivable || archiving) || resetting || resetFailed;
    archiveButton.disabled = archiving || pending || modelPending;
    archiveButton.textContent = archiving ? '正在归档…' : '归档并开始新一轮';
    newTask.hidden = false;
    newTask.disabled = resetting || modelPending;
    newTask.textContent = resetting ? '正在复位…' : pending || flying ? '结束并复位' : '全局复位';
    followupForm.hidden = !needsClarification || flying || resetting || resetFailed;
    scopePanel.hidden = !preview || flying || resetting || resetFailed;
  }

  function setChoices(options) {
    choices.replaceChildren(...options.map(option => {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = option;
      button.onclick = () => {
        followupInput.value = option;
        followupForm.requestSubmit();
      };
      return button;
    }));
    choices.hidden = !options.length;
  }

  function showPreviewOnMap() {
    window.liveMap?.setPreviewZones(preview?.areas.map(area => area.id) ?? []);
  }

  function setPreview(value) {
    if (preview === value) return;
    preview = value;
    const areas = preview?.areas ?? [];
    $('llm-scope-title').textContent = preview ? `已选 ${areas.length} 个巡查区域` : '';
    $('llm-scope-areas').replaceChildren(...areas.map(area => {
      const item = document.createElement('li');
      item.textContent = area.name;
      return item;
    }));
    showPreviewOnMap();
  }

  function reopenScope() {
    setPreview(null);
    needsClarification = true;
    clarification.textContent = '想怎么调整这次巡查范围？';
  }

  // 读取任务使用短请求；超时只停止等待，不终止无人机控制进程。
  async function missionRequest(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(url, {...options, cache: 'no-store', signal: controller.signal});
      const data = await response.json();
      if (!response.ok) throw Object.assign(Error(data.error || '无法读取执行进度。'), {statusCode: response.status});
      return data;
    } finally { clearTimeout(timer); }
  }

  function showBackend(data) {
    modelBackend = data.backend;
    modelInfo.textContent = data.model +
      (data.vision_model !== data.model ? `；视觉：${data.vision_model}` : '');
    modelInfo.dataset.error = 'false';
  }

  async function updateBackend(backend) {
    modelPending = true; controls();
    modelInfo.textContent = backend ? '正在切换模型…' : '正在读取模型…';
    modelInfo.dataset.error = 'false';
    modelRetry.hidden = true;
    try {
      showBackend(await missionRequest('/api/llm/backend', backend ? {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({backend})
      } : {}));
    } catch (error) {
      // 切换可能已写入但响应丢失，重新读取实际选择后再允许提交任务。
      if (backend) {
        try { showBackend(await missionRequest('/api/llm/backend')); }
        catch { modelBackend = null; }
      }
      const current = modelBackend ? `当前${modelBackend === 'ollama' ? '本地' : '云端'}模型；` : '';
      modelInfo.textContent = current + (error.statusCode === 404 ? '请重启网页服务并刷新，以加载模型切换功能。' : error.message);
      modelInfo.dataset.error = 'true';
    } finally {
      modelPending = false;
      modelSelect.value = modelBackend || '';
      modelRetry.hidden = modelInfo.dataset.error !== 'true';
      controls();
    }
  }
  modelSelect.onchange = () => {
    if (modelSelect.disabled || modelSelect.value === modelBackend) return;
    void updateBackend(modelSelect.value);
  };
  modelRetry.onclick = () => { if (!modelRetry.disabled) void updateBackend(); };

  window.addEventListener('map:ready', () => {
    if (preview) showPreviewOnMap();
    if (mission) {
      showTraffic(mission);
      window.dispatchEvent(new CustomEvent('workspace:mission', {detail: mission}));
    }
  });

  // 展示真实巡查任务状态。
  function showMission(data) {
    const wasResetting = resetting;
    resetting = !!data.resetting;
    resetFailed = !!data.reset_error;
    archivable = !!data.archivable;
    if (data.standby) window.dispatchEvent(new CustomEvent('mission:standby', {detail: data.standby}));
    if (resetting) {
      setStatus('busy', '正在终止后台任务并复位全部无人机，请稍候…'); controls(); return;
    }
    if (resetFailed) {
      flying = false;
      setStatus('error', `复位失败：${data.reset_error} 请重试复位。`); controls(); return;
    }
    if (data.reset_completed && !data.execution && (wasResetting || (!pending && form.hidden))) {
      clearTask();
      window.dispatchEvent(new Event('mission:reset'));
      setStatus('idle', '后台任务已终止，无人机已复位，可以输入新任务。');
      controls();
      if (!$('llm-panel').hidden) input.focus();
      return;
    }
    if (data.archived && !data.execution && !pending && form.hidden) {
      clearTask();
      window.dispatchEvent(new CustomEvent('mission:reset', {detail: {archived: true}}));
      setStatus('idle', '上一轮已归档，可在“实验回放”查看。' +
        (data.standby?.length ? `${data.standby.join('、')} 保持悬停，新一轮会接着用。` : '') + '请输入新任务。');
      controls();
      if (!$('llm-panel').hidden) input.focus();
      return;
    }
    mission = data.execution;
    showTraffic(mission);
    window.dispatchEvent(new CustomEvent('workspace:mission', {detail: mission}));
    flying = !!data.starting || !!data.uncertain || !!mission?.traffic?.active || !!mission?.person_actions_active ||
      !!mission?.traffic?.pursuit && !['complete', 'failed', 'stopped'].includes(mission.traffic.pursuit.status) ||
      !!mission && !['completed', 'failed'].includes(mission.status);
    if (mission || flying) { needsClarification = false; setPreview(null); }
    if (mission) {
      const rescues = mission.rescues || [];
      const delivering = rescues.some(rescue => ['dispatching', 'delivering'].includes(rescue.status));
      const responses = mission.responses || [];
      const responding = responses.some(response => ['queued', 'dispatching', 'responding'].includes(response.status));
      const messages = {running: mission.tasks.some(task => task.status === 'analyzing') ?
        '巡查机已返航，正在完成照片分析。' : mission.tasks.some(task => task.monitor.status === 'flying')
          ? '人员巡查进行中 · 车辆监测等待监控机就位。' : '人员巡查与车辆监测正在进行。',
        completed: mission.tasks.some(task => task.monitor.status === 'hovering') ?
          '搜索已完成 · 巡查机已返航降落，监控机保持高空悬停。' : '搜索已完成 · 巡查机已返航降落。',
        failed: '任务执行失败。' + (mission.tasks.find(task => task.error)?.error || rescues.find(rescue => rescue.error && !rescue.superseded)?.error ||
          responses.find(response => response.error && !response.superseded)?.error || '')};
      if (mission.coverage) {
        messages.running = mission.coverage.edges.every(edge => edge.status === 'covered')
          ? '道路取证已完成 · 正在完成返航与照片分析。' : '多区域联合巡查正在执行。';
        if (mission.tasks.some(task => task.monitor.status === 'flying'))
          messages.running += ' 高空监控机正在前往超速路口所在区域。';
        else if (mission.traffic?.ground?.status === 'running' && !mission.tasks.some(task => task.monitor.status === 'hovering'))
          messages.running += ' 路口探头正在监测超速。';
        messages.completed = '多区域搜索已完成。';
      }
      if (delivering)
        messages.running = '任务执行中 · 已发现病人，救援无人机正在执行药品投递。';
      if (mission.status === 'completed' && rescues.some(rescue => rescue.status === 'delivered'))
        messages.completed = '巡查及药品救援已完成 · 救援机已返航降落。';
      if (responding)
        messages.running = delivering ? '任务执行中 · 药品投递与持刀人员投网处置正在进行。' :
          '任务执行中 · 已发现持刀人员，处置无人机正在抵近并投网。';
      if (mission.status === 'completed' && responses.some(response => response.status === 'resolved'))
        messages.completed = '巡查及异常目标处置已完成 · 处置机已返航降落。';
      if (rescues.some(rescue => rescue.status === 'returning') ||
          responses.some(response => response.status === 'responding' && response.phase === 'returning'))
        messages.running = '任务执行中 · 无人机正在返航降落。';
      if ([...rescues, ...responses].some(action => action.status === 'recovering'))
        messages.running = '派机任务执行失败 · 无人机正在自动返航。';
      if (mission.traffic?.active && ['completed', 'failed'].includes(mission.status))
        messages[mission.status] += mission.traffic.ground?.active && !mission.tasks.some(task => task.monitor.status === 'hovering')
          ? ' 路口探头继续监测超速，可归档并开始新一轮。' : ' 车辆监测继续运行，可归档并开始新一轮。';
      const pursuit = mission.traffic?.pursuit;
      const pursuitMessage = {preparing: '正在调度追踪机队。',
        tracking: pursuit?.target?.intercept_state === 'braking' ? '异常车辆正在减速停车。' : '无人机正在协同追踪车辆。',
        returning: pursuit?.outcome === 'intercepted' ? '车辆已截停，无人机正在归位。' : '无人机正在归位。',
        complete: '车辆追踪任务已完成。',
        failed: '车辆追踪未完成。', stopped: '车辆追踪已结束。'}[pursuit?.status];
      setStatus(pursuit?.status === 'failed' || !pursuit && mission.status === 'failed' ? 'error' : flying ? 'busy' : 'ready',
        pursuitMessage || messages[mission.person_actions_active ? 'running' : mission.status] || '正在确认执行状态…');
      newTask.hidden = false;
    } else if (flying) setStatus('busy', '正在确认任务派发状态，请勿重复提交。');
    if (data.uncertain) setStatus('error', '执行状态尚未确认，正在重新查询；请勿重复提交。');
    controls();
  }

  // 页面打开或刷新时恢复任务，运行期间每秒轮询；查询失败保持锁定并重试。
  async function pollMission(resetIdle = true) {
    clearTimeout(pollTimer);
    const current = generation;
    let snapshot = null;
    try {
      const data = await missionRequest('/api/llm/mission');
      if (current !== generation) return;
      snapshot = data;
      checking = false; showMission(data);
      if (resetIdle && !mission && !flying && !pending && !resetting && !resetFailed)
        setStatus('idle', data.reset_completed ? '无人机已复位，可以创建巡查任务。' : '等待创建巡查任务');
    } catch (error) {
      if (current !== generation) return;
      checking = true; controls(); setStatus('error', `无法确认执行状态：${error.message} 正在重试。`);
    }
    if (checking || flying || resetting || mission && !archivable) pollTimer = setTimeout(pollMission, 1000);
    return snapshot;
  }

  function setStatus(state, message) {
    status.dataset.state = state;
    if (status.textContent !== message) status.textContent = message;
  }

  async function plan(source, button, previewId = null) {
    if (pending || checking || flying || resetting || resetFailed || modelPending || !modelBackend) return;
    const current = generation;
    const instruction = source?.value.trim() || '';
    if (!previewId && !instruction) { setStatus('error', '请先输入任务描述。'); source.focus(); return; }
    if (!previewId && (conversation.length > 12 ||
        instruction.length + conversation.reduce((n, m) => n + m.content.length, 0) > 16000)) {
      setStatus('error', '当前对话已达到长度上限，请复位后描述完整要求。'); return;
    }
    if (location.protocol === 'file:') { setStatus('error', '请通过本地 HTTP 服务打开页面。'); return; }
    pending = true;
    controls();
    const buttonLabel = button === submit ? submit.querySelector('span') : button;
    const buttonText = buttonLabel.textContent;
    buttonLabel.textContent = previewId ? '正在派机…' : '正在规划…';
    $('llm-panel').setAttribute('aria-busy', 'true');
    setStatus('busy', previewId ? '正在派发巡查任务…' : '正在读取无人机状态并查询地图，请稍候…');
    const controller = new AbortController();
    planningController = controller;
    const timeout = setTimeout(() => controller.abort(), 675000);
    let focusTarget = null;
    try {
      const response = await fetch('/api/llm/plan', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(previewId ? {preview_id: previewId} :
          {instruction, conversation, flight: window.getMissionFlightSettings()}), signal: controller.signal
      });
      if (!response.headers.get('Content-Type')?.includes('application/json')) {
        throw new Error('网页服务未返回有效数据，请重启 node server/index.cjs 后刷新页面。');
      }
      const result = await response.json();
      if (current !== generation) return;
      if (!response.ok) {
        if (previewId && result.preview_expired) { reopenScope(); focusTarget = followupInput; }
        throw new Error(result.error || '规划请求失败，请重试。');
      }
      if (!['ready', 'needs_clarification', 'preview'].includes(result.status) ||
          typeof result.message !== 'string' || !result.message.trim() || !Array.isArray(result.commands)) {
        throw new Error('服务返回格式异常，请重试。');
      }
      const ready = result.status === 'ready';
      if (ready && !result.execution) throw Error('执行服务没有返回任务状态，请刷新页面核实。');
      if (previewId && !ready) throw Error('巡查确认未完成，请重试。');
      const reviewing = result.status === 'preview';
      if (reviewing && (typeof result.preview_id !== 'string' || !result.preview_id ||
          !Array.isArray(result.areas) || !result.areas.length || result.areas.some(area =>
            typeof area?.id !== 'string' || typeof area.name !== 'string' || !area.name))) {
        throw Error('地图范围未能载入，请重新提交。');
      }
      if (!previewId) recordTurn(instruction, result);
      needsClarification = result.status === 'needs_clarification';
      setChoices(needsClarification && Array.isArray(result.choices) ? result.choices
        .filter(option => typeof option === 'string' && option.trim()).slice(0, 3) : []);
      setPreview(reviewing ? {id: result.preview_id, areas: result.areas} : null);
      clarification.textContent = needsClarification ? result.message : '';
      followupInstruction.textContent = needsClarification ? `你说「${instruction}」` : '';
      newTask.hidden = false;
      followupInput.value = '';
      if (ready) {
        setStatus('busy', '规划完成 · 正在确认执行状态。');
        showMission({execution: result.execution});
        if (flying) { clearTimeout(pollTimer); pollTimer = setTimeout(pollMission, 1000); }
      } else if (reviewing) {
        setStatus('ready', '请确认巡查范围。');
        focusTarget = scopeStart;
      } else {
        setStatus('question', '等待补充信息 · 未生成指令。');
        focusTarget = followupInput;
      }
    } catch (error) {
      if (current !== generation) return;
      const message = error.name === 'AbortError' ? '规划请求超时，正在核实是否已开始执行。' : error.message;
      setStatus('error', message);
      // 派发可能已成功但 HTTP 响应丢失；先查后台，避免盲目再次提交。
      checking = true; await pollMission(false);
      if (!checking && !flying) setStatus('error', message);
    } finally {
      clearTimeout(timeout);
      if (current === generation) {
        pending = false; planningController = null;
        controls(); buttonLabel.textContent = buttonText;
        $('llm-panel').removeAttribute('aria-busy');
        focusTarget?.focus();
      }
    }
  }
  function recordTurn(instruction, result) {
    if (previousTurn) {
      for (const [label, text] of [['你', previousTurn.instruction], ['助手', previousTurn.answer]]) {
        const message = document.createElement('p');
        message.textContent = `${label}：${text}`; $('llm-messages').append(message);
      }
      $('llm-history').hidden = false;
    }
    const answer = result.message;
    conversation.push({role: 'user', content: instruction}, {role: 'assistant', content: JSON.stringify({
      status: result.status, message: answer, tasks: result.commands.map(({sequence, ...task}) => task),
      monitor_zone_ids: result.monitor_zone_ids || []})});
    previousTurn = {instruction, answer};
  }
  form.onsubmit = event => { event.preventDefault(); void plan(input, submit); };
  followupForm.onsubmit = event => {
    event.preventDefault();
    if (needsClarification) void plan(followupInput, followupSubmit);
  };
  scopeStart.onclick = () => { if (preview) void plan(null, scopeStart, preview.id); };
  scopeEdit.onclick = () => {
    reopenScope(); setStatus('question', '等待补充巡查范围。'); controls(); followupInput.focus();
  };
  $('llm-scope-map').onclick = () => {
    showPreviewOnMap(); window.dispatchEvent(new Event('workspace:show-map'));
  };
  function clearTask() {
    mission = null; flying = false; pending = false; checking = false;
    conversation = []; previousTurn = null;
    needsClarification = false;
    setChoices([]); setPreview(null);
    input.value = ''; followupInput.value = ''; form.hidden = false;
    $('llm-messages').replaceChildren(); $('llm-history').hidden = true;
    $('llm-history').open = false;
    clarification.textContent = '';
    followupInstruction.textContent = '';
    showTraffic(null);
    window.dispatchEvent(new CustomEvent('workspace:mission', {detail: null}));
    if ($('llm-image-dialog').open) $('llm-image-dialog').close();
  }

  newTask.onclick = async () => {
    if (resetting) return;
    generation++;
    const current = generation;
    planningController?.abort(); planningController = null;
    clearTimeout(pollTimer);
    pending = false; checking = false; resetting = true; resetFailed = false;
    scopeStart.textContent = '开始巡查'; setPreview(null);
    submit.querySelector('span').textContent = '规划并开始巡查'; followupSubmit.textContent = '发送补充 →';
    $('llm-panel').removeAttribute('aria-busy');
    controls(); setStatus('busy', '正在终止后台任务并复位全部无人机，请稍候…');
    try {
      const data = await missionRequest('/api/llm/reset', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'
      });
      if (current !== generation) return;
      showMission(data);
      if (resetting) pollTimer = setTimeout(pollMission, 500);
    } catch (error) {
      if (current !== generation) return;
      if (error.statusCode === 404) {
        resetting = false; resetFailed = true;
        setStatus('error', '当前后台仍是旧版本，没有复位接口。请停止旧网页服务，重新运行 node server/index.cjs 后刷新页面。');
        return;
      }
      setStatus('error', `无法确认复位请求：${error.message} 正在查询后台状态。`);
      const data = await pollMission(false);
      if (data && !data.resetting && !data.reset_error && !data.reset_completed) {
        resetting = false; resetFailed = true;
        setStatus('error', '未收到复位完成确认，请重试复位。');
      }
    } finally { controls(); }
  };
  archiveButton.onclick = async () => {
    if (archiving || resetting) return;
    const current = ++generation;
    clearTimeout(pollTimer);
    archiving = true;
    controls();
    let failure = null;
    try {
      const data = await missionRequest('/api/llm/archive', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'
      });
      if (current === generation) showMission(data);
    } catch (error) {
      failure = error.statusCode === 404 ? '后台仍是旧版本，请重启网页服务并刷新页面。' : error.message;
    } finally {
      archiving = false;
      controls();
    }
    if (failure && current === generation) {
      await pollMission(false);
      if (mission) setStatus('error', `归档未完成：${failure}`);
    }
  };
  for (const event of ['vehicle-pursuit:change', 'mission:action']) {
    window.addEventListener(event, () => { if (!resetting) void pollMission(); });
  }
  controls(); void pollMission(); void updateBackend();
})();
