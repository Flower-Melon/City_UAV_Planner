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
  const colors = ['#e6553f', '#237fc1', '#1b9c78', '#925bcc', '#d89120'];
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
  const HEADER_END = new Uint8Array([13, 10, 13, 10]);
  const stage = $('workspace-stage'), stagePanel = $('stage-camera'), stageSelect = $('stage-camera-drone');
  const stageRole = $('stage-camera-role'), stageLocate = $('stage-camera-locate'), stageExpand = $('stage-camera-expand');
  const stageSwitch = $('stage-view-switch'), showMap = $('stage-show-map'), showCamera = $('stage-show-camera');
  const droneView = $('stage-drone-view'), pursuitView = $('stage-pursuit-view'), pursuitButton = $('stage-pursuit');
  const stageCanvas = $('stage-camera-image');
  const stagePreview = {canvas: stageCanvas, context: stageCanvas.getContext('2d'), placeholder: $('stage-camera-message')};
  const narrowStage = matchMedia('(max-width: 1000px)');
  let stageDrone, requestedDrone, stageMissionId;
  let stageChoices = [], stageRoles = new Map();
  let pursuitAvailable = false, pursuitSelected = false;
  const stageShowingVideo = () => !document.hidden && !dialog.open &&
    (!narrowStage.matches || stage.dataset.stageView === 'camera');
  const stageStreaming = () => !!stageDrone && !pursuitSelected && stageShowingVideo();
  const droneRole = name => window.pursuitView?.roleFor(name) || stageRoles.get(name);

  function setStageView(view) {
    stage.dataset.stageView = view;
    showMap.setAttribute('aria-pressed', String(view === 'map'));
    showCamera.setAttribute('aria-pressed', String(view === 'camera'));
  }

  function expandStageCamera(expanded) {
    stage.toggleAttribute('data-camera-expanded', expanded);
    const label = expanded ? '还原机载画面大小' : '放大机载画面';
    stageExpand.setAttribute('aria-pressed', String(expanded));
    stageExpand.setAttribute('aria-label', label);
    stageExpand.title = label;
  }

  function showPlaceholder(view, message) {
    view.canvas.hidden = true;
    view.placeholder.hidden = false;
    if (view.placeholder.textContent !== message) view.placeholder.textContent = message;
  }

  function renderStageCamera(airborne) {
    const previous = stageDrone;
    if (connected) {
      const names = airborne.map(drone => drone.name);
      if (names.length !== stageChoices.length || names.some((name, index) => name !== stageChoices[index])) {
        stageChoices = names;
        stageSelect.replaceChildren(...names.map(name => new Option(name, name)));
      }
      if (!names.includes(requestedDrone)) requestedDrone = undefined;
      const ranked = ['巡查机', '送药机', '处置机', '监控机'].map(role =>
        names.filter(name => stageRoles.get(name) === role));
      const preferred = ranked.find(group => group.length) || names;
      stageDrone = requestedDrone || (preferred.includes(previous) ? previous : preferred[0]);
    }
    const showVideo = !!stageDrone || pursuitSelected;
    stagePanel.hidden = stageSwitch.hidden = !showVideo;
    stage.toggleAttribute('data-camera', showVideo);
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
    if (stageSelect.value !== stageDrone) stageSelect.value = stageDrone;
    stageSelect.disabled = !connected;
    stageLocate.disabled = !connected || !window.liveMap?.isReady() ||
      !located(airborne.find(drone => drone.name === stageDrone));
    const role = droneRole(stageDrone) || '飞行中';
    if (stageRole.textContent !== role) stageRole.textContent = role;
    if (!connected) showPlaceholder(stagePreview, '仿真连接中断，正在重连…');
  }

  function selectStageDrone(name) {
    if (!connected || !stageChoices.includes(name)) return;
    requestedDrone = name;
    pursuitSelected = false;
    if (narrowStage.matches) setStageView('camera');
    render();
  }

  setStageView('map');
  showMap.onclick = () => { setStageView('map'); render(); };
  showCamera.onclick = () => { setStageView('camera'); render(); };
  stageSelect.onchange = () => selectStageDrone(stageSelect.value);
  stageLocate.onclick = () => locateDrone(stageDrone, 2);
  stageExpand.onclick = () => expandStageCamera(!stage.hasAttribute('data-camera-expanded'));
  narrowStage.addEventListener('change', () => {
    if (narrowStage.matches) expandStageCamera(false);
    render();
  });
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
  window.addEventListener('workspace:mission', ({detail: mission}) => {
    if (stageMissionId !== mission?.mission_id) requestedDrone = undefined;
    stageMissionId = mission?.mission_id;
    stageRoles = new Map();
    for (const task of mission?.tasks || []) {
      if (task.monitor?.drone_id) stageRoles.set(task.monitor.drone_id, '监控机');
      for (const name of [task.drone_id, ...(task.drone_ids || [])]) {
        if (name) stageRoles.set(name, '巡查机');
      }
    }
    for (const action of mission?.rescues || []) {
      if (action.drone_id && ['dispatching', 'delivering', 'returning'].includes(action.status))
        stageRoles.set(action.drone_id, '送药机');
    }
    for (const action of mission?.responses || []) {
      if (action.drone_id && ['dispatching', 'responding'].includes(action.status))
        stageRoles.set(action.drone_id, '处置机');
    }
    render();
  });

  function stopStream(card, message) {
    card.stream?.controller.abort(); card.stream = null;
    showPlaceholder(card, message);
    if (card.root.dataset.drone === stageDrone) {
      showPlaceholder(stagePreview, connected ? message : '仿真连接中断，正在重连…');
    }
  }
  function stopAll(message) { for (const card of cards.values()) stopStream(card, message); }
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
    return drone.airborne ? '飞行中' : drone.available ? '待命' : '准备中';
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
      '<td class="fleet-state"></td><td class="fleet-telemetry"></td><td class="fleet-coordinates fleet-telemetry"></td>' +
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
    const entry = {row, role: row.querySelector('.fleet-role'), state: row.cells[1], speed: row.cells[2],
      position: row.cells[3], locate, showInStage};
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
    const ordered = [...drones].sort((a, b) => Number(b.airborne === true) - Number(a.airborne === true) ||
      a.name.localeCompare(b.name));
    for (const [index, drone] of ordered.entries()) {
      const entry = rosterRows.get(drone.name) || createRosterRow(drone);
      if (rosterBody.children[index] !== entry.row)
        rosterBody.insertBefore(entry.row, rosterBody.children[index] || null);
      const current = !pursuitSelected && drone.name === stageDrone;
      const role = drone.airborne || !drone.available ? droneRole(drone.name) : null;
      const hasPosition = located(drone);
      entry.row.toggleAttribute('data-camera-current', current);
      entry.role.hidden = !role;
      setText(entry.role, role || '');
      entry.state.toggleAttribute('data-airborne', drone.airborne === true);
      setText(entry.state, flightState(drone));
      setText(entry.speed, Number.isFinite(drone.speed_m_s) ? drone.speed_m_s.toFixed(1) : '—');
      setText(entry.position, hasPosition ? drone.position_m.map(value => value.toFixed(1)).join(' / ') : '—');
      entry.locate.disabled = !hasPosition || !window.liveMap?.isReady();
      entry.showInStage.hidden = !drone.airborne;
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
      stream: null, frames: [], lastFrame: 0};
    cards.set(name, card); return card;
  }
  function concat(a, b) {
    const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out;
  }
  function indexOf(buffer, pattern) {
    outer: for (let i = 0; i + pattern.length <= buffer.length; i++) {
      for (let j = 0; j < pattern.length; j++) if (buffer[i + j] !== pattern[j]) continue outer;
      return i;
    }
    return -1;
  }
  function paintFrame(view, bitmap) {
    if (view.canvas.width !== bitmap.width || view.canvas.height !== bitmap.height) {
      view.canvas.width = bitmap.width;
      view.canvas.height = bitmap.height;
    }
    view.context.drawImage(bitmap, 0, 0);
    view.canvas.hidden = false;
    view.placeholder.hidden = true;
  }
  // 每张卡片独立解码，只保留最新帧；多机画面互不覆盖。
  async function readStream(card, name, url, controller) {
    let pending = null, drawing = false;
    const draw = async () => {
      if (drawing || !pending) return;
      drawing = true;
      const {bytes, captured} = pending; pending = null;
      try {
        const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/jpeg'}));
        try {
          if (card.stream?.controller !== controller) return;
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
        drawing = false;
        if (pending && !controller.signal.aborted) void draw();
      }
    };
    try {
      const response = await fetch(url, {cache: 'no-store', signal: controller.signal});
      if (!response.ok || !response.body) throw new Error('视频流不可用');
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = new Uint8Array(0);
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        buffer = concat(buffer, value);
        for (;;) {
          const end = indexOf(buffer, HEADER_END);
          if (end < 0) break;
          const head = decoder.decode(buffer.subarray(0, end));
          const length = Number(/Content-Length:\s*(\d+)/i.exec(head)?.[1]);
          const start = end + HEADER_END.length;
          if (!Number.isFinite(length)) { buffer = buffer.subarray(start); continue; }
          if (buffer.length < start + length) break;
          pending = {bytes: buffer.slice(start, start + length), captured: Number(/X-Frame-Time:\s*(\d+)/i.exec(head)?.[1]) || 0};
          stats.received++; buffer = buffer.subarray(start + length); void draw();
        }
      }
    } catch (error) { note('stream-end', `${name}: ${controller.signal.aborted ? 'aborted' : error.message}`); }
    if (card.stream?.controller === controller) {
      stopStream(card, '画面连接中断，正在重连…');
    }
  }
  function ensureStream(card, name) {
    if (card.stream && Date.now() - card.lastFrame > 6000) stopStream(card, '正在重新连接画面…');
    if (card.stream) return;
    const controller = new AbortController(); card.stream = {controller}; card.lastFrame = Date.now();
    const query = new URLSearchParams({camera: name, mode: video.mode});
    if (video.fps !== null) query.set('fps', video.fps);
    note('stream-start', name); void readStream(card, name, `/api/airsim/stream?${query}`, controller);
  }

  function render() {
    const drones = connected ? records : [];
    const airborne = drones.filter(drone => drone.airborne === true);
    renderStageCamera(airborne);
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
    const stageSource = stageStreaming() ? airborne.find(drone => drone.name === stageDrone) : null;
    const viewDrones = stageSource ? [stageSource] : wallDrones;
    for (const [name, card] of cards) {
      if (!viewDrones.some(drone => drone.name === name)) {
        stopStream(card, '正在连接机载画面…'); card.root.remove(); cards.delete(name);
      }
    }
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
      if (included && !document.hidden) ensureStream(card, drone.name);
      else if (card.stream || !card.canvas.hidden) stopStream(card, '等待实时画面');
    }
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
  window.addEventListener('mission:reset', () => { stopAll('正在复位…'); void update(); });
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
