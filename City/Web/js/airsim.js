'use strict';

(() => {
  const speed = defaultValue => ({
    label: '飞行速度上限', unit: '米/秒', defaultValue,
    description: '导航按设定速度飞行，低空巡查会按相机覆盖范围和取图耗时调速。'
  });
  const navigation = {
    max_height: {
      label: '导航高度上限', unit: '米', min: 15, defaultValue: 60,
      description: '相对当地地面，用于巡查、送药和处置航线。'
    },
    flight_speed: speed(30)
  };
  const tasks = {
    search: {...navigation,
      flight_height: {label: '低空巡查高度', unit: '米', defaultValue: 15}
    },
    monitor: {
      flight_height: {label: '监控高度下限', unit: '米', defaultValue: 200},
      flight_speed: speed(25)
    },
    pursuit: {flight_speed: navigation.flight_speed},
    delivery: navigation,
    response: navigation
  };
  if (typeof module === 'object' && module.exports) {
    module.exports = tasks;
    return;
  }

  const $ = id => document.getElementById(id);
  const colors = ['#c59cff', '#ff9ec7', '#8fe3ff', '#ffe08a', '#b8f28a'];
  const container = $('drone-cameras'), panel = $('uav-camera-panel'), status = $('airsim-status');
  const dialog = $('camera-dialog'), expand = $('camera-expand');
  const back = $('camera-back'), close = $('camera-close'), wallContext = $('camera-wall-context');
  const wallFilter = $('camera-wall-filter');
  const fleetBody = panel.querySelector('.fleet-body');
  const panelParent = panel.parentNode, panelNext = panel.nextSibling;
  const cards = new Map();
  const roster = $('fleet-roster'), rosterTable = $('fleet-table'), rosterBody = $('fleet-roster-rows');
  const rosterEmpty = $('fleet-roster-empty'), wall = $('fleet-wall'), rosterRows = new Map();
  const flightDialog = $('fleet-flight-dialog');
  const flightForm = $('fleet-flight-form'), flightDrone = $('fleet-flight-drone');
  const flightFields = $('fleet-flight-fields'), flightInputs = $('fleet-flight-inputs');
  const flightStatus = $('fleet-flight-status'), flightReset = $('fleet-flight-reset'), flightSave = $('fleet-flight-save');
  const flightParameters = Object.entries(navigation);
  const flightStorageKey = 'city-fleet-unified-flight-profiles';
  const flightDefaults = Object.fromEntries(flightParameters.map(([key, field]) => [key, field.defaultValue]));
  const flightProfiles = new Map(), flightDrafts = new Map();
  let flightNames = [];

  function storedFlightProfile(values) {
    return Object.fromEntries(flightParameters.flatMap(([key, field]) => {
      const value = values?.[key];
      return Number.isFinite(value) && value > 0 && value >= (field.min ?? 0) ? [[key, value]] : [];
    }));
  }

  function mergeTaskFlightProfiles(profiles) {
    // 多个旧任务保存过同一字段时，优先沿用区域巡查的值。
    const priority = ['response', 'delivery', 'pursuit', 'monitor', 'search'];
    return Object.assign({}, ...priority.map(task => storedFlightProfile(profiles?.[task])));
  }

  try {
    const saved = JSON.parse(localStorage.getItem(flightStorageKey));
    let profiles;
    if (saved) {
      Object.assign(flightDefaults, storedFlightProfile(saved.defaults));
      profiles = saved.by_drone || {};
    } else {
      const previousDefaults = JSON.parse(localStorage.getItem('city-fleet-task-flight-defaults'));
      const previousProfiles = JSON.parse(localStorage.getItem('city-fleet-task-flight-profiles'));
      Object.assign(flightDefaults, mergeTaskFlightProfiles(previousDefaults));
      profiles = previousProfiles
        ? Object.fromEntries(Object.entries(previousProfiles).map(([name, profile]) => [name, mergeTaskFlightProfiles(profile)]))
        : JSON.parse(localStorage.getItem('city-fleet-flight-profiles')) || {};
    }
    for (const [name, profile] of Object.entries(profiles)) {
      const values = storedFlightProfile(profile);
      if (Object.keys(values).length) flightProfiles.set(name, values);
    }
  } catch { /* 本地存储不可用时仍可编辑当前页面。 */ }

  window.getMissionFlightSettings = () => ({...flightDefaults, by_drone: Object.fromEntries(flightProfiles)});

  const inputs = flightParameters.map(([key, field]) => {
    const row = document.createElement('div');
    const label = document.createElement('label');
    const title = document.createElement('span');
    title.textContent = field.label;
    const control = document.createElement('span');
    control.className = 'fleet-flight-input';
    const input = document.createElement('input');
    Object.assign(input, {name: key, type: 'number', min: field.min ?? 0, step: 'any', required: true});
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
    flightStatus.textContent = !name ? '连接仿真后可选择无人机'
      : draft ? '有未保存的修改' : '保存后用于新提交的任务';
  }

  function loadFlightDrones() {
    const previous = flightDrone.value;
    const choices = [...new Set([...flightNames, ...flightProfiles.keys()])];
    const options = choices.map(name => new Option(name, name));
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
      localStorage.setItem(flightStorageKey, JSON.stringify({
        defaults: flightDefaults, by_drone: Object.fromEntries(flightProfiles)
      }));
      flightStatus.textContent = message;
    } catch { flightStatus.textContent = '参数已应用到当前页面'; }
  }

  $('fleet-flight-open').onclick = () => flightDialog.showModal();
  $('fleet-flight-close').onclick = () => flightDialog.close();
  flightDrone.onchange = loadFlightProfile;
  flightFields.oninput = event => {
    event.target.setCustomValidity('');
    flightDrafts.set(flightDrone.value, Object.fromEntries(inputs.map(input => [input.name, input.value])));
    flightStatus.textContent = '有未保存的修改';
    flightSave.disabled = flightReset.disabled = false;
  };
  flightForm.onsubmit = event => {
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
    flightProfiles.set(name, Object.fromEntries(inputs.map(input => [input.name, input.valueAsNumber])));
    flightDrafts.delete(name);
    storeFlightProfiles(name + ' 参数已保存');
  };
  flightReset.onclick = () => {
    const name = flightDrone.value;
    flightDrafts.delete(name);
    flightProfiles.delete(name);
    storeFlightProfiles(name + ' 已恢复默认');
  };
  loadFlightDrones();
  let records = [], connected = false, focused = null, wallOpener = null;
  let stateRequest = null, timer, generation = 0;
  const params = new URLSearchParams(location.search);
  const video = {mode: params.get('mode') || 'capture', fps: params.get('fps')};
  const stats = window.__videoStats = {frames: [], received: 0, events: []};
  const note = (event, detail = '') => {
    stats.events.push([Date.now(), event, String(detail)]);
    if (stats.events.length > 2000) stats.events.shift();
  };
  const stage = $('workspace-stage'), stagePanel = $('stage-camera'), stageSelect = $('stage-camera-drone');
  const stageRole = $('stage-camera-role'), stageLocate = $('stage-camera-locate'), stageExpand = $('stage-camera-expand');
  const stageSwitch = $('stage-view-switch'), showMap = $('stage-show-map'), showCamera = $('stage-show-camera');
  const droneView = $('stage-drone-view'), pursuitView = $('stage-pursuit-view'), pursuitButton = $('stage-pursuit');
  const stageCanvas = $('stage-camera-image');
  const stagePreview = {canvas: stageCanvas, context: stageCanvas.getContext('2d'), placeholder: $('stage-camera-message')};
  const narrowStage = matchMedia('(max-width: 1000px)');
  // 宽屏（右栏在侧边）时机载画面放在右栏"机队"页顶部，可收起；放大时回到主视图与地图并排。
  const railDock = matchMedia('(min-width: 1200px)');
  const stageSlot = $('fleet-stage-slot'), stageCollapse = $('stage-camera-collapse');
  const stageContent = stage.querySelector('.stage-content');
  const collapseKey = 'city-stage-camera-collapsed';
  let stageCollapsed = false;
  try { stageCollapsed = localStorage.getItem(collapseKey) === '1'; } catch {}
  let stageDrone, requestedDrone, stageMissionId;
  let stageChoices = [], stageRoles = new Map(), stageOptionsKey;
  let pursuitAvailable = false, pursuitSelected = false;
  const stageDocked = () => railDock.matches && !stage.hasAttribute('data-camera-expanded');
  // 放在右栏时：切到其他标签页、或收起了（追踪画面不受收起影响）就不拉画面。
  const stageDockHidden = () => stageDocked() && (panel.hidden || (stageCollapsed && !pursuitSelected));
  const stageShowingVideo = () => !document.hidden && !dialog.open && !stageDockHidden() &&
    (!narrowStage.matches || stage.dataset.stageView === 'camera');
  const stageStreaming = () => !!stageDrone && !pursuitSelected && stageShowingVideo();
  const manualFlights = new Map();
  let standbyMonitors = [];
  let returningDrones = new Set(), lastFlying = null;
  const droneRole = name => window.pursuitView?.roleFor(name) || manualFlights.get(name)?.role || stageRoles.get(name) ||
    (standbyMonitors.includes(name) ? '监控机' : undefined);
  // 机队列表和画面下拉菜单共用的状态与先后顺序。
  const flightGroups = {active: '执行任务', returning: '返航中', monitor: '高空监控', preparing: '准备中', idle: '待命'};
  const flightLabels = {active: '飞行中', returning: '返航中', monitor: '监控中', preparing: '准备中', idle: '待命'};
  const groupOrder = Object.keys(flightGroups);
  function flightGroup(drone) {
    if (!drone.airborne) return drone.available ? 'idle' : 'preparing';
    if (returningDrones.has(drone.name) || manualFlights.get(drone.name)?.returning) return 'returning';
    return droneRole(drone.name) === '监控机' ? 'monitor' : 'active';
  }
  const byFlightGroup = drones => [...drones].sort((a, b) =>
    groupOrder.indexOf(flightGroup(a)) - groupOrder.indexOf(flightGroup(b)) || a.name.localeCompare(b.name));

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
    try { localStorage.setItem(collapseKey, collapsed ? '1' : '0'); } catch {}
    placeStageCamera();
  }

  function expandStageCamera(expanded) {
    stage.toggleAttribute('data-camera-expanded', expanded);
    const label = expanded ? (railDock.matches ? '放回右栏' : '还原机载画面大小') : '放大机载画面';
    stageExpand.setAttribute('aria-pressed', String(expanded));
    stageExpand.setAttribute('aria-label', label);
    stageExpand.title = label;
    placeStageCamera();
  }

  // 放大后地图与画面之间的分隔线：拖动或方向键调宽度，双击恢复默认（地图 1/3），比例存本机（/shared/js/splitters.js）。
  UavSplitters.share({splitter: $('stage-splitter'), content: stageContent, key: 'city-stage-map-share'});

  function showPlaceholder(view, message) {
    view.canvas.hidden = true;
    view.placeholder.hidden = false;
    if (view.placeholder.textContent !== message) view.placeholder.textContent = message;
  }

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

  // 优先显示执行任务/飞行中的无人机；全部待命时显示一架待命机（12-17 用户定）。
  // 只看实际在飞的，已返航的不再占着画面；手动选的那架落地后，或它待命时有别的飞机起飞，恢复自动切换（12-22）。
  function renderStageCamera(drones, airborne) {
    const previous = stageDrone;
    if (connected) {
      const names = drones.map(drone => drone.name);
      stageChoices = names;
      renderStageOptions(drones);
      const flying = new Set(airborne.map(drone => drone.name));
      const tookOff = !!lastFlying && [...flying].some(name => !lastFlying.has(name));
      if (!names.includes(requestedDrone) || !flying.has(requestedDrone) && (tookOff || lastFlying?.has(requestedDrone)))
        requestedDrone = undefined;
      if (tookOff && !fleetBody.matches(':hover')) fleetBody.scrollTop = 0;
      lastFlying = flying;
      const inGroup = group => airborne.filter(drone => flightGroup(drone) === group).map(drone => drone.name);
      const roleRank = ['巡查机', '送药机', '处置机'];
      const rank = name => roleRank.includes(droneRole(name)) ? roleRank.indexOf(droneRole(name)) : roleRank.length;
      const working = inGroup('active').sort((a, b) => rank(a) - rank(b)), returning = inGroup('returning');
      // 正在看的那架还在执行或返航就不切走。
      const preferred = [working.includes(previous) || returning.includes(previous) ? [previous] : [],
        working, returning, inGroup('monitor')].find(group => group.length);
      // 全部待命时选定后保持不变，位置偶尔短暂缺失不切机；首选有位置的一架。
      const standby = names.includes(previous) ? previous :
        drones.find(located)?.name || names[0];
      stageDrone = requestedDrone || (preferred ? (preferred.includes(previous) ? previous : preferred[0]) : standby);
    }
    const showVideo = !!stageDrone || pursuitSelected;
    stagePanel.hidden = stageSwitch.hidden = !showVideo;
    stage.toggleAttribute('data-camera', showVideo);
    placeStageCamera();
    droneView.hidden = pursuitSelected || !stageDrone;
    pursuitView.hidden = !pursuitSelected;
    pursuitButton.hidden = !pursuitAvailable;
    const pursuitPressed = String(pursuitSelected);
    if (pursuitButton.getAttribute('aria-pressed') !== pursuitPressed)
      pursuitButton.setAttribute('aria-pressed', pursuitPressed);
    const cameraLabel = pursuitSelected ? '追踪画面' : '机载画面';
    if (showCamera.textContent !== cameraLabel) showCamera.textContent = cameraLabel;
    window.pursuitView?.setVisible(pursuitSelected && stageShowingVideo());
    window.liveMap?.setCameraDrone(pursuitSelected ? undefined : stageDrone);
    if (stageDrone !== previous) {
      stageCanvas.setAttribute('aria-label', `${stageDrone || '无人机'} 第三人称实时画面`);
      showPlaceholder(stagePreview, '正在连接机载画面…');
    }
    if (!stageDrone) {
      if (!showVideo && stage.dataset.stageView !== 'map') setStageView('map');
      if (!showVideo && stage.hasAttribute('data-camera-expanded')) expandStageCamera(false);
      return;
    }
    if (stageSelect.value !== stageDrone && !selectOpen()) stageSelect.value = stageDrone;
    stageSelect.disabled = !connected;
    stageLocate.disabled = !connected || !window.liveMap?.isReady() ||
      !located(drones.find(drone => drone.name === stageDrone));
    const stageRecord = drones.find(drone => drone.name === stageDrone);
    const state = stageRecord ? flightGroup(stageRecord) : 'idle';
    if (stageSelect.dataset.state !== state) stageSelect.dataset.state = state;
    // 落地后只显示待命，不再沿用上一趟的角色。
    const flightRole = stageRecord?.airborne && droneRole(stageDrone);
    const role = !flightRole ? stageRecord ? flightLabels[state] : ''
      : state === 'returning' ? `${flightRole} · ${flightLabels[state]}` : flightRole;
    if (stageRole.textContent !== role) stageRole.textContent = role;
    if (!connected) showPlaceholder(stagePreview, '仿真连接中断，正在重连…');
  }

  function selectStageDrone(name) {
    if (!connected || !stageChoices.includes(name)) return;
    requestedDrone = name;
    pursuitSelected = false;
    if (narrowStage.matches) setStageView('camera');
    if (stageCollapsed) collapseStageCamera(false);
    render();
  }

  setStageView('map');
  showMap.onclick = () => { setStageView('map'); render(); };
  showCamera.onclick = () => { setStageView('camera'); render(); };
  stageSelect.onchange = () => selectStageDrone(stageSelect.value);
  stageLocate.onclick = () => locateDrone(stageDrone, 2);
  stageExpand.onclick = () => { expandStageCamera(!stage.hasAttribute('data-camera-expanded')); render(); };
  stageCollapse.onclick = () => { collapseStageCamera(!stageCollapsed); render(); };
  narrowStage.addEventListener('change', () => {
    if (narrowStage.matches) expandStageCamera(false);
    render();
  });
  railDock.addEventListener('change', () => { expandStageCamera(stage.hasAttribute('data-camera-expanded')); render(); });
  // 右栏换标签页：离开"机队"页就停画面，回来再拉。
  window.addEventListener('sidebar:change', () => render());
  window.addEventListener('workspace:show-map', () => {
    if (stage.dataset.stageView === 'camera') { setStageView('map'); render(); }
  });
  window.addEventListener('map:drone', ({detail: name}) => selectStageDrone(name));
  window.addEventListener('workspace:pursuit', ({detail}) => {
    pursuitAvailable = !!detail?.pursuit;
    if (!pursuitAvailable) pursuitSelected = false;
    render();
  });
  function openPursuit(toggle = false) {
    if (!pursuitAvailable) return;
    pursuitSelected = !(toggle && pursuitSelected && stageShowingVideo());
    if (narrowStage.matches) setStageView('camera');
    render();
    if (pursuitSelected) {
      if (narrowStage.matches) stage.scrollIntoView({block: 'start'});
      pursuitView.focus({preventScroll: true});
    }
  }
  window.addEventListener('workspace:show-pursuit', () => openPursuit());
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-open-pursuit]');
    if (trigger) openPursuit(trigger === pursuitButton);
  });
  $('stage-pursuit-close').onclick = () => {
    pursuitSelected = false;
    render();
    pursuitButton.focus({preventScroll: true});
  };
  window.addEventListener('abnormal:flight', ({detail}) => {
    if (detail.role) manualFlights.set(detail.drone, detail);
    else manualFlights.delete(detail.drone);
    render();
  });
  // 归档只结束上一轮记录，手动派出的飞机和画面不受影响。
  window.addEventListener('mission:reset', ({detail}) => { if (!detail?.archived) manualFlights.clear(); });
  window.addEventListener('mission:standby', ({detail}) => { standbyMonitors = detail; });
  window.addEventListener('workspace:mission', ({detail: mission}) => {
    if (stageMissionId !== mission?.mission_id) requestedDrone = undefined;
    stageMissionId = mission?.mission_id;
    stageRoles = new Map();
    returningDrones = new Set([...(mission?.rescues || []), ...(mission?.responses || [])]
      .filter(action => ['returning', 'recovering'].includes(action.status) ||
        action.status === 'responding' && action.phase === 'returning').map(action => action.drone_id));
    for (const task of mission?.tasks || []) {
      if (task.monitor?.drone_id && ['flying', 'hovering'].includes(task.monitor.status))
        stageRoles.set(task.monitor.drone_id, '监控机');
      for (const name of [task.drone_id, ...(task.drone_ids || [])]) {
        if (name) stageRoles.set(name, '巡查机');
      }
    }
    for (const drone of mission?.traffic?.pursuit?.drone_states || []) {
      if (drone.phase === 'returning') returningDrones.add(drone.name);
    }
    for (const action of mission?.rescues || []) {
      if (action.drone_id && ['dispatching', 'delivering', 'returning', 'recovering'].includes(action.status))
        stageRoles.set(action.drone_id, '送药机');
    }
    for (const action of mission?.responses || []) {
      if (action.drone_id && ['dispatching', 'responding', 'recovering'].includes(action.status))
        stageRoles.set(action.drone_id, '处置机');
    }
    render();
  });

  // 整个页面只保留一条视频连接：主画面那一架，或监控墙当前滚动可见的几架，合并在同一条流里。
  // 浏览器对同一地址最多 6 个连接，原来逐架开流时，超过 5 架就会挤掉状态轮询，
  // 4 秒超时后判为断线、清空监控墙再重连，表现为滚动时弹回顶部。
  let feed = null;
  const visibleCards = new Set();
  let visibilityTimer = 0;
  const cardObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) visibleCards.add(entry.target.dataset.drone);
      else visibleCards.delete(entry.target.dataset.drone);
    }
    clearTimeout(visibilityTimer);
    visibilityTimer = setTimeout(render, 150);
  }, {root: fleetBody, rootMargin: '24px 0px'});

  function cardPlaceholder(card, message) {
    showPlaceholder(card, message);
    if (card.root.dataset.drone === stageDrone) {
      showPlaceholder(stagePreview, connected ? message : '仿真连接中断，正在重连…');
    }
  }
  function stopFeed(message) {
    if (!feed) return;
    const old = feed; feed = null; old.controller.abort();
    if (message === undefined) return;
    for (const name of old.names) {
      const card = cards.get(name);
      if (card) cardPlaceholder(card, message);
    }
  }
  function stopAll(message) {
    stopFeed();
    for (const card of cards.values()) cardPlaceholder(card, message);
  }
  function openMonitor(name = null, opener = expand) {
    focused = name;
    if (!dialog.open) {
      wallOpener = opener;
      dialog.append(panel);
      dialog.showModal();
      expand.setAttribute('aria-expanded', 'true');
    }
    render();
    fleetBody.scrollTop = 0;
    if (focused) back.focus();
  }
  expand.onclick = () => openMonitor();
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
    panelParent.insertBefore(panel, panelNext); focused = null;
    expand.setAttribute('aria-expanded', 'false');
    render();
    wallOpener?.focus({preventScroll: true});
    wallOpener = null;
  });

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function located(drone) {
    const position = drone?.position_m;
    return Array.isArray(position) && position.length === 3 && position.every(Number.isFinite);
  }

  function flightState(drone) {
    if (drone.airborne && standbyMonitors.includes(drone.name)) return '悬停待命';
    return flightLabels[flightGroup(drone)];
  }

  function locateDrone(name, scale) {
    if (dialog.open) dialog.close();
    window.dispatchEvent(new Event('workspace:show-map'));
    window.liveMap?.centerDrone(name, scale);
  }

  function createRosterRow({name, color}) {
    const row = document.createElement('tr');
    row.dataset.drone = name;
    row.style.setProperty('--drone-color', color);
    row.innerHTML = '<th scope="row"><span class="fleet-identity"></span><span class="fleet-role" hidden></span></th>' +
      '<td class="fleet-state"></td><td class="fleet-telemetry"></td>' +
      '<td class="fleet-operations"><div class="fleet-row-actions">' +
      '<button type="button" data-locate>定位</button><button type="button" class="drone-show-stage"></button></div></td>';
    row.querySelector('.fleet-identity').textContent = name;
    const locate = row.querySelector('[data-locate]'), showInStage = row.querySelector('.drone-show-stage');
    locate.setAttribute('aria-label', `定位 ${name}`);
    locate.onclick = () => locateDrone(name, 2);
    showInStage.setAttribute('aria-label', `在任务视图查看 ${name} 画面`);
    showInStage.onclick = () => {
      selectStageDrone(name);
      if (narrowStage.matches) {
        stage.scrollIntoView({block: 'start'});
        stageSelect.focus({preventScroll: true});
      }
    };
    const entry = {row, role: row.querySelector('.fleet-role'), state: row.cells[1], speed: row.cells[2], locate, showInStage};
    rosterRows.set(name, entry);
    return entry;
  }

  function renderFleetRoster(drones) {
    rosterEmpty.hidden = !!drones.length;
    rosterTable.hidden = !drones.length;
    setText(rosterEmpty, connected ? '暂无在线无人机' : '等待仿真连接');
    const names = new Set(drones.map(drone => drone.name));
    for (const [name, {row}] of rosterRows) {
      if (!names.has(name)) { row.remove(); rosterRows.delete(name); }
    }
    for (const [index, drone] of byFlightGroup(drones).entries()) {
      const entry = rosterRows.get(drone.name) || createRosterRow(drone);
      if (rosterBody.children[index] !== entry.row)
        rosterBody.insertBefore(entry.row, rosterBody.children[index] || null);
      const current = !pursuitSelected && drone.name === stageDrone;
      const role = drone.airborne || !drone.available ? droneRole(drone.name) : null;
      const hasPosition = located(drone);
      entry.row.toggleAttribute('data-camera-current', current);
      entry.role.hidden = !role;
      setText(entry.role, role || '');
      entry.state.dataset.state = flightGroup(drone);
      setText(entry.state, flightState(drone));
      setText(entry.speed, Number.isFinite(drone.speed_m_s) ? drone.speed_m_s.toFixed(1) : '—');
      // 世界坐标只供排查，停在“定位”上才显示。
      entry.locate.title = hasPosition ? 'X / Y / Z：' + drone.position_m.map(value => value.toFixed(1)).join(' / ') + ' m' : '';
      entry.locate.disabled = !hasPosition || !window.liveMap?.isReady();
      if (entry.showInStage.getAttribute('aria-pressed') !== String(current))
        entry.showInStage.setAttribute('aria-pressed', String(current));
      setText(entry.showInStage, current ? '主画面' : '查看画面');
    }
  }

  function createCard(name, color) {
    const root = document.createElement('article'); root.className = 'drone-card'; root.dataset.drone = name;
    root.style.setProperty('--drone-color', color);
    const heading = document.createElement('div'); heading.className = 'drone-heading';
    const title = document.createElement('strong'); title.textContent = name;
    const badge = document.createElement('span'); badge.className = 'drone-state';
    const locate = document.createElement('button'); locate.type = 'button'; locate.textContent = '定位';
    locate.setAttribute('aria-label', `定位 ${name}`);
    locate.onclick = () => locateDrone(name);
    const actions = document.createElement('div'); actions.className = 'drone-actions';
    heading.append(title, badge, actions);
    const view = document.createElement('div'); view.className = 'camera-view';
    const canvas = document.createElement('canvas'); canvas.hidden = true;
    canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', `${name} 第三人称实时画面`);
    const placeholder = document.createElement('div'); placeholder.className = 'camera-placeholder';
    placeholder.textContent = '正在连接画面…';
    const overlay = document.createElement('div'); overlay.className = 'camera-stats'; overlay.hidden = params.get('stats') !== '1';
    const zoom = document.createElement('button'); zoom.type = 'button'; zoom.className = 'drone-zoom';
    zoom.textContent = '放大'; zoom.setAttribute('aria-label', `放大 ${name} 画面`); zoom.onclick = () => openMonitor(name, zoom);
    const position = document.createElement('p'); position.className = 'drone-position';
    actions.append(locate, zoom);
    view.append(canvas, placeholder, overlay); root.append(heading, view, position); container.append(root);
    const card = {root, badge, locate, zoom, canvas, context: canvas.getContext('2d'), placeholder, overlay, position,
      pending: null, drawing: false, frames: [], lastFrame: 0};
    cards.set(name, card); cardObserver.observe(root); return card;
  }
  const paintFrame = UavVideoFeed.paint;
  // 每张卡片独立解码，只保留最新帧；多机画面互不覆盖。
  async function drawCard(card, name) {
    if (card.drawing || !card.pending) return;
    card.drawing = true;
    const {bytes, captured} = card.pending; card.pending = null;
    try {
      const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/jpeg'}));
      try {
        if (cards.get(name) !== card) return;
        if (dialog.open && !card.root.hidden) paintFrame(card, bitmap);
        if (name === stageDrone && stageStreaming()) paintFrame(stagePreview, bitmap);
      } finally { bitmap.close(); }
      card.lastFrame = Date.now();
      card.frames.push([card.lastFrame, captured]);
      card.frames = card.frames.filter(frame => card.lastFrame - frame[0] <= 1000);
      stats.frames.push([card.lastFrame, captured, name]);
      if (stats.frames.length > 200000) stats.frames.splice(0, 100000);
      if (!card.overlay.hidden) {
        const delay = captured ? ` · ${Math.max(0, card.lastFrame - captured)} ms` : '';
        card.overlay.textContent = `${card.frames.length} fps${delay}`;
      }
    } catch {} finally {
      card.drawing = false;
      if (card.pending && cards.get(name) === card) void drawCard(card, name);
    }
  }
  async function readFeed(current, url) {
    const {controller, names} = current;
    try {
      await UavVideoFeed.read(url, controller.signal, ({bytes, captured, drone}) => {
        stats.received++;
        // 旧版服务不带 X-Drone，只会按 camera 参数传一架。
        const name = drone ?? (names.length === 1 ? names[0] : null);
        const card = name && names.includes(name) ? cards.get(name) : null;
        if (!card) return;
        current.lastFrame = Date.now();
        card.pending = {bytes, captured};
        void drawCard(card, name);
      });
    } catch (error) { note('stream-end', `${current.key}: ${controller.signal.aborted ? 'aborted' : error.message}`); }
    if (feed === current) stopFeed('画面连接中断，正在重连…');
  }
  function updateFeed(names) {
    const key = names.join(',');
    if (feed?.key === key && Date.now() - feed.lastFrame <= 6000) return;
    if (feed) stopFeed(feed.key === key ? '正在重新连接画面…' : undefined);
    if (!names.length) return;
    const current = feed = {controller: new AbortController(), key, names, lastFrame: Date.now()};
    const query = new URLSearchParams({cameras: key, camera: names[0], mode: video.mode});
    // 单路沿用默认 30 帧；多路（监控墙）放开总量，UE 每帧都出图、各路轮流分（12-17 用户定，PIE 实测见 drone-video.md）。
    if (video.fps !== null) query.set('fps', video.fps);
    else if (names.length > 1) query.set('fps', '0');
    note('stream-start', key); void readFeed(current, `/api/airsim/stream?${query}`);
  }

  function render() {
    const drones = connected ? records : [];
    const airborne = drones.filter(drone => drone.airborne === true);
    renderStageCamera(drones, airborne);
    $('fleet-total').textContent = connected ? records.length : '—';
    $('fleet-active').textContent = connected ? airborne.length : '—';
    $('fleet-idle').textContent = connected ? records.filter(drone => drone.available === true && drone.airborne !== true).length : '—';
    const connection = $('workspace-connection');
    const state = connected ? 'online' : 'offline';
    if (connection.dataset.state !== state) {
      connection.dataset.state = state;
      connection.textContent = connected ? '仿真已连接' : '仿真未连接';
    }
    for (const [id, value] of [['workspace-airborne', airborne.length], ['workspace-fleet-total', records.length]]) {
      const output = $(id);
      const text = connected ? String(value) : '—';
      if (output.textContent !== text) output.textContent = text;
    }
    $('fleet-tab-count').textContent = airborne.length; $('fleet-tab-count').hidden = !airborne.length;
    const wallOpen = dialog.open;
    roster.hidden = wallOpen;
    wall.hidden = !wallOpen;
    if (!wallOpen && !panel.hidden) renderFleetRoster(drones);
    const wallDrones = wallOpen ? (wallFilter.value === 'all' ? drones : airborne) : [];
    if (focused && !wallDrones.some(drone => drone.name === focused)) focused = null;
    const selected = wallOpen ? focused : null;
    const count = selected ? 1 : wallDrones.length;
    panel.dataset.focused = String(!!focused);
    back.hidden = !focused;
    if (wallOpen) {
      setText(wallContext, selected || `${count} 路画面`);
      container.dataset.count = String(count);
      $('fleet-empty').hidden = count > 0;
      setText($('fleet-empty-title'), !connected ? '等待仿真连接' : drones.length ? '当前没有飞行中的无人机' : '暂无无人机');
      setText($('fleet-empty-message'), !connected ? '请启动仿真以查看机载画面。' :
        drones.length ? '切换到「全部无人机」可查看待命画面。' : '');
    }
    const stageSource = stageStreaming() ? drones.find(drone => drone.name === stageDrone) : null;
    const viewDrones = stageSource ? [stageSource] : wallDrones;
    for (const [name, card] of cards) {
      if (!viewDrones.some(drone => drone.name === name)) {
        cardPlaceholder(card, '正在连接机载画面…');
        cardObserver.unobserve(card.root); visibleCards.delete(name); card.root.remove(); cards.delete(name);
      }
    }
    const streamNames = [];
    for (const [index, drone] of viewDrones.entries()) {
      const included = !selected || drone.name === selected;
      let card = cards.get(drone.name);
      if (!card && !included) continue;
      card ||= createCard(drone.name, drone.color); card.root.hidden = !included;
      if (wallOpen) {
        if (!selected && container.children[index] !== card.root)
          container.insertBefore(card.root, container.children[index] || null);
        setText(card.badge, flightState(drone));
        card.badge.dataset.active = String(drone.airborne === true);
        const hasPosition = located(drone);
        card.locate.disabled = !hasPosition || !window.liveMap?.isReady();
        if (hasPosition) {
          const [x, y, z] = drone.position_m;
          const speed = Number.isFinite(drone.speed_m_s) ? ` · ${drone.speed_m_s.toFixed(1)} m/s` : '';
          setText(card.position, `X ${x.toFixed(1)} · Y ${y.toFixed(1)} · Z ${z.toFixed(1)} m${speed}`);
        } else setText(card.position, '正在校准位置…');
      }
      // 划出视野的卡片停流，保留最后一帧；监控墙一次只拉可见的几架，帧率也不被摊薄。
      if (included && (stageSource || visibleCards.has(drone.name))) streamNames.push(drone.name);
    }
    updateFeed(document.hidden ? [] : streamNames);
  }

  function disconnected() {
    connected = false; status.dataset.online = 'false'; status.textContent = '仿真未连接';
    window.liveMap?.setDrones([]); stopAll('等待仿真连接'); render();
  }
  async function update() {
    clearTimeout(timer); stateRequest?.abort();
    const started = performance.now();
    const current = ++generation;
    if (location.protocol === 'file:') { status.textContent = '请通过本地 HTTP 服务打开'; return; }
    if (!document.hidden) {
      const controller = new AbortController(); stateRequest = controller;
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch('/api/airsim/state?capture=false', {cache: 'no-store', signal: controller.signal});
        if (!response.ok) throw new Error('读取实时状态失败');
        const data = await response.json();
        if (current !== generation) return;
        records = data.drones.map((drone, index) => ({...drone, color: colors[index % colors.length]}));
        updateFlightDrones(records.map(drone => drone.name));
        connected = data.connected;
        if (connected) {
          status.dataset.online = 'true'; status.textContent = '实时连接'; status.title = data.coordinate_error || '';
          window.liveMap?.setDrones(records, data.session_id); render();
        } else disconnected();
      } catch (error) { if (current === generation) { note('state-error', error.message); disconnected(); } }
      finally { clearTimeout(timeout); if (stateRequest === controller) stateRequest = null; }
    }
    const interval = connected && !document.hidden ? 150 : 700;
    if (current === generation) timer = setTimeout(update, Math.max(0, interval - (performance.now() - started)));
  }
  window.addEventListener('mission:reset', ({detail}) => {
    if (!detail?.archived) { stopAll('正在复位…'); void update(); }
  });
  window.addEventListener('sidebar:change', render);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopAll('等待实时画面'); window.pursuitView?.setVisible(false); }
    else void update();
  });
  window.addEventListener('pagehide', () => {
    clearTimeout(timer); stateRequest?.abort(); stopAll(''); window.pursuitView?.setVisible(false);
  });
  void update();
})();
