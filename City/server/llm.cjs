'use strict';
// 网页任务流程统一入口：模型规划、巡查监控、视觉分析、药品投递及持刀人员处置。
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const PythonRuntime = require('./python.cjs');
const {MissionFeed, zoneDirectoryName, createMissionDirectory, missionDirectoryName, writeJson, writeMissionRecord} = require('./briefing.cjs');
const FLIGHT_TASKS = require('../Web/js/airsim.js');
const TERMINAL = new Set(['completed', 'failed']);
const ACTIVE_PERSON_ACTION = new Set(['queued', 'dispatching', 'delivering', 'responding', 'returning', 'recovering']);
const PERSON_ID = /^(patient|armed_person)_[0-9]+$/;
const JOINT_SEARCH_LIMIT = 5;
const RESPONSE_RESERVE = 4;

// 按任务顺序和照片编号排序。
function observedBefore(left, right) {
  if (Number.isFinite(left.captured_at_ms) && Number.isFinite(right.captured_at_ms) &&
      left.captured_at_ms !== right.captured_at_ms) return left.captured_at_ms < right.captured_at_ms;
  return left.sequence < right.sequence || left.sequence === right.sequence && left.image < right.image;
}

function requestError(message, statusCode) {
  return Object.assign(new Error(message), {statusCode});
}

function positive(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw requestError(`${name}必须为正的有限数值`, 400);
  return value;
}

function flightValues(flight, fields, defaults = {}) {
  if (!flight || typeof flight !== 'object' || Array.isArray(flight))
    throw requestError('飞行参数必须为对象。', 400);
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => {
    const value = positive(flight[key] ?? defaults[key] ?? field.defaultValue, field.label);
    if (field.min !== undefined && value < field.min)
      throw requestError(`${field.label}不得低于 ${field.min} ${field.unit}。`, 400);
    return [key, value];
  }));
}

function taskFlightSettings(task, flight = {}) {
  const fields = FLIGHT_TASKS[task];
  const settings = flightValues(flight, fields);
  if (flight.by_drone === undefined) return settings;
  if (!flight.by_drone || typeof flight.by_drone !== 'object' || Array.isArray(flight.by_drone))
    throw requestError('单机飞行参数必须按无人机编号提供。', 400);
  const by_drone = Object.fromEntries(Object.entries(flight.by_drone).map(([name, profile]) => {
    if (!name.trim() || name !== name.trim()) throw requestError('单机飞行参数包含无效的无人机编号。', 400);
    return [name, flightValues(profile, fields, settings)];
  }));
  return {...settings, by_drone};
}

function flightSettings(flight = {}) {
  if (!flight || typeof flight !== 'object' || Array.isArray(flight))
    throw requestError('飞行参数必须为对象。', 400);
  let tasks;
  if (flight.tasks === undefined) {
    // 单机配置共用飞行速度，监控高度由监控任务设定。
    const search = taskFlightSettings('search', flight);
    const monitorProfiles = Object.fromEntries(Object.entries(search.by_drone || {})
      .map(([name, profile]) => [name, {flight_speed: profile.flight_speed}]));
    tasks = {
      search,
      monitor: taskFlightSettings('monitor', {flight_speed: flight.flight_speed, by_drone: monitorProfiles}),
      pursuit: taskFlightSettings('pursuit', search),
      delivery: taskFlightSettings('delivery', search),
      response: taskFlightSettings('response', search)
    };
  } else {
    if (!flight.tasks || typeof flight.tasks !== 'object' || Array.isArray(flight.tasks))
      throw requestError('飞行参数必须按任务类型提供。', 400);
    tasks = Object.fromEntries(Object.keys(FLIGHT_TASKS)
      .map(task => [task, taskFlightSettings(task, flight.tasks[task])]));
  }
  return {...tasks.search, tasks};
}

function trafficSettings(settings = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    throw requestError('车辆测速参数必须为对象。', 400);
  const speed = settings.speed_limit_kmh ?? 60;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0 || speed > 200)
    throw requestError('车辆限速须大于0且不超过200 km/h。', 400);
  return {speed_limit_kmh: speed};
}

function send(response, code, result) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(code, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  response.end(JSON.stringify(result));
}

function planningFleet(state, now = Date.now()) {
  if (!state?.connected || !Array.isArray(state.drones) || !state.drones.length ||
      state.drones.some(d => !Number.isFinite(d.updated_at) || now - d.updated_at > 1000 ||
        d.updated_at > now || typeof d.available !== 'boolean' ||
        !Array.isArray(d.position_m) || d.position_m.length !== 3 || !d.position_m.every(Number.isFinite))) return null;
  return state.drones.map(({name, position_m, available}) => ({name, position_m: [...position_m], available}));
}

function availableFleet(fleet) {
  return (Array.isArray(fleet) ? fleet : []).filter(drone => drone.available === true &&
    typeof drone.name === 'string' && Array.isArray(drone.position_m) &&
    drone.position_m.length === 3 && drone.position_m.every(Number.isFinite));
}

function monitoredTargets(tasks) {
  const targets = new Map();
  const priority = {waiting: 0, observing: 1, confirmed: 2};
  for (const task of tasks) {
    for (const target of task.monitor.traffic.fusion?.targets || []) {
      const previous = targets.get(target.target_id);
      if (previous && (priority[previous.status] > priority[target.status] ||
          previous.status === target.status && (previous.last_seen_s ?? 0) >= (target.last_seen_s ?? 0))) continue;
      targets.set(target.target_id, {...target, task_id: task.task_id, drone_id: task.monitor.drone_id});
    }
  }
  return [...targets.values()];
}

// 多区域巡查由路口超速记录触发高空监控。
class MissionExecutor {
  constructor({root, runtime, timeoutMs = 15000, visionPollMs = 500, onChange = () => {}, standby = []}) {
    this.root = root;
    this.runtime = runtime;
    this.timeoutMs = timeoutMs;
    this.mission = null;
    this.starting = false;
    this.uncertain = false;
    this.closed = false;
    this.runPromise = null;
    this.visionPollMs = visionPollMs;
    this.visionWaiters = new Map();
    this.visualReviews = Promise.resolve();
    this.personClues = new Set();
    this.imageFiles = new Map();
    this.trafficSessions = new Map();
    this.groundTraffic = null;
    this.trafficIntervalMs = 200;
    this.rescuePromises = [];
    this.responsePromises = [];
    this.targets = [];
    this.trafficSuspended = false;
    this.pursuit = null;
    this.pursuitFrames = new Map();
    this.pursuitPromise = null;
    // 上一轮归档后仍在悬停的监控机，新一轮优先接着用。
    this.standby = standby;
    this.onChange = onChange;
  }

  changed() { this.onChange(this); }

  assertIdle() {
    if (this.closed) throw requestError('执行服务已停止，请重启网页服务。', 503);
    if (this.starting || this.uncertain || this.trafficActive || this.pursuitActive || this.personActionsActive ||
        this.mission && !TERMINAL.has(this.mission.status))
      throw requestError('已有搜索任务正在执行或等待确认，请先查看进度。', 409);
  }

  // 本轮还不能归档的原因；可以归档时返回空字符串。
  archiveBlocker() {
    if (!this.mission || this.starting || !TERMINAL.has(this.mission.status)) return '本轮巡查还没有结束。';
    if (this.uncertain) return '无人机执行状态未确认，请使用全局复位。';
    if (this.personActionsActive) return '送药或处置还没有结束。';
    if (this.pursuitActive) return '车辆追踪还没有结束。';
    if (this.targets.some(target => target.pending_visual_reviews > 0)) return '线索照片正在核验，请稍候。';
    if (this.mission.tasks.some(task => task.monitor.status === 'flying')) return '监控机正在转场，请稍候。';
    return '';
  }

  // 停止本轮车辆监测，返回仍在空中的监控机；飞机保持悬停。
  async archive(fleet) {
    if (this.groundTraffic?.active) {
      Object.assign(this.groundTraffic, {active: false, status: 'stopped'});
      this.runtime.cancel(this.groundTraffic.channel);
    }
    await Promise.allSettled([...this.trafficSessions.keys()].map(id => this.stopTraffic(id)));
    const monitors = this.mission.tasks.filter(task => task.monitor.status === 'hovering')
      .map(task => ({drone_id: task.monitor.drone_id, zone_id: task.target.zone_id, position_m: task.monitor.position_m}));
    return this.airborneStandby(fleet, [...monitors, ...this.standby]);
  }

  // 追踪返航、复位或重新 Play 后已落地的不再算悬停监控机。
  airborneStandby(fleet, monitors = this.standby) {
    const airborne = new Set((Array.isArray(fleet) ? fleet : []).filter(drone => drone.airborne === true).map(drone => drone.name));
    return monitors.filter(monitor => airborne.has(monitor.drone_id));
  }

  // 取一架悬停监控机：优先同一区域，其次离目标最近。
  takeStandby(zoneId, center) {
    const distance = ({zone_id, position_m}) => zone_id === zoneId ? -1 :
      center ? Math.hypot(position_m[0] - center[0], position_m[1] - center[1]) : 0;
    const chosen = [...this.standby].sort((a, b) => distance(a) - distance(b))[0];
    this.standby = this.standby.filter(monitor => monitor !== chosen);
    return chosen?.drone_id ?? null;
  }

  validate(plan) {
    if (!plan || plan.status !== 'ready' ||
        !Array.isArray(plan.commands) || !plan.commands.length)
      throw requestError('只接受通过校验的 ready 搜索规划。', 400);
    const map = JSON.parse(fs.readFileSync(path.join(this.root, 'Map', 'zones', 'functional_zones.json'), 'utf8').replace(/^\uFEFF/, ''));
    const zoneIds = new Set(map.features.map(feature => feature.id));
    const sequences = new Set(), targets = new Set();
    const tasks = plan.commands.map(command => {
      if (!command || typeof command !== 'object') throw requestError('搜索任务必须是对象。', 400);
      const sequence = command.sequence, raw = command.target;
      if (Object.hasOwn(command, 'drone_id'))
        throw requestError('搜索任务不接受 drone_id，无人机由执行端自动选择。', 400);
      if (!Number.isSafeInteger(sequence) || sequence < 1)
        throw requestError('sequence 必须为正整数。', 400);
      if (sequences.has(sequence)) throw requestError('sequence 不能重复。', 400);
      sequences.add(sequence);
      if (!raw || typeof raw.zone_id !== 'string' || !zoneDirectoryName.test(raw.zone_id) || !zoneIds.has(raw.zone_id))
        throw requestError('target 必须包含真实的 zone_id。', 400);
      if (Object.keys(raw).some(key => key !== 'zone_id'))
        throw requestError('target 仅接受 zone_id，搜索按完整街区道路覆盖。', 400);
      const key = raw.zone_id;
      if (targets.has(key)) throw requestError('同一搜索范围不能重复派发。', 400);
      targets.add(key);
      return {drone_id: null, sequence, target: {zone_id: raw.zone_id}, status: 'queued'};
    });
    if ([...sequences].some(number => number > sequences.size))
      throw requestError('sequence 必须从 1 开始连续编号。', 400);
    return tasks.sort((a, b) => a.sequence - b.sequence);
  }

