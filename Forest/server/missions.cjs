'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  flightLevels,
  free,
  geo,
  ids,
  overviewVantage,
  overviewVantages,
  partitionArea,
  plan,
  region,
  targets,
  zoneReviewPoints,
} = require('./route-planner.cjs');
const { initMissionFleet } = require('./fleet-profiles.cjs');
const { observe, evaluate } = require('./incidents.cjs');
const { configure: configureLlm } = require('../llm/client.cjs');
const llm = require('../llm/planner.cjs');
const Observer = require('./observer.cjs');
const Coverage = require('./coverage.cjs');
const {
  allocateMissionDir,
  listMissionDirs,
  missionFile,
  reconDir,
  writeJsonAtomic,
  writeBriefingFiles,
} = require('./mission-store.cjs');
const now = () => new Date().toISOString();
const active = (m) => ['starting', 'running', 'paused', 'returning', 'stopping'].includes(m?.status);
const conflict = (message) => Object.assign(Error(message), { statusCode: 409 });
const names = {
  overview: '高空俯瞰',
  review_zone: '低空复查',
  search: '搜索',
  respond: '仿真处置',
  resupply: '返航补弹',
  home: '返航',
};
const offline = ids.map((name) => ({ name, available: true, speed_m_s: 0, position_m: [700, -270] }));

const triggerLabels = {
  incident_confirmed: '确认火情待处置',
  vehicle_recalled: '无人机召回重分',
  resupply_needed: '余弹耗尽返航补弹',
  resupply_completed: '基站补弹再出动',
};

const isFireTarget = (kind) => kind === 'fire' || kind === 'smoke';
const STRATEGIC_EVENTS = new Set(['incident_confirmed', 'vehicle_recalled']);
const RESOLVED_STATUSES = new Set(['复查通过', '已扑灭']);
// 第 6 步（12-20）：灭火弹动画（UE 插件 ForestUAV forestuav.fx）。到火点后降到离地 40 m 投放，落地即记"已扑灭"，
// 火焰与余烟约 24 s 散尽（网页显示"熄灭中"）；补弹在停机位上方 1 m 悬停，弹逐枚飞到机腹后再落地。
const DROP_AGL_M = 40;
const FIRE_FADE_MS = 24000;
const RESUPPLY_FIRST_BALL_MS = 1200;
const RESUPPLY_PER_BALL_MS = 1550;

