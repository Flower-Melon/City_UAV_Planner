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
    historyItem,
    playTimer,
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
    livePicture = false,
    eventFilter = 'all',
    eventOrder = 'desc',
    lastEventsKey = '',
    lastAllocsKey = '',
    lastBriefingKey = '';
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
          area: state.area,
          areaShape: state.areaShape,
          marks: state.marks.map(bare),
          sceneLocked: state.sceneLocked,
        }),
      );
    } catch {}
  }

  function loadSceneDraft() {
    try {
      const raw = JSON.parse(localStorage.getItem(SCENE_STORAGE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return;
      if (raw.area) {
        try {
          state.area = geo.normalize(raw.area);
          state.areaShape = ['rect', 'circle', 'polygon'].includes(raw.areaShape)
            ? raw.areaShape
            : state.area.type;
          if (state.area.radius) $('radius').value = state.area.radius;
          $('aoi').textContent = areaLabel();
        } catch {
          state.area = null;
          state.areaShape = null;
        }
      }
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
      state.sceneLocked = Boolean(raw.sceneLocked && state.area);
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
  }

  class WorkspaceDock {
    constructor() {
      this.content = $('workspace-dock-content');
      this.toggle = $('workspace-dock-toggle');
      this.tabs = [...document.querySelectorAll('.workspace-tabs [role="tab"]')];
      this.active = this.tabs.find((t) => t.getAttribute('aria-selected') === 'true') || this.tabs[0];
      this.interacted = false;
      this.toggle.addEventListener('click', () => {
        this.interacted = true;
        this.setOpen(this.content.hidden);
      });
      for (const [index, tab] of this.tabs.entries()) {
        tab.addEventListener('click', () => this.show(tab));
        tab.addEventListener('keydown', (event) => {
          const size = this.tabs.length;
          const next = {
            ArrowLeft: (index + size - 1) % size,
            ArrowRight: (index + 1) % size,
            Home: 0,
            End: size - 1,
          }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          this.show(this.tabs[next]);
          this.tabs[next].focus();
        });
      }
      window.addEventListener('workspace:sync-dock', () => this.syncPanels());
      this.syncHeaderTabs();
    }

    syncHeaderTabs() {
      const open = !this.content.hidden;
      for (const button of all('.stage-actions [data-workspace-tab]')) {
        button.setAttribute('aria-pressed', String(open && this.active?.id === button.dataset.workspaceTab));
      }
    }

    syncPanels() {
      const open = !this.content.hidden;
      for (const item of this.tabs) {
        const isCurrent = item === this.active;
        const panel = $(item.getAttribute('aria-controls'));
        if (panel && !$('camera-dialog').contains(panel)) panel.hidden = !open || !isCurrent;
      }
    }

    show(tab) {
      if (!tab || tab.disabled) return;
      this.interacted = true;
      this.setOpen(true, tab);
      if (compact.matches) this.content.scrollIntoView({ block: 'nearest' });
    }

    setOpen(open, tab = this.active) {
      if (open && tab?.id === 'scene-tab' && (saving || resetting)) return;
      const changed = this.content.hidden !== !open || tab !== this.active;
      this.active = tab;
      this.content.hidden = !open;
      this.toggle.setAttribute('aria-expanded', String(open));
      this.toggle.querySelector('span').textContent = open ? '收起工具面板' : '展开工具面板';
      for (const item of this.tabs) {
        const isCurrent = item === tab;
        item.setAttribute('aria-selected', String(isCurrent));
        item.tabIndex = isCurrent ? 0 : -1;
      }
      this.syncPanels();
      this.syncHeaderTabs();
      const wantsScene = open && tab?.id === 'scene-tab';
      if (wantsScene && state.mode !== 'command') setMode('command');
      const wasScene = state.sceneEditing;
      state.sceneEditing = wantsScene && state.mode === 'command';
      if (state.sceneEditing && !wasScene) {
        if (active()) {
          if (state.tool !== 'pan') tool('pan');
        } else if (!state.sceneLocked && hasArea() && online && !sceneTools.includes(state.tool) && state.tool === 'pan')
          tool('fire');
        else if ((state.sceneLocked || !hasArea() || !online) && sceneTools.includes(state.tool)) tool('pan');
        renderMarks();
        message(
          active()
            ? '任务执行中：可查看火点与烟雾的实时仿真视角，任务期间无法修改场景。'
            : state.sceneLocked
              ? '当前场景已应用并锁定：可查看标记与实时仿真视角，无法再做变更。'
              : !hasArea()
                ? '已进入场景编辑：请先选择或绘制区域，再添加明火或烟雾。'
                : online
                  ? '已进入场景编辑：点击已划定区域内地图添加火点或烟雾，完成后点击「应用场景」。'
                  : '仿真未连接，请启动仿真后再添加火点或烟雾。',
        );
      } else if (!state.sceneEditing && wasScene) {
        if (state.tool !== 'pan') tool('pan');
        state.selected.clear();
        stopSceneStream();
        if (state.mode === 'command') {
          state.view = preview || (active() ? mission : null);
          message(commandIdleMessage());
        }
      }
      $('legend').dataset.legendMode = state.sceneEditing && !active() ? 'scene' : 'mission';
      enable();
      ui.redraw();
      if (changed) {
        window.dispatchEvent(
          new CustomEvent('sidebar:change', {
            detail: { panel: open ? tab.getAttribute('aria-controls') : null },
          }),
        );
      }
    }
  }

  const dock = new WorkspaceDock();

  for (const button of all('[data-workspace-tab]')) {
    button.addEventListener('click', () => {
      const target = $(button.dataset.workspaceTab);
      if (!target || target.disabled) return;
      dock.show(target);
      target.focus();
    });
  }

  for (const button of all('[data-show-task]')) {
    button.addEventListener('click', () => {
      const panel = $('llm-panel');
      panel.querySelector('.mission-body').scrollTop = 0;
      panel.scrollIntoView({ block: 'start' });
      $('mission-title').focus({ preventScroll: true });
    });
  }

  const fullscreen = $('workspace-fullscreen');
  function updateFullscreen() {
    const native = !!document.fullscreenElement;
    const immersive = document.body.classList.contains('workspace-immersive');
    fullscreen.setAttribute('aria-pressed', String(native || immersive));
    const label = native
      ? '退出全屏'
      : immersive
        ? '退出沉浸'
        : document.fullscreenEnabled
          ? '全屏工作台'
          : '沉浸模式';
    fullscreen.setAttribute('aria-label', label);
    fullscreen.title = label;
  }
  fullscreen.addEventListener('click', async () => {
    if (document.body.classList.contains('workspace-immersive')) {
      document.body.classList.remove('workspace-immersive');
      updateFullscreen();
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.fullscreenEnabled) await document.documentElement.requestFullscreen();
      else document.body.classList.add('workspace-immersive');
    } catch {
      document.body.classList.add('workspace-immersive');
    }
    updateFullscreen();
  });
  document.addEventListener('fullscreenchange', updateFullscreen);
  updateFullscreen();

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
      lastEventsKey = '';
      lastAllocsKey = '';
      lastBriefingKey = '';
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
    lastEventsKey = '';
    lastAllocsKey = '';
    lastBriefingKey = '';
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

  function makeAllocationCard(item, { payloadText, sectorText, reasonText, roleTag, roleKey }) {
    const card = document.createElement('div');
    card.className = 'alloc-uav-card';
    const head = document.createElement('div');
    head.className = 'alloc-uav-head';

    const name = document.createElement('span');
    name.className = 'alloc-uav-name';
    const dot = document.createElement('i');
    dot.className = 'alloc-uav-dot';
    dot.style.background = window.uavColorFor?.(item.vehicle || item.id) || '#80e8c7';
    const title = document.createElement('span');
    title.textContent = item.vehicle || item.id;
    name.append(dot, title);

    const badges = document.createElement('span');
    badges.className = 'alloc-uav-badges';
    if (roleTag) {
      const rb = document.createElement('span');
      rb.className = 'alloc-role-badge';
      if (roleKey) rb.dataset.role = roleKey;
      rb.textContent = roleTag;
      badges.append(rb);
    }
    if (payloadText) {
      const pb = document.createElement('span');
      pb.className = 'alloc-payload-badge';
      if (payloadText.includes('0/')) pb.dataset.empty = 'true';
      pb.textContent = payloadText;
      badges.append(pb);
    }
    head.append(name, badges);
    card.append(head);

    if (sectorText) {
      const sec = document.createElement('div');
      sec.className = 'alloc-uav-sectors';
      sec.textContent = sectorText;
      card.append(sec);
    }
    if (reasonText) {
      const reason = document.createElement('div');
      reason.className = 'alloc-uav-reason';
      reason.textContent = reasonText;
      card.append(reason);
    }
    return card;
  }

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
      $('live').hidden = true;
      lastEventsKey = '';
      lastAllocsKey = '';
      lastBriefingKey = '';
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

  function classifyEvent(e) {
    if (e?.kind === 'briefing') {
      return { category: 'briefing', filterGroup: 'briefing', label: '大模型研判' };
    }
    const msg = String(e?.message || '');
    if (/失败|碰撞|暂停|停止|中断|错误/.test(msg)) {
      return { category: 'alert', filterGroup: 'flight', label: '告警' };
    }
    if (/已扑灭|灭火投放/.test(msg)) {
      return { category: 'extinguished', filterGroup: 'fire', label: '灭火' };
    }
    if (e?.allocation || /任务分配|动态调度|转交|补弹|补给|召回/.test(msg)) {
      return { category: 'dispatch', filterGroup: 'dispatch', label: '调度' };
    }
    if (e?.incident || /火情|明火|烟雾|复查通过|保持观测|仿真处置/.test(msg)) {
      return { category: 'fire', filterGroup: 'fire', label: '火情' };
    }
    if (e?.sector || /低空复查|高空|俯瞰|风险分区|分区|搜索|巡查/.test(msg)) {
      return { category: 'recon', filterGroup: 'recon', label: '复查' };
    }
    return { category: 'flight', filterGroup: 'flight', label: '航务' };
  }

  function jumpToEvent(eventId) {
    if (!eventId || !state.view) return;
    if (eventFilter !== 'all') {
      eventFilter = 'all';
      for (const b of all('#events-filters [data-event-filter]')) {
        b.setAttribute('aria-pressed', String(b.dataset.eventFilter === 'all'));
      }
      renderEvents(state.view, { force: true });
    }
    const target = $('event-card-' + eventId);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    target.classList.remove('event-highlight');
    void target.offsetWidth;
    target.classList.add('event-highlight');
    setTimeout(() => target.classList.remove('event-highlight'), 1600);
  }

  function renderBriefing(m) {
    const block = $('briefing-block');
    const b = m?.briefing || null;
    if (!b) {
      lastBriefingKey = '';
      block.hidden = true;
      return;
    }
    const key = `${m?.id || ''}|${b.id || ''}|${b.status || ''}|${b.summary || ''}|${b.next_focus || ''}|${b.error || ''}|${(b.evidence || []).map((x) => x.id).join(',')}`;
    if (key === lastBriefingKey) return;
    lastBriefingKey = key;

    block.hidden = false;
    const badge = $('briefing-badge');
    if (b.status === 'generating') {
      badge.hidden = false;
      badge.dataset.state = 'calling';
      badge.textContent = `${b.model || 'LLM'} 总结中…`;
    } else if (b.status === 'error') {
      badge.hidden = false;
      badge.dataset.state = 'fallback';
      badge.textContent = '研判异常';
    } else if (b.summary) {
      badge.hidden = false;
      badge.dataset.state = 'llm';
      const secText = b.latency_ms != null ? ` · ${(b.latency_ms / 1000).toFixed(1)}s` : '';
      badge.textContent = `${b.model || 'LLM'}${secText}`;
    } else {
      badge.hidden = true;
    }

    $('briefing-summary').textContent =
      b.summary || (b.status === 'generating' ? '正在结合最新巡查与处置事件生成态势研判…' : '暂无态势研判');

    const advice = $('briefing-advice');
    advice.hidden = !b.next_focus;
    if (b.next_focus) $('briefing-focus').textContent = b.next_focus;

    const sources = $('briefing-sources');
    const evList = Array.isArray(b.evidence) ? b.evidence : [];
    sources.hidden = !evList.length;
    sources.replaceChildren(
      ...evList.map((ev) => {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'briefing-source-pill';
        pill.textContent = `#${ev.id} ${ev.message}`;
        pill.title = ev.message;
        pill.onclick = () => jumpToEvent(ev.id);
        return pill;
      }),
    );

    const stateEl = $('briefing-state');
    const stateText =
      b.status === 'generating'
        ? '正在更新态势总结…'
        : b.status === 'error'
          ? `研判更新失败：${b.error || '模型暂不可用'}`
          : '';
    stateEl.hidden = !stateText;
    stateEl.textContent = stateText;
    stateEl.classList.toggle('error', b.status === 'error');
  }

  function renderEvents(m, { force = false } = {}) {
    const container = $('events');
    const countEl = $('events-count');
    const allEvents = m?.events || [];
    const last = allEvents.at(-1);
    const eventsKey = `${m?.id || ''}|${allEvents.length}|${last?.time || ''}|${last?.message || ''}|${eventFilter}|${eventOrder}`;
    if (!force && eventsKey === lastEventsKey) return;

    const prevScrollTop = container.scrollTop;
    const prevScrollHeight = container.scrollHeight;
    const wasAtBottom = prevScrollHeight - container.clientHeight - prevScrollTop < 12;
    lastEventsKey = eventsKey;

    const items = [];
    for (const e of allEvents) {
      const info = classifyEvent(e);
      if (eventFilter === 'all' || info.filterGroup === eventFilter) {
        items.push({ event: e, info });
      }
    }
    if (eventOrder === 'desc') items.reverse();

    if (countEl) {
      countEl.textContent =
        eventFilter === 'all' ? `共 ${allEvents.length} 条` : `${items.length} / ${allEvents.length} 条`;
    }

    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'events-empty';
      empty.textContent = allEvents.length ? '当前筛选分类下暂无事件记录' : '暂无事件记录';
      container.replaceChildren(empty);
      return;
    }

    container.replaceChildren(
      ...items.map(({ event: e, info }) => {
        const el = document.createElement(e.frame ? 'button' : 'div');
        if (e.frame) el.type = 'button';
        if (e.id) el.id = 'event-card-' + e.id;
        el.className = 'event-card';
        el.dataset.category = info.category;
        const top = document.createElement('div');
        top.className = 'event-card-top';
        const meta = document.createElement('div');
        meta.className = 'event-card-meta';
        const badge = document.createElement('span');
        badge.className = 'event-category-tag';
        badge.textContent = info.label;
        const time = document.createElement('time');
        time.textContent = new Date(e.time).toLocaleTimeString('zh-CN');
        meta.append(badge, time);
        top.append(meta);
        if (e.frame) {
          const tag = document.createElement('span');
          tag.className = 'event-photo-tag';
          tag.textContent = '查看航拍';
          top.append(tag);
          el.onclick = () => {
            const url =
              e.image_url ||
              (m?.id
                ? `/api/recon/image/${encodeURIComponent(m.id)}/${encodeURIComponent(e.frame)}/visualized`
                : `/api/recon/image/${encodeURIComponent(e.frame)}/visualized`);
            photo(url, e.message);
          };
        } else if (e.kind === 'briefing') {
          const tag = document.createElement('span');
          tag.className = 'event-photo-tag';
          tag.textContent = e.latency_ms != null ? `LLM · ${(e.latency_ms / 1000).toFixed(1)}s` : 'LLM';
          top.append(tag);
        }
        const msg = document.createElement('div');
        msg.className = 'event-card-msg';
        msg.textContent = e.message;
        el.append(top, msg);
        if (e.kind === 'briefing' && e.next_focus) {
          const focus = document.createElement('div');
          focus.className = 'event-card-focus';
          focus.textContent = `关注重点：${e.next_focus}`;
          el.append(focus);
        }
        return el;
      }),
    );

    if (eventOrder === 'desc') {
      if (prevScrollTop > 0) {
        container.scrollTop = prevScrollTop + Math.max(0, container.scrollHeight - prevScrollHeight);
      }
    } else if (wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTop = prevScrollTop;
    }
  }

  for (const btn of all('#events-filters [data-event-filter]')) {
    btn.addEventListener('click', () => {
      eventFilter = btn.dataset.eventFilter || 'all';
      for (const b of all('#events-filters [data-event-filter]')) {
        b.setAttribute('aria-pressed', String(b === btn));
      }
      if (state.view) renderEvents(state.view, { force: true });
    });
  }
  $('events-order')?.addEventListener('click', () => {
    eventOrder = eventOrder === 'desc' ? 'asc' : 'desc';
    $('events-order').textContent = eventOrder === 'desc' ? '最新在前' : '最早在前';
    if (state.view) renderEvents(state.view, { force: true });
  });

  function progress(m) {
    if (!m) {
      lastEventsKey = '';
      lastAllocsKey = '';
      lastBriefingKey = '';
      $('progress').hidden = true;
      return;
    }
    $('progress').hidden = false;
    $('state').textContent = status[m.status] || m.status;
    $('counter').textContent = '航拍采样 ' + m.completed + ' / ' + m.count;
    $('bar').max = Math.max(1, m.count);
    $('bar').value = m.completed;

    const phaseNames = {
      recon: '阶段 1/3 · 高空俯瞰侦察中',
      zoning: '阶段 1/3 · 动态规划风险分区中…',
      allocating: '阶段 2/3 · 大模型分配灭火与复查分工…',
      executing: '阶段 3/3 · 并行灭火与低空防漏检复查',
      returning: '全部完成 · 机队正在返航',
    };
    const phaseBar = $('mission-phase-bar');
    phaseBar.hidden = !m.phase;
    if (m.phase) {
      phaseBar.textContent =
        m.phase === 'recon' && (m.overview?.total || 1) > 1
          ? `阶段 1/3 · 高空多机俯瞰拼接 (${m.overview.completed || 0}/${m.overview.total})`
          : phaseNames[m.phase] || m.phase;
    }

    const kindNames = {
      overview: '高空俯瞰',
      review_zone: '低空复查',
      search: '搜索',
      review: '复查',
      respond: '仿真处置',
      resupply: '返航补弹',
      home: '返航',
    };
    $('running').replaceChildren(
      ...m.tasks
        .filter((t) => t.status === 'running')
        .map((t) => {
          const row = document.createElement('div');
          row.className = 'running-task-chip';
          const v = document.createElement('strong');
          v.textContent = t.vehicle;
          const id = document.createElement('span');
          id.textContent = t.sector ? `${t.id} · ${t.sector}` : t.id;
          const badge = document.createElement('em');
          badge.textContent = kindNames[t.kind] || t.kind;
          row.append(v, id, badge);
          return row;
        }),
    );

    const r = m.evaluation;
    $('metrics').textContent = [
      '估算航拍覆盖 ' + (m.coverage ?? 0) + '% · 未计林冠遮挡',
      m.error,
      r
        ? '范围内真值 ' +
          r.fires +
          ' · 匹配 ' +
          r.found +
          ' · 漏检 ' +
          r.missed +
          ' · 未匹配 ' +
          r.unmatched +
          (r.meanError == null ? '' : '\n平均误差 ' + r.meanError + ' m') +
          ' · 重调度 ' +
          m.replans +
          ' 次'
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    renderBriefing(m);

    const hasOverview = Boolean(m.overview?.image_url || m.zones?.length);
    $('overview-block').hidden = !hasOverview;
    if (hasOverview) {
      const img = $('overview-image');
      const openBtn = $('overview-open');
      if (m.overview?.image_url) {
        openBtn.hidden = false;
        if (img.getAttribute('src') !== m.overview.image_url) img.src = m.overview.image_url;
        openBtn.onclick = () => photo(m.overview.image_url, '高空风险分区分析图');
      } else {
        openBtn.hidden = true;
      }
      $('overview-zones').replaceChildren(
        ...(m.zones || []).map((z) => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'risk-chip';
          chip.dataset.risk = z.risk_level || 'Monitor';
          const fCount = z.fire_ids?.length || 0;
          chip.textContent = `${z.id} · ${z.risk_level}${fCount ? ` · ${fCount}火` : ' · 防漏复查'}`;
          chip.title = z.reason || '';
          chip.onclick = () => z.center && ui.focus(z.center, 2.4);
          return chip;
        }),
      );
    }

    const fleetEntries = Object.values(m.fleet || {});
    $('fleet-alloc-block').hidden = !fleetEntries.length;
    $('fleet-alloc-list').replaceChildren(
      ...fleetEntries.map((entry) => {
        const runningTask = m.tasks.find((t) => t.vehicle === entry.id && t.status === 'running');
        const queuedTasks = m.tasks.filter((t) => t.vehicle === entry.id && t.status === 'queued');
        const recalled = (m.recalled || []).includes(entry.id);
        const queuedSectors = [...new Set(queuedTasks.map((t) => t.sector).filter(Boolean))];
        const stateText = recalled
          ? '已召回返航'
          : runningTask
            ? `正在执行 · ${kindNames[runningTask.kind] || runningTask.kind}${runningTask.sector ? `（${runningTask.sector}）` : ''}`
            : queuedTasks.length
              ? `待执行 ${queuedTasks.length} 项${queuedSectors.length ? `（${queuedSectors.join('、')}）` : ''}`
              : entry.initial_role === 'reserve'
                ? '灭火支援待命'
                : '本机任务已清空';
        const scopeSummary = [
          entry.extinguish_incidents?.length ? `灭火：${entry.extinguish_incidents.join('、')}` : '',
          entry.sectors?.length ? `复查：${entry.sectors.join('、')}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return makeAllocationCard(entry, {
          roleTag: entry.label,
          roleKey: entry.initial_role === 'reserve' ? 'reserve' : 'search',
          payloadText:
            entry.max_payload > 0
              ? `余弹 ${entry.remaining_payload ?? entry.max_payload}/${entry.max_payload}`
              : '无载荷',
          sectorText: stateText,
          reasonText: scopeSummary || entry.reason,
        });
      }),
    );

    const allocs = m.allocations || [];
    const llmInfo = m.llm || null;
    const llmCalling = llmInfo?.status === 'calling';
    const allocBlock = $('allocations-block');
    allocBlock.hidden = !allocs.length && !llmCalling;

    const statsBadge = $('llm-stats-badge');
    if (statsBadge) {
      if (llmCalling) {
        statsBadge.hidden = false;
        statsBadge.textContent = `${llmInfo.model || 'LLM'} 推理中…`;
        statsBadge.dataset.state = 'calling';
      } else if (llmInfo?.llm_hits > 0) {
        statsBadge.hidden = false;
        const secText = llmInfo.last_latency_ms != null ? ` (${(llmInfo.last_latency_ms / 1000).toFixed(1)}s)` : '';
        statsBadge.textContent = `${llmInfo.model || 'LLM'} · 决策 ${llmInfo.llm_hits} 次${secText}`;
        statsBadge.dataset.state = 'llm';
      } else if (llmInfo?.fallbacks > 0) {
        statsBadge.hidden = false;
        statsBadge.textContent = `${llmInfo.model || 'LLM'} · 回退 ${llmInfo.fallbacks} 次`;
        statsBadge.dataset.state = 'fallback';
      } else if (allocs.some((a) => a.source === 'llm')) {
        statsBadge.hidden = false;
        statsBadge.textContent = 'LLM 已参与';
        statsBadge.dataset.state = 'llm';
      } else {
        statsBadge.hidden = true;
      }
    }

    const liveBanner = $('llm-live-banner');
    if (liveBanner) {
      liveBanner.hidden = !llmCalling;
      if (llmCalling) {
        liveBanner.textContent = `正在调用 ${llmInfo.model || '大模型'} 执行「${llmInfo.active_stage || '任务决策'}」…`;
      }
    }

    const allocsKey = `${m.id || ''}|${allocs.length}|${allocs.at(-1)?.id || ''}|${allocs.at(-1)?.source || ''}|${llmInfo?.status || ''}`;
    if (allocsKey !== lastAllocsKey) {
      lastAllocsKey = allocsKey;
      $('allocations').replaceChildren(
        ...[...allocs].reverse().map((a, idx) => {
          const card = document.createElement('div');
          card.className = 'allocation-log-card';
          card.dataset.kind = a.kind || 'initial';
          card.dataset.source = a.source || 'rule';
          const head = document.createElement('div');
          head.className = 'allocation-log-head';
          const title = document.createElement('strong');
          title.textContent = `${a.id} · ${a.trigger}`;
          const tag = document.createElement('span');
          tag.className = 'allocation-log-tag';
          tag.dataset.source = a.source || 'rule';
          const secSuffix = a.latency_ms != null ? ` · ${(a.latency_ms / 1000).toFixed(1)}s` : '';
          tag.textContent =
            a.source === 'llm'
              ? `LLM 决策${secSuffix}`
              : a.source === 'rule_fallback'
                ? `规则回退${secSuffix}`
                : '规则调度';
          head.append(title, tag);
          card.append(head);

          if (a.input_summary) {
            const inp = document.createElement('div');
            inp.className = 'allocation-log-input';
            inp.textContent = `输入：${a.input_summary}`;
            card.append(inp);
          }
          if (a.error) {
            const err = document.createElement('div');
            err.className = 'allocation-log-error';
            err.textContent = `模型回退原因：${a.error}`;
            card.append(err);
          }

          const msg = document.createElement('div');
          msg.className = 'allocation-log-msg';
          msg.textContent = a.summary || '';
          card.append(msg);

          const detailItems = [];
          for (const asg of a.assignments || []) {
            const tasksText = [
              asg.extinguish_incidents?.length ? `灭火 ${asg.extinguish_incidents.join('、')}` : '',
              asg.review_zones?.length ? `复查 ${asg.review_zones.join('、')}` : '',
              asg.sectors?.length && !asg.review_zones?.length ? `搜索 ${asg.sectors.join('、')}` : '',
            ]
              .filter(Boolean)
              .join(' · ');
            detailItems.push({
              head: `${asg.vehicle}${tasksText ? ` → ${tasksText}` : asg.role === 'reserve' ? ' → 灭火待命' : ''}`,
              reason: asg.reason || '',
            });
          }
          for (const act of a.actions || []) {
            const actText =
              act.action === 'respond'
                ? `${act.vehicle} → 灭火 (${act.incident_id})`
                : act.action === 'reassign_search'
                  ? `${act.from_vehicle} → ${act.to_vehicle} 转交搜索`
                  : act.action === 'resupply'
                    ? `${act.vehicle} → 返航补弹`
                    : `${act.incident_id} 保持观测`;
            detailItems.push({ head: actText, reason: act.reason || '' });
          }
          if (detailItems.length) {
            const details = document.createElement('details');
            details.className = 'allocation-log-details';
            details.open = idx === 0;
            const summaryEl = document.createElement('summary');
            summaryEl.textContent = `分工明细（${detailItems.length} 项）`;
            const list = document.createElement('div');
            list.className = 'allocation-detail-list';
            for (const item of detailItems) {
              const row = document.createElement('div');
              row.className = 'allocation-detail-item';
              const h = document.createElement('strong');
              h.textContent = item.head;
              row.append(h);
              if (item.reason) {
                const rs = document.createElement('span');
                rs.textContent = item.reason;
                row.append(rs);
              }
              list.append(row);
            }
            details.append(summaryEl, list);
            card.append(details);
          }

          return card;
        }),
      );
    }

    $('incidents-block').hidden = !m.incidents.length;
    $('incidents').replaceChildren(
      ...m.incidents.map((i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'incident-card';
        b.dataset.kind = i.kind;
        b.dataset.resolved = String(['复查通过', '已扑灭'].includes(i.status));
        const top = document.createElement('div');
        top.className = 'incident-card-top';
        const title = document.createElement('strong');
        title.textContent = `${i.id} · ${kinds[i.kind] || i.kind}`;
        const meta = document.createElement('small');
        meta.textContent = `${i.status} · ${i.hits} 次观测`;
        top.append(title, meta);
        b.append(top);
        b.onclick = () => ui.focus(i.position);
        return b;
      }),
    );

    renderEvents(m);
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
      const key = d.history.map((m) => m.id).join('|');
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

  function stopPlay() {
    clearInterval(playTimer);
    playTimer = null;
    $('play').textContent = '播放';
  }
  async function loadRecord() {
    stopPlay();
    $('playback').hidden = true;
    if (!$('records').value) return message('尚无实验记录');
    try {
      const id = $('records').value,
        m = await api('/api/mission/history?id=' + encodeURIComponent(id));
      if (id !== $('records').value || state.mode !== 'history') return;
      historyItem = m;
      const evLen = m.events?.length || 0;
      $('cursor').max = Math.max(0, evLen - 1);
      $('cursor').value = Math.max(0, evLen - 1);
      $('playback').hidden = !evLen;
      message(m.summary || m.allocations?.[0]?.summary || m.instruction || '历史任务回放');
      replay();
    } catch (e) {
      report(e);
    }
  }
  function replay() {
    const m = historyItem;
    if (!m) return;
    const allEvents = m.events || [];
    if (!allEvents.length) {
      state.view = m;
      $('moment').textContent = '0 / 0';
      $('aoi').textContent = m.name;
      $('aoi').dataset.ready = 'true';
      progress(state.view);
      ui.redraw();
      return;
    }
    const n = $('cursor').valueAsNumber;
    const events = allEvents.slice(0, n + 1);
    const time = events.at(-1).time;
    const end = n === allEvents.length - 1;
    const allocTime = m.allocations?.[0]?.time;
    const beforeAlloc = Boolean(allocTime && time < allocTime);
    const frameSet = new Set(events.map((e) => e.frame).filter(Boolean));
    const tasks = [];
    for (const t of m.tasks || []) {
      const isDone = Boolean((t.end && t.end <= time) || (t.frame && frameSet.has(t.frame)));
      const isStarted = Boolean(t.start && t.start <= time);
      if (isDone) tasks.push({ ...t, status: 'done' });
      else if (isStarted) tasks.push({ ...t, status: 'running' });
      else if (!beforeAlloc && t.kind !== 'overview') tasks.push({ ...t, status: 'queued' });
    }
    const allocations = (m.allocations || []).filter((a) => !a.time || a.time <= time);
    const briefingEntry = (m.briefings || []).filter((b) => !b.at || b.at <= time).at(-1) || null;
    let fleet = m.fleet || {};
    if (!end && m.fleet) {
      fleet = {};
      if (!beforeAlloc) {
        const payloadTasks = tasks
          .filter((t) => t.status === 'done' && (t.kind === 'respond' || t.kind === 'resupply'))
          .sort((a, b) => String(a.end || '').localeCompare(String(b.end || '')));
        for (const [vid, entry] of Object.entries(m.fleet)) {
          let rem = entry.max_payload ?? 0;
          for (const t of payloadTasks) {
            if (t.vehicle !== vid) continue;
            if (t.kind === 'respond') rem = Math.max(0, rem - 1);
            else if (t.kind === 'resupply') rem = entry.max_payload ?? 0;
          }
          fleet[vid] = { ...entry, remaining_payload: rem };
        }
      }
    }
    state.view = end
      ? m
      : {
          ...m,
          phase: beforeAlloc ? 'recon' : 'executing',
          tasks,
          events,
          allocations,
          briefing: beforeAlloc ? null : briefingEntry ? { ...briefingEntry, status: 'ready', error: null } : null,
          llm: beforeAlloc
            ? null
            : m.llm
              ? { ...m.llm, status: m.llm.status === 'calling' ? 'idle' : m.llm.status, active_stage: null }
              : null,
          fleet,
          recalled: [],
          zones: beforeAlloc ? [] : m.zones,
          overview: beforeAlloc ? null : m.overview,
          areas: [m.area, ...events.filter((e) => e.area).map((e) => e.area)],
          count: events.findLast((e) => e.count)?.count ?? m.count ?? m.routes.reduce((sum, r) => sum + r.points.length, 0),
          coverage: events.findLast((e) => e.coverage != null)?.coverage ?? 0,
          status: '回放',
          completed: tasks.filter((t) => ['search', 'review_zone'].includes(t.kind) && t.status === 'done').length,
          evaluation: null,
          error: null,
          incidents: events
            .flatMap((e) => (e.snapshot ? [e.snapshot] : []))
            .reverse()
            .filter((p, i, a) => a.findIndex((q) => q.id === p.id) === i),
        };
    $('moment').textContent = n + 1 + ' / ' + allEvents.length + ' · ' + new Date(time).toLocaleTimeString();
    $('aoi').textContent = m.name;
    $('aoi').dataset.ready = 'true';
    progress(state.view);
    ui.redraw();
  }
  $('records').onchange = loadRecord;
  $('cursor').oninput = replay;
  $('play').onclick = () => {
    if (playTimer) return stopPlay();
    const c = $('cursor');
    if (c.value === c.max) c.value = 0;
    replay();
    $('play').textContent = '暂停';
    playTimer = setInterval(() => {
      if (c.value === c.max) return stopPlay();
      c.stepUp();
      replay();
    }, 650);
  };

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