  async start(plan, flight, traffic, {instruction = ''} = {}) {
    this.assertIdle(); this.starting = true;
    try {
      const settings = flightSettings(flight);
      const traffic_settings = trafficSettings(traffic);
      const tasks = this.validate(plan);
      const joint = tasks.length > 1;
      const ids = tasks.map(task => task.target.zone_id);
      const monitoring = plan.monitor_zone_ids ?? [];
      if (!Array.isArray(monitoring) || monitoring.some(zone => !ids.includes(zone)))
        throw requestError('持续监控区域必须属于本次巡查范围。', 400);
      const fleet = await this.runtime.request('fleet', {idle_only: joint}, {channel: 'fleet', timeoutMs: this.timeoutMs});
      const available = new Set(Array.isArray(fleet) ? fleet.filter(drone => drone.available === true).map(drone => drone.name) : []);
      this.standby = this.airborneStandby(fleet);
      if (!joint && available.size < (this.standby.length ? 1 : 2))
        throw requestError(this.standby.length ? '区域搜索至少需要一架待命无人机，请稍后重试。' :
          '区域搜索和高空监控至少需要两架可用无人机，请稍后重试。', 409);
      if (joint && !availableFleet(fleet).length)
        throw requestError('联合巡查至少需要一架位置已确认的待命无人机。', 409);
      tasks.forEach((task, index) => { task.task_id = `task_${index + 1}`; });
      let coverage;
      if (joint) {
        const scope = await this.runtime.request('search_plan', {zone_ids: ids}, {channel: 'search-plan', timeoutMs: 60000});
        const taskIds = new Map(tasks.map(task => [task.target.zone_id, task.task_id]));
        coverage = {edges: scope.edges.map(edge => ({...edge, task_id: taskIds.get(edge.zone_ids[0]),
          status: 'queued', drone_id: null, images: []})), flight_errors: []};
        for (const task of tasks) {
          const zone = task.target.zone_id;
          task.search_center_m = scope.centers[zone];
          task.search_edge_ids = coverage.edges.filter(edge => edge.zone_ids.includes(zone)).map(edge => edge.id);
          task.drone_ids = [];
        }
      }
      if (this.closed) throw requestError('执行服务已停止。', 503);
      const mission = {...createMissionDirectory(this.root),
        instruction, started_at: new Date().toISOString(), finished_at: null, status: 'running', executed: false,
        settings, traffic_settings, tasks, rescues: [], responses: [], coverage};
      tasks.forEach(task => {
        task.output_directory = path.join(mission.output_directory, 'regions', task.target.zone_id);
        fs.mkdirSync(path.join(this.root, task.output_directory), {recursive: true});
        task.capture_directory = null;
        const monitorStatus = joint ? 'waiting_trigger' : 'queued';
        task.monitor = {status: monitorStatus, drone_id: null, position_m: null, flight_height: null};
        task.monitor.traffic = {status: monitorStatus, speed_limit_kmh: traffic_settings.speed_limit_kmh,
          frames: 0, vehicles: [], alerts: []};
        task.vision = {status: 'queued', total: 0, analyzed: 0, filtered: 0, llm_analyzed: 0, normal: 0, abnormal: 0,
          patient: 0, armed_person: 0,
          uncertain: 0, failed: 0, anomalies: [], errors: []};
        this.writeTaskRecord(task, mission);
      });
      writeMissionRecord(this.root, mission);
      this.runtime.cancel('vision:description');
      this.visualReviews = Promise.resolve();
      this.personClues.clear();
      this.mission = mission;
      this.imageFiles.clear();
      this.rescuePromises = [];
      this.responsePromises = [];
      this.targets = [];
      this.trafficSuspended = false;
      this.groundTraffic = null;
      this.pursuit = null;
      this.pursuitFrames.clear();
      this.runPromise = this.run(fleet);
      return this.status();
    } finally { this.starting = false; }
  }

  async run(fleet) {
    try {
      await this.flySearch(fleet);
    } catch (error) {
      this.mission.error_type = error.errorType || error.name;
    } finally {
      const rescueFailure = await this.waitForPersonActions();
      if (rescueFailure) this.mission.error_type = rescueFailure.reason.errorType || rescueFailure.reason.name;
      for (const task of this.mission.tasks) if (task.status === 'queued') {
        task.status = 'skipped'; task.vision.status = 'skipped'; task.monitor.status = 'skipped';
      }
      this.mission.status = this.missionOutcome();
      this.mission.finished_at = new Date().toISOString();
      try { writeMissionRecord(this.root, this.mission); }
      catch (error) {
        this.mission.archive_error = '无法写入任务归档。';
        console.warn(`无法写入任务归档 (${error.code || error.name})`);
      }
      this.changed();
    }
  }

  missionOutcome() {
    if (this.cancelledByUser) return 'stopped';
    // 失败后已重新派机的旧记录不再计入结果。
    return this.mission.error_type || this.mission.tasks.some(task => task.status !== 'completed') ||
      this.mission.rescues.some(rescue => !rescue.superseded && rescue.status !== 'delivered') ||
      this.mission.responses.some(response => !response.superseded && response.status !== 'resolved') ? 'failed' : 'completed';
  }

  // 巡查结束后才派出的救援或处置，完成时更新任务结果。
  settlePersonAction() {
    if (this.mission.finished_at && !this.closed && !this.personActionsActive) this.mission.status = this.missionOutcome();
  }

  async waitForPersonActions() {
    let count, results;
    do {
      const actions = [...this.rescuePromises, ...this.responsePromises];
      count = actions.length;
      results = await Promise.allSettled(actions);
    } while (count !== this.rescuePromises.length + this.responsePromises.length);
    return results.find(result => result.status === 'rejected');
  }

  async flySearch(fleet) {
    const {tasks, coverage, settings, mission_id} = this.mission;
    const joint = !!coverage;
    const first = tasks[0], analysis = new Map();
    const regions = new Map(tasks.map(task => [task.target.zone_id, task]));
    const roads = new Map((coverage?.edges || []).map(edge => [edge.id, edge]));
    let finished = false, singleMonitor;
    const renderRoads = updates => {
      for (const {id, status, drone_id, images} of updates) {
        const road = roads.get(id);
        if (!road) throw Error('巡查进程报告了未知道路。');
        const task = regions.get(road.zone_ids[0]);
        Object.assign(road, {status, drone_id, images});
        if (status === 'assigned' && task.drone_id !== drone_id) {
          task.drone_id = drone_id;
          task.search_started = false;
          this.writeTaskRecord(task);
        }
        if (status === 'covered') {
          if (!task.capture_directory || !Array.isArray(images) || !images.length || !images.every(image => /^\d{6}\.jpg$/.test(image)))
            throw Error('巡查照片记录无效。');
          const key = 'coverage:' + task.task_id + ':' + id;
          this.imageFiles.set(key, path.join(this.root, task.capture_directory, images[0]));
          road.image_url = '/api/llm/image?mission_id=' + mission_id + '&id=' + encodeURIComponent(key);
        }
      }
      for (const task of tasks) {
        const states = task.search_edge_ids.map(id => roads.get(id).status);
        task.status = states.every(status => status === 'covered') ? 'analyzing' :
          states.some(status => status === 'assigned' || status === 'in_progress') ? 'running' : 'queued';
      }
      this.changed();
    };
    const onEvent = event => {
      if (this.closed || !event) return;
      if (event.type === 'search_progress') { renderRoads(event.edges); return; }
      const task = joint ? regions.get(event.zone_id) : first;
      if (!task) throw Error('巡查进程报告了未知区域。');
      if (event.type === 'drone_selected' && !joint) this.setSelectedDrone(task, event.drone_id);
      if (event.type === 'capture_directory') {
        this.setCaptureDirectory(task, event.capture_directory);
        if (joint && !task.drone_ids.includes(event.drone_id)) {
          task.drone_ids.push(event.drone_id);
          this.writeTaskRecord(task);
        }
        if (!analysis.has(task)) analysis.set(task, this.analyzeTask(task, () => finished)
          .catch(error => {
            Object.assign(task.vision, {status: 'failed', error: error.message});
            this.changed();
          }));
      }
      if (event.type === 'search_started') { task.search_started = true; this.changed(); }
      if (event.type === 'search_frame_saved') this.visionWaiters.get(task)?.();
    };

    try {
      if (joint) {
        const names = availableFleet(fleet).map(drone => drone.name).sort();
        const count = Math.min(JOINT_SEARCH_LIMIT, Math.max(1, names.length - RESPONSE_RESERVE - 1));
        const searchAircraft = new Set(names.slice(0, count));
        const reservedAircraft = new Set(names.slice(Math.max(count, names.length - RESPONSE_RESERVE)));
        this.groundTraffic = {channel: `traffic:ground:${mission_id}`, active: true, status: 'starting',
          searching: true, searchAircraft, reservedAircraft, monitorAircraft: new Set(), pending: new Set()};
        void this.watchGroundTraffic(regions, this.groundTraffic);
      } else {
        first.status = 'running';
        singleMonitor = this.startMonitor(first, 0, this.takeStandby(first.target.zone_id));
        await singleMonitor.selected;
        if (this.closed || this.uncertain) throw Error('任务已停止，未启动区域巡查。');
      }
      this.mission.executed = true;
      void this.runtime.request('vision_warmup', {}, {channel: 'vision:0', timeoutMs: 60000}).catch(() => {});
      const request = joint ? {target: {zone_ids: [...regions.keys()]},
        excluded_drone_ids: fleet.filter(drone => !this.groundTraffic.searchAircraft.has(drone.name)).map(drone => drone.name),
        output_directories: Object.fromEntries(tasks.map(task => [task.target.zone_id, task.output_directory]))} :
        {target: first.target, output_directory: first.output_directory};
      const result = await this.runtime.request('search', {...request, flight: settings.tasks.search},
        {channel: 'search:0', timeoutMs: 0, onEvent});
      if (this.closed) return;
      if (joint) {
        if (!Array.isArray(result?.edges) || result.edges.length !== roads.size)
          throw Object.assign(Error('未收到联合巡查完成记录。'), {uncertain: true});
        renderRoads(result.edges);
        coverage.flight_errors = result.flight_errors || [];
        for (const error of coverage.flight_errors) this.groundTraffic.monitorAircraft.add(error.drone_id);
      } else {
        if (result?.completed !== true) throw Object.assign(Error('搜索进程未确认任务完成。'), {uncertain: true});
        this.setSelectedDrone(first, result.drone_id);
        this.setCaptureDirectory(first, result.capture_directory);
        first.status = 'analyzing';
      }
      this.changed();
    } catch (error) {
      this.uncertain ||= !!error.uncertain;
      if (joint) {
        coverage.flight_errors.push({message: error.message});
        for (const road of roads.values())
          if (road.status !== 'covered') road.status = error.uncertain ? 'uncertain' : 'needs_retry';
      } else Object.assign(first, {status: 'failed', error_type: error.errorType || error.name, error: error.message});
    } finally {
      finished = true;
      if (joint && this.groundTraffic) this.groundTraffic.searching = false;
      for (const task of analysis.keys()) this.visionWaiters.get(task)?.();
      const [monitorError] = await Promise.all([singleMonitor?.completed, ...analysis.values()]);
      if (joint) for (const task of tasks) {
        const states = task.search_edge_ids.map(id => roads.get(id).status);
        task.status = states.every(status => status === 'covered') ? 'completed' : 'failed';
        if (task.status === 'failed') task.error = states.includes('uncertain') ? '部分必巡道路的飞行状态待确认。' :
          '部分必巡道路尚未取证，剩余路段待补拍。';
        this.writeTaskRecord(task);
      }
      if (!joint && monitorError)
        Object.assign(first, {status: 'failed', error_type: monitorError.errorType || monitorError.name,
          error: '高空监控失败：' + monitorError.message});
      if (this.cancelledByUser) for (const task of tasks) {
        if (task.status === 'completed') continue;
        task.status = 'stopped';
        task.error = '用户开始新任务，巡查已停止。';
        this.writeTaskRecord(task);
      }
      if (!joint && first.status === 'analyzing') first.status = 'completed';
      for (const task of tasks) if (task.vision.status === 'queued') task.vision.status = 'skipped';
      this.changed();
    }
  }