module.exports = class Missions {
  constructor(root, sim, fires, observer = new Observer(), ask = llm.ask, summarize = null) {
    Object.assign(this, { sim, fires, observer, ask, summarize });
    this.outputDir = path.join(root, 'output');
    fs.mkdirSync(this.outputDir, { recursive: true });
    this.history = [];
    for (const { file } of listMissionDirs(this.outputDir)) {
      try {
        const m = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (active(m)) {
          m.status = 'failed';
          m.error = '服务中断';
          this.save(m);
        }
        this.history.push(this.summary(m));
      } catch (e) {
        console.error(e.message);
      }
    }
    this.history.sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
    this.previews = new Map();
    this.overviewBuffers = new Map();
    this.briefingState = new Map();
    this.resetting = false;
    this.resetPromise = null;
  }
  active() {
    return active(this.current);
  }
  summary({ id, time, name, status, count, completed }) {
    return { id, time, name, status, count, completed };
  }
  configuredModelName() {
    try {
      return configureLlm().model || null;
    } catch {
      return null;
    }
  }
  read(id) {
    if (!this.history.some((m) => m.id === id)) throw Error('任务记录不存在');
    return JSON.parse(fs.readFileSync(missionFile(this.outputDir, id), 'utf8'));
  }
  save(m) {
    writeJsonAtomic(missionFile(this.outputDir, m.id), m);
  }
  log(m, message, meta = {}) {
    const inc = meta.incident && m.incidents.find((i) => i.id === meta.incident);
    const entry = {
      id: m.events.length + 1,
      time: now(),
      message,
      ...meta,
      ...(inc ? { snapshot: { ...inc } } : {}),
    };
    m.events.push(entry);
    m.version++;
    return entry;
  }
  clearBriefingState(m) {
    if (!m?.id) return;
    const st = this.briefingState.get(m.id);
    if (!st) return;
    clearTimeout(st.timer);
    st.timer = null;
    st.abort?.abort();
    st.abort = null;
    st.pendingIds.clear();
    this.briefingState.delete(m.id);
  }
  close() {
    for (const id of [...this.briefingState.keys()]) {
      this.clearBriefingState({ id });
    }
    this.observer?.close?.();
  }
  markBriefingTrigger(m, event, { immediate = false } = {}) {
    if (!this.summarize || !m?.id || !event?.id || m.source !== 'llm' || this.resetting) return;
    if (event.kind === 'briefing') return;
    let st = this.briefingState.get(m.id);
    if (!st) {
      st = { timer: null, running: false, pendingIds: new Set(), failures: 0, abort: null };
      this.briefingState.set(m.id, st);
    }
    st.pendingIds.add(event.id);
    if (st.running || st.failures >= 3) return;
    if (immediate && st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    if (!st.timer) {
      st.timer = setTimeout(() => {
        st.timer = null;
        void this.runBriefing(m);
      }, immediate ? 20 : 600);
      st.timer.unref?.();
    }
  }
  async runBriefing(m) {
    const st = this.briefingState.get(m?.id);
    if (!st || st.running || !st.pendingIds.size || !this.summarize || this.current !== m) return;
    st.running = true;
    const triggerIds = [...st.pendingIds].sort((a, b) => a - b).slice(-12);
    const maxTriggerId = triggerIds.at(-1);
    const nonBriefing = (m.events || []).filter((e) => e.kind !== 'briefing');
    const eventMap = new Map();
    for (const e of nonBriefing.slice(-16)) eventMap.set(e.id, e);
    for (const tid of triggerIds) {
      const found = nonBriefing.find((e) => e.id === tid);
      if (found) eventMap.set(found.id, found);
    }
    const events = [...eventMap.values()].sort((a, b) => a.id - b.id);
    if (!events.length || !triggerIds.length) {
      st.running = false;
      return;
    }
    const modelName = m.llm?.model || this.configuredModelName();
    m.briefing = {
      ...(m.briefing || {}),
      status: 'generating',
      model: modelName,
      error: null,
    };
    m.version++;
    this.save(m);

    const controller = new AbortController();
    st.abort = controller;
    const t0 = Date.now();
    try {
      const ctx = llm.briefingContext(m, events, triggerIds, m.briefings?.at(-1) || null);
      const raw = await this.summarize(ctx, controller.signal);
      if (controller.signal.aborted || this.current !== m || !this.briefingState.has(m.id)) return;
      const validated = llm.validateBriefing(raw, events, triggerIds);
      const latencyMs = Date.now() - t0;
      st.failures = 0;
      for (const id of [...st.pendingIds]) {
        if (id <= maxTriggerId) st.pendingIds.delete(id);
      }
      m.llm ||= {
        model: modelName,
        status: 'ready',
        active_stage: null,
        calls: 0,
        llm_hits: 0,
        fallbacks: 0,
        last_latency_ms: null,
        last_error: null,
      };
      m.llm.calls++;
      m.llm.llm_hits++;
      m.llm.last_latency_ms = latencyMs;

      m.briefings = m.briefings || [];
      const entry = {
        id: 'B' + (m.briefings.length + 1),
        at: now(),
        summary: validated.summary,
        next_focus: validated.next_focus,
        evidence: validated.evidence,
        model: modelName,
        latency_ms: latencyMs,
      };
      m.briefings.push(entry);
      try {
        writeBriefingFiles(this.outputDir, m.id, m.briefings.length, entry);
      } catch (e) {
        console.error('[missions] writeBriefingFiles:', e.message);
      }
      m.briefing = { ...entry, status: 'ready', error: null };
      this.log(m, entry.summary, {
        kind: 'briefing',
        source: 'llm',
        briefing_id: entry.id,
        next_focus: entry.next_focus,
        evidence: entry.evidence,
        model: entry.model,
        latency_ms: latencyMs,
      });
      this.save(m);
    } catch (err) {
      if (
        err?.name === 'AbortError' ||
        controller.signal.aborted ||
        this.current !== m ||
        !this.briefingState.has(m.id)
      ) {
        return;
      }
      st.failures++;
      m.briefing = {
        ...(m.briefing || {}),
        status: 'error',
        model: modelName,
        error: err?.message || '态势研判暂不可用',
      };
      m.version++;
      this.save(m);
    } finally {
      if (st.abort === controller) st.abort = null;
      st.running = false;
      if (
        this.briefingState.get(m.id) === st &&
        this.current === m &&
        st.pendingIds.size > 0 &&
        st.failures < 3
      ) {
        st.timer = setTimeout(() => {
          st.timer = null;
          void this.runBriefing(m);
        }, 800);
        st.timer.unref?.();
      }
    }
  }
  // 12-21：同一处火会在多张画面里被重复框到，事件按对应的火点编号去重，分"已知/新增"报，避免大模型把检出次数当成新火点。
  describeDetections(detections) {
    const list = detections || [];
    if (!list.length) return '未发现异常';
    const tagged = list.filter((d) => isFireTarget(d?.kind) && d.incident_id);
    if (!tagged.length) return '未发现区域内火情';
    const ids = [...new Set(tagged.map((d) => d.incident_id))];
    const fresh = [...new Set(tagged.filter((d) => d.new_incident).map((d) => d.incident_id))];
    const known = ids.filter((id) => !fresh.includes(id));
    const fmt = (arr) => (arr.length ? `（${arr.join('、')}）` : '');
    return `复核已知火点 ${known.length} 处${fmt(known)}，新增 ${fresh.length} 处${fmt(fresh)}`;
  }
  logSectorFrameResult(m, t, frame, detections) {
    if (!t.sector || !['review_zone', 'search'].includes(t.kind)) {
      this.log(m, `${t.vehicle} ${names[t.kind]} · ${this.describeDetections(detections)}`, {
        task: t.id,
        frame,
        coverage: m.coverage,
      });
      return;
    }
    const sectorTasks = m.tasks.filter((x) => x.kind === t.kind && x.sector === t.sector);
    const isObserved = (x) => x === t || x.status === 'done' || Array.isArray(x.detections);
    const hasPending = sectorTasks.some((x) => !isObserved(x) && ['queued', 'running'].includes(x.status));
    if (hasPending) return;

    const completed = sectorTasks.filter(isObserved);
    const vehicles = [...new Set(completed.map((x) => x.vehicle).filter(Boolean))];
    const allDetections = completed.flatMap((x) => x.detections || []);
    const resultText = this.describeDetections(allDetections);

    const zone = (m.zones || []).find((z) => z.id === t.sector);
    const secMeta = (m.sectors || []).find((s) => s.id === t.sector);
    const sectorLabel = zone?.risk_level
      ? `${t.sector}（${zone.risk_level}）`
      : secMeta?.label
        ? `${t.sector}（${secMeta.label}）`
        : t.sector;
    const summaryFrame =
      completed.findLast((x) => x.frame && (x.detections?.length || 0) > 0)?.frame || frame;

    const ev = this.log(
      m,
      `${vehicles.join(' / ')} 完成 ${sectorLabel} ${names[t.kind]}（${completed.length} 点）· ${resultText}`,
      {
        task: t.id,
        sector: t.sector,
        frame: summaryFrame,
        coverage: m.coverage,
      },
    );
    this.markBriefingTrigger(m, ev);
  }
  async preview(input, model) {
    const { connected, drones, session_id } = this.sim.state;
    const fleet = connected ? drones : offline;
    const area = geo.normalize(input?.area);
    let p;
    if (model) {
      const availableFleet = fleet.filter(free);
      const sectors = partitionArea(area, availableFleet);
      const ctx = llm.initialContext({ ...input, area }, fleet, sectors);
      const raw = await this.ask(ctx);
      const decision = llm.validateInitial(raw, ctx.fleet, sectors, Boolean(input?.response));
      p = plan({ ...input, area, source: 'llm' }, fleet, decision);
    } else {
      p = plan({ ...input, area, source: 'manual' }, fleet, {});
    }
    p.id = randomUUID();
    p.session = connected ? session_id : null;
    p.profiles = Object.fromEntries(
      ids.map((id) => [id, Math.min(90, Math.max(3, Number(input.profiles?.[id]?.speed) || p.speed))]),
    );
    p.fleet = initMissionFleet(fleet, p.assignments, input.profiles);
    this.previews.set(p.id, p);
    if (this.previews.size > 30) this.previews.delete(this.previews.keys().next().value);
    return p;
  }
  enqueue(m, kind, vehicle, position, incident, sector = null) {
    const t = {
      id: 'T' + (m.tasks.length + 1),
      kind,
      vehicle,
      position,
      incident,
      ...(sector ? { sector } : {}),
      status: 'queued',
    };
    m.tasks.push(t);
    return t;
  }
  async run(id) {
    if (this.resetting) throw conflict('正在复位机队，请稍候');
    if (this.active() || this.editing) throw conflict('任务或场景同步正在运行');
    const p = this.previews.get(id),
      state = this.sim.state;
    if (!p || !state.connected || state.paused || !p.session || p.session !== state.session_id)
      throw conflict('请连接仿真并重新预览');
    const fleet = state.drones.filter(free),
      home = {};
    for (const name of [...p.scouts, ...p.reserves]) {
      const d = fleet.find((d) => d.name === name);
      if (!d) throw conflict(name + ' 无法起飞，请重新规划');
      home[name] = (geo.inside(d.base_m) ? d.base_m : d.position_m).slice(0, 2);
    }
    const allocated = allocateMissionDir(this.outputDir);
    const m = (this.current = {
      ...p,
      fleet: structuredClone(p.fleet || initMissionFleet(fleet, p.assignments, p.profiles)),
      sectors: structuredClone(p.sectors || []),
      assignments: structuredClone(p.assignments || []),
      id: allocated.id,
      output_dir: `output/${allocated.id}`,
      time: now(),
      status: 'starting',
      home,
      areas: [p.area],
      tasks: [],
      incidents: [],
      events: [],
      allocations: [
        {
          id: 'A1',
          time: now(),
          kind: 'initial',
          source: p.source || 'manual',
          trigger: '任务启动初始分配',
          summary: p.summary || (p.source === 'llm' ? '大模型完成初始异构机队分配' : '规则完成初始分区分配'),
          assignments: structuredClone(p.assignments || []),
          actions: [],
        },
      ],
      coverage: 0,
      completed: 0,
      version: 0,
      recalled: [],
      replans: 0,
      briefing: null,
      briefings: [],
      llm: {
        model: this.configuredModelName(),
        status: 'idle',
        active_stage: null,
        calls: 0,
        llm_hits: 0,
        fallbacks: 0,
        last_latency_ms: null,
        last_error: null,
      },
    });
    this.pendingModel = new AbortController();
    this.previews.clear();
    for (const r of m.routes) {
      r.points.forEach((pos, idx) =>
        this.enqueue(m, 'search', r.vehicle, pos, undefined, r.point_sectors?.[idx] || null),
      );
    }
    this.coverage = new Coverage(
      p.area,
      m.tasks.map((t) => t.position),
    );
    this.log(m, m.allocations[0].summary, { allocation: 'A1' });
    try {
      const scene = await this.fires.state(this.sim);
      if (m.status !== 'starting') return m;
      this.truth = scene.items;
      await this.sim.request('begin', { mission: m.id, payloads: this.fxPayloads(m) }, 15000);
      if (m.status !== 'starting') return m;
      m.status = 'running';
      this.log(m, '开始巡查 · ' + m.scouts.join(' / '));
      this.save(m);
      this.pump(m);
      return m;
    } catch (e) {
      this.finish(m, 'failed', e.message);
      throw e;
    }
  }
  async startAuto(input) {
    if (this.resetting) throw conflict('正在复位机队，请稍候');
    if (this.active() || this.editing) throw conflict('任务或场景同步正在运行');
    const state = this.sim.state;
    if (!state.connected || state.paused) throw conflict('请连接仿真后再启动任务');
    const area = geo.normalize(input?.area);
    const fleet = state.drones.filter(free);
    if (!fleet.length) throw conflict('未找到可用无人机');
    const ovPlan = overviewVantages(area, fleet);
    const overviewScouts = ovPlan.routes.map((r) => r.vehicle);
    if (!overviewScouts.length) throw conflict('未找到可执行高空俯瞰的无人机');
    const home = {};
    for (const d of fleet) {
      home[d.name] = (geo.inside(d.base_m) ? d.base_m : d.position_m).slice(0, 2);
    }
    const speed = Number(input?.speed ?? 45);
    if (!(speed >= 3 && speed <= 90)) throw Error('巡航速度范围为 3–90 m/s');
    const profiles = Object.fromEntries(
      ids.map((id) => [id, Math.min(90, Math.max(3, Number(input?.profiles?.[id]?.speed) || speed))]),
    );
    const allocated = allocateMissionDir(this.outputDir);
    const m = (this.current = {
      id: allocated.id,
      output_dir: `output/${allocated.id}`,
      time: now(),
      session: state.session_id,
      name: geo.label(area),
      pipeline: 'auto_recon_zoning',
      phase: 'recon',
      status: 'starting',
      source: input?.source === 'manual' ? 'manual' : 'llm',
      response: true,
      speed,
      profiles,
      area,
      areas: [area],
      home,
      scouts: overviewScouts,
      reserves: fleet.filter((d) => !overviewScouts.includes(d.name)).map((d) => d.name),
      fleet: initMissionFleet(fleet, [], input?.profiles),
      overview: {
        vehicle: overviewScouts[0],
        vehicles: overviewScouts,
        mode: ovPlan.mode,
        total: ovPlan.points.length,
        completed: 0,
        center: ovPlan.center,
        box: ovPlan.box,
        agl: ovPlan.agl,
        frame: null,
        image_url: null,
        fire_count: 0,
        smoke_count: 0,
      },
      zones: [],
      sectors: [],
      assignments: [],
      routes: [],
      tasks: [],
      incidents: [],
      events: [],
      allocations: [],
      coverage: 0,
      completed: 0,
      count: ovPlan.points.length,
      version: 0,
      recalled: [],
      replans: 0,
      briefing: null,
      briefings: [],
      llm: {
        model: this.configuredModelName(),
        status: 'idle',
        active_stage: null,
        calls: 0,
        llm_hits: 0,
        fallbacks: 0,
        last_latency_ms: null,
        last_error: null,
      },
    });
    this.pendingModel = new AbortController();
    this.previews.clear();
    this.overviewBuffers.set(m.id, { tiles: [], detections: [], finalized: false });
    this.coverage = new Coverage(area, []);
    let firstTask = null;
    for (const r of ovPlan.routes) {
      for (const pos of r.points) {
        const t = this.enqueue(m, 'overview', r.vehicle, pos);
        t.altitude = ovPlan.agl;
        firstTask ||= t;
      }
    }
    const startLog =
      ovPlan.points.length > 1
        ? `启动全自动巡查：派遣 ${overviewScouts.join(' / ')} 分区域并行高空侦察（${ovPlan.agl} m，共 ${ovPlan.points.length} 帧拼接）`
        : `启动全自动巡查：派遣 ${overviewScouts[0]} 飞往任务区中心高空 (${ovPlan.agl} m) 俯瞰侦察`;
    this.log(m, startLog, firstTask ? { task: firstTask.id } : {});
    try {
      const scene = await this.fires.state(this.sim);
      if (m.status !== 'starting') return m;
      this.truth = scene.items;
      await this.sim.request('begin', { mission: m.id, payloads: this.fxPayloads(m) }, 15000);
      if (m.status !== 'starting') return m;
      m.status = 'running';
      this.save(m);
      this.pump(m);
      return m;
    } catch (e) {
      this.finish(m, 'failed', e.message);
      throw e;
    }
  }
  currentTask(m, vehicle) {
    return m.tasks.find((t) => t.vehicle === vehicle && t.status === 'running');
  }
  pump(m) {
    if (this.current !== m || !active(m)) return;
    if (m.status === 'stopping') {
      if (!m.waitingForStop && !m.tasks.some((t) => t.status === 'running'))
        this.finish(m, m.error ? 'failed' : 'stopped', m.error);
      return;
    }
    if (!['running', 'returning'].includes(m.status)) return;
    for (const vehicle of Object.keys(m.home)) {
      if (this.currentTask(m, vehicle)) continue;
      const queued = m.tasks.filter((t) => t.vehicle === vehicle && t.status === 'queued');
      const next =
        queued.find((t) => !['search', 'review_zone'].includes(t.kind)) ||
        queued.find((t) => t.priority) ||
        queued[0];
      if (next) {
        next.status = 'running';
        next.start = now();
        m.version++;
        void this.execute(m, next);
      }
    }
    if (m.tasks.some((t) => ['running', 'queued'].includes(t.status))) return;
    if (m.status === 'running') {
      m.status = 'returning';
      m.phase = 'returning';
      const returnEv = this.log(m, '搜索结束，返回各机基站位置');
      this.markBriefingTrigger(m, returnEv);
      for (const vehicle of new Set(m.tasks.map((t) => t.vehicle))) {
        if (!m.recalled.includes(vehicle) && !this.isAtHome(m, vehicle)) {
          this.enqueue(m, 'home', vehicle, m.home[vehicle]);
        }
      }
      return this.pump(m);
    }
    this.finish(m, m.incidents.some((i) => !RESOLVED_STATUSES.has(i.status)) ? 'pending_review' : 'complete');
  }
  async execute(m, t) {
    const { vehicle, position, kind } = t;
    const live = () => this.current === m && ['running', 'paused', 'returning'].includes(m.status);
    try {
      if (this.sim.state.session_id !== m.session) throw Error('仿真连接已变化');
      const frame = ['overview', 'search', 'review_zone'].includes(kind) ? t.id : null;
      const from = this.sim.state.drones.find((d) => d.name === vehicle)?.position_m;
      if (!from) throw Error('无法读取当前位置');
      const levels = flightLevels(from, position, vehicle, kind, t.altitude);
      const { transit, ground } = levels;
      // 灭火：直接飞到火点上方离地 40 m（航段先在巡航高度平飞再垂直下降），投完爬回原巡航高度。
      const z = kind === 'respond' ? ground - DROP_AGL_M : levels.z;
      const isBaseDock = kind === 'home' || kind === 'resupply';
      t.flight = { z, transit, ground, speed: m.profiles[vehicle] };
      if (kind === 'respond' && (m.fleet?.[vehicle]?.remaining_payload ?? 0) <= 0) {
        // 兜底：机上已无弹时不起飞投空弹，火情退回"已确认"交给补弹流程（正常派单不会走到这里）。
        const inc = m.incidents.find((i) => i.id === t.incident);
        if (inc && inc.status === '处置中') {
          inc.status = '已确认';
          inc.attempts = Math.max(0, (inc.attempts || 1) - 1);
        }
        this.log(m, `${vehicle} 机上已无灭火弹，取消前往 ${t.incident}，火情等待补弹后处置`, { task: t.id, incident: t.incident });
        t.status = 'done';
        this.ensureResupplyForPendingFires(m, vehicle, t);
        return;
      }
      const skipLeg = kind === 'resupply' && this.isAtHome(m, vehicle) && this.sim.state.drones.find((d) => d.name === vehicle)?.airborne === false;
      const result = skipLeg ? {} : await this.sim.request(
        'leg',
        {
          mission: m.id,
          vehicle,
          position: [...position, z],
          speed: m.profiles[vehicle],
          ground,
          transit_z: transit,
          frame,
          ...(frame ? { recon_dir: reconDir(this.outputDir, m.id) } : {}),
          ...(isBaseDock ? { land: true } : {}),
          ...(kind === 'resupply' ? { load_hover_m: 1.0 } : {}),
        },
        3600000,
      );
      if (!live()) return;
      if (this.sim.state.session_id !== m.session) throw Error('仿真会话已变更');
      if (kind === 'overview') {
        await this.handleOverviewComplete(m, t, frame, result.camera);
      } else if (frame) {
        const detections = await this.observer.observe(frame, result.camera, {
          missionId: m.id,
          outputDir: this.outputDir,
        });
        if (!live()) return;
        Object.assign(t, { frame, camera: result.camera, detections });
        m.coverage = this.coverage.capture(result.camera);
        if (['search', 'review_zone'].includes(kind)) m.completed++;
        const changed = observe(m, t, result.camera, detections);
        this.logSectorFrameResult(m, t, frame, detections);
        for (const inc of changed) {
          if (!live()) return;
          await this.handleIncidentChange(m, inc, t, detections);
        }
      } else if (kind === 'respond') {
        const inc = m.incidents.find((i) => i.id === t.incident);
        // 余弹减一、"熄灭中"按脱钩/落地时刻在 dropExtinguisher 里同步，这里只记结果。
        await this.dropExtinguisher(m, t, levels.z, live, inc);
        if (!live()) return;
        inc.status = '已扑灭';
        inc.misses = 0;
        inc.reviews = 0;
        const left = m.fleet?.[vehicle]?.remaining_payload ?? 0;
        const max = m.fleet?.[vehicle]?.max_payload ?? 0;
        const extEv = this.log(m, `${vehicle} 投放灭火弹 · ${inc.id}（余弹 ${left}/${max}），火点已扑灭，火焰熄灭中`, {
          task: t.id,
          incident: inc.id,
          snapshot: structuredClone(inc),
        });
        this.markBriefingTrigger(m, extEv);
        if (!live()) return;
        if (left <= 0) {
          this.ensureResupplyForPendingFires(m, vehicle, t);
        }
        this.scheduleExtinguisherReturnIfIdle(m, vehicle, t);
      } else if (kind === 'resupply') {
        await this.loadAtPad(m, t, live);
        if (!live()) return;
        this.dispatchAfterResupply(m, vehicle);
      } else {
        this.log(m, vehicle + ' 已返回并降落至基站停机位', { task: t.id });
        if (
          m.status === 'running' &&
          m.fleet?.[vehicle]?.can_extinguish &&
          !m.recalled.includes(vehicle)
        ) {
          const max = m.fleet[vehicle].max_payload || 0;
          if ((m.fleet[vehicle].remaining_payload ?? max) <= 0 && max > 0 && this.pendingConfirmedFires(m).length > 0 &&
            !m.tasks.some((x) => x.vehicle === vehicle && x.kind === 'resupply' && ['queued', 'running'].includes(x.status))) {
            // 已在停机位：起飞到 1 m 播补给动画再落地，不再落地瞬间回满（12-20）。
            this.enqueue(m, 'resupply', vehicle, m.home[vehicle]);
          }
        }
      }
      t.status = 'done';
    } catch (e) {
      if (live()) {
        t.status = 'failed';
        m.error = vehicle + ' · ' + e.message;
        this.log(m, m.error, { task: t.id });
        this.halt(m);
      }
    } finally {
      if (t.status === 'running') t.status = 'cancelled';
      t.end = now();
      if (this.current === m) {
        m.version++;
        this.save(m);
        this.pump(m);
      }
    }
  }
  deterministicZoneAllocation(ctx) {
    const fleet = ctx.fleet || [];
    const entryMap = new Map(
      fleet.map((d) => [
        d.id,
        {
          vehicle: d.id,
          extinguish_incidents: [],
          review_zones: [],
          reason: '',
        },
      ]),
    );
    const extFleet = fleet
      .filter((d) => d.can_extinguish && (d.remaining_payload || 0) > 0)
      .sort((a, b) => a.id.localeCompare(b.id));
    const unassigned = [...(ctx.fires || [])];
    if (extFleet.length && unassigned.length) {
      const cap = new Map(extFleet.map((d) => [d.id, Math.max(0, d.remaining_payload || 0)]));
      const quota = new Map(extFleet.map((d) => [d.id, 0]));
      let totalTarget = Math.min(
        unassigned.length,
        extFleet.reduce((sum, d) => sum + cap.get(d.id), 0),
      );
      while (totalTarget > 0) {
        let progressed = false;
        for (const d of extFleet) {
          if (totalTarget <= 0) break;
          if (quota.get(d.id) < cap.get(d.id)) {
            quota.set(d.id, quota.get(d.id) + 1);
            totalTarget--;
            progressed = true;
          }
        }
        if (!progressed) break;
      }

      const centroidOf = (list) => {
        const pts = list.filter((f) => Array.isArray(f.position) && f.position.length >= 2);
        if (!pts.length) return [0, 0];
        return [
          pts.reduce((s, f) => s + f.position[0], 0) / pts.length,
          pts.reduce((s, f) => s + f.position[1], 0) / pts.length,
        ];
      };
      const dist2d = (a, b) => (Array.isArray(a) && Array.isArray(b) ? geo.dist(a, b) : 0);

      const sizes = [...quota.values()].filter((q) => q > 0).sort((a, b) => b - a);
      const clusters = [];
      for (const size of sizes) {
        if (!unassigned.length) break;
        const center = centroidOf(unassigned);
        unassigned.sort((a, b) => {
          const da = dist2d(a.position, center);
          const db = dist2d(b.position, center);
          return db !== da ? db - da : String(a.id).localeCompare(String(b.id));
        });
        const group = [unassigned.shift()];
        while (group.length < size && unassigned.length) {
          const gCenter = centroidOf(group);
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let i = 0; i < unassigned.length; i++) {
            const d = dist2d(unassigned[i].position, gCenter);
            if (d < bestDist || (d === bestDist && String(unassigned[i].id) < String(unassigned[bestIdx].id))) {
              bestDist = d;
              bestIdx = i;
            }
          }
          group.push(unassigned.splice(bestIdx, 1)[0]);
        }
        clusters.push({ fires: group, center: centroidOf(group) });
      }

      const available = new Set(extFleet.filter((d) => quota.get(d.id) > 0).map((d) => d.id));
      for (const cluster of clusters) {
        const candidates = extFleet
          .filter((d) => available.has(d.id) && cap.get(d.id) >= cluster.fires.length)
          .sort((a, b) => {
            const qa = quota.get(a.id) === cluster.fires.length ? 0 : 1;
            const qb = quota.get(b.id) === cluster.fires.length ? 0 : 1;
            if (qa !== qb) return qa - qb;
            const da = dist2d(a.position, cluster.center);
            const db = dist2d(b.position, cluster.center);
            return da !== db ? da - db : a.id.localeCompare(b.id);
          });
        const chosen = candidates[0];
        if (!chosen) continue;
        available.delete(chosen.id);
        let cur = Array.isArray(chosen.position) ? chosen.position : cluster.center;
        const remaining = [...cluster.fires];
        const ordered = [];
        while (remaining.length) {
          let bestIdx = 0;
          let bestDist = Infinity;
          for (let i = 0; i < remaining.length; i++) {
            const d = dist2d(cur, remaining[i].position);
            if (d < bestDist) {
              bestDist = d;
              bestIdx = i;
            }
          }
          const nextFire = remaining.splice(bestIdx, 1)[0];
          ordered.push(nextFire.id);
          if (Array.isArray(nextFire.position)) cur = nextFire.position;
        }
        entryMap.get(chosen.id).extinguish_incidents.push(...ordered);
      }
    }

    const zones = [...(ctx.zones || [])].sort((a, b) => {
      const rank = { High: 0, Low: 1, Monitor: 2 };
      const ra = rank[a.risk_level] ?? 3;
      const rb = rank[b.risk_level] ?? 3;
      if (ra !== rb) return ra - rb;
      return (b.review_point_count || 0) - (a.review_point_count || 0);
    });

    const loadPts = (id) =>
      entryMap.get(id).review_zones.reduce((s, zid) => {
        const z = zones.find((x) => x.id === zid);
        return s + (z?.review_point_count || 1);
      }, 0);

    for (const z of zones) {
      const scout = [...fleet].sort((a, b) => {
        const ra = a.role_type === 'scout' ? 0 : 1;
        const rb = b.role_type === 'scout' ? 0 : 1;
        if (ra !== rb) return ra - rb;
        const pa = loadPts(a.id);
        const pb = loadPts(b.id);
        if (pa !== pb) return pa - pb;
        return (z.distances_m?.[a.id] ?? 0) - (z.distances_m?.[b.id] ?? 0);
      })[0];
      if (scout) entryMap.get(scout.id).review_zones.push(z.id);
    }

    return llm.validateZoneAllocation(
      {
        summary: '按高空风险分区完成灭火编组与低空防漏检分工',
        assignments: [...entryMap.values()],
      },
      ctx,
    );
  }
  dedupeOverviewDetections(m, detections, radiusM = 35) {
    const groups = [];
    for (const d of detections || []) {
      if (!isFireTarget(d?.kind) || !Array.isArray(d?.position) || !m.areas.some((a) => geo.contains(a, d.position))) continue;
      const match = groups.find(
        (g) => isFireTarget(g.kind) && geo.dist(g.position, d.position) < radiusM,
      );
      if (!match) {
        groups.push({
          kind: d.kind,
          position: [...d.position],
          confidence: Number(d.confidence) || 0.7,
          review: Boolean(d.review),
          hits: 1,
        });
      } else {
        if (d.kind === 'fire') match.kind = 'fire';
        match.hits++;
        match.position = match.position.map((n, idx) => n + (d.position[idx] - n) / match.hits);
        match.confidence = Math.max(match.confidence, Number(d.confidence) || 0.7);
        match.review = match.review && Boolean(d.review);
      }
    }
    return groups;
  }
  async handleOverviewComplete(m, t, frame, camera) {
    const live = () => ['running', 'paused'].includes(m.status) && this.current === m;
    const total = m.overview?.total || 1;
    if (total <= 1) {
      m.phase = 'zoning';
      m.version++;
      this.log(m, '高空俯瞰拍摄完成，正在识别火点并执行动态规划风险分区…', { task: t.id });
      this.save(m);

      const ov = await this.observer.observeOverview(frame, camera, {
        max_zones: 5,
        missionId: m.id,
        outputDir: this.outputDir,
      });
      if (!live()) return;

      Object.assign(t, { frame, camera, detections: ov.detections });
      m.coverage = this.coverage.capture(camera);
      m.completed++;
      m.overview.completed = 1;
      await this.finalizeOverviewAndAllocate(m, t, ov, camera);
      return;
    }

    // Preserve tile _raw.png files until observeOverviewMosaic completes stitching.
    const detections = await this.observer.observe(frame, camera, {
      keepRaw: true,
      missionId: m.id,
      outputDir: this.outputDir,
    });
    if (!live()) return;

    Object.assign(t, { frame, camera, detections });
    m.coverage = this.coverage.capture(camera);
    m.completed++;
    m.overview.completed = (m.overview.completed || 0) + 1;

    let buf = this.overviewBuffers.get(m.id);
    if (!buf) {
      buf = { tiles: [], detections: [], finalized: false };
      this.overviewBuffers.set(m.id, buf);
    }
    buf.tiles.push({ frame, camera });
    buf.detections.push(...detections);

    const remaining = m.tasks.some(
      (x) => x !== t && x.kind === 'overview' && ['queued', 'running'].includes(x.status),
    );
    if (remaining || buf.finalized) return;

    buf.finalized = true;
    const deduped = this.dedupeOverviewDetections(m, buf.detections, 35);
    m.phase = 'zoning';
    m.version++;
    this.log(
      m,
      `高空 ${buf.tiles.length} 帧拍摄完成，正在拼接全景图并执行动态规划风险分区…`,
      { task: t.id },
    );
    this.save(m);

    const mosaicFrame = 'overview_mosaic';
    const ov = await this.observer.observeOverviewMosaic(
      mosaicFrame,
      m.overview.box || geo.box(m.area),
      buf.tiles,
      deduped,
      { max_zones: 5, missionId: m.id, outputDir: this.outputDir },
    );
    if (!live()) return;

    await this.finalizeOverviewAndAllocate(m, t, ov, camera);
  }
  async finalizeOverviewAndAllocate(m, t, ov, camera) {
    const live = () => ['running', 'paused'].includes(m.status) && this.current === m;
    const overviewFrame = ov.frame || t.frame;
    Object.assign(m.overview, {
      frame: overviewFrame,
      image_url: ov.visualized_url,
      camera,
      fire_count: ov.fire_count,
      smoke_count: ov.smoke_count,
    });

    const validDetections = ov.detections.filter((d) => m.areas.some((a) => geo.contains(a, d.position)));
    let zones = (ov.zones || []).map((z) => ({
      ...z,
      review_points: zoneReviewPoints(z.world_polygon, m.area),
      fire_ids: [],
      review_vehicles: [],
      extinguish_vehicles: [],
    }));
    if (!zones.length) {
      const box = geo.box(m.area);
      zones = [
        {
          id: 'zone_0',
          risk_level: 'Monitor',
          world_polygon: geo.rect([box[0], box[1]], [box[2], box[3]]),
          bounds: box,
          center: [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2],
          fire_points: [],
          smoke_count: 0,
          reason: '高空俯瞰未检出明火，划为低空防漏检巡查区。',
          review_points: zoneReviewPoints(null, m.area),
          fire_ids: [],
          review_vehicles: [],
          extinguish_vehicles: [],
        },
      ];
    }

    const findZone = (pos) => {
      const inside = zones.find((z) => {
        if (!Array.isArray(z.world_polygon) || z.world_polygon.length < 3) return false;
        try {
          return geo.contains({ type: 'polygon', points: z.world_polygon }, pos);
        } catch {
          return pos[0] >= z.bounds[0] && pos[0] <= z.bounds[2] && pos[1] >= z.bounds[1] && pos[1] <= z.bounds[3];
        }
      });
      if (inside) return inside;
      return [...zones].sort((a, b) => geo.dist(a.center, pos) - geo.dist(b.center, pos))[0];
    };

    for (const d of validDetections) {
      if (!isFireTarget(d?.kind)) continue;
      let inc = m.incidents
        .filter((i) => isFireTarget(i.kind) && geo.dist(i.position, d.position) < 30)
        .sort((a, b) => geo.dist(a.position, d.position) - geo.dist(b.position, d.position))[0];
      if (!inc) {
        const ownerZone = findZone(d.position);
        inc = {
          id: 'INC-' + String(m.incidents.length + 1).padStart(3, '0'),
          kind: d.kind,
          position: d.position,
          hits: 1,
          strong: 1,
          misses: 0,
          reviews: 0,
          attempts: 0,
          confidence: d.confidence,
          review: Boolean(d.review),
          frame: overviewFrame,
          source: 'overview',
          zone_id: ownerZone?.id || null,
          status: '已确认',
        };
        m.incidents.push(inc);
        if (ownerZone) ownerZone.fire_ids.push(inc.id);
      } else {
        if (d.kind === 'fire') inc.kind = 'fire';
        inc.hits++;
        inc.position = inc.position.map((n, idx) => n + (d.position[idx] - n) / inc.hits);
        inc.status = '已确认';
      }
    }

    m.zones = zones;
    const fireDetCount = validDetections.filter((d) => d.kind === 'fire').length;
    const smokeDetCount = validDetections.filter((d) => d.kind === 'smoke').length;
    this.log(
      m,
      `高空分区完成：划分为 ${zones.length} 个风险区（明火 ${fireDetCount} 处，烟雾 ${smokeDetCount} 处）`,
      { task: t.id, frame: overviewFrame, coverage: m.coverage },
    );

    m.phase = 'allocating';
    m.llm ||= {
      model: this.configuredModelName(),
      status: 'idle',
      active_stage: null,
      calls: 0,
      llm_hits: 0,
      fallbacks: 0,
      last_latency_ms: null,
      last_error: null,
    };
    const confirmedFires = m.incidents.filter((i) => isFireTarget(i.kind) && i.status === '已确认');
    const ctx = llm.zoneAllocationContext(m, zones, confirmedFires, this.sim.state.drones);
    const inputSummary = `风险区 ${zones.length} 个 · 明火 ${confirmedFires.length} 处 · 机队 ${ctx.fleet.length} 架`;
    let allocPlan;
    let allocSource = m.source === 'llm' ? 'llm' : 'rule';
    let latencyMs = null;
    let allocError = null;
    if (m.source === 'llm') {
      m.llm.status = 'calling';
      m.llm.active_stage = '高空风险分区任务分配';
      m.llm.last_error = null;
      m.version++;
      this.save(m);
      const t0 = Date.now();
      try {
        const raw = await this.ask(ctx, this.pendingModel?.signal);
        allocPlan = llm.validateZoneAllocation(raw, ctx);
        latencyMs = Date.now() - t0;
        m.llm.calls++;
        m.llm.llm_hits++;
        m.llm.status = 'ready';
        m.llm.active_stage = null;
        m.llm.last_latency_ms = latencyMs;
      } catch (err) {
        latencyMs = Date.now() - t0;
        allocError = err?.message || '模型调用失败';
        m.llm.calls++;
        m.llm.fallbacks++;
        m.llm.status = 'fallback';
        m.llm.active_stage = null;
        m.llm.last_latency_ms = latencyMs;
        m.llm.last_error = allocError;
        allocPlan = this.deterministicZoneAllocation(ctx);
        allocSource = 'rule_fallback';
      }
    } else {
      m.version++;
      allocPlan = this.deterministicZoneAllocation(ctx);
    }
    if (!live()) return;

    const allocRecord = {
      id: 'A1',
      time: now(),
      kind: 'initial',
      source: allocSource,
      trigger: '高空风险分区任务分配',
      summary: allocPlan.summary,
      assignments: allocPlan.assignments,
      actions: [],
      model: m.source === 'llm' ? m.llm.model || null : null,
      latency_ms: latencyMs,
      error: allocError,
      note: allocPlan.note || '',
      input_summary: inputSummary,
    };
    m.allocations.push(allocRecord);
    m.assignments = allocPlan.assignments;

    const zoneMap = new Map(zones.map((z) => [z.id, z]));
    const dronePosMap = new Map(
      (this.sim.state.drones || []).map((d) => [d.name, d.position_m]),
    );
    const reviewers = [];
    const routes = [];

    for (const a of allocPlan.assignments) {
      if (m.fleet?.[a.vehicle]) {
        Object.assign(m.fleet[a.vehicle], {
          initial_role: a.role,
          sectors: a.review_zones,
          extinguish_incidents: a.extinguish_incidents,
          reason: a.reason,
        });
      }
      for (const fid of a.extinguish_incidents || []) {
        const inc = m.incidents.find((i) => i.id === fid);
        if (!inc) continue;
        inc.status = '处置中';
        inc.attempts++;
        this.assign(m, inc, 'respond', a.vehicle);
        const oz = inc.zone_id && zoneMap.get(inc.zone_id);
        if (oz && !oz.extinguish_vehicles.includes(a.vehicle)) {
          oz.extinguish_vehicles.push(a.vehicle);
        }
      }
      if (a.review_zones?.length) {
        reviewers.push(a.vehicle);
        let anchor = dronePosMap.get(a.vehicle) || m.home[a.vehicle] || [0, 0];
        const pendingZones = [...a.review_zones];
        const orderedZones = [];
        const routePoints = [];
        const pointSectors = [];
        while (pendingZones.length) {
          pendingZones.sort(
            (x, y) =>
              geo.dist(anchor, zoneMap.get(x).center) - geo.dist(anchor, zoneMap.get(y).center),
          );
          const zid = pendingZones.shift();
          orderedZones.push(zid);
          const z = zoneMap.get(zid);
          if (z && !z.review_vehicles.includes(a.vehicle)) z.review_vehicles.push(a.vehicle);
          const pts = z?.review_points || [];
          const oriented =
            pts.length > 1 && geo.dist(anchor, pts[pts.length - 1]) < geo.dist(anchor, pts[0])
              ? [...pts].reverse()
              : [...pts];
          for (const pos of oriented) {
            this.enqueue(m, 'review_zone', a.vehicle, pos, undefined, zid);
            routePoints.push(pos);
            pointSectors.push(zid);
          }
          if (oriented.length) anchor = oriented[oriented.length - 1];
        }
        if (routePoints.length) {
          routes.push({
            vehicle: a.vehicle,
            points: routePoints,
            sectors: orderedZones,
            point_sectors: pointSectors,
          });
          this.coverage.expand(m.area, routePoints);
        }
      }
    }

    m.coverage = this.coverage.capture(camera);
    m.scouts = reviewers.length ? reviewers : [t.vehicle];
    m.reserves = Object.keys(m.home).filter(
      (v) => m.fleet?.[v]?.can_extinguish && !m.scouts.includes(v),
    );
    m.routes = routes;
    m.count = (m.overview?.total || 1) + m.tasks.filter((x) => x.kind === 'review_zone').length;
    m.phase = 'executing';
    const allocLogText =
      allocSource === 'llm'
        ? `[大模型任务分配 · ${m.llm?.model || 'LLM'} · ${(latencyMs / 1000).toFixed(1)}s] ${allocPlan.summary}`
        : allocSource === 'rule_fallback'
          ? `[高空风险分区任务分配 · 规则回退] 模型未返回（${allocError}），已回退规则：${allocPlan.summary}`
          : `[高空风险分区任务分配] ${allocPlan.summary}`;
    const allocEv = this.log(m, allocPlan.note ? `${allocLogText}（余弹校正：${allocPlan.note}）` : allocLogText, { allocation: 'A1' });
    this.markBriefingTrigger(m, allocEv, { immediate: true });
  }
  assign(m, inc, kind, vehicle) {
    if (!vehicle) return;
    this.enqueue(m, kind, vehicle, inc.position, inc.id);
    this.log(m, inc.id + ' · ' + vehicle + ' ' + names[kind], { incident: inc.id });
    m.replans++;
  }
  async handleIncidentChange(m, inc, t) {
    if (RESOLVED_STATUSES.has(inc.status) || inc.status === '处置中') {
      this.log(m, inc.id + ' · ' + inc.status, { incident: inc.id });
      return;
    }
    if (inc.deciding) return;
    inc.deciding = true;
    try {
      if (inc.status === '已确认') {
        if (isFireTarget(inc.kind) && m.response && inc.attempts < 2) {
          const hasRespond = m.tasks.some(
            (a) => a !== t && a.incident === inc.id && a.kind === 'respond' && ['queued', 'running'].includes(a.status),
          );
          if (hasRespond) return;
          await this.reallocate(m, {
            event: 'incident_confirmed',
            incident_id: inc.id,
            vehicle: t.vehicle,
            detail: `${inc.id} 已确认火情，需分配灭火支援机处置`,
          });
        } else {
          this.log(m, inc.id + ' · ' + inc.status, { incident: inc.id });
        }
      }
    } finally {
      delete inc.deciding;
    }
  }
  deterministicReallocate(m, trigger) {
    const ctx = llm.reallocationContext(m, trigger, this.sim.state.drones);
    const inc = trigger?.incident_id
      ? m.incidents.find((i) => i.id === trigger.incident_id)
      : null;
    const taskLoad = (id) =>
      m.tasks.filter((a) => a.vehicle === id && ['queued', 'running'].includes(a.status)).length;
    const distTo = (pos, target) =>
      Array.isArray(pos) && Array.isArray(target) ? geo.dist(pos, target) : Infinity;

    const activeFleet = ctx.fleet.filter((d) => !d.recalled);
    const pickScout = (targetPos) =>
      [...activeFleet]
        .sort((a, b) => {
          const ra = a.role_type === 'scout' ? 0 : 1;
          const rb = b.role_type === 'scout' ? 0 : 1;
          if (ra !== rb) return ra - rb;
          const la = taskLoad(a.id);
          const lb = taskLoad(b.id);
          if (la !== lb) return la - lb;
          return distTo(a.position, targetPos) - distTo(b.position, targetPos);
        })[0];

    // 只挑可派弹数 > 0 的机（已预定的弹不算空闲，12-20）；排序同原来：任务量、距离，最后可派弹多的优先。
    const pickExtinguisher = (targetPos) =>
      activeFleet
        .filter((d) => d.can_extinguish && this.freePayload(m, d.id) > 0)
        .sort((a, b) => {
          const la = taskLoad(a.id);
          const lb = taskLoad(b.id);
          if (la !== lb) return la - lb;
          const da = distTo(a.position, targetPos);
          const db = distTo(b.position, targetPos);
          if (Math.abs(da - db) > 1e-3) return da - db;
          return this.freePayload(m, b.id) - this.freePayload(m, a.id);
        })[0];

    const actions = [];
    let summary = '按规则完成动态调度';

    if (trigger?.event === 'vehicle_recalled') {
      const from = ctx.fleet.find((d) => d.id === trigger.vehicle);
      const to = pickScout(from?.position);
      if (from && from.queued_search_count > 0 && to && to.id !== from.id) {
        actions.push({
          action: 'reassign_search',
          from_vehicle: from.id,
          to_vehicle: to.id,
          reason: `${from.id} 已召回，剩余 ${from.queued_search_count} 个搜索航点交由 ${to.id} 接管`,
        });
        summary = `${from.id} 召回后由 ${to.id} 接管剩余搜索`;
      }
      return { source: 'rule', summary, actions };
    }

    if (trigger?.event === 'incident_confirmed' && inc) {
      const ext = m.response && isFireTarget(inc.kind) && inc.attempts < 2 ? pickExtinguisher(inc.position) : null;
      if (ext) {
        actions.push({
          action: 'respond',
          incident_id: inc.id,
          vehicle: ext.id,
          reason: `指派可派弹 ${this.freePayload(m, ext.id)} 枚（余弹 ${ext.remaining_payload}）且就近的 ${ext.id} 前往灭火`,
        });
        if (ext.queued_search_count > 0) {
          const scout = activeFleet.find((d) => d.id !== ext.id && d.role_type === 'scout')
            || activeFleet.find((d) => d.id !== ext.id);
          if (scout) {
            actions.push({
              action: 'reassign_search',
              from_vehicle: ext.id,
              to_vehicle: scout.id,
              reason: `${ext.id} 转入灭火，剩余搜索航点转交 ${scout.id}`,
            });
          }
        }
        summary = `已确认 ${inc.id} 火情，调派 ${ext.id} 灭火处置`;
      }
      return { source: 'rule', summary, actions };
    }

    return { source: 'rule', summary, actions };
  }
  // 可派弹数 = 机上余弹 − 已派给它、排队中/执行中的灭火任务（12-20）。每次现算不存字段：
  // remaining_payload 仍只在弹真正投出时减一，任务被取消/中止后自动不再占弹，重规划不用回补。
  freePayload(m, id, exceptTask = null) {
    const d = m.fleet?.[id];
    if (!d?.can_extinguish) return 0;
    const pending = m.tasks.filter(
      (x) => x !== exceptTask && x.vehicle === id && x.kind === 'respond' && ['queued', 'running'].includes(x.status),
    ).length;
    return Math.max(0, (d.remaining_payload ?? d.max_payload ?? 0) - pending);
  }
  pendingConfirmedFires(m) {
    const zoneRiskMap = new Map((m.zones || []).map((z) => [z.id, z.risk_level]));
    const riskRank = { High: 0, Low: 1, Monitor: 2 };
    return (m.incidents || [])
      .filter(
        (i) =>
          isFireTarget(i.kind) &&
          i.status === '已确认' &&
          (i.attempts || 0) < 2 &&
          !m.tasks.some(
            (x) => x.incident === i.id && x.kind === 'respond' && ['queued', 'running'].includes(x.status),
          ),
      )
      .sort((a, b) => {
        const ra = riskRank[zoneRiskMap.get(a.zone_id)] ?? 2;
        const rb = riskRank[zoneRiskMap.get(b.zone_id)] ?? 2;
        if (ra !== rb) return ra - rb;
        return a.id.localeCompare(b.id);
      });
  }
  recordAllocation(
    m,
    {
      kind = 'dynamic',
      source = 'rule',
      trigger = '动态调度',
      incidentId = null,
      summary,
      actions = [],
      model = null,
      latency_ms = null,
      error = null,
      input_summary = null,
    },
  ) {
    const allocId = 'A' + ((m.allocations?.length || 0) + 1);
    const record = {
      id: allocId,
      time: now(),
      kind,
      source,
      trigger: triggerLabels[trigger] || trigger,
      incident_id: incidentId,
      summary,
      actions,
      model,
      latency_ms,
      error,
      input_summary,
    };
    m.allocations = m.allocations || [];
    m.allocations.push(record);
    const logMessage =
      source === 'llm' && latency_ms != null
        ? `[${record.trigger} · LLM ${(latency_ms / 1000).toFixed(1)}s] ${summary}`
        : source === 'rule_fallback' && error
          ? `[${record.trigger} · 规则回退] 模型未返回（${error}），${summary}`
          : `[${record.trigger}] ${summary}`;
    const ev = this.log(m, logMessage, {
      allocation: allocId,
      ...(incidentId ? { incident: incidentId } : {}),
    });
    this.markBriefingTrigger(m, ev);
    return record;
  }
  fxPayloads(m) {
    // 开局按机队余弹给 UE 挂弹（只显示一枚，余弹为 0 不显示）。
    const out = {};
    for (const [id, d] of Object.entries(m.fleet || {})) out[id] = d.can_extinguish ? Math.max(0, d.remaining_payload ?? d.max_payload ?? 0) : 0;
    return out;
  }
  async dropExtinguisher(m, t, climbZ, live, inc) {
    const fire = await this.fires.claimNearest(t.position, this.sim);
    const target = fire ? fire.position.slice(0, 2) : t.position.slice(0, 2);
    const ground = fire?.position?.[2] ?? t.flight.ground;
    const speed = Math.min(15, Math.max(3, Number(m.profiles[t.vehicle]) || 8));
    const pos = this.sim.state.drones.find((d) => d.name === t.vehicle)?.position_m || [...target, ground - DROP_AGL_M];
    // 与桥接 drop_run 同一时间线估算：平移/下降到投放点 → 悬停 1.5 s 脱钩 → 自由落体落地。
    const releaseMs = (Math.hypot(pos[0] - target[0], pos[1] - target[1], pos[2] - (ground - DROP_AGL_M)) / speed) * 1000 + 1500;
    const impactMs = releaseMs + Math.sqrt((2 * DROP_AGL_M) / 9.8) * 1000;
    let released = false,
      landed = false;
    const release = () => {
      if (released) return;
      released = true;
      const profile = m.fleet?.[t.vehicle];
      if (profile) profile.remaining_payload = Math.max(0, (profile.remaining_payload ?? 0) - 1);
      m.version++;
    };
    const impact = () => {
      if (landed) return;
      landed = true;
      if (inc) this.startFireFade(m, inc);
      m.version++;
    };
    const timers = [setTimeout(() => live() && release(), releaseMs), setTimeout(() => live() && impact(), impactMs)];
    t.stage = 'drop';
    m.version++;
    try {
      await this.sim.request(
        'drop',
        { mission: m.id, vehicle: t.vehicle, target, ground, agl: DROP_AGL_M, climb_z: climbZ, actor: fire?.actor ?? null, speed: m.profiles[t.vehicle] },
        180000,
      );
      release();
      impact();
    } catch (e) {
      this.fires.forgetSync();
      throw e;
    } finally {
      timers.forEach(clearTimeout);
      t.stage = null;
      if (live()) m.version++;
    }
  }
  startFireFade(m, inc) {
    if (inc.extinguishing) return;
    inc.extinguishing = true;
    inc.extinguish_started = now();
    setTimeout(() => {
      inc.extinguishing = false;
      if (this.current !== m) return;
      this.log(m, `${inc.id} 火焰熄灭（用时 ${Math.round(FIRE_FADE_MS / 1000)} s，余烟散尽）`, { incident: inc.id });
      m.version++;
      this.save(m);
    }, FIRE_FADE_MS).unref?.();
  }
  async loadAtPad(m, t, live) {
    const profile = m.fleet?.[t.vehicle];
    const max = profile?.max_payload || 2;
    const before = Math.max(0, profile?.remaining_payload ?? 0);
    const count = Math.max(0, max - before);
    t.stage = 'resupply';
    t.load = { count, loaded: 0, total: max, before };
    m.version++;
    const timers = [];
    for (let k = 0; k < count; k++) {
      timers.push(
        setTimeout(() => {
          if (!live() || t.stage !== 'resupply') return;
          t.load.loaded = k + 1;
          if (profile) profile.remaining_payload = Math.min(max, before + k + 1);
          m.version++;
        }, RESUPPLY_FIRST_BALL_MS + k * RESUPPLY_PER_BALL_MS),
      );
    }
    try {
      await this.sim.request('load', { mission: m.id, vehicle: t.vehicle, count, hover_m: 1.0 }, 120000);
    } finally {
      timers.forEach(clearTimeout);
      t.stage = null;
      if (live()) m.version++;
    }
  }
  isAtHome(m, vehicle) {
    const doneTasks = (m.tasks || [])
      .filter((t) => t.vehicle === vehicle && t.status === 'done')
      .sort((a, b) => String(a.end || '').localeCompare(String(b.end || '')));
    if (!doneTasks.length) return true;
    return ['home', 'resupply'].includes(doneTasks.at(-1).kind);
  }
  scheduleExtinguisherReturnIfIdle(m, vehicle, finishedTask = null) {
    if (!['running', 'paused'].includes(m.status)) return false;
    if (!m.fleet?.[vehicle]?.can_extinguish || m.recalled.includes(vehicle) || !m.home?.[vehicle]) {
      return false;
    }
    const hasPending = m.tasks.some(
      (x) => x !== finishedTask && x.vehicle === vehicle && ['queued', 'running'].includes(x.status),
    );
    if (hasPending) return false;
    this.enqueue(m, 'home', vehicle, m.home[vehicle]);
    this.log(m, `${vehicle} 当前灭火任务已全部完成，自动返航基站待命`);
    return true;
  }
  ensureResupplyForPendingFires(m, preferredVehicle = null, finishedTask = null) {
    if (!m.response || !['running', 'paused'].includes(m.status)) return 0;
    const pending = this.pendingConfirmedFires(m);
    if (!pending.length) return 0;

    const dronePosMap = new Map(
      (this.sim?.state?.drones || []).map((d) => [d.name, d.position_m]),
    );
    const activeRespondCount = (id) =>
      m.tasks.filter(
        (x) => x !== finishedTask && x.vehicle === id && x.kind === 'respond' && ['queued', 'running'].includes(x.status),
      ).length;
    const hasActiveKind = (id, kinds) =>
      m.tasks.some(
        (x) => x !== finishedTask && x.vehicle === id && kinds.includes(x.kind) && ['queued', 'running'].includes(x.status),
      );

    let availablePayload = 0;
    let inFlightReload = 0;
    for (const [id, d] of Object.entries(m.fleet || {})) {
      if (!d?.can_extinguish || m.recalled.includes(id)) continue;
      availablePayload += Math.max(0, (d.remaining_payload || 0) - activeRespondCount(id));
      if (hasActiveKind(id, ['resupply'])) {
        inFlightReload += d.max_payload || 2;
      }
    }

    let scheduled = 0;
    while (availablePayload + inFlightReload < pending.length) {
      const candidates = Object.entries(m.fleet || {})
        .filter(([id, d]) => {
          if (!d?.can_extinguish || m.recalled.includes(id) || !m.home?.[id]) return false;
          if ((d.remaining_payload || 0) > 0) return false;
          return !hasActiveKind(id, ['respond', 'resupply', 'home']);
        })
        .sort(([a], [b]) => {
          if (a === preferredVehicle) return -1;
          if (b === preferredVehicle) return 1;
          const busyA = this.currentTask(m, a) && this.currentTask(m, a) !== finishedTask ? 1 : 0;
          const busyB = this.currentTask(m, b) && this.currentTask(m, b) !== finishedTask ? 1 : 0;
          if (busyA !== busyB) return busyA - busyB;
          const posA = dronePosMap.get(a) || m.home[a];
          const posB = dronePosMap.get(b) || m.home[b];
          return geo.dist(posA, m.home[a]) - geo.dist(posB, m.home[b]);
        });
      const chosen = candidates[0]?.[0];
      if (!chosen) break;

      const max = m.fleet[chosen].max_payload || 2;
      this.enqueue(m, 'resupply', chosen, m.home[chosen]);
      inFlightReload += max;
      scheduled++;
      this.recordAllocation(m, {
        source: 'rule',
        trigger: 'resupply_needed',
        summary: `${chosen} 余弹耗尽（0/${max}），场上仍有 ${pending.length} 处待扑灭火点，返航基站停机位补弹 (${max}/${max})`,
        actions: [{ action: 'resupply', vehicle: chosen, reason: '余弹耗尽返航补弹' }],
      });
    }
    if (scheduled > 0) this.pump(m);
    return scheduled;
  }
  dispatchAfterResupply(m, vehicle) {
    const profile = m.fleet?.[vehicle];
    if (!profile) return 0;
    const max = profile.max_payload || 2;
    profile.remaining_payload = max;
    profile.resupply_count = (profile.resupply_count || 0) + 1;
    this.log(m, `${vehicle} 基站补弹 ${max}/${max}（已返回基站完成灭火弹补给）`);

    if (!m.response || m.recalled.includes(vehicle) || !['running', 'paused'].includes(m.status)) {
      return 0;
    }
    const homePos = m.home?.[vehicle] || [0, 0];
    const zoneRiskMap = new Map((m.zones || []).map((z) => [z.id, z.risk_level]));
    const riskRank = { High: 0, Low: 1, Monitor: 2 };
    const pending = this.pendingConfirmedFires(m).sort((a, b) => {
      const ra = riskRank[zoneRiskMap.get(a.zone_id)] ?? 2;
      const rb = riskRank[zoneRiskMap.get(b.zone_id)] ?? 2;
      if (ra !== rb) return ra - rb;
      return geo.dist(homePos, a.position) - geo.dist(homePos, b.position);
    });
    const picked = pending.slice(0, max);
    if (!picked.length) return 0;

    const zoneMap = new Map((m.zones || []).map((z) => [z.id, z]));
    const actions = [];
    for (const inc of picked) {
      inc.status = '处置中';
      inc.attempts++;
      this.assign(m, inc, 'respond', vehicle);
      const oz = inc.zone_id && zoneMap.get(inc.zone_id);
      if (oz && !oz.extinguish_vehicles.includes(vehicle)) {
        oz.extinguish_vehicles.push(vehicle);
      }
      actions.push({
        action: 'respond',
        incident_id: inc.id,
        vehicle,
        reason: `基站补弹完成 (${max}/${max})，立即扑灭剩余明火`,
      });
    }
    this.recordAllocation(m, {
      source: 'rule',
      trigger: 'resupply_completed',
      incidentId: picked[0].id,
      summary: `${vehicle} 完成基站补弹，再次出动扑灭 ${picked.map((i) => i.id).join('、')}`,
      actions,
    });
    return picked.length;
  }
  async reallocate(m, trigger) {
    if (!['running', 'paused', 'returning'].includes(m.status)) return null;
    m.llm ||= {
      model: this.configuredModelName(),
      status: 'idle',
      active_stage: null,
      calls: 0,
      llm_hits: 0,
      fallbacks: 0,
      last_latency_ms: null,
      last_error: null,
    };
    const shouldUseModel =
      m.source === 'llm' && (m.pipeline !== 'auto_recon_zoning' || STRATEGIC_EVENTS.has(trigger?.event));
    const ctx = llm.reallocationContext(m, trigger, this.sim.state.drones);
    const inputSummary = `触发：${triggerLabels[trigger?.event] || trigger?.event || '动态调度'} · 事件 ${ctx.incidents.length} 处 · 机队 ${ctx.fleet.length} 架`;
    let planResult = null;
    let latencyMs = null;
    let allocError = null;
    if (shouldUseModel) {
      m.llm.status = 'calling';
      m.llm.active_stage = triggerLabels[trigger?.event] || '动态再调度';
      m.llm.last_error = null;
      m.version++;
      this.save(m);
      const t0 = Date.now();
      try {
        const raw = await this.ask(ctx, this.pendingModel?.signal);
        const validated = llm.validateDynamic(raw, ctx);
        latencyMs = Date.now() - t0;
        const hasReadyExtinguisher =
          trigger?.event === 'incident_confirmed' &&
          m.response &&
          ctx.fleet.some((d) => !d.recalled && d.can_extinguish && this.freePayload(m, d.id) > 0);
        const mustAct = trigger?.event === 'vehicle_recalled' || hasReadyExtinguisher;
        const hasEffectiveAction =
          trigger?.event === 'vehicle_recalled'
            ? validated.actions.some((a) => a.action === 'reassign_search')
            : hasReadyExtinguisher
              ? validated.actions.some((a) => a.action === 'respond' && a.incident_id === trigger.incident_id)
              : true;
        if (mustAct && !hasEffectiveAction) {
          allocError = '模型未返回有效动作，已由规则补全';
          m.llm.calls++;
          m.llm.fallbacks++;
          m.llm.status = 'fallback';
          m.llm.active_stage = null;
          m.llm.last_latency_ms = latencyMs;
          m.llm.last_error = allocError;
          const fallback = this.deterministicReallocate(m, trigger);
          planResult = {
            source: 'rule_fallback',
            summary: `${validated.summary ? validated.summary + '；' : ''}${fallback.summary}`,
            actions: [...validated.actions, ...fallback.actions],
          };
        } else {
          m.llm.calls++;
          m.llm.llm_hits++;
          m.llm.status = 'ready';
          m.llm.active_stage = null;
          m.llm.last_latency_ms = latencyMs;
          planResult = { source: 'llm', ...validated };
        }
      } catch (err) {
        latencyMs = Date.now() - t0;
        allocError = err?.message || '模型调用失败';
        m.llm.calls++;
        m.llm.fallbacks++;
        m.llm.status = 'fallback';
        m.llm.active_stage = null;
        m.llm.last_latency_ms = latencyMs;
        m.llm.last_error = allocError;
        const fallback = this.deterministicReallocate(m, trigger);
        planResult = {
          source: 'rule_fallback',
          summary: `模型暂不可用，${fallback.summary}`,
          actions: fallback.actions,
        };
      }
    } else {
      planResult = this.deterministicReallocate(m, trigger);
    }

    if (!['running', 'paused', 'returning'].includes(m.status)) return null;
    this.applyDynamicActions(m, planResult.actions);

    const record = this.recordAllocation(m, {
      source: planResult.source,
      trigger: trigger?.event || '动态调度',
      incidentId: trigger?.incident_id || null,
      summary: planResult.summary,
      actions: planResult.actions,
      model: shouldUseModel ? m.llm.model || null : null,
      latency_ms: latencyMs,
      error: allocError,
      input_summary: inputSummary,
    });
    if (['incident_confirmed', 'incident_reignited'].includes(trigger?.event)) {
      this.ensureResupplyForPendingFires(m);
    }
    return record;
  }
  applyDynamicActions(m, actions = []) {
    const reassignedSources = new Set(
      actions.filter((a) => a.action === 'reassign_search').map((a) => a.from_vehicle),
    );
    const activeScouts = (exclude) =>
      Object.keys(m.home)
        .filter((id) => id !== exclude && !m.recalled.includes(id))
        .sort((a, b) => {
          const ra = m.fleet?.[a]?.role_type === 'scout' ? 0 : 1;
          const rb = m.fleet?.[b]?.role_type === 'scout' ? 0 : 1;
          if (ra !== rb) return ra - rb;
          const la = m.tasks.filter((t) => t.vehicle === a && ['queued', 'running'].includes(t.status)).length;
          const lb = m.tasks.filter((t) => t.vehicle === b && ['queued', 'running'].includes(t.status)).length;
          return la - lb;
        });

    for (const act of actions) {
      if (act.action === 'respond') {
        const inc = m.incidents.find((i) => i.id === act.incident_id);
        const payload = this.freePayload(m, act.vehicle);
        if (inc && m.response && inc.status !== '处置中' && inc.attempts < 2 && payload <= 0) {
          this.log(m, `${inc.id} 暂无可派灭火弹（${act.vehicle} 的弹已全部派出），等待返航补弹后处置`, { incident: inc.id });
          continue;
        }
        if (!inc || !m.response || inc.status === '处置中' || inc.attempts >= 2 || payload <= 0) continue;
        if (m.recalled.includes(act.vehicle)) continue;
        inc.attempts++;
        inc.status = '处置中';
        this.assign(m, inc, 'respond', act.vehicle);
        if (!reassignedSources.has(act.vehicle)) {
          const queued = m.tasks.filter(
            (t) => t.vehicle === act.vehicle && t.kind === 'search' && t.status === 'queued',
          );
          const receiver = activeScouts(act.vehicle)[0];
          if (queued.length && receiver) {
            reassignedSources.add(act.vehicle);
            this.transferQueuedSearch(m, act.vehicle, receiver);
          }
        }
      } else if (act.action === 'reassign_search') {
        const allowReassign =
          m.recalled.includes(act.from_vehicle) ||
          Boolean(m.fleet?.[act.from_vehicle]?.can_extinguish);
        if (allowReassign) this.transferQueuedSearch(m, act.from_vehicle, act.to_vehicle);
      } else if (act.action === 'monitor') {
        this.log(m, `${act.incident_id} 保持观测 · ${act.reason}`, { incident: act.incident_id });
      }
    }
  }
  transferQueuedSearch(m, fromVehicle, toVehicle) {
    if (!fromVehicle || !toVehicle || fromVehicle === toVehicle || m.recalled.includes(toVehicle)) return 0;
    const movedSectors = new Set();
    let count = 0;
    for (const t of m.tasks) {
      if (t.vehicle === fromVehicle && ['search', 'review_zone'].includes(t.kind) && t.status === 'queued') {
        t.vehicle = toVehicle;
        count++;
        if (t.sector) movedSectors.add(t.sector);
      }
    }
    if (count > 0) {
      for (const sec of m.sectors || []) {
        if (movedSectors.has(sec.id) && sec.vehicle === fromVehicle) sec.vehicle = toVehicle;
      }
      m.replans++;
      this.log(m, `${fromVehicle} 剩余 ${count} 个搜索航点已转交 ${toVehicle}`);
    }
    return count;
  }
  async command(body) {
    const m = this.current;
    if (!['running', 'paused'].includes(m?.status) || m.id !== body.id) throw conflict('任务已变化');
    const c = body;
    const available = m.scouts.filter((v) => !m.recalled.includes(v));
    if (c.action === 'pause') m.status = 'paused';
    else if (c.action === 'resume') m.status = 'running';
    else if (c.action === 'recall') {
      const rest = available.filter((v) => v !== c.vehicle);
      if (!rest.length || !available.includes(c.vehicle)) throw Error('至少保留一架侦察机');
      m.recalled.push(c.vehicle);
      const hasQueued = m.tasks.some((t) => t.vehicle === c.vehicle && t.kind === 'search' && t.status === 'queued');
      this.enqueue(m, 'home', c.vehicle, m.home[c.vehicle]);
      if (hasQueued) {
        await this.reallocate(m, {
          event: 'vehicle_recalled',
          vehicle: c.vehicle,
          detail: `${c.vehicle} 已召回，需将剩余搜索航点重新分配给在飞队友`,
        });
      }
    } else if (c.action === 'add') {
      const area = region(c.area, body.area, m.incidents);
      const extra = targets(area);
      if (m.count + extra.length > 3000) throw Error('累计采样点超限');
      m.areas.push(area);
      m.count += extra.length;
      this.coverage.expand(
        area,
        extra.map((p) => p.position),
      );
      for (const task of m.tasks) if (task.camera) this.coverage.capture(task.camera);
      m.coverage = this.coverage.percent();
      extra.forEach(
        ({ position }, i) =>
          (this.enqueue(
            m,
            'search',
            available[Math.floor((i * available.length) / extra.length)],
            position,
          ).priority = true),
      );
    } else throw Error('仅支持暂停、继续、召回或追加范围指令');
    m.replans++;
    this.log(
      m,
      { add: '追加优先搜索', pause: '当前航段后暂停调度', resume: '恢复调度', recall: '召回 ' + c.vehicle }[
        c.action
      ] +
        (c.summary ? ' ' + c.summary : ''),
      { area: c.action === 'add' ? m.areas.at(-1) : undefined, coverage: m.coverage, count: m.count },
    );
    this.save(m);
    this.pump(m);
    return m;
  }
  halt(m) {
    m.status = 'stopping';
    m.version++;
    m.waitingForStop = true;
    for (const t of m.tasks) if (t.status === 'queued') t.status = 'cancelled';
    this.pendingModel?.abort();
    this.observer.close();
    void this.sim
      .request('stop', { mission: m.id })
      .catch((e) => {
        m.error = e.message;
      })
      .finally(() => {
        delete m.waitingForStop;
        this.pump(m);
      });
  }
  cleanupOverviewTileRaws(missionId, buf) {
    if (!buf?.tiles?.length) return;
    let dir;
    try {
      dir = reconDir(this.outputDir, missionId);
    } catch {
      return;
    }
    for (const tile of buf.tiles) {
      if (!tile?.frame) continue;
      fs.promises.unlink(path.join(dir, `${tile.frame}_raw.png`)).catch(() => {});
    }
  }
  stop(id) {
    if (!this.active() || id !== this.current.id) throw conflict('未找到运行中的任务');
    this.halt(this.current);
    return this.current;
  }
  finish(m, status, error) {
    if (!active(m)) return;
    m.status = status;
    m.error = error;
    m.end = now();
    if (status === 'failed' || status === 'stopped')
      for (const t of m.tasks) if (t.status === 'queued') t.status = 'cancelled';
    m.evaluation = evaluate(m, this.truth || []);
    this.truth = null;
    this.coverage = null;
    this.cleanupOverviewTileRaws(m.id, this.overviewBuffers?.get(m.id));
    this.overviewBuffers?.delete(m.id);
    const finishEv = this.log(
      m,
      {
        failed: '执行失败',
        stopped: '任务已停止',
        complete: '任务完成',
        pending_review: '仍有事件待人工复核',
      }[status],
    );
    if (status !== 'stopped') {
      this.markBriefingTrigger(m, finishEv, { immediate: true });
    }
    this.pendingModel?.abort();
    this.save(m);
    this.history.unshift(this.summary(m));
    this.observer.close();
  }
  async reset(reservation) {
    if (this.resetPromise) return this.resetPromise;
    this.resetting = true;
    this.resetPromise = (async () => {
      this.pendingModel?.abort();
      this.observer.close();
      if (this.current) {
        this.clearBriefingState(this.current);
        if (active(this.current)) {
          delete this.current.waitingForStop;
          for (const t of this.current.tasks || []) {
            if (['queued', 'running'].includes(t.status)) t.status = 'cancelled';
          }
          this.finish(this.current, 'stopped');
        }
        this.current = null;
      }
      this.previews.clear();
      for (const [mid, buf] of this.overviewBuffers?.entries() || []) {
        this.cleanupOverviewTileRaws(mid, buf);
      }
      this.overviewBuffers?.clear();
      let airsimReset = false;
      if (reservation) {
        await reservation.restart(() => {
          this.sim.child?.kill();
          this.sim.state = {connected: false, drones: []};
          if (this.fires) {
            this.fires.items.clear();
            this.fires.counter = 0;
            this.fires.syncedSession = null;
          }
        });
        airsimReset = true;
      } else if (this.sim?.state?.connected) {
        const res = await this.sim.request('reset', {}, 30000);
        if (res?.reset !== true) throw Error('无人机复位未确认，请重试');
        airsimReset = true;
      }
      if (this.fires) this.fires.syncedSession = null;
      return { reset: true, airsim_reset: airsimReset, history: this.history };
    })().finally(() => {
      this.resetting = false;
      this.resetPromise = null;
    });
    return this.resetPromise;
  }
};
