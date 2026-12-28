'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const panel = $('abnormal-camera-panel');
  const expand = $('abnormal-camera-expand');
  const dialog = $('abnormal-camera-dialog');
  const panelParent = panel.parentNode, panelNext = panel.nextSibling;
  expand.onclick = () => {
    if (dialog.open) { dialog.close(); return; }
    // 移动原面板，保持跟随镜头持续刷新。
    dialog.append(panel);
    expand.textContent = '还原'; expand.title = '还原实时画面（Esc）';
    expand.setAttribute('aria-expanded', 'true');
    dialog.showModal(); expand.focus();
  };
  dialog.addEventListener('close', () => {
    panelParent.insertBefore(panel, panelNext);
    expand.textContent = '放大'; expand.title = '放大实时画面';
    expand.setAttribute('aria-expanded', 'false'); expand.focus();
  });
  const names = {vehicle: '异常车辆', armed_person: '持刀人员', patient: '病人'};
  const personActions = {patient: {route: 'deliver', label: '派机送药'}, armed_person: {route: 'subdue', label: '派机处置'}};
  const personPhases = {queued: '等待调度', selecting: '正在选机', planning: '正在规划航线',
    loading: '正在起飞挂载药箱', en_route: '正在飞往现场', delivering: '正在投递药品',
    treating: '正在现场处置', returning: '正在返航', recovering: '任务失败，正在返航'};
  const vehicleBehaviors = {speeding: '超速行驶', wrong_way: '逆向行驶', mixed: '混合行为'};
  const pursuitPhases = {preparing: '正在调度', tracking: '追踪中', returning: '正在返航'};
  const sceneKind = $('scene-kind');
  const sceneAdd = $('scene-add');
  const scenePlace = $('scene-place');
  const sceneDetail = $('scene-detail');
  const detailAction = $('scene-detail-action'), detailLocate = $('scene-detail-locate'), detailRemove = $('scene-detail-remove');
  const storageKey = 'city-abnormal-pending';
  const personJobs = new Map();
  let activePersonActions = new Set();
  let targets = [], selected = null, currentZone = null, picking = false, busy = false, online = false;
  let timer, frameTimer, imageUrl, frameController, frameGeneration = 0, stateGeneration = 0, session = null, listKey = '';
  let lastWatch;
  let pending;
  let pursuit = null;
  const pursuitActive = () => pursuit && !['complete', 'failed', 'stopped'].includes(pursuit.status);
  const isPersonAction = route => route === 'deliver' || route === 'subdue';
  const personBusy = id => personJobs.has(id) || activePersonActions.has(id);
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    for (const operation of Array.isArray(saved) ? saved : saved ? [saved] : []) {
      if (isPersonAction(operation.route)) personJobs.set(operation.data.target_id, operation);
      else pending = operation;
    }
    busy = !!pending;
  } catch { /* 禁止存储时仍可使用。 */ }
  const visible = () => !$('abnormal-panel').hidden && !document.hidden;
  const list = $('abnormal-list');
  const selectedTarget = () => targets.find(target => target.id === selected);
  const tracking = target => target.kind === 'vehicle' && pursuit?.vehicle_id === target.id && pursuitActive();
  const targetNumber = target => target.id.match(/_(\d+)$/)?.[1] ?? target.id;
  const hasPosition = target => Number.isFinite(target.position_m?.[0]) && Number.isFinite(target.position_m?.[1]);

  async function json(url, options = {}) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {...options, cache: 'no-store', signal: controller.signal});
      const result = await response.json();
      if (!response.ok) throw Object.assign(Error(result.error || `请求失败（${response.status}）`), {status: response.status});
      return result;
    } finally { clearTimeout(timeout); }
  }
  function message(text, error = false) {
    $('abnormal-operation').textContent = text;
    $('abnormal-operation').dataset.error = String(error);
  }
  function detailText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function renderSelectedTarget(target) {
    sceneDetail.hidden = !target;
    $('scene-preview-empty').hidden = !!target;
    if (!target) return;

    const vehicle = target.kind === 'vehicle';
    const acting = personBusy(target.id);
    const following = tracking(target);
    const phase = personPhases[personJobs.get(target.id)?.phase] || '处置中';
    const status = $('scene-detail-status');
    const state = target.error ? '运行异常' : following ? pursuitPhases[pursuit.status] || '追踪中' :
      target.intercept_state === 'stopped' ? '已截停' : acting ? phase : '已布置';
    detailText($('scene-detail-name'), `${names[target.kind]} ${targetNumber(target)}`);
    detailText(status, state);
    status.dataset.error = String(!!target.error);
    const error = $('scene-detail-error');
    error.hidden = !target.error;
    detailText(error, target.error || '');
    $('scene-detail-behavior-row').hidden = $('scene-detail-speed-row').hidden = !vehicle;
    if (vehicle) {
      detailText($('scene-detail-behavior'), vehicleBehaviors[target.active_behavior || target.behavior] || '—');
      detailText($('scene-detail-speed'), Number.isFinite(target.speed_m_s) ? String(Math.round(target.speed_m_s * 3.6)) : '—');
    }
    detailText($('scene-detail-position'), hasPosition(target) ?
      target.position_m.slice(0, 2).map(value => value.toFixed(1)).join(' / ') : '—');
    const actionLabel = following ? '查看追踪镜头' : vehicle ? '开始追踪' : personActions[target.kind]?.label;
    detailAction.hidden = !actionLabel;
    detailText(detailAction, acting ? `${phase}…` : actionLabel || '');
    detailAction.disabled = !following && (busy || !online || !!target.error || acting || vehicle && !!pursuitActive());
    detailLocate.disabled = !hasPosition(target) || !window.liveMap?.isReady();
    detailRemove.disabled = busy || !online || acting || !!following;
  }
  function existingTarget(kind, zoneId) {
    return targets.find(target => target.kind === kind && (kind === 'vehicle' || target.zone_id === zoneId));
  }
  function controls() {
    const target = selectedTarget();
    panel.hidden = !dialog.open && (!visible() || !target);
    renderSelectedTarget(target);
    $('abnormal-zone-pick').disabled = busy || !window.liveMap?.isReady();
    $('abnormal-zone-pick').textContent = picking === 'zone' ? '请点击地图…' : currentZone ? '更换街区' : '地图选择';
    $('abnormal-zone-name').textContent = currentZone?.properties.name || '尚未选择';
    $('abnormal-zone-hint').textContent = currentZone ? '可自动布置，也可在地图上指定位置' : '在地图上点击目标街区';
    $('abnormal-cancel').hidden = !picking;
    const kind = sceneKind.value;
    const existing = existingTarget(kind, currentZone?.id);
    if (kind === 'vehicle') {
      $('abnormal-zone-hint').textContent = existing
        ? '全图已有异常车辆，移除后可重新添加'
        : '全图最多一辆异常车辆，请选择所属街区';
    }
    const unavailable = busy || !currentZone || !window.liveMap?.isReady();
    sceneKind.disabled = busy || !!picking;
    sceneAdd.textContent = existing ? '定位' : '添加';
    sceneAdd.disabled = busy || !!picking || !window.liveMap?.isReady() || (!existing && (!currentZone || !online));
    scenePlace.hidden = kind === 'vehicle' || !!existing;
    scenePlace.disabled = unavailable || !!picking || !online;
  }
  function cancelPick() {
    picking = false; window.liveMap?.setPickHandler(null); controls();
  }
  function clearFrame(text = '正在等待实时画面…') {
    ++frameGeneration; frameController?.abort(); clearTimeout(frameTimer); frameTimer = null;
    $('abnormal-image').hidden = true; $('abnormal-image').removeAttribute('src');
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = null; $('abnormal-camera-message').hidden = false;
    $('abnormal-camera-message').textContent = text;
  }
  function select(id) {
    const target = targets.find(target => target.id === id);
    if (target) window.liveMap?.selectZone(target.zone_id);
    if (id !== selected) { selected = id; clearFrame(); }
    render();
    if (visible() && selected) void frame();
  }
  function render() {
    window.liveMap?.setAbnormal(targets, selected, session);
    const localTargets = targets.filter(target => target.zone_id === currentZone?.id);
    $('abnormal-count').textContent = localTargets.length;
    $('abnormal-empty').hidden = localTargets.length > 0;
    $('abnormal-empty').textContent = currentZone ? '尚未布置目标。' : '请先选择街区。';
    const key = JSON.stringify(localTargets.map(t => [t.id, t.kind, t.zone_id]));
    if (key !== listKey) {
      listKey = key;
      list.replaceChildren(...localTargets.map(target => {
        const row = document.createElement('div'); row.className = 'abnormal-target-row';
        const button = document.createElement('button'); button.type = 'button';
        button.className = 'abnormal-target'; button.dataset.targetId = target.id;
        button.title = target.id;
        const label = document.createElement('strong'), id = document.createElement('small');
        label.textContent = names[target.kind]; id.textContent = `编号 ${targetNumber(target)}`;
        button.append(label, id); button.onclick = () => select(target.id);
        row.append(button);
        return row;
      }));
    }
    for (const button of list.querySelectorAll('.abnormal-target')) {
      button.setAttribute('aria-pressed', String(button.dataset.targetId === selected));
    }
    renderPursuit(); controls();
  }
  function renderPursuit() {
    if (pursuit) window.pursuitView?.update(pursuit);
  }
  function setZone(zone) {
    if (!zone || zone.id === currentZone?.id) return;
    cancelPick(); currentZone = zone;
    selected = targets.find(target => target.zone_id === zone.id)?.id || null;
    clearFrame(selected ? '正在等待实时画面…' : '添加场景后可查看现场画面');
    message(`已选择${zone.properties.name}，可添加场景或指定位置。`);
    render();
  }
  function locate(target) {
    select(target.id);
    window.dispatchEvent(new Event('workspace:show-map'));
    window.liveMap?.centerTarget(target.id);
    message(`已定位到${target.zone_name || currentZone?.properties.name || '当前街区'}的${names[target.kind]}。`);
  }
  function addScene(kind) {
    if (busy) return;
    const existing = existingTarget(kind, currentZone?.id);
    if (existing) { locate(existing); return; }
    if (!currentZone || !online) return;
    void runJob('spawn', {kind, zone_id: currentZone.id, behavior: 'speeding'});
  }
  function pickPosition(kind) {
    if (busy || !online || !currentZone) return;
    const zone = currentZone;
    window.dispatchEvent(new Event('workspace:show-map'));
    picking = kind; controls();
    message(`请在${zone.properties.name}附近点击${names[kind]}出现的位置，按 Esc 取消。`);
    window.liveMap.setPickHandler(position => {
      if (window.liveMap.spawnZoneAt(position)?.id !== zone.id) {
        message(`请在${zone.properties.name}所属范围内选点，或取消后更换街区。`, true); return;
      }
      const existing = existingTarget(kind, zone.id);
      if (existing) { cancelPick(); locate(existing); return; }
      window.liveMap.setPendingPoint(position);
      void runJob('spawn', {kind, zone_id: zone.id, position, behavior: 'speeding'});
    });
  }
  function savePending(operation, running) {
    if (isPersonAction(operation.route)) {
      if (running) personJobs.set(operation.data.target_id, operation);
      else personJobs.delete(operation.data.target_id);
    } else {
      pending = running ? operation : null;
      busy = running;
    }
    const saved = pending ? [pending, ...personJobs.values()] : [...personJobs.values()];
    try {
      if (saved.length) sessionStorage.setItem(storageKey, JSON.stringify(saved));
      else sessionStorage.removeItem(storageKey);
    } catch { /* 存储可选。 */ }
  }
  function finishJob(operation) {
    savePending(operation, false);
    if (!isPersonAction(operation.route)) window.liveMap?.setPendingPoint(null);
    controls();
  }
  async function runJob(route, data) {
    if (busy || personBusy(data.target_id) || route === 'pursue' && pursuitActive()) return;
    cancelPick();
    if (route === 'pursue' || isPersonAction(route)) data = {...data, flight: window.getMissionFlightSettings()};
    const operation = {route, data: {request_id: crypto.randomUUID(), ...data}};
    savePending(operation, true);
    controls();
    message(route === 'spawn' ? `正在生成${names[data.kind]}，请等待仿真返回…`
      : route === 'escape' ? '正在切换车辆路线…'
      : route === 'pursue' ? '正在准备追踪，机队就绪后车辆将自动逃逸…'
      : route === 'deliver' ? '正在提交送药请求…'
      : route === 'subdue' ? '正在提交处置请求…'
      : route === 'remove' ? `正在移除 ${data.target_id}…` : '正在设置车辆行为…');
    try {
      await json(`/api/abnormal/${route}`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(operation.data)});
    } catch (error) {
      if (error.status >= 400 && error.status < 500) {
        finishJob(operation);
        message(error.message, true); return;
      }
      message(`提交结果尚未确认：${error.message}；正在查询操作记录。`, true);
    }
    void pollJob(operation);
  }
  // 告诉机队列表这架正在执行哪种手动派机，巡查任务之外的派机也能显示角色。
  function reportFlight(operation, active) {
    if (operation.drone_id) window.dispatchEvent(new CustomEvent('abnormal:flight', {detail: {
      drone: operation.drone_id, role: active ? operation.route === 'deliver' ? '送药机' : '处置机' : null,
      returning: active && ['returning', 'recovering'].includes(operation.phase)}}));
  }
  async function pollJob(operation) {
    const {route, data} = operation;
    const personAction = isPersonAction(route);
    try {
      const job = await json(`/api/abnormal/jobs/${encodeURIComponent(data.request_id)}`);
      if (job.status === 'running') {
        if (personAction && personPhases[job.phase] &&
            (job.phase !== operation.phase || job.drone_id !== operation.drone_id)) {
          operation.phase = job.phase;
          operation.drone_id = job.drone_id;
          controls();
          const drone = job.drone_id ? `${job.drone_id} ` : '';
          reportFlight(operation, true);
          const phase = job.phase === 'recovering' ? `任务失败，${drone}正在自动返航：${job.failure || '原因待确认'}`
            : job.phase === 'returning'
            ? `${route === 'deliver' ? '药品已投递' : '处置已完成'}，${drone}正在返航`
            : drone + personPhases[job.phase];
          message(`${data.target_id} · ${phase}。`, job.phase === 'recovering');
        }
        setTimeout(() => pollJob(operation), personAction && !['en_route', 'delivering', 'treating', 'returning', 'recovering'].includes(job.phase) ? 300 : 800);
        return;
      }
      if (personAction) {
        reportFlight(operation, false);
        const result = job.status === 'completed' ? `${route === 'deliver' ? '药品已投递' : '持刀人员已制服'}，无人机已返航降落。`
          : `操作失败：${job.error}`;
        message(`${data.target_id} · ${result}`, job.status !== 'completed');
      } else if (job.status === 'completed') {
        ++stateGeneration;
        if (route === 'remove') {
          targets = targets.filter(target => target.id !== job.result.target_id);
          if (selected === job.result.target_id) {
            selected = targets.find(target => target.zone_id === currentZone?.id)?.id || null;
            clearFrame(selected ? '正在等待实时画面…' : '选择一个已生成目标以查看画面');
          }
          render();
          message(`已移除：${job.result.target_id}`);
        } else {
          selected = job.result.target_id; clearFrame();
          if (route === 'pursue' && job.result.pursuit) window.pursuitView?.open(job.result.pursuit);
          message(job.result.warning || (route === 'escape' ? '车辆已启动逃逸。'
            : route === 'pursue' ? '追踪请求已受理，请查看主视图。'
            : route === 'spawn'
            ? `已在${job.result.zone_name}添加${names[data.kind]}。` : '车辆行为已更新。'), !!job.result.warning);
        }
      } else message(`操作失败：${job.error}`, true);
      if (!personAction) await poll();
      finishJob(operation);
    } catch (error) {
      if (error.status === 404) {
        finishJob(operation);
        message(personAction ? `${data.target_id} · 未找到处置记录，请确认结果后再派机。`
          : '未找到操作记录（服务可能已重启）。请先查看已有目标，确认上次结果后再生成。', true);
        return;
      }
      // 保留待确认请求，防止网络失败后重复生成。
      message(personAction ? `${data.target_id} · 处置状态待确认，正在重试查询。`
        : `操作状态待确认：${error.message}。正在重试查询，请勿重复生成。`, true);
      setTimeout(() => pollJob(operation), 2000);
    }
  }
  async function poll() {
    clearTimeout(timer);
    const started = performance.now();
    const generation = stateGeneration;
    if (!document.hidden) {
      try {
        const target = selected;
        const watch = visible() && !!target && (lastWatch?.target !== target || started - lastWatch.at >= 700);
        const data = await json(`/api/abnormal/state?target=${encodeURIComponent(target || '')}&watch=${watch ? 1 : 0}`);
        if (generation !== stateGeneration) { timer = setTimeout(poll, 0); return; }
        if (session !== data.session) {
          session = data.session;
          lastWatch = null;
          clearFrame(selected ? '正在等待实时画面…' : '选择一个已生成目标以查看画面');
        }
        if (watch && data.connected) lastWatch = {target, at: started};
        online = data.connected; targets = data.targets;
        activePersonActions = new Set(data.active_person_actions || []);
        const previousStatus = pursuit?.status;
        pursuit = data.pursuit;
        if (previousStatus !== pursuit?.status) window.dispatchEvent(new Event('vehicle-pursuit:change'));
        if (!currentZone && pending?.data.zone_id) setZone(window.liveMap?.getZone(pending.data.zone_id));
        if (!targets.some(t => t.id === selected && t.zone_id === currentZone?.id)) {
          const changed = selected !== null;
          selected = targets.find(target => target.zone_id === currentZone?.id)?.id || null;
          if (changed || selected) clearFrame(selected ? '正在等待实时画面…' : '选择一个已生成目标以查看画面');
        }
        $('abnormal-connection').textContent = online ? '已连接' : '请启动 Play';
        $('abnormal-connection').title = data.camera_error || '';
        if (!online) clearFrame('等待 AirSim Play 仿真');
        render();
        if (visible() && selected && !frameController && !frameTimer) void frame();
      } catch (error) {
        online = false; targets = []; clearFrame('监控连接失败，正在重试'); render();
        $('abnormal-connection').textContent = '连接失败'; $('abnormal-connection').title = error.message;
      }
    }
    const interval = online && targets.length && !document.hidden ? 200 : 700;
    clearTimeout(timer); timer = setTimeout(poll, Math.max(0, interval - (performance.now() - started)));
  }
  async function frame() {
    clearTimeout(frameTimer); frameTimer = null;
    if (!visible() || !selected || !online || frameController) return;
    const id = selected, current = frameGeneration, controller = new AbortController();
    frameController = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`/api/abnormal/camera?target=${encodeURIComponent(id)}&t=${Date.now()}`, {cache: 'no-store', signal: controller.signal});
      if (!response.ok) { const result = await response.json(); throw Error(result.error); }
      const blob = await response.blob();
      if (current !== frameGeneration || id !== selected || !visible() || controller.signal.aborted) return;
      if (session !== response.headers.get('X-Simulation-Session')) return;
      const old = imageUrl; imageUrl = URL.createObjectURL(blob); $('abnormal-image').src = imageUrl;
      $('abnormal-image').hidden = false; $('abnormal-camera-message').hidden = true;
      if (old) URL.revokeObjectURL(old);
    } catch (error) {
      if (!controller.signal.aborted && current === frameGeneration) {
        if (imageUrl) URL.revokeObjectURL(imageUrl);
        imageUrl = null; $('abnormal-image').hidden = true;
        $('abnormal-camera-message').hidden = false; $('abnormal-camera-message').textContent = `画面暂不可用：${error.message}`;
      }
    } finally {
      clearTimeout(timeout); if (frameController === controller) frameController = null;
      if (visible() && selected && online) frameTimer = setTimeout(frame, 500);
    }
  }
  $('abnormal-zone-pick').onclick = () => {
    if (busy || !window.liveMap?.isReady()) return;
    window.dispatchEvent(new Event('workspace:show-map'));
    picking = 'zone'; controls(); message('请在地图上点击要布置场景的街区，按 Esc 取消。');
    window.liveMap.setPickHandler(position => {
      const zone = window.liveMap.spawnZoneAt(position);
      if (!zone) { message('此处没有可用街区，请重新选点。', true); return; }
      cancelPick(); setZone(zone); window.liveMap.selectZone(zone.id);
      message(`已选择${zone.properties.name}，可添加场景或指定位置。`);
    });
  };
  $('abnormal-cancel').onclick = () => { cancelPick(); message('已取消地图选点。'); };
  sceneKind.onchange = controls;
  sceneAdd.onclick = () => addScene(sceneKind.value);
  scenePlace.onclick = () => pickPosition(sceneKind.value);
  detailLocate.onclick = () => { const target = selectedTarget(); if (target) locate(target); };
  detailRemove.onclick = () => { if (selectedTarget()) void runJob('remove', {target_id: selected}); };
  detailAction.onclick = () => {
    const target = selectedTarget();
    if (!target) return;
    if (tracking(target)) window.pursuitView?.open(pursuit);
    else if (target.kind === 'vehicle') void runJob('pursue', {target_id: target.id});
    else if (!window.missionBriefingView?.focusTarget(target.id, true))
      void runJob(personActions[target.kind].route, {target_id: target.id});
  };
  window.addEventListener('keydown', event => { if (event.key === 'Escape' && picking) $('abnormal-cancel').click(); });
  window.addEventListener('abnormal:select', event => { $('abnormal-tab').click(); select(event.detail.id); });
  window.addEventListener('map:selection', event => {
    if (visible() && !busy && event.detail.feature?.geometry.type !== 'Point'
      && event.detail.feature?.properties.category !== 'transport') setZone(event.detail.feature);
  });
  window.addEventListener('sidebar:change', () => {
    cancelPick();
    if (visible() && !busy) setZone(window.liveMap?.selectedZone());
    clearFrame(selected ? '正在等待实时画面…' : '选择一个已生成目标以查看画面');
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { cancelPick(); clearFrame(); } });
  window.addEventListener('pagehide', () => { clearTimeout(timer); clearFrame(''); window.liveMap?.setPickHandler(null); });
  controls();
  if (pending || personJobs.size) message('正在恢复操作状态…');
  if (pending) void pollJob(pending);
  for (const operation of personJobs.values()) void pollJob(operation);
  void poll();
})();