  async watchGroundTraffic(regions, ground) {
    let failures = 0;
    const {channel} = ground;
    try {
      await this.runtime.request('ground_traffic_start', {zone_ids: [...regions.keys()], ...this.mission.traffic_settings},
        {channel, timeoutMs: 60000});
      while (ground.active && !this.closed) {
        try {
          const alerts = await this.runtime.request('ground_traffic_step', {}, {channel, timeoutMs: 30000});
          if (!ground.active || this.closed) break;
          failures = 0;
          ground.status = 'running';
          delete ground.error;
          for (const alert of alerts) {
            const task = regions.get(alert.zone_id);
            const monitor = task?.monitor;
            if (!monitor || !(monitor.status === 'waiting_trigger' ||
                monitor.status === 'failed' && !monitor.drone_id)) continue;
            Object.assign(monitor, {status: 'queued', trigger: alert});
            delete monitor.error;
            ground.pending.add(task);
          }
          await this.dispatchTriggeredMonitors(ground).catch(error => { ground.error = error.message; });
        } catch (error) {
          if (!ground.active || this.closed) break;
          if (++failures >= 3) throw error;
          Object.assign(ground, {status: 'retrying', error: error.message});
        }
        this.changed();
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } catch (error) {
      if (ground.active && !this.closed) Object.assign(ground, {status: 'failed', error: error.message});
    } finally {
      ground.active = false;
      this.runtime.cancel(channel);
      this.changed();
    }
  }

  async dispatchTriggeredMonitors(ground) {
    if (!ground.pending.size || this.uncertain || this.pursuitActive) return;
    const launch = (task, name) => {
      ground.pending.delete(task);
      ground.monitorAircraft.add(name);
      const monitor = this.startMonitor(task, task.task_id, name);
      void monitor.selected.catch(() => {});
      void monitor.completed.then(error => {
        if (error && !task.monitor.drone_id && !error.uncertain) ground.monitorAircraft.delete(name);
      });
    };
    for (const task of [...ground.pending]) {
      const name = this.takeStandby(task.target.zone_id, task.search_center_m);
      if (!name) break;
      launch(task, name);
    }
    if (!ground.pending.size) return;
    const fleet = await this.runtime.request('fleet', {idle_only: true}, {channel: 'fleet', timeoutMs: this.timeoutMs});
    if (!ground.active || this.closed || this.uncertain || this.pursuitActive) return;
    const idle = availableFleet(fleet).filter(drone => !ground.monitorAircraft.has(drone.name) &&
      !(ground.searching && ground.searchAircraft.has(drone.name)));
    const candidates = idle.filter(drone => !ground.reservedAircraft.has(drone.name));
    let slots = Math.min(candidates.length, Math.max(0, idle.length - RESPONSE_RESERVE));
    for (const task of ground.pending) {
      if (!slots) break;
      const [x, y] = task.search_center_m;
      const distance = drone => Math.hypot(drone.position_m[0] - x, drone.position_m[1] - y);
      candidates.sort((a, b) => distance(a) - distance(b) || a.name.localeCompare(b.name));
      const drone = candidates.shift();
      slots -= 1;
      launch(task, drone.name);
    }
  }

  startMonitor(task, workerId, droneId) {
    const monitor = task.monitor;
    monitor.status = 'flying';
    let selected, selectionFailed;
    const selection = new Promise((resolve, reject) => { selected = resolve; selectionFailed = reject; });
    const assign = name => {
      if (typeof name !== 'string' || !name.trim() || name !== name.trim() ||
          monitor.drone_id && monitor.drone_id !== name || droneId && droneId !== name)
        throw Error('执行端返回的监控无人机ID无效或发生变更。');
      monitor.drone_id = name;
      this.writeTaskRecord(task);
      selected();
    };
    // 始终将失败转换为结果，避免等待巡查完成期间出现未处理的Promise拒绝。
    const completed = this.runtime.request('monitor', {
      zone_id: task.target.zone_id, drone_id: droneId, flight: this.mission.settings.tasks.monitor
    }, {channel: `monitor:${workerId}`, timeoutMs: 0, onEvent: event => {
      if (event?.type === 'drone_selected') assign(event.drone_id);
    }}).then(async result => {
      if (result?.hovering !== true || !Array.isArray(result.position_m) || result.position_m.length !== 3 ||
          !result.position_m.every(Number.isFinite) || !Number.isFinite(result.flight_height) || result.flight_height <= 0)
        throw Object.assign(Error('监控进程未确认到位悬停。'), {uncertain: true});
      assign(result.drone_id);
      Object.assign(monitor, {status: 'hovering', position_m: result.position_m, flight_height: result.flight_height});
      this.changed();
      await this.startTraffic(task, workerId);
      return null;
    }).catch(error => {
      Object.assign(monitor, {status: 'failed', error_type: error.errorType || error.name, error: error.message});
      this.uncertain ||= !!error.uncertain;
      this.changed();
      selectionFailed(error);
      return error;
    });
    return {selected: selection, completed};
  }

  async startTraffic(task, workerId) {
    if (this.trafficSuspended) { task.monitor.traffic.status = 'stopped'; return; }
    if (task.monitor.status !== 'hovering') throw Error('监控无人机尚未就位，不能启动车辆监测。');
    await this.stopTraffic(workerId);
    if (this.trafficSuspended) { task.monitor.traffic.status = 'stopped'; return; }
    const {mission_id: missionId, traffic_settings: settings} = this.mission;
    if (this.closed) throw Error('测速服务已停止。');
    const state = task.monitor.traffic;
    const session = {channel: `traffic:${workerId}`, active: true, state, done: null, ready: null};
    this.trafficSessions.set(workerId, session);
    state.status = 'starting';
    try {
      session.ready = this.runtime.request('traffic_start', {
        mission_id: missionId, task_id: task.task_id, drone_id: task.monitor.drone_id,
        output_directory: task.output_directory,
        zone_id: task.target.zone_id, probe_trigger: task.monitor.trigger, ...settings
      }, {channel: session.channel, timeoutMs: 60000});
      const result = await session.ready;
      if (result?.started !== true || result.drone_id !== task.monitor.drone_id)
        throw Error('车辆测速会话未确认启动。');
      if (this.closed) throw Error('测速服务已停止。');
      if (!session.active) return;
      session.done = this.monitorTraffic(session, task, missionId);
    } catch (error) {
      state.status = this.closed ? 'stopped' : 'failed';
      state.error = error.message;
      this.runtime.cancel(session.channel);
      this.trafficSessions.delete(workerId);
      throw error;
    }
  }

  async monitorTraffic(session, task, missionId) {
    const state = session.state;
    let failures = 0;
    try {
      while (session.active && !this.closed) {
        const started = Date.now();
        try {
          const result = await this.runtime.request('traffic_step', {}, {channel: session.channel, timeoutMs: 30000});
          if (!session.active || this.closed) break;
          if (!result || !['running', 'paused', 'stabilizing', 'timing_unstable'].includes(result.status) ||
              !Number.isSafeInteger(result.frames) || result.frames < state.frames ||
              !Array.isArray(result.vehicles) || !Array.isArray(result.alerts) ||
              result.vehicles.length > 500 || result.alerts.length > 500)
            throw Error('车辆测速返回无效结果。');
          state.frames = result.frames;
          state.unlocated_count = result.unlocated_count || 0;
          state.status = result.status;
          state.fusion = result.fusion;
          state.vehicles = result.vehicles.map(vehicle => {
            if (!Number.isSafeInteger(vehicle.track_id) || vehicle.track_id < 1 ||
                vehicle.speed_kmh !== null && (!Number.isFinite(vehicle.speed_kmh) || vehicle.speed_kmh < 0))
              throw Error('车辆速度记录无效。');
            return {track_id: vehicle.track_id, speed_kmh: vehicle.speed_kmh,
              overspeed: vehicle.overspeed, position_m: vehicle.position_m};
          });
          for (const alert of result.alerts) {
            if (!alert || !/^vehicle_[1-9]\d*$/.test(alert.event_id) || !/^\d{6,}\.jpg$/.test(alert.image) ||
                alert.source_image !== `capture/${alert.image}` || !Number.isFinite(alert.speed_kmh) ||
                alert.speed_kmh <= state.speed_limit_kmh || alert.speed_limit_kmh !== state.speed_limit_kmh ||
                !Array.isArray(alert.detections) || alert.detections.length !== 1 ||
                alert.detections.some(d => !Array.isArray(d.bbox) || d.bbox.length !== 4 ||
                  d.bbox.some(v => !Number.isFinite(v) || v < 0 || v > 1000) ||
                  d.bbox[0] >= d.bbox[2] || d.bbox[1] >= d.bbox[3]))
              throw Error('超速车辆证据无效。');
            const id = `traffic:${task.task_id}:${alert.event_id}`;
            if (state.alerts.some(record => record.event_id === alert.event_id)) continue;
            const filename = path.join(this.root, task.output_directory, 'monitor', alert.source_image);
            this.imageFiles.set(id, filename);
            state.alerts.push({...alert, task_id: task.task_id, zone_id: task.target.zone_id,
              drone_id: task.monitor.drone_id,
              image_url: `/api/llm/image?mission_id=${missionId}&id=${encodeURIComponent(id)}`});
          }
          failures = 0;
          delete state.error;
          this.changed();
        } catch (error) {
          if (!session.active || this.closed) break;
          state.error = error.message;
          state.vehicles = [];
          state.status = ++failures >= 3 ? 'failed' : 'retrying';
          this.changed();
          if (failures >= 3) break;
        }
        await new Promise(resolve => setTimeout(resolve, Math.max(0, this.trafficIntervalMs - (Date.now() - started))));
      }
    } finally {
      session.active = false;
      try {
        if (!this.closed) await this.runtime.request('traffic_stop', {}, {channel: session.channel, timeoutMs: 15000});
      } catch (error) {
        if (!this.closed) { state.error = error.message; state.status = 'failed'; }
      } finally {
        this.runtime.cancel(session.channel);
        state.vehicles = [];
        if (state.status !== 'failed') state.status = 'stopped';
        this.changed();
      }
    }
  }

  async stopTraffic(workerId) {
    const session = this.trafficSessions.get(workerId);
    if (!session) return;
    if (!session.stopping) session.stopping = (async () => {
      session.active = false;
      if (session.done) await session.done;
      else {
        await session.ready?.catch(() => {});
        await this.runtime.request('traffic_stop', {}, {channel: session.channel, timeoutMs: 15000});
        this.runtime.cancel(session.channel);
        session.state.status = 'stopped';
        this.changed();
      }
      this.trafficSessions.delete(workerId);
    })();
    await session.stopping;
  }

  get trafficActive() { return !!this.groundTraffic?.active || [...this.trafficSessions.values()].some(session => session.active); }

  get pursuitActive() { return !!this.pursuit && !['complete', 'failed', 'stopped'].includes(this.pursuit.status); }

  get personActionsActive() {
    return !!this.mission && [...this.mission.rescues, ...this.mission.responses]
      .some(action => ACTIVE_PERSON_ACTION.has(action.status));
  }

  async startPursuit(target, flight) {
    if (this.closed || this.pursuitActive) throw requestError('已有追踪正在执行或收尾，请等待完成。', 409);
    if (this.starting) throw requestError('区域巡查正在调度，请稍后重试。', 409);
    // 优先交接目标所属街区的监控机，跨区取证时也可使用实际发现目标的监控机。
    const hovering = (this.mission?.tasks || []).filter(item => item.monitor.status === 'hovering');
    const observation = monitoredTargets(hovering).find(item => item.target_id === target.id && item.status !== 'waiting');
    const task = hovering.find(item => item.target.zone_id === target.zone_id) ||
      hovering.find(item => item.task_id === observation?.task_id);
    const observer = task?.monitor.drone_id ?? null;
    this.pursuitFrames.clear();
    const state = this.pursuit = {status: 'preparing', vehicle_id: target.id, zone_id: task?.target.zone_id ?? target.zone_id,
      observer_id: observer, elapsed_s: 0, pursuit_id: randomUUID(),
      drone_states: [], position_source: 'ue_global_position', position_updates: 0};
    this.changed();
    // 预检期间暂停新的转场，避免与追踪同时调度无人机。
    let released;
    this.pursuitPromise = new Promise(resolve => { released = resolve; });
    try {
      const fleet = await this.runtime.request('fleet', {idle_only: !!this.groundTraffic}, {channel: 'fleet', timeoutMs: this.timeoutMs});
      const needed = observer === null ? 3 : 2;
      if (fleet.filter(drone => drone.available && drone.name !== observer).length < needed)
        throw requestError(`本次追踪需要 ${needed} 架已落地的空闲无人机，请等待机队空闲后重试。`, 409);
      if (this.closed) throw Error('任务已停止。');
      this.pursuitPromise = this.runPursuit(state, flight, task);
      void this.pursuitPromise.finally(released);
      return {target_id: target.id, pursuit: structuredClone(state)};
    } catch (error) {
      Object.assign(state, {status: 'failed', error: error.message});
      this.changed();
      released();
      throw error;
    }
  }

  async runPursuit(state, flight, task) {
    const channel = `pursuit:${state.vehicle_id}`;
    const monitor = task?.monitor;
    const workerId = this.groundTraffic ? task?.task_id : 0;
    const update = result => {
      Object.assign(state, result);
      if (!monitor) return;
      const lead = state.drone_states.find(drone => drone.name === state.observer_id);
      if (!lead || lead.phase === 'waiting') return;
      monitor.position_m = lead.position_m;
      monitor.status = {returning: 'returning', complete: 'returned', failed: 'return_failed'}[lead.phase] || 'tracking';
      if (monitor.status === 'returned') this.groundTraffic?.monitorAircraft.delete(state.observer_id);
    };
    try {
      if (monitor) {
        // 只关闭本机的测速会话，等相机和飞行锁释放后再交接。
        await this.stopTraffic(workerId);
        if (!this.groundTraffic) this.trafficSuspended = true;
      }
      if (state.stop_requested) { state.status = 'stopped'; return; }
      if (this.closed) throw Error('任务已停止，未开始追踪。');
      const result = await this.runtime.request('track_vehicle', {
        target_id: state.vehicle_id, observer_id: state.observer_id,
        flight_speed: flight.flight_speed, by_drone: flight.by_drone, start_escape: true
      }, {channel, timeoutMs: 0, onEvent: event => {
        if (event?.type === 'pursuit_state') {
          update(event.state);
          if (state.escape_started) state.escape_started_at ??= Date.now();
          this.changed();
        }
        if (event?.type === 'pursuit_frame') {
          const previous = this.pursuitFrames.get(event.frame.camera);
          const frame = {...event.frame, sequence: (previous?.latest.sequence || 0) + 1};
          this.pursuitFrames.set(frame.camera, {latest: frame, lastVisible: frame.visible ? frame : previous?.lastVisible});
        }
      }});
      update(result);
      if (state.status !== 'complete' && state.status !== 'stopped')
        throw Error(state.error || '追踪未确认完成。');
    } catch (error) {
      Object.assign(state, {status: this.closed ? 'stopped' : 'failed', error: error.message});
    } finally {
      this.runtime.cancel(channel);
      if (monitor?.status === 'hovering' && !this.closed && !this.trafficSessions.has(workerId)) {
        // 追踪未接管就退出，原机继续测速。
        this.trafficSuspended = false;
        try { await this.startTraffic(task, workerId); }
        catch (error) { monitor.traffic.error = error.message; }
      }
      this.changed();
    }
  }

  stopPursuit(targetId) {
    if (!this.pursuitActive || this.pursuit.vehicle_id !== targetId)
      throw requestError('车辆当前没有追踪任务。', 409);
    this.pursuit.stop_requested = true;
    this.runtime.endInput(`pursuit:${targetId}`);
    return {target_id: targetId};
  }

  writeTaskRecord(task, mission = this.mission) {
    // 关联信息独立于巡查完成状态：最后一个区域的高空测速可能仍在运行。
    const {by_drone = {}, ...defaults} = mission.settings.tasks.search;
    const flight = task.drone_id && Object.hasOwn(by_drone, task.drone_id) ? by_drone[task.drone_id] : defaults;
    const record = {mission_id: mission.mission_id, task_id: task.task_id,
      sequence: task.sequence, zone_id: task.target.zone_id,
      flight, traffic: mission.traffic_settings,
      search: {directory: 'search', drone_id: task.drone_id},
      monitor: {directory: 'monitor', drone_id: task.monitor.drone_id, trigger: task.monitor.trigger}};
    if (mission.coverage) {
      record.search.drone_ids = task.drone_ids;
      record.search.edges = mission.coverage.edges.filter(edge => task.search_edge_ids.includes(edge.id))
        .map(({id, task_id, status, drone_id}) => ({id, task_id, status, drone_id}));
    }
    const filename = path.join(this.root, task.output_directory, 'task.json');
    writeJson(filename, record);
  }

  setSelectedDrone(task, name) {
    if (typeof name !== 'string' || !name.trim() || name !== name.trim() ||
        task.drone_id && task.drone_id !== name || task.monitor.drone_id === name)
      throw Error('执行端返回的无人机ID无效或发生变更。');
    const assigned = !task.drone_id;
    task.drone_id = name;
    this.writeTaskRecord(task);
    if (assigned) this.changed();
  }

  setCaptureDirectory(task, directory) {
    if (typeof directory !== 'string' || !directory) throw Error('搜索进程未返回照片目录。');
    const actual = fs.realpathSync(path.resolve(this.root, directory));
    const output = path.join(this.root, 'output');
    const expected = path.relative(output, path.join(this.root, task.output_directory, 'search', 'capture'));
    if (!expected || expected.startsWith('..' + path.sep) || path.isAbsolute(expected) ||
        actual !== path.join(fs.realpathSync(output), expected))
      throw Error('搜索照片目录必须属于本任务对应区域的search/capture。');
    const normalized = path.relative(this.root, actual);
    if (task.capture_directory && task.capture_directory !== normalized ||
        this.mission.tasks.some(other => other !== task && other.capture_directory === normalized))
      throw Error('搜索任务照片目录重复或发生变更。');
    task.capture_directory = normalized;
  }

  readFrames(task) {
    if (!task.capture_directory) return {directory: null, frames: []};
    const directory = path.join(this.root, task.capture_directory);
    const manifest = path.join(directory, 'frame.json');
    if (!fs.existsSync(manifest)) return {directory, frames: []};
    const frames = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (!Array.isArray(frames) || frames.some(frame => !frame || !/^\d{6}\.jpg$/.test(frame.image)))
      throw Error('巡查照片记录无效，视觉分析已停止。');
    return {directory, frames};
  }

  async analyzeTask(task, finished) {
    const seen = new Set();
    const summary = task.vision;
    const channel = 'vision:0';
    summary.status = 'running';
    while (!this.closed) {
      const {directory, frames} = this.readFrames(task);
      summary.total = frames.length;
      for (const frame of frames) {
        if (this.closed) break;
        if (seen.has(frame.image)) continue;
        seen.add(frame.image);
        const record = {image: frame.image, source_image: `../capture/${frame.image}`,
          drone_id: frame.drone_id ?? task.drone_id, task_id: task.task_id,
          sequence: task.sequence,
          zone_id: task.target.zone_id, position_m: frame.position_m, edge_id: frame.edge_id,
          captured_at_ms: frame.captured_at_ms};
        try {
          const imagePath = path.relative(this.root, path.join(directory, frame.image));
          const result = await this.runtime.request('vision', {
            image_path: imagePath, frame
          }, {channel, timeoutMs: 0});
          if (this.closed) break;
          const simulation = result?.analysis_source === 'simulation';
          if (!result || !['normal', 'abnormal', 'uncertain'].includes(result.status) ||
              typeof result.description !== 'string' || !Array.isArray(result.detections) ||
              typeof result.llm_skipped !== 'boolean' || !Number.isSafeInteger(result.yolo_detection_count) ||
              typeof result.llm_requested !== 'boolean' || typeof result.analysis_failed !== 'boolean' ||
              result.yolo_detection_count < 0 ||
              result.llm_skipped !== (simulation || result.yolo_detection_count === 0) ||
              simulation && (result.llm_requested || !Array.isArray(result.person_matches) ||
                result.person_matches.length !== result.detections.length ||
                result.person_matches.some(id => typeof id !== 'string' || !PERSON_ID.test(id))) ||
              (result.status === 'abnormal') !== (result.detections.length > 0) ||
              result.detections.some(detection => !detection || (simulation ?
                detection.status !== 'person' || detection.visual_status !== 'pending' :
                !['patient', 'armed_person'].includes(detection.status)) ||
                typeof detection.label !== 'string' || !detection.label.trim() ||
                !Array.isArray(detection.bbox) || detection.bbox.length !== 4 ||
                detection.bbox.some(v => !Number.isFinite(v) || v < 0 || v > 1000) ||
                detection.bbox[0] >= detection.bbox[2] || detection.bbox[1] >= detection.bbox[3]))
            throw Error('巡查照片的处理结果或异常框无效。');
          Object.assign(record, result);
          if (result.yolo_detection_count === 0 && !result.detections.length) {
            summary.analyzed++; summary.filtered++; summary.normal++;
            continue;
          }
          if (result.yolo_detection_count) record.yolo_report = `../yolo_detection/${path.parse(frame.image).name}.json`;
          record.analysis_file = `${path.parse(frame.image).name}.json`;
          if (result.analysis_failed)
            throw Error('本图所有目标的意图识别失败：' + (result.target_errors?.[0]?.error || result.description));
          summary.analyzed++; summary[result.status]++;
          if (result.llm_requested) summary.llm_analyzed++;
          if (!simulation) for (const detection of result.detections) summary[detection.status]++;
          for (const error of result.target_errors || []) {
            summary.errors.push({image: frame.image, error: `目标${error.target_index}：${error.error}`});
          }
          if (result.status === 'abnormal') {
            record.annotated_image = `abnormal/${frame.image}`;
            const id = `${task.task_id}:${frame.image}`;
            this.imageFiles.set(id, path.join(directory, frame.image));
            record.image_url = `/api/llm/image?mission_id=${this.mission.mission_id}&id=${encodeURIComponent(id)}`;
            record.observed_at = Date.now();
            record.detections.forEach((detection, index) => {
              detection.evidence_id = `${id}:${index}`;
              if (simulation) {
                detection.person_id = result.person_matches[index];
                this.personClues.add(detection.person_id);
              }
            });
            summary.anomalies.push(record);
            this.changed();
            const matched = new Set();
            for (const [index, detection] of record.detections.entries()) {
              if (this.closed) break;
              const sighting = await this.registerTarget(task, record, detection, detection.person_id, 0, matched);
              if (this.closed) break;
              if (simulation) this.queueVisualReview(imagePath, index, summary, record, detection, sighting);
            }
            if (!this.closed) this.changed();
          }
        } catch (error) {
          if (this.closed) break;
          summary.failed++;
          summary.errors.push({image: frame.image, error: error.message});
        }
      }
      // 处理期间可能已落盘下一张，先读清单再等新通知。
      if (this.closed) break;
      if (this.readFrames(task).frames.some(frame => !seen.has(frame.image))) continue;
      if (finished()) break;
      await new Promise(resolve => {
        const wake = () => {
          clearTimeout(timer);
          this.visionWaiters.delete(task);
          resolve();
        };
        const timer = setTimeout(wake, this.visionPollMs);
        this.visionWaiters.set(task, wake);
      });
    }
    summary.status = this.closed ? 'stopped' : summary.failed || summary.errors.length ? 'completed_with_errors' : 'completed';
    this.changed();
  }

  async registerTarget(task, record, detection, personId, workerId, matched) {
    if (typeof personId !== 'string' || !PERSON_ID.test(personId)) {
      detection.location_error = '曝光画面未能唯一核验人物身份。';
      return;
    }
    let target = this.targets.find(candidate => candidate.person_id === personId);
    let identity;
    if (!target || observedBefore(target.last_observation, record)) {
      try {
        identity = await this.runtime.request('person_identity', {person_id: personId},
          {channel: `location:${workerId}`, timeoutMs: this.timeoutMs});
        if (this.closed) return;
        if (identity?.person_id !== personId) throw Error('返回的人物ID与画面不符。');
        if (!['patient', 'armed_person'].includes(identity.kind) || !personId.startsWith(identity.kind + '_'))
          throw Error('人物类型与ID不符。');
        if (!Array.isArray(identity.target_position) ||
            identity.target_position.length !== 3 || !identity.target_position.every(Number.isFinite))
          throw Error('人物地面坐标缺失或无效。');
      } catch (error) {
        if (this.closed) return;
        if (!target) {
          detection.location_error = `人物身份核验失败：${error.message}`;
          task.vision.errors.push({image: record.image, error: detection.location_error});
          return;
        }
        identity = null;
      }
      // 等待身份返回时，其他工作组可能已登记同一个人。
      target = this.targets.find(candidate => candidate.person_id === personId);
    }
    const kind = target?.status ?? identity.kind;
    const position = identity?.target_position ?? target.position_m;
    // 画面可跨街区，record.zone_id 只表示巡查来源。
    const zone = (typeof identity?.zone_id === 'string' && identity.zone_id.trim()) || target?.zone_id || null;
    Object.assign(detection, {person_id: personId, position_m: [...position]});
    const observation = {...record, description: detection.label, detections: [structuredClone(detection)]};
    if (!target) {
      target = {target_id: `target_${this.targets.length + 1}`, status: kind, visual_status: detection.visual_status ?? 'confirmed',
        evidence_id: detection.evidence_id,
        person_id: personId, zone_id: zone,
        position_m: [...position], sightings: 0, rescue_id: null, response_id: null,
        first_observation: observation, last_observation: observation,
        confirmed_observation: detection.visual_status ? null : observation};
      this.targets.push(target);
    } else {
      if (observedBefore(observation, target.first_observation)) target.first_observation = observation;
      if (observedBefore(target.last_observation, observation)) {
        target.last_observation = observation;
        target.zone_id = zone;
        target.position_m = [...position];
      }
    }
    if (!matched.has(personId)) target.sightings++;
    matched.add(personId);
    detection.target_id = target.target_id;
    detection.rescue_id = target.rescue_id;
    detection.response_id = target.response_id;
    return {target, observation};
  }

  queueVisualReview(imagePath, index, summary, record, detection, sighting) {
    const mission = this.mission;
    const {target, observation} = sighting || {};
    if (target) {
      target.pending_visual_reviews = (target.pending_visual_reviews || 0) + 1;
      if (!target.confirmed_observation && !target.unconfirmed_observation) target.visual_status = 'pending';
    }
    this.visualReviews = this.visualReviews.then(async () => {
      if (this.closed || this.mission !== mission) return;
      let result;
      try {
        result = await this.runtime.request('vision_description', {
          image_path: imagePath, detection_index: index
        }, {channel: 'vision:description', timeoutMs: 60000});
      } catch { /* 线索可继续复核原图。 */ }
      if (this.closed || this.mission !== mission) return;

      const description = typeof result?.description === 'string' ? result.description.trim() : '';
      const expected = target?.status ?? detection.person_id.replace(/_[0-9]+$/, '');
      const confirmed = result?.status === 'confirmed' && result.category === expected && !!description;
      const reviewed = result?.status === 'unconfirmed' && result.reviewed === true && !!description;
      detection.status = confirmed ? result.category : 'person';
      detection.visual_status = confirmed ? 'confirmed' : 'unconfirmed';
      detection.label = confirmed || reviewed ? description.slice(0, 120) : '视觉核验暂未取得结果，请查看原图。';
      if (confirmed) summary[detection.status]++;
      record.description = record.detections.map(item => item.label).join('；').slice(0, 2000);
      if (result?.llm_requested && !record.llm_requested) {
        record.llm_requested = true;
        record.llm_skipped = false;
        summary.llm_analyzed++;
      }
      if (target) {
        target.pending_visual_reviews--;
        observation.description = detection.label;
        Object.assign(observation.detections[0], {status: detection.status, label: detection.label,
          visual_status: detection.visual_status});
        if (confirmed && !target.confirmed_observation) target.confirmed_observation = observation;
        if (reviewed && (!target.unconfirmed_observation || observedBefore(target.unconfirmed_observation, observation)))
          target.unconfirmed_observation = observation;
        if (target.confirmed_observation) target.visual_status = 'confirmed';
        else if (target.unconfirmed_observation || !target.pending_visual_reviews) target.visual_status = 'unconfirmed';
      }
      this.changed();
    });
  }

  respondArmedPerson(target, record, confirmation) {
    const response = {response_id: `response_${this.mission.responses.length + 1}`, target_id: target.target_id,
      task_id: record.task_id, zone_id: target.zone_id, patrol_zone_id: record.zone_id, image: record.image,
      bbox: [...record.detections[0].bbox], drone_id: null,
      person_id: target.person_id, confirmation,
      target_position: target.position_m && [...target.position_m],
      status: target.position_m ? 'queued' : 'failed'};
    if (target.location_error) response.error = target.location_error;
    target.response_id = response.response_id;
    this.mission.responses.push(response);
    if (response.status === 'queued') {
      // UE插件只有一套投网状态；依次处置，避免后一个目标接管前一个目标。
      const previous = this.responsePromises.at(-1) || Promise.resolve();
      this.responsePromises.push(previous.then(() => this.executeResponse(response)));
    }
  }

  async executeResponse(response) {
    const channel = `response:${response.response_id}`;
    const assign = name => {
      if (typeof name !== 'string' || !name.trim() || name !== name.trim() ||
          response.drone_id && response.drone_id !== name ||
          this.mission.tasks.some(task => task.monitor.drone_id === name && task.monitor.status !== 'returned'))
        throw Error('执行端返回的处置无人机ID无效或重复。');
      response.drone_id = name;
      response.status = 'responding';
      this.changed();
    };
    try {
      if (this.closed || this.uncertain) throw Error('任务已停止或执行状态未确认，未派出处置机。');
      response.status = 'dispatching';
      this.changed();
      const result = await this.runtime.request('respond_armed_person', {
        person_id: response.person_id, flight: this.mission.settings.tasks.response
      }, {channel, timeoutMs: 0, onEvent: event => {
        if (event?.type === 'drone_selected') assign(event.drone_id);
        if (event?.type === 'response_phase' && event.phase === 'recovering') {
          Object.assign(response, {status: 'recovering', phase: 'recovering', error: event.failure});
          this.changed();
        } else if (event?.type === 'response_phase' &&
            ['approaching', 'threat', 'following', 'confronting', 'netting', 'returning', 'resolved'].includes(event.phase)) {
          response.phase = event.phase;
          if (event.phase === 'returning') this.changed();
        }
      }});
      if (result?.resolved !== true || result.returned !== true || result.person_id !== response.person_id ||
          !Array.isArray(result.target_position) || result.target_position.length !== 3 ||
          !result.target_position.every(Number.isFinite))
        throw Object.assign(Error('处置进程未确认现场处置和返航降落均已完成。'), {uncertain: true});
      assign(result.drone_id);
      Object.assign(response, {status: 'resolved', person_id: result.person_id, target_position: result.target_position});
    } catch (error) {
      this.uncertain ||= !!error.uncertain;
      Object.assign(response, {status: this.closed ? 'stopped' : error.uncertain ? 'uncertain' : 'failed',
        error_type: error.errorType || error.name, error: error.message});
    } finally {
      this.runtime.cancel(channel);
      this.settlePersonAction();
      this.changed();
    }
  }

  rescuePatient(target, record, confirmation) {
    const rescue = {rescue_id: `rescue_${this.mission.rescues.length + 1}`, target_id: target.target_id,
      task_id: record.task_id, zone_id: target.zone_id, patrol_zone_id: record.zone_id, image: record.image,
      bbox: [...record.detections[0].bbox], drone_id: null,
      person_id: target.person_id, confirmation,
      requested_position: target.position_m && [...target.position_m],
      target_position: target.position_m && [...target.position_m],
      status: target.position_m ? 'dispatching' : 'failed'};
    if (target.location_error) rescue.error = target.location_error;
    target.rescue_id = rescue.rescue_id;
    this.mission.rescues.push(rescue);
    if (rescue.status === 'dispatching') {
      // 每个病人使用独立进程派发，已落地的空闲机可以再次被选中。
      this.rescuePromises.push(this.deliverRescue(rescue));
    }
  }

  async deliverRescue(rescue) {
    const channel = `delivery:${rescue.rescue_id}`;
    const setTarget = position => {
      const requested = rescue.requested_position;
      if (!Array.isArray(position) || position.length !== 3 || !position.every(Number.isFinite) ||
          Math.hypot(position[0] - requested[0], position[1] - requested[1]) > 5.01 ||
          Math.abs(position[2] - requested[2]) > 1.01)
        throw Error('执行端返回的药品落点无效或超出病人附近的投递范围。');
      rescue.target_position = [...position];
    };
    const assign = name => {
      if (typeof name !== 'string' || !name.trim() || name !== name.trim() ||
          rescue.drone_id && rescue.drone_id !== name ||
          this.mission.tasks.some(task => task.monitor.drone_id === name && task.monitor.status !== 'returned'))
        throw Error('执行端返回的救援无人机ID无效或重复。');
      rescue.drone_id = name;
      rescue.status = 'delivering';
      this.changed();
    };
    try {
      if (this.closed || this.uncertain) throw Error('任务已停止或执行状态未确认，未派出救援机。');
      const result = await this.runtime.request('deliver_medicine', {
        person_id: rescue.person_id, flight: this.mission.settings.tasks.delivery
      }, {channel, timeoutMs: 0, onEvent: event => {
        if (event?.type === 'delivery_phase' && event.phase === 'queued') {
          rescue.status = 'queued';
          this.changed();
        }
        if (event?.type === 'drone_selected') assign(event.drone_id);
        if (event?.type === 'delivery_phase' && event.phase === 'returning') {
          rescue.status = 'returning';
          this.changed();
        }
        if (event?.type === 'delivery_phase' && event.phase === 'recovering') {
          Object.assign(rescue, {status: 'recovering', error: event.failure});
          this.changed();
        }
        if (event?.type === 'patient_position_selected') {
          if (!Array.isArray(event.target_position) || event.target_position.length !== 3 || !event.target_position.every(Number.isFinite))
            throw Error('执行端返回的病人真实位置无效。');
          rescue.requested_position = [...event.target_position];
        }
        if (event?.type === 'delivery_target_selected') setTarget(event.target_position);
      }});
      if (result?.delivered !== true || result.returned !== true || result.person_id !== rescue.person_id)
        throw Object.assign(Error('救援进程未确认药品投递和返航降落均已完成。'), {uncertain: true});
      assign(result.drone_id);
      setTarget(result.target_position);
      rescue.status = 'delivered';
    } catch (error) {
      this.uncertain ||= !!error.uncertain;
      Object.assign(rescue, {status: this.closed ? 'stopped' : error.uncertain ? 'uncertain' : 'failed',
        error_type: error.errorType || error.name, error: error.message});
    } finally {
      this.runtime.cancel(channel);
      this.settlePersonAction();
      this.changed();
    }
  }

  status() {
    if (!this.mission) return null;
    const mission = structuredClone(this.mission);
    mission.person_actions_active = this.personActionsActive;
    const ground = this.groundTraffic;
    mission.traffic = {active: this.trafficActive,
      ground: ground && {active: ground.active, status: ground.status, error: ground.error,
        search_limit: ground.searchAircraft.size, response_reserve: ground.reservedAircraft.size},
      suspended: this.trafficSuspended, pursuit: this.pursuit && structuredClone(this.pursuit),
      frames: mission.tasks.reduce((sum, task) => sum + task.monitor.traffic.frames, 0),
      alerts: mission.tasks.flatMap(task => task.monitor.traffic.alerts),
      targets: monitoredTargets(mission.tasks),
      errors: mission.tasks.filter(task => task.monitor.traffic.error)
        .map(task => ({task_id: task.task_id, error: task.monitor.traffic.error}))};
    const summaries = mission.tasks.map(task => task.vision);
    mission.vision = Object.fromEntries(['total', 'analyzed', 'filtered', 'llm_analyzed', 'normal', 'abnormal',
      'patient', 'armed_person', 'uncertain', 'failed']
      .map(key => [key, summaries.reduce((sum, item) => sum + item[key], 0)]));
    mission.vision.status = summaries.some(item => ['queued', 'running'].includes(item.status)) ? 'running' :
      summaries.some(item => item.status === 'failed' || item.failed || item.errors.length) ? 'completed_with_errors' : 'completed';
    mission.vision.anomalies = summaries.flatMap(item => item.anomalies);
    mission.vision.targets = structuredClone(this.targets).sort((a, b) =>
      observedBefore(a.first_observation, b.first_observation) ? -1 :
        observedBefore(b.first_observation, a.first_observation) ? 1 : 0);
    mission.vision.unique_targets = this.targets.length;
    const confirmedTargets = this.targets.filter(target => target.visual_status === 'confirmed');
    mission.vision.unique_patient = confirmedTargets.filter(target => target.status === 'patient').length;
    mission.vision.unique_armed_person = confirmedTargets.filter(target => target.status === 'armed_person').length;
    mission.vision.errors = summaries.flatMap(item => item.error ? [{error: item.error}] : item.errors);
    return mission;
  }
  close() {
    this.closed = true;
    if (this.groundTraffic?.active) {
      Object.assign(this.groundTraffic, {active: false, status: 'stopped'});
      this.runtime.cancel(this.groundTraffic.channel);
    }
    for (const wake of this.visionWaiters.values()) wake();
    if (this.pursuitActive) this.stopPursuit(this.pursuit.vehicle_id);
    for (const session of this.trafficSessions.values()) {
      session.active = false;
      session.state.status = 'stopped';
      this.runtime.cancel(session.channel);
    }
  }
}

// 网页接口只在此组织“取状态 → 规划 → 派发”，进度直接来自任务对象。
class LlmController {
  constructor({root, getState = () => null, restartMonitor = () => {}, spawnProcess = spawn,
    timeoutMs = 660000, executionTimeoutMs = 15000, runtime = null}) {
    this.runtime = runtime || new PythonRuntime({root, spawnProcess});
    this.executor = this.makeExecutor(root, executionTimeoutMs);
    this.briefing = new MissionFeed({root, runtime: this.runtime, getExecutor: () => this.executor,
      getMonitoredTargets: monitoredTargets});
    this.getState = getState;
    this.restartMonitor = restartMonitor;
    this.timeoutMs = timeoutMs;
    this.executionTimeoutMs = executionTimeoutMs;
    this.plan = null;
    this.pendingPlan = null;
    this.planning = false;
    this.switchingBackend = false;
    this.generation = 0;
    this.resetting = false;
    this.resetError = null;
    this.resetCompleted = false;
    this.resetPromise = null;
    this.archiving = false;
    this.archived = false;
    this.closed = false;
  }

