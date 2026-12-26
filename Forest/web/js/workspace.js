'use strict';
(async () => {
  const $ = (id) => document.getElementById(id),
    all = (s) => document.querySelectorAll(s);
  const compact = matchMedia('(max-width: 760px)');
  const message = (text, error = false) => {
    $('notice').textContent = text;
    $('notice').classList.toggle('error', error);
  };
  const report = (e) => message(e.message, true);
  const setText = (node, value) => {
    if (node && node.textContent !== value) node.textContent = value;
  };
  async function api(path, body) {
    const res = await fetch(
      path,
      body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { cache: 'no-store' },
    );
    const data = await res.json();
    if (!res.ok) throw Error(data.error || '请求失败');
    return data;
  }
  const [map, { lines }] = await Promise.all(
    ['/data/map/forest.json', '/data/map/forest-roads.json'].map((p) => api(p)),
  );
  const geo = spatial(map.terrain_bounds, lines);
  const state = {
    mode: 'command',
    sceneEditing: false,
    sceneLocked: false,
    missionActive: false,
    tool: 'pan',
    area: null,
    areaShape: null,
    marks: [],
    selected: new Set(),
    failed: new Set(),
    drones: [],
    view: null,
  };
  const kinds = { fire: '明火', fire_smoke: '火与烟', smoke: '烟雾' };
  const status = {
    starting: '准备起飞',
    running: '执行中',
    paused: '调度已暂停',
    returning: '返航中',
    stopping: '停止中',
    stopped: '已停止',
    complete: '任务完成',
    failed: '执行失败',
    pending_review: '待人工复核',
  };
  const active = () => ['starting', 'running', 'paused', 'returning', 'stopping'].includes(mission?.status);
  let mission,
    preview,
    generation = 0,
    online = false,
    session,
    paused = false;
  const ui = forestCanvas(geo, map, lines, state, { message, setArea, add, move, edit, inspect });
  const undo = [],
    redo = [];
  let revision = null,
    saved = '[]',
    saving = false,
    planning = false,
    resetting = false,
    hydrating = false,
    hydrateQueued = null,
    syncedMarks = new Map(),
    sceneStream = null,
    livePicture = false;
  const SCENE_STORAGE_KEY = 'forest-scene-draft-v1';
  const STREAM_HEADER_END = new Uint8Array([13, 10, 13, 10]);
  const bare = (p) => ({ key: p.key, kind: p.kind, position: p.position.slice(0, 2) });
  const signature = () => JSON.stringify(state.marks.map(bare));
  const dirty = () => signature() !== saved || state.failed.size > 0;
  const check = () => state.sceneEditing && !saving && !active() && !state.sceneLocked;
  const markSynced = (m) =>
    !!m?.id && !state.failed.has(m.key) && syncedMarks.get(m.key) === JSON.stringify(bare(m));

  function saveSceneDraft() {
    try {
      localStorage.setItem(
        SCENE_STORAGE_KEY,
        JSON.stringify({
          marks: state.marks.map(bare),
        }),
      );
    } catch {}
  }

  function loadSceneDraft() {
    try {
      const raw = JSON.parse(localStorage.getItem(SCENE_STORAGE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return;
      // Ignore legacy geometry. Only live missions restore an area on startup.
      if (Array.isArray(raw.marks)) {
        state.marks = raw.marks
          .filter(
            (m) =>
              m &&
              typeof m.key === 'string' &&
              Object.hasOwn(kinds, m.kind) &&
              Array.isArray(m.position) &&
              m.position.length >= 2 &&
              geo.inside(m.position),
          )
          .map((m) => ({ key: m.key, kind: m.kind, position: m.position.slice(0, 2) }));
      }
    } catch {}
  }

  function marksMatchServer(localMarks, serverMarks) {
    if (localMarks.length !== serverMarks.length) return false;
    const used = new Set();
    for (const lm of localMarks) {
      const idx = serverMarks.findIndex(
        (sm, i) => !used.has(i) && sm.kind === lm.kind && geo.dist(sm.position, lm.position) < 0.5,
      );
      if (idx < 0) return false;
      used.add(idx);
    }
    return true;
  }

  async function hydrateSceneFromServer({ force = false } = {}) {
    if (saving || resetting) return;
    if (!force && active()) return;
    if (hydrating) {
      hydrateQueued = { force: Boolean(hydrateQueued?.force || force) };
      return;
    }
    hydrating = true;
    try {
      const data = await api('/api/fires');
      if (!data.connected || saving || resetting || (!force && active())) return;
      const serverMarks = (data.items || []).map((item) => ({
        key: item.key || item.id,
        id: item.id,
        kind: item.kind,
        position: item.position.slice(0, 2),
      }));
      if (force && data.revision && data.revision === revision && marksMatchServer(state.marks, serverMarks)) {
        return;
      }
      revision = data.revision || null;
      saved = JSON.stringify(serverMarks.map(bare));
      syncedMarks = new Map(serverMarks.map((item) => [item.key, JSON.stringify(bare(item))]));

      const hadMarks = state.marks.length > 0;
      const shouldAdoptServer =
        force ||
        state.sceneLocked ||
        (serverMarks.length > 0 && (state.marks.length === 0 || marksMatchServer(state.marks, serverMarks)));

      if (shouldAdoptServer) {
        state.marks = serverMarks;
        saved = signature();
        const liveKeys = new Set(serverMarks.map((item) => item.key));
        state.selected = new Set([...state.selected].filter((k) => liveKeys.has(k)));
        if (!active()) {
          if (hadMarks && serverMarks.length === 0) state.sceneLocked = false;
          else state.sceneLocked = Boolean(state.sceneLocked && hasArea());
        }
      } else if (serverMarks.length === 0 && state.marks.length > 0) {
        state.sceneLocked = false;
      }
      state.failed.clear();
      saveSceneDraft();
      renderMarks();
      ui.redraw();
    } catch {
    } finally {
      hydrating = false;
      if (hydrateQueued) {
        const nextOpts = hydrateQueued;
        hydrateQueued = null;
        void hydrateSceneFromServer(nextOpts);
      }
    }
  }
  function stopSceneStream() {
    if (!sceneStream) return;
    clearTimeout(sceneStream.retryTimer);
    sceneStream.controller.abort();
    sceneStream = null;
  }
  function concatBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }
  function findPattern(buffer, pattern) {
    outer: for (let i = 0; i + pattern.length <= buffer.length; i++) {
      for (let j = 0; j < pattern.length; j++) if (buffer[i + j] !== pattern[j]) continue outer;
      return i;
    }
    return -1;
  }
  function paintCanvasBitmap(canvas, bitmap) {
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
  }
  const sceneTools = ['fire', 'smoke'];
  const areaTools = ['rect', 'circle', 'polygon'];
  const hasArea = () => !!state.area;
  const areaLabel = () => (state.area ? geo.label(state.area) : '未划定区域');

  // 拆出去的模块共用的上下文（12-19）：常量直接给，会变的状态用 getter 实时读。
  const ctx = {
    $,
    all,
    api,
    state,
    ui,
    geo,
    kinds,
    status,
    compact,
    message,
    report,
    setText,
    active,
    dirty,
    hasArea,
    sceneTools,
    photo,
    progress,
    renderShellSummary,
    tool,
    setMode,
    renderMarks,
    stopSceneStream,
    commandIdleMessage,
    enable,
    get mission() {
      return mission;
    },
    get online() {
      return online;
    },
    get planning() {
      return planning;
    },
    get resetting() {
      return resetting;
    },
    get saving() {
      return saving;
    },
    get preview() {
      return preview;
    },
  };
  const missionReport = window.forestMissionReport(ctx);
  const playback = window.forestHistory(ctx);
  const shell = window.forestShell(ctx);

  function commandIdleMessage() {
    if (active()) return '任务执行中 · 关键事件将自动触发异构机队动态再分配';
    if (!hasArea()) return '请先前往底部「场景编辑」划定任务区域。';
    if (!online) return '仿真未连接，请先启动 UE4 仿真环境。';
    if (!state.sceneLocked || dirty()) return '请先在底部「场景编辑」应用场景并锁定范围。';
    return '已锁定任务范围，点击「启动高空侦察与协同灭火」即可开始任务。';
  }

  function renderCommandContext() {
    const badge = $('cmd-area-text');
    const gotoBtn = $('cmd-goto-scene');
    if (state.mode !== 'history') {
      $('aoi').dataset.ready = !hasArea()
        ? 'false'
        : !online || !state.sceneLocked || dirty()
          ? 'draft'
          : 'true';
    }
    if (!badge || !gotoBtn) return;
    if (!hasArea()) {
      badge.textContent = '未划定区域';
      badge.dataset.ready = 'false';
      gotoBtn.textContent = '去划区';
    } else if (!online) {
      badge.textContent = geo.label(state.area) + ' · 仿真未连接';
      badge.dataset.ready = 'false';
      gotoBtn.textContent = '查看场景';
    } else if (!state.sceneLocked || dirty()) {
      badge.textContent = geo.label(state.area) + ' · 待锁定';
      badge.dataset.ready = 'draft';
      gotoBtn.textContent = '去锁定';
    } else {
      badge.textContent = geo.label(state.area) + ' · 已锁定';
      badge.dataset.ready = 'true';
      gotoBtn.textContent = '查看场景';
    }
    gotoBtn.disabled = saving || active();
    renderShellSummary();
  }

  // 顶栏任务状态、任务卡摘要、灭火弹余量、火情页 → forest-shell.js
  function renderShellSummary() {
    shell.renderShellSummary();
  }

  const dock = window.forestDock(ctx);

  function enable() {
    state.missionActive = active();
    const missionLocked = saving || active() || resetting;
    const editLocked = missionLocked || state.sceneLocked;
    const applyBtn = $('apply');
    applyBtn.disabled = !online || paused || editLocked || (!dirty() && !revision && !hasArea());
    applyBtn.textContent = state.sceneLocked ? '已锁定' : '应用场景';
    applyBtn.title = state.sceneLocked ? '场景已应用并锁定，无法修改' : '';
    const unlockBtn = $('unlock-scene');
    unlockBtn.hidden = !state.sceneLocked;
    unlockBtn.disabled = missionLocked || !state.sceneLocked;
    const regionReadyForPlan = hasArea() && online && !paused && state.sceneLocked && !dirty();
    $('start-auto').disabled = planning || active() || saving || resetting || !regionReadyForPlan;
    $('pause').disabled = resetting || !active();
    $('stop').disabled = resetting || !active() || mission?.status === 'stopping';
    const resetBtn = $('reset-all');
    if (resetBtn) {
      resetBtn.disabled = resetting || saving;
      resetBtn.textContent = resetting ? '正在复位…' : active() || planning ? '结束并复位' : '全局复位';
    }
    renderCommandContext();
    $('clear-area').disabled = !hasArea() || editLocked;
    $('clear').disabled = !state.marks.length || editLocked;
    $('scene-tab').disabled = saving || resetting;
    for (const b of all('[data-workspace-tab="scene-tab"]')) b.disabled = saving || resetting;
    $('mode-history').disabled = missionLocked;
    $('scene-dock-panel').dataset.areaReady = String(hasArea());
    $('scene-dock-panel').dataset.sceneLocked = String(state.sceneLocked);
    $('radius').disabled = editLocked;
    $('inspector-delete').disabled = editLocked;
    for (const b of all('#scene-dock-panel [data-tool]')) {
      const name = b.dataset.tool;
      if (sceneTools.includes(name)) {
        b.disabled = editLocked || !online || !hasArea();
        b.title = state.sceneLocked
          ? '场景已应用并锁定，无法修改'
          : !hasArea()
            ? '请先划定区域'
            : !online
              ? '请先连接仿真'
              : '';
      } else if (areaTools.includes(name)) {
        b.disabled = editLocked;
        b.title = state.sceneLocked
          ? '场景已应用并锁定，无法修改区域'
          : missionLocked
            ? '任务执行或同步期间无法修改区域'
            : '';
      } else {
        b.disabled = editLocked;
        b.title = state.sceneLocked ? '场景已应用并锁定，无法修改' : '';
      }
    }
    if (editLocked && state.tool !== 'pan') tool('pan');
    else if ((!online || !hasArea()) && sceneTools.includes(state.tool)) tool('pan');
  }

  window.addEventListener('forest:fleet', ({ detail: d }) => {
    const sessionChanged = Boolean(session && d.session_id && d.session_id !== session);
    if (sessionChanged) {
      revision = null;
      state.sceneLocked = false;
      syncedMarks.clear();
      stopSceneStream();
    }
    const onlineChanged = online !== d.connected;
    online = d.connected;
    paused = d.paused;
    session = d.session_id;
    if (onlineChanged) {
      if (state.sceneLocked && state.tool !== 'pan') tool('pan');
      else if ((!online || !hasArea()) && sceneTools.includes(state.tool)) tool('pan');
      renderMarks();
    } else {
      enable();
    }
    if ((onlineChanged || sessionChanged) && online) {
      void hydrateSceneFromServer({ force: active() });
    }
  });

  function invalidate() {
    generation++;
    preview = null;
    if (state.mode === 'command' && !active()) {
      state.view = null;
      missionReport.resetKeys();
      $('progress').hidden = true;
      ui.redraw();
    }
    enable();
  }

  function tool(name) {
    ui.clear();
    state.tool = name;
    const isDrawingArea = areaTools.includes(name);
    const tips = {
      pan: '拖动平移 · 滚轮缩放' + (state.mode === 'command' ? ' · 点击无人机或火点/烟雾查看实时画面' : ''),
      polygon: '依次点选顶点 · 右键撤回 · 点击首点闭合',
      circle: '拖出半径或单击指定圆心',
      rect: '拖出矩形任务范围',
    };
    $('hint').textContent = tips[name] || '点击区域内添加' + kinds[name] + ' · 拖动平移 · 右键编辑标记';
    $('map').style.cursor = name === 'pan' ? 'grab' : 'crosshair';
    for (const b of all('[data-tool]')) {
      const btnTool = b.dataset.tool;
      if (areaTools.includes(btnTool)) {
        const activeBtn = isDrawingArea ? btnTool === name : btnTool === state.areaShape;
        b.setAttribute('aria-pressed', String(activeBtn));
        b.dataset.drawing = String(isDrawingArea && btnTool === name);
      } else {
        b.setAttribute('aria-pressed', String(btnTool === name));
      }
    }
    const showRadius = name === 'circle' || (!isDrawingArea && state.area?.type === 'circle');
    $('radius-label').hidden = !showRadius;
    $('radius-title').textContent = '圆形半径';
    $('finish').hidden = name !== 'polygon';
    $('cancel').hidden = !isDrawingArea;
    const regionHints = {
      rect: '在地图上按住拖动绘制矩形',
      circle: '在地图上单击或拖动绘制圆形',
      polygon: '点击添加顶点，右键撤回，双击或点首点闭合',
    };
    const hintText = active()
      ? '任务执行期间场景已锁定，仅可查看实时仿真视角'
      : state.sceneLocked
        ? '场景已应用并锁定，不可更改区域'
        : (regionHints[name] ?? (hasArea() ? '' : '选择形状后在地图上绘制任务区域'));
    $('region-hint').textContent = hintText;
    $('region-hint').hidden = !hintText;
  }

  function setArea(raw) {
    if (state.sceneLocked) {
      message('场景已应用并锁定，无法修改区域', true);
      return false;
    }
    try {
      state.area = geo.normalize(raw);
      state.areaShape =
        state.area.type === 'polygon' ? (state.tool === 'rect' ? 'rect' : 'polygon') : state.area.type;
      if (state.area.radius) $('radius').value = state.area.radius;
      $('aoi').textContent = areaLabel();
      $('scene-area-summary').textContent = hasArea() ? geo.label(state.area) : '未划定';
      saveSceneDraft();
      invalidate();
      tool(state.sceneEditing && online ? (sceneTools.includes(state.tool) ? state.tool : 'fire') : 'pan');
      renderMarks();
      ui.redraw();
      message(
        state.sceneEditing && online
          ? '已划定区域 · ' + geo.label(state.area) + '，现在可在区域内添加明火或烟雾'
          : '当前范围 · ' + geo.label(state.area) + '，范围外的场景标记保持不变',
      );
      return true;
    } catch (e) {
      report(e);
      return false;
    }
  }

  for (const b of all('[data-tool]')) {
    b.onclick = () => {
      if (state.sceneLocked) return message('场景已应用并锁定，无法再做变更', true);
      const name = b.dataset.tool;
      if (sceneTools.includes(name)) {
        if (!hasArea()) return message('请先划定区域，再添加明火或烟雾', true);
        if (!online) return message('仿真未连接，请先启动仿真后再添加标记', true);
      }
      const toggleBack = state.tool === name && ['fire', 'smoke', 'polygon', 'rect', 'circle'].includes(name);
      tool(toggleBack ? 'pan' : name);
    };
  }
  $('radius').onchange = () => {
    if (state.sceneLocked) return;
    if (state.area?.radius) setArea({ ...state.area, radius: $('radius').valueAsNumber });
  };
  $('cancel').onclick = () => tool('pan');

  async function startSceneStream(m, { force = false } = {}) {
    if (!state.sceneEditing || document.hidden || !online || !markSynced(m)) return;
    if (
      !force &&
      sceneStream &&
      sceneStream.key === m.key &&
      sceneStream.id === m.id &&
      sceneStream.session === session &&
      ['connecting', 'live'].includes(sceneStream.status)
    ) {
      return;
    }
    stopSceneStream();
    const controller = new AbortController();
    const stream = {
      key: m.key,
      id: m.id,
      session,
      controller,
      status: 'connecting',
      error: '',
      retryTimer: null,
      hasFrame: false,
    };
    sceneStream = stream;
    renderInspector();

    let pending = null,
      drawing = false;
    const draw = async () => {
      if (drawing || !pending || sceneStream !== stream || controller.signal.aborted) return;
      drawing = true;
      const bytes = pending;
      pending = null;
      try {
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        try {
          if (sceneStream !== stream || controller.signal.aborted) return;
          paintCanvasBitmap($('inspector-preview-canvas'), bitmap);
          if ($('picture').open && livePicture) paintCanvasBitmap($('photo-live'), bitmap);
          if (stream.status !== 'live' || !stream.hasFrame) {
            stream.status = 'live';
            stream.hasFrame = true;
            renderInspector();
          }
        } finally {
          bitmap.close();
        }
      } catch {
      } finally {
        drawing = false;
        if (pending && sceneStream === stream && !controller.signal.aborted) void draw();
      }
    };

    const scheduleReconnect = () => {
      if (sceneStream !== stream || controller.signal.aborted) return;
      if (!state.sceneEditing || document.hidden || !online || !markSynced(m)) return;
      stream.retryTimer = setTimeout(() => {
        if (sceneStream === stream) void startSceneStream(m, { force: true });
      }, 1200);
    };

    try {
      const res = await fetch(
        `/api/airsim/scene-stream?point=${encodeURIComponent(m.id)}&t=${Date.now()}`,
        { cache: 'no-store', signal: controller.signal },
      );
      if (sceneStream !== stream || controller.signal.aborted) return;
      if (!res.ok || !res.body) {
        let errMsg = '实时仿真画面暂不可用';
        try {
          const body = await res.json();
          if (body?.error) errMsg = body.error;
        } catch {}
        stream.status = 'error';
        stream.error = errMsg;
        renderInspector();
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = new Uint8Array(0);
      for (;;) {
        const { value, done } = await reader.read();
        if (done || sceneStream !== stream || controller.signal.aborted) break;
        buffer = concatBytes(buffer, value);
        for (;;) {
          const end = findPattern(buffer, STREAM_HEADER_END);
          if (end < 0) break;
          const head = decoder.decode(buffer.subarray(0, end));
          const length = Number(/Content-Length:\s*(\d+)/i.exec(head)?.[1]);
          const start = end + STREAM_HEADER_END.length;
          if (!Number.isFinite(length)) {
            buffer = buffer.subarray(start);
            continue;
          }
          if (buffer.length < start + length) break;
          pending = buffer.slice(start, start + length);
          buffer = buffer.subarray(start + length);
          void draw();
        }
      }
      if (sceneStream === stream && !controller.signal.aborted) {
        stream.status = 'error';
        stream.error = '实时画面连接中断，正在重连…';
        renderInspector();
        scheduleReconnect();
      }
    } catch (e) {
      if (e?.name === 'AbortError' || sceneStream !== stream || controller.signal.aborted) return;
      stream.status = 'error';
      stream.error = e.message || '实时仿真画面暂不可用';
      renderInspector();
      scheduleReconnect();
    }
  }

  function renderInspector() {
    const detail = $('scene-detail');
    const empty = $('scene-inspector-empty');
    if (state.selected.size !== 1) {
      stopSceneStream();
      detail.hidden = true;
      empty.hidden = false;
      empty.textContent = '选择一处标记查看坐标详情与实时仿真俯瞰视角。';
      return;
    }
    const key = [...state.selected][0];
    const index = state.marks.findIndex((m) => m.key === key);
    if (index < 0) {
      stopSceneStream();
      detail.hidden = true;
      empty.hidden = false;
      return;
    }
    const m = state.marks[index];
    const failed = state.failed.has(m.key);
    const synced = markSynced(m);
    detail.hidden = false;
    empty.hidden = true;
    $('scene-detail-title').textContent = `${index + 1} · ${kinds[m.kind]}`;
    const badge = $('scene-detail-status');
    badge.textContent = failed
      ? '同步失败'
      : synced
        ? active()
          ? '任务执行中 · 只读'
          : state.sceneLocked
            ? '已同步 · 已锁定'
            : '已同步 UE4'
        : '未同步草稿';
    badge.dataset.error = String(failed);
    $('scene-detail-coords').textContent = m.position.slice(0, 2).map((n) => n.toFixed(1)).join(' / ');
    $('scene-detail-area').textContent = !hasArea()
      ? '尚未划定区域'
      : geo.contains(state.area, m.position)
        ? '在任务范围内'
        : '在任务范围外';
    $('inspector-locate').onclick = () => ui.focus(m.position);
    $('inspector-delete').onclick = () => erase(m.key);

    const previewCanvas = $('inspector-preview-canvas');
    const previewEmpty = $('inspector-preview-empty');
    const previewMsg = $('inspector-preview-msg');
    const previewAction = $('inspector-preview-action');
    const previewTag = $('inspector-preview-tag');
    const cameraBtn = $('inspector-camera');

    const openZoom = () => openLiveScenePhoto(`${index + 1} · ${kinds[m.kind]} · 实时俯瞰`);
    cameraBtn.onclick = openZoom;
    previewCanvas.onclick = openZoom;

    if (!state.sceneEditing) {
      stopSceneStream();
      return;
    }

    if (!online) {
      stopSceneStream();
      previewCanvas.hidden = true;
      previewEmpty.hidden = false;
      previewTag.dataset.live = 'false';
      previewMsg.textContent = '仿真未连接，连接仿真后可查看实时仿真视角';
      previewAction.hidden = true;
      cameraBtn.hidden = true;
      return;
    }

    if (!synced) {
      stopSceneStream();
      previewCanvas.hidden = true;
      previewEmpty.hidden = false;
      previewTag.dataset.live = 'false';
      previewMsg.textContent = '应用场景同步至 UE4 后即可查看实时仿真视角';
      previewAction.hidden = false;
      previewAction.textContent = saving ? '正在同步…' : '应用场景并预览';
      previewAction.disabled = saving || paused || active();
      previewAction.onclick = () => sync();
      cameraBtn.hidden = true;
      return;
    }

    if (document.hidden) {
      stopSceneStream();
      previewCanvas.hidden = true;
      previewEmpty.hidden = false;
      previewTag.dataset.live = 'false';
      previewMsg.textContent = '等待恢复实时画面…';
      previewAction.hidden = true;
      cameraBtn.hidden = true;
      return;
    }

    const matchesCurrent =
      sceneStream && sceneStream.key === m.key && sceneStream.id === m.id && sceneStream.session === session;
    if (!matchesCurrent) {
      void startSceneStream(m);
      return;
    }

    if (sceneStream.status === 'live' && sceneStream.hasFrame) {
      previewCanvas.hidden = false;
      previewEmpty.hidden = true;
      previewTag.dataset.live = 'true';
      cameraBtn.hidden = false;
      cameraBtn.disabled = false;
    } else if (sceneStream.status === 'error') {
      previewCanvas.hidden = true;
      previewEmpty.hidden = false;
      previewTag.dataset.live = 'false';
      previewMsg.textContent = sceneStream.error || '实时仿真画面暂不可用';
      previewAction.hidden = false;
      previewAction.textContent = '重试';
      previewAction.disabled = false;
      previewAction.onclick = () => startSceneStream(m, { force: true });
      cameraBtn.hidden = true;
    } else {
      previewCanvas.hidden = true;
      previewEmpty.hidden = false;
      previewTag.dataset.live = 'false';
      previewMsg.textContent = '正在连接实时仿真视角…';
      previewAction.hidden = true;
      cameraBtn.hidden = true;
    }
  }

  function renderMarks() {
    const marks = state.marks;
    const isDirty = dirty();
    $('scene-tab-count').textContent = String(marks.length);
    $('scene-tab-count').hidden = !marks.length;
    $('scene-tab-dirty').hidden = !isDirty;

    const dirtyBadge = $('dirty');
    dirtyBadge.textContent = saving
      ? '正在同步'
      : active()
        ? '任务锁定'
        : state.sceneLocked
          ? '已锁定'
          : isDirty
            ? '草稿未应用'
            : revision
              ? '已同步'
              : '本地草稿';
    dirtyBadge.dataset.state = saving
      ? 'saving'
      : active() || state.sceneLocked
        ? 'locked'
        : isDirty
          ? 'dirty'
          : revision
            ? 'synced'
            : 'draft';

    $('scene-area-summary').textContent = hasArea() ? geo.label(state.area) : '未划定';
    $('mark-count').textContent = '场景标记 · ' + marks.length;
    $('in-area').hidden = !marks.length || !hasArea();
    $('in-area').textContent = hasArea()
      ? '范围内 ' + marks.filter((m) => geo.contains(state.area, m.position)).length + ' 处'
      : '';
    $('marks-empty').hidden = marks.length > 0;
    $('marks-empty').textContent = active()
      ? '任务执行中（场景标记只读）。'
      : state.sceneLocked
        ? '场景已应用并锁定（无火情标记）。'
        : !hasArea()
          ? '请先划定任务区域，再添加明火或烟雾。'
          : online
            ? '暂无标记，点击已划定区域内地图添加。'
            : '仿真未连接，连接仿真后可添加火点或烟雾。';
    $('marks').replaceChildren(
      ...marks.map((m, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'abnormal-target-row';
        b.setAttribute('aria-pressed', String(state.selected.has(m.key)));
        b.dataset.failed = String(state.failed.has(m.key));
        const dot = document.createElement('i');
        dot.className = 'dot' + (m.kind === 'smoke' ? ' smoke' : '');
        const label = document.createElement('strong');
        label.textContent = `${i + 1} · ${kinds[m.kind]}${state.failed.has(m.key) ? ' (同步失败)' : ''}`;
        const coords = document.createElement('small');
        coords.textContent = m.position.slice(0, 2).map(Math.round).join(', ');
        b.append(dot, label, coords);
        b.onclick = () => {
          state.selected = new Set([m.key]);
          ui.focus(m.position);
          renderMarks();
        };
        return b;
      }),
    );
    renderInspector();
    enable();
    ui.redraw();
  }

  function change(marks) {
    if (!check()) return;
    if (Object.keys(kinds).some((k) => marks.filter((p) => p.kind === k).length > 60))
      return message('每种标记最多 60 个', true);
    undo.push(state.marks);
    if (undo.length > 80) undo.shift();
    redo.length = 0;
    state.marks = marks;
    state.selected = new Set([...state.selected].filter((k) => marks.some((m) => m.key === k)));
    state.failed.clear();
    saveSceneDraft();
    invalidate();
    renderMarks();
    message('已更新本地草稿。点击「应用场景」同步到 UE4。');
  }

  function add(kind, position) {
    if (state.sceneLocked) return message('场景已应用并锁定，无法添加标记', true);
    if (!hasArea()) return message('请先划定区域，再添加明火或烟雾', true);
    if (!online) return message('仿真未连接，请先启动仿真后再添加标记', true);
    if (!geo.contains(state.area, position)) return message('请在已划定区域内添加明火或烟雾', true);
    const key = crypto.randomUUID();
    state.selected = new Set([key]);
    change([...state.marks, { key, kind, position }]);
  }
  function move(key, point) {
    if (point) {
      if (state.sceneLocked) {
        ui.redraw();
        return message('场景已应用并锁定，无法移动标记', true);
      }
      if (!hasArea() || !geo.contains(state.area, point)) {
        ui.redraw();
        return message('请将标记保持在已划定区域内', true);
      }
      change(state.marks.map((m) => (m.key === key ? { ...m, position: point } : m)));
    }
    state.selected = new Set([key]);
    renderMarks();
  }
  function findMarkForIncident(inc) {
    if (!inc || !Array.isArray(inc.position)) return null;
    const isSmoke = inc.kind === 'smoke';
    const matching = state.marks
      .filter((m) => (isSmoke ? m.kind === 'smoke' : m.kind !== 'smoke') && geo.dist(m.position, inc.position) < 45)
      .sort((a, b) => geo.dist(a.position, inc.position) - geo.dist(b.position, inc.position));
    if (matching.length) return matching[0];
    return (
      state.marks
        .filter((m) => geo.dist(m.position, inc.position) < 45)
        .sort((a, b) => geo.dist(a.position, inc.position) - geo.dist(b.position, inc.position))[0] || null
    );
  }
  function inspect(target) {
    if (!target || saving || resetting) return;
    const mark =
      target.type === 'mark'
        ? state.marks.find((m) => m.key === target.mark?.key) || null
        : findMarkForIncident(target.incident);
    if (!mark) {
      if (Array.isArray(target.incident?.position)) ui.focus(target.incident.position);
      message('该火情事件在当前 UE4 场景中无对应实体，无法打开实时仿真视角', true);
      return;
    }
    const wasScene = state.sceneEditing && !dock.content.hidden && dock.active?.id === 'scene-tab';
    if (!wasScene) {
      dock.show($('scene-tab'));
      if (state.tool !== 'pan') tool('pan');
    }
    state.selected = new Set([mark.key]);
    renderMarks();
    const detail = $('scene-detail');
    if (detail && !detail.hidden) detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const row = $('marks')?.querySelector('[aria-pressed="true"]');
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
  function erase(key) {
    if (state.sceneLocked) return message('场景已应用并锁定，无法删除标记', true);
    change(state.marks.filter((p) => p.key !== key));
  }
  function edit(m) {
    if (!check()) return;
    state.selected = new Set([m.key]);
    renderMarks();
    $('kind').value = m.kind === 'smoke' ? 'smoke' : 'fire';
    $('edit-mark').showModal();
    $('update-kind').onclick = () => {
      change(state.marks.map((p) => (p.key === m.key ? { ...p, kind: $('kind').value } : p)));
      $('edit-mark').close();
    };
    $('delete-kind').onclick = () => {
      erase(m.key);
      $('edit-mark').close();
    };
    $('camera').disabled = !m.id || !online || dirty();
    $('camera').onclick = () => {
      $('edit-mark').close();
      if (sceneStream?.id === m.id) openLiveScenePhoto(`${kinds[m.kind]} · 实时俯瞰`);
      else photo('/api/airsim/scene-image?point=' + encodeURIComponent(m.id));
    };
  }

  $('clear-area').onclick = () => {
    if (!check() || resetting || !hasArea()) return;
    state.area = null;
    state.areaShape = null;
    $('aoi').textContent = areaLabel();
    tool('pan');
    invalidate();
    renderMarks();
    ui.redraw();
    message('已清除任务区域，场景标记已保留');
  };
  $('clear').onclick = () => change([]);

  function restore(from, to) {
    if (!from.length || !check()) return;
    to.push(state.marks);
    state.marks = from.pop();
    state.selected.clear();
    state.failed.clear();
    saveSceneDraft();
    invalidate();
    renderMarks();
  }

  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input,textarea,select') || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') tool('pan');
    if (e.key === 'Delete' && check() && state.selected.size)
      change(state.marks.filter((p) => !state.selected.has(p.key)));
    if ((e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase()) && check()) {
      e.preventDefault();
      if (e.shiftKey || e.key === 'y') restore(redo, undo);
      else restore(undo, redo);
    }
  });

  async function sync() {
    if (!check() || !online) return;
    if ($('edit-mark').open) $('edit-mark').close();
    saving = true;
    renderMarks();
    try {
      if (!revision) {
        const data = await api('/api/fires');
        if (!data.connected) throw Error('仿真未连接');
        revision = data.revision;
      }
      message('正在同步场景，请等待 UE4 返回…');
      const result = await api('/api/fires/apply', { revision, items: state.marks.map(bare) });
      revision = result.revision;
      syncedMarks = new Map(result.items.map((item) => [item.key, JSON.stringify(bare(item))]));
      stopSceneStream();
      state.failed = new Set(result.failures.map((f) => f.key));
      if (state.failed.size) {
        state.sceneLocked = false;
        message(result.failures.length + ' 处同步失败，重新应用可重试。' + result.failures[0].error, true);
      } else {
        state.marks = result.items;
        saved = signature();
        state.sceneLocked = true;
        if (state.selected.size === 0 && state.marks.length > 0) {
          state.selected = new Set([state.marks[0].key]);
        }
        tool('pan');
        message('场景已应用并锁定，无法再修改；可查看实时俯瞰或在左侧规划并执行任务。');
      }
      saveSceneDraft();
      invalidate();
    } catch (e) {
      revision = null;
      state.sceneLocked = false;
      syncedMarks.clear();
      stopSceneStream();
      report(e);
    } finally {
      saving = false;
      renderMarks();
    }
  }
  $('apply').onclick = () => sync();
  $('unlock-scene').onclick = () => {
    if (saving || active() || !state.sceneLocked) return;
    state.sceneLocked = false;
    saveSceneDraft();
    tool('pan');
    renderMarks();
    message('场景已解锁，可继续调整区域或火情标记，完成后请重新点击「应用场景」。');
  };
  api('/api/llm/status')
    .then((d) => ($('model').textContent = d.model || '模型未配置'))
    .catch(report);

  function setMode(mode) {
    if (saving || (active() && mode !== 'command')) return;
    stopPlay();
    state.mode = mode;
    state.selected.clear();
    $('mission-title').textContent = mode === 'history' ? '实验回放' : '任务指挥';
    const histBtn = $('mode-history');
    histBtn.setAttribute('aria-pressed', String(mode === 'history'));
    histBtn.querySelector('span').textContent = mode === 'history' ? '返回指挥' : '实验回放';
    $('command').hidden = mode !== 'command';
    $('history').hidden = mode !== 'history';
    $('mission-foot').hidden = mode !== 'command';
    missionReport.resetKeys();
    $('progress').hidden = true;
    $('hint').hidden = mode === 'history';
    $('llm-panel').querySelector('.mission-body').scrollTop = 0;

    if (mode === 'history') {
      if (state.sceneEditing) dock.setOpen(!dock.content.hidden, $('fleet-tab'));
      tool('pan');
      state.view = null;
      loadRecord();
    } else {
      $('aoi').textContent = areaLabel();
      state.view = preview || (active() ? mission : null);
      if (active()) progress(mission);
      tool(state.sceneEditing && !state.sceneLocked && hasArea() && online ? 'fire' : 'pan');
      message(commandIdleMessage());
    }
    $('legend').dataset.legendMode = state.sceneEditing && !active() ? 'scene' : 'mission';
    enable();
    ui.redraw();
  }

  $('mode-history').onclick = () => setMode(state.mode === 'history' ? 'command' : 'history');

  $('cmd-goto-scene').onclick = () => {
    if (saving || active()) return;
    dock.show($('scene-tab'));
  };

  window.addEventListener('flight:change', invalidate);


  $('start-auto').onclick = async () => {
    if (planning || active() || resetting || saving) return;
    if (!hasArea()) return message('请先前往「场景编辑」划定任务区域', true);
    if (!online || paused) return message('请连接并运行 AirSim 仿真后再启动任务', true);
    if (!state.sceneLocked || dirty()) {
      return message('请先在「场景编辑」点击「应用场景」锁定当前场景', true);
    }
    if (state.sceneEditing) dock.setOpen(!dock.content.hidden, $('fleet-tab'));
    planning = true;
    enable();
    message('正在启动高空侦察无人机，随后自动分区、分工并执行灭火与复查…');
    try {
      const settings = window.getMissionFlightSettings();
      const started = await api('/api/mission/start', {
        area: state.area,
        speed: settings.speed,
        profiles: settings.by_drone,
      });
      accept(started);
    } catch (e) {
      report(e);
    } finally {
      planning = false;
      enable();
    }
  };
  async function send(body, endpoint = 'command') {
    try {
      const data = await api('/api/mission/' + endpoint, {
        ...body,
        id: mission.id,
        area: state.area || mission?.area || { type: 'all' },
      });
      accept(data);
    } catch (e) {
      report(e);
    }
  }
  $('pause').onclick = () => send({ action: mission.status === 'paused' ? 'resume' : 'pause' });
  $('stop').onclick = () => send({}, 'stop');
  $('reset-all').onclick = async () => {
    if (resetting || saving) return;
    generation++;
    resetting = true;
    planning = false;
    preview = null;
    for (const d of all('dialog[open]')) if (d.id === 'edit-mark' || d.id === 'picture') d.close();
    stopSceneStream();
    if (state.mode !== 'command') setMode('command');
    enable();
    message('正在终止后台任务并复位全部无人机，请稍候…');
    try {
      const res = await api('/api/mission/reset', {});
      mission = null;
      state.view = null;
      $('allocator-card').hidden = false;
      $('start-auto').hidden = false;
      $('live').hidden = true;
      missionReport.resetKeys();
      $('progress').hidden = true;
      state.sceneLocked = false;
      revision = null;
      syncedMarks.clear();
      state.failed.clear();
      state.selected.clear();
      undo.length = redo.length = 0;
      if (online) {
        try {
          const firesData = await api('/api/fires');
          revision = firesData.revision || null;
          state.marks = (firesData.items || []).map((item) => ({
            key: item.key || item.id,
            id: item.id,
            kind: item.kind,
            position: item.position.slice(0, 2),
          }));
          saved = signature();
          syncedMarks = new Map(state.marks.map((item) => [item.key, JSON.stringify(bare(item))]));
        } catch {
          state.marks = [];
          saved = '[]';
        }
      } else {
        state.marks = [];
        saved = '[]';
      }
      window.dispatchEvent(new CustomEvent('forest:mission', { detail: null }));
      window.dispatchEvent(new Event('mission:reset'));
      saveSceneDraft();
      renderMarks();
      ui.redraw();
      message(
        res.airsim_reset
          ? '后台任务已终止，无人机已复位，可以重新分配任务。'
          : '任务状态已复位（当前仿真未连接）。',
      );
    } catch (e) {
      report(e);
    } finally {
      resetting = false;
      enable();
    }
  };

  function photo(url, title = '观测实景') {
    livePicture = false;
    $('picture-title').textContent = title;
    const img = $('photo');
    const err = $('photo-error');
    err.hidden = true;
    img.hidden = false;
    $('photo-live').hidden = true;
    img.onload = () => {
      err.hidden = true;
      img.hidden = false;
    };
    img.onerror = () => {
      if (livePicture) return;
      img.hidden = true;
      err.hidden = false;
    };
    img.src = url;
    $('picture').showModal();
  }
  function openLiveScenePhoto(title = '实时仿真俯瞰') {
    livePicture = true;
    $('picture-title').textContent = title;
    const img = $('photo');
    img.onload = null;
    img.onerror = null;
    img.hidden = true;
    img.removeAttribute('src');
    $('photo-error').hidden = true;
    const liveCanvas = $('photo-live');
    const previewCanvas = $('inspector-preview-canvas');
    if (previewCanvas.width > 0 && previewCanvas.height > 0) {
      paintCanvasBitmap(liveCanvas, previewCanvas);
    }
    liveCanvas.hidden = false;
    $('picture').showModal();
  }
  $('picture').addEventListener('close', () => {
    livePicture = false;
    const img = $('photo');
    img.onload = null;
    img.onerror = null;
    $('photo-error').hidden = true;
    $('photo-live').hidden = true;
  });

  // 任务执行面板（研判、决策、分工、火情、时间线）→ forest-mission-report.js
  function progress(m) {
    missionReport.progress(m);
  }
  function renderEvents(m, options) {
    missionReport.renderEvents(m, options);
  }

  function accept(next) {
    if (
      !next ||
      (mission && ((next.id === mission.id && next.version <= mission.version) || next.time < mission.time))
    )
      return;
    const before = active();
    mission = next;
    state.missionActive = active();
    window.dispatchEvent(new CustomEvent('forest:mission', { detail: active() ? mission : null }));
    if (active() && !before) {
      for (const d of all('dialog[open]')) if (d.id === 'edit-mark' || d.id === 'picture') d.close();
      preview = null;
      state.area = mission.area;
      state.areaShape = areaTools.includes(mission.area?.type) ? mission.area.type : null;
      if (state.area?.radius) $('radius').value = state.area.radius;
      $('aoi').textContent = areaLabel();
      renderMarks();
      if (state.sceneEditing) dock.setOpen(false, $('fleet-tab'));
      else if (!dock.interacted) dock.setOpen(false);
      setMode('command');
    }
    if (active() || before) {
      $('allocator-card').hidden = active();
      $('start-auto').hidden = active();
      $('live').hidden = !active();
      $('pause').textContent = mission.status === 'paused' ? '继续' : '暂停';
      if (!active()) {
        state.sceneLocked = false;
        revision = null;
        syncedMarks.clear();
        stopSceneStream();
        saveSceneDraft();
        if (online) void hydrateSceneFromServer({ force: true });
        renderMarks();
        message(mission.error || status[mission.status] + ' · 可在右上角「实验回放」中查看记录', !!mission.error);
      } else {
        message('任务执行中 · 关键事件将自动触发异构机队动态再分配');
        if (online) void hydrateSceneFromServer({ force: true });
      }
      state.view = mission;
      progress(mission);
      enable();
      ui.redraw();
    }
  }

  let lastHistory = '',
    pollTimer = null;
  async function poll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (document.hidden) return;
    try {
      const d = await api('/api/mission/state?since=' + (mission ? mission.id + '.' + mission.version : ''));
      const key = d.history.map((m) => m.id + m.status).join('|');
      shell.setLastHistory(d.history[0] || null);
      if (key !== lastHistory) {
        lastHistory = key;
        $('records').replaceChildren(
          ...d.history.map((m) => {
            const prefix = /^\d+$/.test(m.id) ? `#${m.id} · ` : '';
            return new Option(`${prefix}${new Date(m.time).toLocaleString()} · ${m.name}`, m.id);
          }),
        );
      }
      if (d.current) accept(d.current);
    } catch (e) {
      if (active()) report(e);
    } finally {
      if (!document.hidden) pollTimer = setTimeout(poll, active() ? 850 : 2200);
    }
  }

  // 实验回放 → forest-history.js
  function stopPlay() {
    playback.stopPlay();
  }
  function loadRecord() {
    return playback.loadRecord();
  }
  function replay() {
    playback.replay();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(pollTimer);
      pollTimer = null;
      stopSceneStream();
    } else {
      void poll();
      if (state.sceneEditing) renderInspector();
    }
  });
  window.addEventListener('pagehide', () => {
    clearTimeout(pollTimer);
    stopSceneStream();
  });
  loadSceneDraft();
  renderMarks();
  setMode('command');
  void poll();
})().catch((e) => (document.getElementById('notice').textContent = '初始化失败 · ' + e.message));
