'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const colors = ['#e6553f', '#237fc1', '#1b9c78', '#925bcc', '#d89120'];
  const container = $('drone-cameras'),
    panel = $('uav-camera-panel'),
    status = $('airsim-status');
  const dialog = $('camera-dialog'),
    expand = $('camera-expand');
  const back = $('camera-back'),
    close = $('camera-close'),
    wallContext = $('camera-wall-context');
  const wallFilter = $('camera-wall-filter');
  const fleetBody = panel.querySelector('.fleet-body');
  const panelParent = panel.parentNode,
    panelNext = panel.nextSibling;
  const cards = new Map();
  const roster = $('fleet-roster'),
    rosterTable = $('fleet-table'),
    rosterBody = $('fleet-roster-rows');
  const rosterEmpty = $('fleet-roster-empty'),
    wall = $('fleet-wall'),
    rosterRows = new Map();

  // 飞行设置弹窗
  const flightDialog = $('fleet-flight-dialog');
  const flightForm = $('fleet-flight-form'),
    flightDrone = $('fleet-flight-drone');
  const flightFields = $('fleet-flight-fields'),
    flightInputs = $('fleet-flight-inputs');
  const flightStatus = $('fleet-flight-status'),
    flightReset = $('fleet-flight-reset'),
    flightSave = $('fleet-flight-save');
  const flightParameters = Object.entries(window.fleetFlightFields);
  const flightStorageKey = 'forest-fleet-flight-profiles';
  const flightDefaults = Object.fromEntries(
    flightParameters.map(([key, field]) => [key, field.defaultValue]),
  );
  const flightProfiles = new Map(),
    flightDrafts = new Map();
  let flightNames = [];

  function storedFlightProfile(values) {
    return Object.fromEntries(
      flightParameters.flatMap(([key, field]) => {
        const value = values?.[key];
        return Number.isFinite(value) && value > 0 && value >= (field.min ?? 0) ? [[key, value]] : [];
      }),
    );
  }

  try {
    const saved = JSON.parse(localStorage.getItem(flightStorageKey));
    let profiles;
    if (saved) {
      Object.assign(flightDefaults, storedFlightProfile(saved.defaults));
      profiles = saved.by_drone || {};
    } else profiles = {};
    for (const [name, profile] of Object.entries(profiles)) {
      const values = storedFlightProfile(profile);
      if (Object.keys(values).length) flightProfiles.set(name, values);
    }
  } catch {
    /* 本地存储不可用时仍可编辑当前页面。 */
  }

  window.getMissionFlightSettings = () => ({
    ...flightDefaults,
    by_drone: Object.fromEntries(flightProfiles),
  });

  const inputs = flightParameters.map(([key, field]) => {
    const row = document.createElement('div');
    const label = document.createElement('label');
    const title = document.createElement('span');
    title.textContent = field.label;
    const control = document.createElement('span');
    control.className = 'fleet-flight-input';
    const input = document.createElement('input');
    Object.assign(input, {
      name: key,
      type: 'number',
      min: field.min ?? 0,
      max: field.max,
      step: 'any',
      required: true,
    });
    const unit = document.createElement('small');
    unit.textContent = field.unit;
    const hint = document.createElement('small');
    hint.id = 'fleet-flight-hint-' + key;
    hint.className = 'fleet-flight-hint';
    hint.textContent = field.description;
    input.setAttribute('aria-describedby', hint.id);
    control.append(input, unit);
    label.append(title, control);
    row.append(label, hint);
    flightInputs.append(row);
    return input;
  });

  function loadFlightProfile() {
    const name = flightDrone.value;
    const saved = flightProfiles.get(name);
    const draft = flightDrafts.get(name);
    for (const input of inputs) {
      input.value = draft?.[input.name] ?? saved?.[input.name] ?? flightDefaults[input.name];
      input.setCustomValidity('');
    }
    flightFields.disabled = !name;
    flightSave.disabled = !name || !draft;
    flightReset.disabled = !name || !(saved || draft);
    flightStatus.textContent = !name
      ? '连接仿真后可选择无人机'
      : draft
        ? '有未保存的修改'
        : '保存后用于新提交的任务';
  }

  function loadFlightDrones() {
    const previous = flightDrone.value;
    const choices = [...new Set([...flightNames, ...flightProfiles.keys()])];
    const options = choices.map((name) => new Option(name, name));
    flightDrone.replaceChildren(...(options.length ? options : [new Option('暂无无人机', '')]));
    if (choices.includes(previous)) flightDrone.value = previous;
    flightDrone.disabled = !choices.length;
    loadFlightProfile();
  }

  function updateFlightDrones(names) {
    if (names.length === flightNames.length && names.every((name, i) => name === flightNames[i])) return;
    flightNames = names;
    loadFlightDrones();
  }

  function storeFlightProfiles(message) {
    loadFlightDrones();
    try {
      localStorage.setItem(
        flightStorageKey,
        JSON.stringify({
          defaults: flightDefaults,
          by_drone: Object.fromEntries(flightProfiles),
        }),
      );
      flightStatus.textContent = message;
    } catch {
      flightStatus.textContent = '参数已应用到当前页面';
    }
  }

  for (const trigger of document.querySelectorAll('#fleet-flight-open, [data-open-flight-settings]')) {
    trigger.addEventListener('click', () => flightDialog.showModal());
  }
  $('fleet-flight-close').onclick = () => flightDialog.close();
  flightDrone.onchange = loadFlightProfile;
  flightFields.oninput = (event) => {
    event.target.setCustomValidity('');
    flightDrafts.set(
      flightDrone.value,
      Object.fromEntries(inputs.map((input) => [input.name, input.value])),
    );
    flightStatus.textContent = '有未保存的修改';
    flightSave.disabled = flightReset.disabled = false;
  };
  flightForm.onsubmit = (event) => {
    event.preventDefault();
    const name = flightDrone.value;
    if (!name) return;
    for (const input of inputs) {
      if (!Number.isFinite(input.valueAsNumber) || input.valueAsNumber <= 0) {
        input.setCustomValidity('请输入大于 0 的数值');
        input.reportValidity();
        return;
      }
    }
    flightProfiles.set(
      name,
      Object.fromEntries(inputs.map((input) => [input.name, input.valueAsNumber])),
    );
    flightDrafts.delete(name);
    window.dispatchEvent(new Event('flight:change'));
    storeFlightProfiles(name + ' 参数已保存');
  };
  flightReset.onclick = () => {
    const name = flightDrone.value;
    flightDrafts.delete(name);
    flightProfiles.delete(name);
    window.dispatchEvent(new Event('flight:change'));
    storeFlightProfiles(name + ' 已恢复默认');
  };
  loadFlightDrones();

  // 实时视频与任务视图分屏预览
  let records = [],
    connected = false,
    focused = null,
    wallOpener = null;
  let stateRequest = null,
    timer,
    generation = 0;
  const params = new URLSearchParams(location.search);
  const video = { mode: params.get('mode') || 'capture', fps: params.get('fps') };
  const stats = (window.__videoStats = { frames: [], received: 0, events: [] });
  const note = (event, detail = '') => {
    stats.events.push([Date.now(), event, String(detail)]);
    if (stats.events.length > 2000) stats.events.shift();
  };
  // 一条合并画面流（cameras=A,B,C）：只请求当前看得见的无人机，帧按 X-Drone 头分发到卡片和主画面。
  let feed = null;

  const stage = $('workspace-stage'),
    stagePanel = $('stage-camera'),
    stageSelect = $('stage-camera-drone');
  const stageRole = $('stage-camera-role'),
    stageLocate = $('stage-camera-locate'),
    stageExpand = $('stage-camera-expand');
  const stageSwitch = $('stage-view-switch'),
    showMap = $('stage-show-map'),
    showCamera = $('stage-show-camera'),
    stageToggle = $('stage-camera-toggle');
  const stageCanvas = $('stage-camera-image');
  const stagePreview = {
    canvas: stageCanvas,
    context: stageCanvas.getContext('2d'),
    placeholder: $('stage-camera-message'),
  };
  const narrowStage = matchMedia('(max-width: 1000px)');
  // 宽屏（右栏在侧边）时机载画面放在右栏"机队"页顶部，可收起；放大时回到主视图与地图并排（同城市）。
  const railDock = matchMedia('(min-width: 1200px)');
  const stageSlot = $('fleet-stage-slot'),
    stageCollapse = $('stage-camera-collapse');
  const stageContent = stage.querySelector('.stage-content');
  // 放大后地图与画面之间的分隔线：拖动或方向键调宽度，双击恢复默认（地图 1/3），比例存本机（/shared/js/splitters.js）。
  UavSplitters.share({ splitter: $('stage-splitter'), content: stageContent, key: 'forest-stage-map-share' });
  const collapseKey = 'forest-stage-camera-collapsed';
  let stageCollapsed = false;
  try {
    stageCollapsed = localStorage.getItem(collapseKey) === '1';
  } catch {}
  const stageDocked = () => railDock.matches && !stage.hasAttribute('data-camera-expanded');
  // 停在右栏时：切到其他页签、或收起了就不拉画面。
  const stageDockHidden = () => stageDocked() && (panel.hidden || stageCollapsed);
  let stageDrone,
    requestedDrone,
    stageMissionId,
    stageCameraVisible = true;
  let stageChoices = [],
    stageRoles = new Map();

  const stageShowingVideo = () =>
    !document.hidden &&
    !dialog.open &&
    !stageDockHidden() &&
    (narrowStage.matches ? stage.dataset.stageView === 'camera' : stageDocked() || stageCameraVisible);
  const stageStreaming = () => !!stageDrone && stageShowingVideo();

  function setText(node, value) {
    if (node && node.textContent !== value) node.textContent = value;
  }

  function located(drone) {
    const position = drone?.position_m;
    return Array.isArray(position) && position.length === 3 && position.every(Number.isFinite);
  }

  function flightState(drone) {
    return drone.airborne ? '飞行中' : drone.available ? '待命' : '准备中';
  }

  function setStageView(view) {
    stage.dataset.stageView = view;
    showMap.setAttribute('aria-pressed', String(view === 'map'));
    showCamera.setAttribute('aria-pressed', String(view === 'camera'));
  }

  function placeStageCamera() {
    const docked = stageDocked();
    const parent = docked ? stageSlot : stageContent;
    if (stagePanel.parentNode !== parent) parent.append(stagePanel);
    stage.toggleAttribute('data-camera-docked', docked);
    stageCollapse.hidden = !docked;
    stagePanel.toggleAttribute('data-collapsed', docked && stageCollapsed);
    const label = stageCollapsed ? '展开机载画面' : '收起机载画面';
    stageCollapse.setAttribute('aria-expanded', String(!stageCollapsed));
    stageCollapse.setAttribute('aria-label', label);
    stageCollapse.title = label;
  }

  function collapseStageCamera(collapsed) {
    stageCollapsed = collapsed;
    try {
      localStorage.setItem(collapseKey, collapsed ? '1' : '0');
    } catch {}
    placeStageCamera();
  }

  function expandStageCamera(expanded) {
    stage.toggleAttribute('data-camera-expanded', expanded);
    const label = expanded ? (railDock.matches ? '放回右栏' : '还原机载画面大小') : '放大机载画面';
    stageExpand.setAttribute('aria-pressed', String(expanded));
    stageExpand.setAttribute('aria-label', label);
    stageExpand.title = label;
  }

  function showPlaceholder(view, message) {
    view.canvas.hidden = true;
    view.placeholder.hidden = false;
    setText(view.placeholder, message);
  }

  let stageOptionsKey;
  const flightGroups = {active: '执行任务', returning: '返航中', monitor: '高空俯瞰', preparing: '准备中', idle: '待命'};
  const groupOrder = Object.keys(flightGroups);
  function flightGroup(drone) {
    if (!drone.airborne) return drone.available ? 'idle' : 'preparing';
    const role = stageRoles.get(drone.name);
    if (role === '返航中') return 'returning';
    return role === '俯瞰中' ? 'monitor' : 'active';
  }
  const byFlightGroup = drones => [...drones].sort((a, b) =>
    groupOrder.indexOf(flightGroup(a)) - groupOrder.indexOf(flightGroup(b)) || a.name.localeCompare(b.name));

  const selectOpen = () => { try { return stageSelect.matches(':open'); } catch { return false; } };

  // 按状态分组、上色；菜单展开时不改动，避免选项在手底下跳。
  function renderStageOptions(drones) {
    const ordered = byFlightGroup(drones);
    const key = ordered.map(drone => drone.name + ':' + flightGroup(drone)).join();
    if (key === stageOptionsKey || selectOpen()) return;
    stageOptionsKey = key;
    stageSelect.replaceChildren(...groupOrder.flatMap(group => {
      const members = ordered.filter(drone => flightGroup(drone) === group);
      if (!members.length) return [];
      const section = document.createElement('optgroup');
      section.label = flightGroups[group];
      section.dataset.state = group;
      section.append(...members.map(drone => new Option(drone.name, drone.name)));
      return [section];
    }));
  }

  function renderStageCamera(drones, airborne) {
    const previous = stageDrone;
    if (connected) {
      const names = drones.map((drone) => drone.name);
      stageChoices = names;
      renderStageOptions(drones);
      if (!names.includes(requestedDrone)) requestedDrone = undefined;
      const flying = airborne.map((drone) => drone.name);
      const ranked = ['处置中', '俯瞰中', '复查中', '搜索中', '补弹中', '返航中'].map((role) =>
        flying.filter((name) => stageRoles.get(name) === role),
      );
      const preferred = ranked.find((group) => group.length) || (flying.length ? flying : names);
      stageDrone = requestedDrone || (preferred.includes(previous) ? previous : preferred[0]);
    } else {
      stageDrone = undefined;
    }

    const hasDrone = !!stageDrone;
    placeStageCamera();
    const showSplit = hasDrone && (narrowStage.matches || stageDocked() || stageCameraVisible);
    stagePanel.hidden = !showSplit;
    stageSwitch.hidden = !hasDrone;
    stageToggle.hidden = !hasDrone;
    stageToggle.setAttribute('aria-pressed', String(stageCameraVisible));
    stage.toggleAttribute('data-camera', showSplit);
    window.liveMap?.setCameraDrone(showSplit ? stageDrone : undefined);

    if (stageDrone !== previous) {
      stageCanvas.setAttribute('aria-label', `${stageDrone || '无人机'} 第三人称实时画面`);
      showPlaceholder(stagePreview, '正在连接机载画面…');
    }
    if (!stageDrone) {
      if (stage.dataset.stageView !== 'map') setStageView('map');
      if (stage.hasAttribute('data-camera-expanded')) expandStageCamera(false);
      return;
    }
    if (stageSelect.value !== stageDrone) stageSelect.value = stageDrone;
    stageSelect.disabled = !connected;
    const source = drones.find((drone) => drone.name === stageDrone);
    const state = flightGroup(source);
    if (stageSelect.dataset.state !== state) stageSelect.dataset.state = state;
    stageLocate.disabled =
      !connected ||
      !window.liveMap?.isReady() ||
      !located(source);
    setText(stageRole, (source.airborne && stageRoles.get(stageDrone)) || flightState(source));
    if (!connected) showPlaceholder(stagePreview, '仿真连接中断，正在重连…');
  }

  function selectStageDrone(name) {
    if (!connected || !stageChoices.includes(name)) return;
    requestedDrone = name;
    stageCameraVisible = true;
    if (stageCollapsed) collapseStageCamera(false);
    if (narrowStage.matches) setStageView('camera');
    render();
  }

  function locateDrone(name, minZoom = 3) {
    if (dialog.open) dialog.close();
    window.dispatchEvent(new Event('workspace:show-map'));
    window.liveMap?.centerDrone(name, minZoom);
  }

  setStageView('map');
  showMap.onclick = () => {
    setStageView('map');
    render();
  };
  showCamera.onclick = () => {
    setStageView('camera');
    render();
  };
  stageToggle.onclick = () => {
    stageCameraVisible = !stageCameraVisible;
    render();
  };
  stageSelect.onchange = () => selectStageDrone(stageSelect.value);
  stageLocate.onclick = () => locateDrone(stageDrone, 3);
  stageExpand.onclick = () => {
    expandStageCamera(!stage.hasAttribute('data-camera-expanded'));
    render();
  };
  stageCollapse.onclick = () => {
    collapseStageCamera(!stageCollapsed);
    render();
  };
  railDock.addEventListener('change', () => {
    expandStageCamera(false);
    render();
  });
  narrowStage.addEventListener('change', () => {
    if (narrowStage.matches) expandStageCamera(false);
    render();
  });
  window.addEventListener('workspace:show-map', () => {
    if (stage.dataset.stageView === 'camera') {
      setStageView('map');
      render();
    }
  });
  window.addEventListener('map:drone', ({ detail: name }) => selectStageDrone(name));
  window.addEventListener('forest:mission', ({ detail: mission }) => {
    if (stageMissionId !== mission?.id) requestedDrone = undefined;
    stageMissionId = mission?.id;
    const kindLabel = {
      overview: '俯瞰',
      review_zone: '复查',
      search: '搜索',
      review: '复查',
      respond: '处置',
      resupply: '补弹',
      home: '返航',
    };
    const nextRoles = new Map();
    for (const task of mission?.tasks || []) {
      if (task.status === 'running' && task.vehicle) {
        const stage =
          task.stage === 'drop'
            ? '投放中'
            : task.stage === 'resupply' && task.load
              ? `补给中 ${task.load.before + task.load.loaded}/${task.load.total}`
              : '';
        nextRoles.set(task.vehicle, stage || (kindLabel[task.kind] || '执行') + '中');
      }
    }
    for (const task of mission?.tasks || []) {
      if (task.status === 'queued' && task.vehicle && !nextRoles.has(task.vehicle)) {
        nextRoles.set(task.vehicle, '待' + (kindLabel[task.kind] || '执行'));
      }
    }
    stageRoles = nextRoles;
    render();
  });

  function stopStream(card, message) {
    card.streaming = false;
    showPlaceholder(card, message);
    if (card.root.dataset.drone === stageDrone) {
      showPlaceholder(stagePreview, connected ? message : '仿真连接中断，正在重连…');
    }
  }
  function stopAll(message) {
    feed?.controller.abort();
    feed = null;
    for (const card of cards.values()) stopStream(card, message);
  }
  function openMonitor(name = null, opener = expand) {
    focused = name;
    if (!dialog.open) {
      wallOpener = opener;
      panel.hidden = false;
      dialog.append(panel);
      dialog.showModal();
      expand.setAttribute('aria-expanded', 'true');
    }
    render();
    fleetBody.scrollTop = 0;
    if (focused) back.focus();
  }
  for (const trigger of document.querySelectorAll('#camera-expand, [data-open-camera-wall]')) {
    trigger.addEventListener('click', () => openMonitor(null, trigger));
  }
  close.onclick = () => dialog.close();
  wallFilter.onchange = () => {
    render();
    fleetBody.scrollTop = 0;
  };
  back.onclick = () => {
    const previous = focused;
    focused = null;
    render();
    (cards.get(previous)?.zoom ?? close).focus();
  };
  dialog.addEventListener('close', () => {
    panelParent.insertBefore(panel, panelNext);
    focused = null;
    expand.setAttribute('aria-expanded', 'false');
    window.dispatchEvent(new Event('workspace:sync-dock'));
    render();
    wallOpener?.focus({ preventScroll: true });
    wallOpener = null;
  });

  function createRosterRow({ name, color }) {
    const row = document.createElement('tr');
    row.dataset.drone = name;
    row.style.setProperty('--drone-color', color);
    row.innerHTML =
      '<th scope="row"><span class="fleet-identity"></span><span class="fleet-role" hidden></span></th>' +
      '<td class="fleet-state"></td><td class="fleet-telemetry"></td><td class="fleet-coordinates fleet-telemetry"></td>' +
      '<td class="fleet-operations"><div class="fleet-row-actions">' +
      '<button type="button" data-locate>定位</button><button type="button" class="drone-show-stage"></button></div></td>';
    row.querySelector('.fleet-identity').textContent = name;
    const locate = row.querySelector('[data-locate]'),
      showInStage = row.querySelector('.drone-show-stage');
    locate.setAttribute('aria-label', `定位 ${name}`);
    locate.onclick = () => locateDrone(name, 3);
    showInStage.setAttribute('aria-label', `在任务视图查看 ${name} 画面`);
    showInStage.onclick = () => {
      selectStageDrone(name);
      if (narrowStage.matches) {
        stage.scrollIntoView({ block: 'start' });
        stageSelect.focus({ preventScroll: true });
      }
    };
    const entry = {
      row,
      role: row.querySelector('.fleet-role'),
      state: row.cells[1],
      speed: row.cells[2],
      position: row.cells[3],
      locate,
      showInStage,
    };
    rosterRows.set(name, entry);
    return entry;
  }

  function renderFleetRoster(drones) {
    rosterEmpty.hidden = !!drones.length;
    rosterTable.hidden = !drones.length;
    setText(rosterEmpty, connected ? '暂无在线无人机' : '等待仿真连接');
    const names = new Set(drones.map((drone) => drone.name));
    for (const [name, { row }] of rosterRows) {
      if (!names.has(name)) {
        row.remove();
        rosterRows.delete(name);
      }
    }
    const ordered = [...drones].sort(
      (a, b) => Number(b.airborne === true) - Number(a.airborne === true) || a.name.localeCompare(b.name),
    );
    for (const [index, drone] of ordered.entries()) {
      const entry = rosterRows.get(drone.name) || createRosterRow(drone);
      if (rosterBody.children[index] !== entry.row)
        rosterBody.insertBefore(entry.row, rosterBody.children[index] || null);
      const current = drone.name === stageDrone && stageShowingVideo();
      const role = stageRoles.get(drone.name) || null;
      const hasPosition = located(drone);
      entry.row.toggleAttribute('data-camera-current', current);
      entry.role.hidden = !role;
      setText(entry.role, role || '');
      entry.state.toggleAttribute('data-airborne', drone.airborne === true);
      setText(entry.state, flightState(drone));
      setText(entry.speed, Number.isFinite(drone.speed_m_s) ? drone.speed_m_s.toFixed(1) : '—');
      setText(
        entry.position,
        hasPosition ? drone.position_m.map((value) => value.toFixed(1)).join(' / ') : '—',
      );
      entry.locate.disabled = !hasPosition || !window.liveMap?.isReady();
      entry.showInStage.hidden = !connected;
      if (entry.showInStage.getAttribute('aria-pressed') !== String(current))
        entry.showInStage.setAttribute('aria-pressed', String(current));
      setText(entry.showInStage, current ? '主画面' : '查看画面');
    }
  }

  function createCard(name, color) {
    const root = document.createElement('article');
    root.className = 'drone-card';
    root.dataset.drone = name;
    root.style.setProperty('--drone-color', color);
    const heading = document.createElement('div');
    heading.className = 'drone-heading';
    const title = document.createElement('strong');
    title.textContent = name;
    const badge = document.createElement('span');
    badge.className = 'drone-state';
    const locate = document.createElement('button');
    locate.type = 'button';
    locate.textContent = '定位';
    locate.setAttribute('aria-label', `定位 ${name}`);
    locate.onclick = () => locateDrone(name, 3);
    const actions = document.createElement('div');
    actions.className = 'drone-actions';
    heading.append(title, badge, actions);
    const view = document.createElement('div');
    view.className = 'camera-view';
    const canvas = document.createElement('canvas');
    canvas.hidden = true;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${name} 第三人称实时画面`);
    const placeholder = document.createElement('div');
    placeholder.className = 'camera-placeholder';
    placeholder.textContent = '正在连接画面…';
    const overlay = document.createElement('div');
    overlay.className = 'camera-stats';
    overlay.hidden = params.get('stats') !== '1';
    const zoom = document.createElement('button');
    zoom.type = 'button';
    zoom.className = 'drone-zoom';
    zoom.textContent = '放大';
    zoom.setAttribute('aria-label', `放大 ${name} 画面`);
    zoom.onclick = () => openMonitor(name, zoom);
    const position = document.createElement('p');
    position.className = 'drone-position';
    actions.append(locate, zoom);
    view.append(canvas, placeholder, overlay);
    root.append(heading, view, position);
    container.append(root);
    const card = {
      root,
      badge,
      locate,
      zoom,
      canvas,
      context: canvas.getContext('2d'),
      placeholder,
      overlay,
      position,
      streaming: false,
      frames: [],
      lastFrame: 0,
    };
    cards.set(name, card);
    return card;
  }

  const paintFrame = UavVideoFeed.paint;

  // 每架只保留最新帧、逐架解码；同一帧同时绘制监控墙卡片与分屏主画面。
  async function readFeed(current, url) {
    const pending = new Map(),
      drawing = new Set();
    const draw = async (name) => {
      if (drawing.has(name) || !pending.has(name)) return;
      drawing.add(name);
      const { bytes, captured, source } = pending.get(name);
      pending.delete(name);
      try {
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        try {
          if (feed !== current) return;
          const card = cards.get(name);
          if (card?.streaming && dialog.open && !card.root.hidden) paintFrame(card, bitmap);
          if (name === stageDrone && stageStreaming()) paintFrame(stagePreview, bitmap);
        } finally {
          bitmap.close();
        }
        const card = cards.get(name);
        current.lastFrame = Date.now();
        if (card) {
          card.lastFrame = current.lastFrame;
          card.frames.push([card.lastFrame, captured]);
          card.frames = card.frames.filter((frame) => card.lastFrame - frame[0] <= 1000);
          if (!card.overlay.hidden) {
            const delay = captured ? ` · ${Math.max(0, card.lastFrame - captured)} ms` : '';
            card.overlay.textContent = `${card.frames.length} fps${delay}${source === 'ue' ? ' · UE' : ''}`;
          }
        }
        stats.frames.push([current.lastFrame, captured, name]);
        if (stats.frames.length > 200000) stats.frames.splice(0, 100000);
      } catch {
      } finally {
        drawing.delete(name);
        if (pending.has(name) && !current.controller.signal.aborted) void draw(name);
      }
    };
    try {
      await UavVideoFeed.read(url, current.controller.signal, ({ bytes, captured, drone, source }) => {
        const name = drone ?? current.names[0];
        pending.set(name, { bytes, captured, source });
        stats.received++;
        void draw(name);
      });
    } catch (error) {
      note('stream-end', `${current.key}: ${current.controller.signal.aborted ? 'aborted' : error.message}`);
    }
    if (feed === current) {
      feed = null;
      for (const name of current.names) {
        const card = cards.get(name);
        if (card) showPlaceholder(card, '画面连接中断，正在重连…');
      }
    }
  }

  // 看得见的机单变了才重连；6 秒没有任何帧也重连。
  function syncFeed(names) {
    const wanted = [...new Set(names)].sort();
    const key = `${wanted.join(',')}|${video.mode}|${video.fps ?? ''}`;
    if (feed && (feed.key !== key || Date.now() - feed.lastFrame > 6000)) {
      feed.controller.abort();
      feed = null;
    }
    if (feed || !wanted.length) return;
    const controller = new AbortController();
    feed = { controller, key, names: wanted, lastFrame: Date.now() };
    const query = new URLSearchParams({ cameras: wanted.join(','), mode: video.mode });
    // 与城市一致：多架时不限总帧率（UE 每帧采一架轮换），单架默认 30。
    if (video.fps !== null) query.set('fps', video.fps);
    else if (wanted.length > 1) query.set('fps', '0');
    note('stream-start', key);
    void readFeed(feed, `/api/airsim/stream?${query}`);
  }

  function render() {
    const drones = connected ? records : [];
    const airborne = drones.filter((drone) => drone.airborne === true);
    renderStageCamera(drones, airborne);
    $('fleet-total').textContent = connected ? records.length : '—';
    $('fleet-active').textContent = connected ? airborne.length : '—';
    $('fleet-idle').textContent = connected
      ? records.filter((drone) => drone.available === true && drone.airborne !== true).length
      : '—';
    const connection = $('workspace-connection');
    const state = connected ? 'online' : 'offline';
    if (connection.dataset.state !== state) {
      connection.dataset.state = state;
      connection.textContent = connected ? '仿真已连接' : '仿真未连接';
    }
    for (const [id, value] of [
      ['workspace-airborne', airborne.length],
      ['workspace-fleet-total', records.length],
    ]) {
      const output = $(id);
      const text = connected ? String(value) : '—';
      if (output.textContent !== text) output.textContent = text;
    }
    $('fleet-tab-count').textContent = airborne.length;
    $('fleet-tab-count').hidden = !airborne.length;

    const wallOpen = dialog.open;
    roster.hidden = wallOpen;
    wall.hidden = !wallOpen;
    if (!wallOpen && !panel.hidden) renderFleetRoster(drones);

    const wallDrones = wallOpen ? (wallFilter.value === 'all' ? drones : airborne) : [];
    if (focused && !wallDrones.some((drone) => drone.name === focused)) focused = null;
    const selected = wallOpen ? focused : null;
    const count = selected ? 1 : wallDrones.length;
    panel.dataset.focused = String(!!focused);
    back.hidden = !focused;
    if (wallOpen) {
      setText(wallContext, selected || `${count} 路画面`);
      container.dataset.count = String(count);
      $('fleet-empty').hidden = count > 0;
      setText(
        $('fleet-empty-title'),
        !connected ? '等待仿真连接' : drones.length ? '当前没有飞行中的无人机' : '暂无无人机',
      );
      setText(
        $('fleet-empty-message'),
        !connected
          ? '请启动仿真以查看无人机实时画面。'
          : drones.length
            ? '切换到「全部无人机」可查看待命画面。'
            : '',
      );
    }

    const stageSource = stageStreaming() ? drones.find((drone) => drone.name === stageDrone) : null;
    const viewDrones = wallOpen ? wallDrones : stageSource ? [stageSource] : [];
    for (const [name, card] of cards) {
      if (!viewDrones.some((drone) => drone.name === name)) {
        stopStream(card, '正在连接机载画面…');
        card.root.remove();
        cards.delete(name);
      }
    }
    const streamNames = [];
    for (const [index, drone] of viewDrones.entries()) {
      const included = !selected || drone.name === selected;
      let card = cards.get(drone.name);
      if (!card && !included) continue;
      card ||= createCard(drone.name, drone.color);
      card.root.hidden = !included;
      if (wallOpen) {
        if (!selected && container.children[index] !== card.root) {
          container.insertBefore(card.root, container.children[index] || null);
        }
        setText(card.badge, flightState(drone));
        card.badge.dataset.active = String(drone.airborne === true);
        const hasPosition = located(drone);
        card.locate.disabled = !hasPosition || !window.liveMap?.isReady();
        if (hasPosition) {
          const [x, y, z] = drone.position_m;
          const speed = Number.isFinite(drone.speed_m_s) ? ` · ${drone.speed_m_s.toFixed(1)} m/s` : '';
          setText(card.position, `X ${x.toFixed(1)} · Y ${y.toFixed(1)} · Z ${z.toFixed(1)} m${speed}`);
        } else {
          setText(card.position, '正在校准位置…');
        }
      }
      if (included && !document.hidden) {
        card.streaming = true;
        streamNames.push(drone.name);
      } else if (card.streaming || !card.canvas.hidden) stopStream(card, '等待实时画面');
    }
    syncFeed(streamNames);
  }

  function disconnected() {
    connected = false;
    status.dataset.online = 'false';
    status.textContent = '仿真未连接';
    window.dispatchEvent(new CustomEvent('forest:fleet', { detail: { connected: false } }));
    window.liveMap?.setDrones([]);
    stopAll('等待仿真连接');
    render();
  }

  async function update() {
    clearTimeout(timer);
    stateRequest?.abort();
    const started = performance.now();
    const current = ++generation;
    if (location.protocol === 'file:') {
      status.textContent = '请通过本地 HTTP 服务打开';
      return;
    }
    if (!document.hidden) {
      const controller = new AbortController();
      stateRequest = controller;
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch('/api/airsim/state', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('读取实时状态失败');
        const data = await response.json();
        if (current !== generation) return;
        records = data.drones.map((drone, index) => ({
          ...drone,
          color: window.uavColorFor ? window.uavColorFor(drone.name, index) : colors[index % colors.length],
        }));
        updateFlightDrones(records.map((drone) => drone.name));
        connected = data.connected;
        if (connected) {
          status.dataset.online = 'true';
          status.textContent = '实时连接';
          status.title = data.coordinate_error || '';
          window.dispatchEvent(new CustomEvent('forest:fleet', { detail: data }));
          window.liveMap?.setDrones(records, data.session_id);
          render();
        } else disconnected();
      } catch (error) {
        if (current === generation) {
          note('state-error', error.message);
          disconnected();
        }
      } finally {
        clearTimeout(timeout);
        if (stateRequest === controller) stateRequest = null;
      }
    }
    const interval = connected && !document.hidden ? 150 : 700;
    if (current === generation) timer = setTimeout(update, Math.max(0, interval - (performance.now() - started)));
  }

  window.addEventListener('mission:reset', () => {
    stopAll('正在复位…');
    void update();
  });
  window.addEventListener('sidebar:change', render);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopAll('等待实时画面');
    else void update();
  });
  window.addEventListener('pagehide', () => {
    clearTimeout(timer);
    stateRequest?.abort();
    stopAll('');
  });
  void update();
})();