  makeExecutor(root, timeoutMs, standby = []) {
    return new MissionExecutor({root, runtime: this.runtime, timeoutMs, standby, onChange: executor => {
      if (this.briefingQueued) return;
      this.briefingQueued = true;
      queueMicrotask(() => {
        this.briefingQueued = false;
        if (this.executor === executor && !this.resetting && !this.closed) this.briefing.refresh();
      });
    }});
  }

  start() { this.runtime.start(); }

  startVehiclePursuit(target, flight) {
    if (this.resetting || this.archiving || this.planning || this.closed) throw requestError('正在规划、归档、复位或停止，请稍后重试。', 409);
    return this.executor.startPursuit(target, flightSettings(flight).tasks.pursuit);
  }

  async executePersonAction(target, flight, onProgress) {
    if (this.resetting || this.resetError || this.closed || this.executor.uncertain)
      throw requestError('无人机当前无法调度，请确认服务和复位状态。', 409);
    if (this.executor.personClues.has(target.id))
      throw requestError('请在巡查线索卡查看视觉核验结果，再确认派机。', 409);
    const delivery = target.kind === 'patient';
    const settings = flightSettings(flight).tasks[delivery ? 'delivery' : 'response'];
    const operation = delivery ? 'deliver_medicine' : 'respond_armed_person';
    const channel = `${delivery ? 'delivery' : 'response'}:scene:${target.id}`;
    try {
      const result = await this.runtime.request(operation, {
        person_id: target.id, flight: settings
      }, {channel, timeoutMs: 0, onEvent: event => {
        if (event?.type === 'drone_selected') onProgress?.('planning', event.drone_id);
        if (event?.type === 'delivery_phase') onProgress?.(event.phase, null, event.failure);
        if (event?.type === 'response_phase') {
          const phase = {approaching: 'en_route', netting: 'treating', returning: 'returning',
            recovering: 'recovering'}[event.phase];
          if (phase) onProgress?.(phase, null, event.failure);
        }
      }});
      if (result?.person_id !== target.id || result?.[delivery ? 'delivered' : 'resolved'] !== true || result.returned !== true)
        throw Object.assign(Error('执行端未确认操作和返航降落均已完成。'), {uncertain: true});
      return {target_id: target.id, drone_id: result.drone_id};
    } catch (error) {
      if (error.uncertain && !this.resetting && !this.closed) this.executor.uncertain = true;
      throw error;
    } finally {
      this.runtime.cancel(channel);
    }
  }

  snapshot() {
    return {execution: this.executor.status(), plan: this.plan && structuredClone(this.plan),
      starting: this.executor.starting, uncertain: this.executor.uncertain,
      resetting: this.resetting, reset_error: this.resetError, reset_completed: this.resetCompleted,
      archivable: !this.archiveBlocker(), archived: this.archived, standby: this.executor.standby.map(monitor => monitor.drone_id)};
  }

  archiveBlocker() {
    if (this.closed) return '执行服务已停止。';
    if (this.resetting || this.resetError) return '请先等待无人机复位完成。';
    if (this.archiving || this.planning || this.switchingBackend) return '正在归档、规划或切换模型，请稍候。';
    return this.executor.archiveBlocker();
  }

  // 归档已结束的一轮并准备新一轮：不复位，监控机留在空中等新一轮接着用。
  async archiveMission() {
    const blocker = this.archiveBlocker();
    if (blocker) throw requestError(blocker, 409);
    const previous = this.executor, generation = this.generation;
    const interrupted = () => {
      if (this.closed || generation !== this.generation) throw requestError('归档已被复位或停止操作取代。', 409);
    };
    this.archiving = true;
    try {
      const fleet = await this.runtime.request('fleet', {}, {channel: 'fleet', timeoutMs: this.executionTimeoutMs});
      interrupted();
      // 读取机队期间可能又有监控机起飞。
      const changed = previous.archiveBlocker();
      if (changed) throw requestError(changed, 409);
      const standby = await previous.archive(fleet);
      interrupted();
      try { writeMissionRecord(previous.root, previous.mission); }
      catch (error) { console.warn(`无法写入任务归档 (${error.code || error.name})`); }
      this.briefing.stage('archived', '本轮已归档', standby.length ?
        `${standby.map(monitor => monitor.drone_id).join('、')} 保持悬停，等待新一轮。` : '');
      this.briefing.clear();
      previous.close();
      this.executor = this.makeExecutor(previous.root, this.executionTimeoutMs, standby);
      this.plan = this.pendingPlan = null;
      this.resetCompleted = false;
      this.archived = true;
    } finally { this.archiving = false; }
  }

  beginReset(reservation) {
    if (this.resetPromise) return this.resetPromise;
    this.resetting = true;
    this.resetError = null;
    this.resetCompleted = false;
    this.archived = false;
    this.generation++;
    this.planning = false;
    this.pendingPlan = null;
    this.briefing.stage('resetting', '任务结束，正在复位机队');
    const previous = this.executor;
    previous.cancelledByUser = true;
    previous.close();
    this.resetPromise = (async () => {
      try {
        await this.runtime.terminateAll();
        if (previous.runPromise) await previous.runPromise;
        await previous.waitForPersonActions();
        if (this.closed) return;
        if (reservation) {
          await reservation.restart(() => this.restartMonitor());
        } else {
          const result = await this.runtime.request('reset', {}, {channel: 'reset', timeoutMs: 120000});
          if (result?.reset !== true) throw Error('无人机复位未确认，请重试。');
        }
        await this.runtime.terminateAll();
        if (this.closed) return;
        if (!reservation) await this.restartMonitor();
        this.executor = this.makeExecutor(previous.root, this.executionTimeoutMs);
        this.plan = null;
        this.resetCompleted = true;
        this.briefing.stage('reset', '机队复位完成');
        this.briefing.clear();
      } catch (error) {
        this.resetError = error.message;
        this.briefing.stage('reset_failed', '复位未确认', '请检查任务栏复位状态。');
      } finally {
        this.resetting = false;
        reservation?.release();
        this.resetPromise = null;
      }
    })();
    return this.resetPromise;
  }

  validate(data) {
    const instruction = data?.instruction, conversation = data?.conversation ?? [];
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000 || instruction.includes('\0'))
      throw requestError('请输入 1–4000 字的任务描述。', 400);
    if (!Array.isArray(conversation) || conversation.length > 12 || conversation.length % 2 ||
        conversation.some((message, i) => !message || typeof message !== 'object' ||
          Object.keys(message).sort().join(',') !== 'content,role' || message.role !== (i % 2 ? 'assistant' : 'user') ||
          typeof message.content !== 'string' || !message.content.trim() || message.content.includes('\0')) ||
        instruction.length + conversation.reduce((n, message) => n + message.content.length, 0) > 16000)
      throw requestError('对话记录无效或过长，请开始新任务。', 400);
    const flight = flightSettings(data.flight);
    const traffic = trafficSettings(data.traffic);
    return {instruction: instruction.trim(), conversation, flight, traffic};
  }

  handle(request, response, url) {
    if (url.pathname === '/api/llm/pursuit/frame') {
      if (request.method !== 'GET') { send(response, 405, {error: '请求方法错误。'}); return; }
      const {pursuit, pursuitFrames} = this.executor;
      const frames = pursuitFrames.get(url.searchParams.get('camera'));
      const frame = (pursuit?.outcome === 'intercepted' ? frames?.lastVisible : null) || frames?.latest;
      if (!frame || pursuit?.pursuit_id !== url.searchParams.get('pursuit') ||
          String(frame.sequence) === url.searchParams.get('after')) {
        response.writeHead(204, {'Cache-Control': 'no-store'}); response.end(); return;
      }
      send(response, 200, frame); return;
    }
    if (url.pathname === '/api/llm/pursuit') {
      if (request.method !== 'GET') { send(response, 405, {error: '请求方法错误。'}); return; }
      send(response, 200, {pursuit: this.executor.pursuit && structuredClone(this.executor.pursuit)}); return;
    }
    if (url.pathname === '/api/llm/backend') return this.handleBackend(request, response);
    if (url.pathname === '/api/llm/plan') return this.handlePlan(request, response);
    if (url.pathname === '/api/llm/mission') return this.handleMission(request, response);
    if (url.pathname === '/api/llm/briefing/action') return this.handleBriefingAction(request, response);
    if (['/api/llm/briefing', '/api/llm/briefing/history'].includes(url.pathname)) {
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET'); send(response, 405, {error: '请求方法错误。'}); return;
      }
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
        send(response, 403, {error: '请从本地地图页面查看战报。'}); return;
      }
      if (url.pathname === '/api/llm/briefing') {
        send(response, 200, this.briefing.snapshot()); return;
      }
      const id = url.searchParams.get('session_id');
      if (id !== null && !missionDirectoryName(id)) {
        send(response, 400, {error: '无效的助手会话编号。'}); return;
      }
      try {
        const {history, session} = this.briefing;
        send(response, 200, id === null ? {sessions: history.list(session)} :
          url.searchParams.get('replay') === '1' ? history.replay(id, session) : {reports: history.read(id, session)});
      } catch (error) {
        console.warn(`无法读取助手输出历史 (${error.code || error.name})`);
        send(response, 503, {error: '暂时无法读取助手输出历史。'});
      }
      return;
    }
    if (url.pathname === '/api/llm/image') return this.handleImage(request, response, url);
    if (url.pathname === '/api/llm/reset') return this.handleReset(request, response);
    if (url.pathname === '/api/llm/archive') return this.handleArchive(request, response);
    send(response, 404, {error: '接口不存在'});
  }

  async handleBackend(request, response) {
    if (!['GET', 'POST'].includes(request.method)) {
      response.setHeader('Allow', 'GET, POST'); send(response, 405, {error: '请求方法错误。'}); return;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      send(response, 403, {error: '请从本地地图页面切换模型。'}); return;
    }
    if (this.closed) { send(response, 503, {error: '执行服务已停止。'}); return; }
    const changing = request.method === 'POST';
    if (changing && request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      send(response, 415, {error: '请使用 JSON 请求。'}); return;
    }
    let locked = false;
    try {
      let data = {};
      if (changing) {
        if (this.planning || this.archiving || this.switchingBackend || this.resetting || this.resetError)
          throw requestError('请等待当前操作或复位完成后再切换模型。', 409);
        this.executor.assertIdle();
        this.switchingBackend = locked = true;
        const chunks = []; let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 1024) throw requestError('配置内容过长。', 413);
          chunks.push(chunk);
        }
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw requestError('请提交有效 JSON。', 400); }
        if (!data || Object.keys(data).join(',') !== 'backend' || !['openai', 'ollama'].includes(data.backend))
          throw requestError('backend 仅支持 openai 或 ollama。', 400);
      }
      const result = await this.runtime.request('model_backend', data, {channel: 'model-config', timeoutMs: 10000});
      send(response, 200, result);
    } catch (error) {
      send(response, error.statusCode || (error.errorType === 'ValueError' ? 400 : 503), {error: error.message});
    } finally {
      if (locked) this.switchingBackend = false;
    }
  }

  async handlePlan(request, response) {
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST'); send(response, 405, {error: '请使用 POST 提交任务。'}); return;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      send(response, 403, {error: '请从本地地图页面提交任务。'}); return;
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      send(response, 415, {error: '任务必须使用 JSON 格式提交。'}); return;
    }
    try {
      if (this.resetting || this.resetError) throw requestError('请先等待无人机复位完成；复位失败时点击新任务重试。', 409);
      if (this.planning || this.archiving || this.switchingBackend) throw requestError('正在规划、归档或切换模型，请等待完成。', 409);
      this.executor.assertIdle();
    } catch (error) { send(response, error.statusCode || 409, {error: error.message}); return; }
    this.planning = true;
    this.resetCompleted = this.archived = false;
    const generation = this.generation;
    const obsolete = () => generation !== this.generation;
    let cancelled = false, dispatching = false, phase = 'input';
    let briefingSession = null;
    const disconnected = () => {
      if (!obsolete() && !response.writableEnded && !dispatching) {
        cancelled = true; this.runtime.cancel('planning'); this.runtime.cancel('fleet');
      }
    };
    response.once('close', disconnected);
    try {
      const chunks = []; let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 65536) throw requestError('任务内容过长。', 413);
        chunks.push(chunk);
      }
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw requestError('无法读取任务，请提交有效 JSON。', 400); }
      if (obsolete()) throw requestError('任务已取消。', 409);
      if (cancelled || response.destroyed || this.closed) return;
      let proposal;
      if (Object.hasOwn(data ?? {}, 'preview_id')) {
        if (Object.keys(data).length !== 1 || typeof data.preview_id !== 'string')
          throw requestError('巡查确认请求无效。', 400);
        proposal = this.pendingPlan;
        if (!proposal || proposal.session.id !== data.preview_id || proposal.session !== this.briefing.session) {
          send(response, 409, {error: '巡查范围已失效，请重新确认范围。', preview_expired: true});
          return;
        }
        briefingSession = proposal.session;
      } else {
        const {instruction, conversation, flight, traffic} = this.validate(data);
        this.pendingPlan = null;
        phase = 'fleet';
        const knownFleet = planningFleet(this.getState());
        briefingSession = this.briefing.begin(instruction, knownFleet);
        const fleet = knownFleet || await this.runtime.request('fleet', {},
          {channel: 'fleet', timeoutMs: this.executionTimeoutMs});
        if (obsolete()) throw requestError('任务已取消。', 409);
        if (cancelled || this.closed) return;
        this.briefing.planningFleet(briefingSession, fleet);
        phase = 'plan';
        const result = await this.runtime.request('plan', {instruction, conversation, fleet},
          {channel: 'planning', timeoutMs: this.timeoutMs});
        if (obsolete()) throw requestError('任务已取消。', 409);
        if (cancelled || response.destroyed || this.closed) return;
        if (!result || !['ready', 'needs_clarification'].includes(result.status) ||
            typeof result.message !== 'string' || !result.message.trim() ||
            !Array.isArray(result.commands) || (result.status === 'ready') !== (result.commands.length > 0))
          throw Error('规划进程返回格式异常，请重试。');
        if (result.status === 'needs_clarification') {
          this.briefing.stage('clarification', '等待补充巡查信息', result.message);
          this.briefing.saveOutput(briefingSession, {kind: 'clarification', summary: result.message,
            revision: briefingSession.revision, evidence: [briefingSession.events.at(-1)]});
          send(response, 200, result);
          return;
        }
        const areas = result.commands.map(command => {
          const id = command?.target?.zone_id;
          return {id, name: this.briefing.zoneName(id)};
        });
        proposal = {result, flight, traffic, instruction, areas, session: briefingSession};
        if (conversation.length) {
          this.executor.validate(result);
          this.pendingPlan = proposal;
          this.briefing.stage('preview', '请确认巡查范围');
          send(response, 200, {...result, status: 'preview', preview_id: briefingSession.id, areas});
          return;
        }
      }
      const {result, flight, traffic, instruction, areas} = proposal;
      phase = 'dispatch'; dispatching = true;
      this.briefing.stage('dispatching', '已确定巡查范围', '', areas.map(area => area.name).filter(Boolean).join('、'));
      const execution = await this.executor.start(result, flight, traffic, {instruction});
      if (obsolete()) throw requestError('任务已取消。', 409);
      this.pendingPlan = null;
      this.plan = structuredClone(result);
      this.briefing.bind(briefingSession, execution);
      send(response, 200, {...result, execution});
    } catch (error) {
      if (briefingSession && !obsolete() && !this.closed && !cancelled)
        this.briefing.stage('planning_failed', '任务未能启动', '请查看任务状态后重试。');
      send(response, error.statusCode || (phase === 'plan' ? 502 : 503), {error: error.message});
    } finally {
      if (briefingSession && !obsolete() && !this.closed && cancelled)
        this.briefing.stage('cancelled', '规划请求已取消');
      if (this.pendingPlan?.session !== briefingSession) this.briefing.archiveUnbound(briefingSession);
      if (!obsolete()) this.planning = false;
      response.removeListener('close', disconnected);
    }
  }

  handleMission(request, response) {
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET'); send(response, 405, {error: '请求方法错误。'}); return;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      send(response, 403, {error: '请从本地地图页面操作任务。'}); return;
    }
    send(response, this.closed ? 503 : 200, {...this.snapshot(), ...(this.closed ? {error: '执行服务已停止。'} : {})});
  }

  async handleBriefingAction(request, response) {
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST'); send(response, 405, {error: '请使用 POST 确认操作。'}); return;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      send(response, 403, {error: '请从本地巡查页面确认操作。'}); return;
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      send(response, 415, {error: '请使用 JSON 提交审阅结果。'}); return;
    }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 4096) throw requestError('审阅请求过长。', 413);
      }
      let data;
      try { data = JSON.parse(body); }
      catch { throw requestError('无法读取审阅请求。', 400); }
      const keys = data && Object.keys(data).sort().join(',');
      const manual = data?.confirmation === 'manual';
      if (manual && !['delivery', 'response'].includes(data.disposition))
        throw requestError('请明确选择送药或投网。', 400);
      if (keys !== (manual ? 'case_id,confirmation,disposition,event_id,session_id' : 'case_id,event_id,session_id') ||
          typeof data.case_id !== 'string' || typeof data.session_id !== 'string' || !Number.isSafeInteger(data.event_id))
        throw requestError('审阅请求缺少有效的通报编号。', 400);

      const executor = this.executor;
      const requireCurrentReview = () => {
        if (this.closed || this.resetting || this.resetError || this.archiving || this.planning || executor !== this.executor || executor.uncertain)
          throw requestError('当前无法派机，请等待任务状态确认。', 409);
        const session = this.briefing.session;
        const entry = session?.cases.get(data.case_id);
        if (session?.id !== data.session_id || entry?.event_id !== data.event_id || !entry.review ||
            !executor.mission || executor.mission.mission_id !== session.missionId)
          throw requestError('这条通报已更新或已有处理记录，请查看最新通报。', 409);
        return entry;
      };
      const entry = requireCurrentReview();
      let pursuit;
      if (entry.kind === 'person') {
        const target = executor.targets.find(person => person.target_id === entry.target_id);
        const previous = [...executor.mission.rescues, ...executor.mission.responses]
          .filter(action => action.target_id === entry.target_id).at(-1);
        if (!target || (target.rescue_id || target.response_id) && previous?.status !== 'failed')
          throw requestError('人物已有处理记录，请在通报中查看进展。', 409);
        const confirmation = manual ? 'manual' : 'visual';
        const observation = manual ? target.unconfirmed_observation : target.confirmed_observation;
        if (entry.review_mode !== confirmation || !observation || observation.image_url !== entry.image?.url ||
            target.visual_status !== (manual ? 'unconfirmed' : 'confirmed'))
          throw requestError('请打开最新线索卡查看原图并确认派机。', 409);
        if (!['patient', 'armed_person'].includes(target.status)) throw requestError('请先核验人物身份。', 409);
        const disposition = manual ? data.disposition : target.status === 'patient' ? 'delivery' : 'response';
        if ((disposition === 'delivery') !== (target.status === 'patient'))
          throw requestError('所选处置方式与仿真人物身份不符，未派机。请重新核对原图。', 409);
        if (manual) target.manual_observation = observation;
        if (previous) previous.superseded = true;
        if (disposition === 'delivery') executor.rescuePatient(target, observation, confirmation);
        else executor.respondArmedPerson(target, observation, confirmation);
      } else if (entry.kind === 'vehicle') {
        if (manual) throw requestError('请从车辆通报开始追踪。', 409);
        const state = await this.runtime.request('abnormal_state', {},
          {channel: 'fleet', timeoutMs: this.executionTimeoutMs});
        if (response.destroyed) return;
        requireCurrentReview();
        const target = state.targets?.find(item => item.id === entry.target_id && item.kind === 'vehicle');
        if (!target) throw requestError('当前仿真中已找不到这辆车。', 409);
        ({pursuit} = await executor.startPursuit(target, executor.mission.settings.tasks.pursuit));
      } else throw requestError('这条线索暂时无法派机。', 409);
      this.briefing.refresh();
      send(response, 202, {accepted: true, ...(pursuit && {pursuit})});
    } catch (error) {
      send(response, error.statusCode || 503, {error: error.message});
    }
  }

  handleReset(request, response) {
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST'); send(response, 405, {error: '请使用 POST 创建新任务。'}); return;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      send(response, 403, {error: '请从本地地图页面操作。'}); return;
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      send(response, 415, {error: '请使用 JSON 请求。'}); return;
    }
    request.resume();
    if (this.closed) { send(response, 503, {error: '执行服务已停止。'}); return; }
    if (this.switchingBackend) { send(response, 409, {error: '正在切换模型，请稍候。'}); return; }
    if (!this.resetPromise) {
      let reservation;
      try {
        reservation = global.desktopReserveReset?.('City');
        void this.beginReset(reservation);
      } catch (err) {
        reservation?.release();
        send(response, 409, {error: err.message});
        return;
      }
    }
    send(response, 202, this.snapshot());
  }

  async handleArchive(request, response) {
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST'); send(response, 405, {error: '请使用 POST 归档任务。'}); return;
    }
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
      send(response, 403, {error: '请从本地地图页面操作。'}); return;
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      send(response, 415, {error: '请使用 JSON 请求。'}); return;
    }
    request.resume();
    try {
      await this.archiveMission();
      send(response, 200, this.snapshot());
    } catch (error) { send(response, error.statusCode || 503, {error: error.message}); }
  }

  handleImage(request, response, url) {
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.setHeader('Allow', 'GET, HEAD'); send(response, 405, {error: '请求方法错误。'}); return;
    }
    const mission = this.executor.mission;
    try {
      const id = url.searchParams.get('mission_id');
      const filename = url.searchParams.has('frame') ?
        this.briefing.history.replayImage(id, url.searchParams.get('zone'), url.searchParams.get('frame')) :
        mission?.mission_id === id && this.executor.imageFiles.get(url.searchParams.get('id'));
      if (!filename) { send(response, 404, {error: '本次任务不存在该图片。'}); return; }
      const actual = fs.realpathSync(filename);
      const base = fs.realpathSync(path.join(this.executor.root, 'output'));
      const relative = path.relative(base, actual);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('Invalid path');
      const stat = fs.statSync(actual);
      response.writeHead(200, {'Content-Type': 'image/jpeg', 'Content-Length': stat.size,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
      if (request.method === 'HEAD') response.end();
      else fs.createReadStream(actual).on('error', () => response.destroy()).pipe(response);
    } catch { send(response, 404, {error: '异常图片无法读取。'}); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingPlan = null;
    this.briefing.close();
    this.executor.close();
    this.runtime.close();
  }
}

module.exports = LlmController;
module.exports.MissionExecutor = MissionExecutor;
