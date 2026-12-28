'use strict';

const { configure } = require('./client.cjs');
const { geo, free } = require('../server/route-planner.cjs');
const { buildInitialFleet, getProfile } = require('../server/fleet-profiles.cjs');

const INITIAL_SYSTEM = `你是森林巡查多无人机任务分配器。你只负责根据已锁定的任务子区特征与异构机队能力，给出具体、合理、无遗漏的初始任务分配方案。
禁止修改任务范围，禁止输出代码块，仅输出一个合法 JSON 对象。

机队异构能力说明：
- UAV_04、UAV_05 为高速侦察机（role_type="scout"，max_payload=0）：飞行速度快、专职大范围搜索与低空防漏检扫描，不能执行灭火。
- UAV_01、UAV_02、UAV_03 为重型灭火支援机（role_type="extinguisher"，max_payload=2）：携带 2 枚灭火弹，主职在确认明火后出动灭火；当任务子区较多或面积较大时，也可安排部分灭火机协助搜索，同时尽量保留至少 1 架灭火机待命（仅在 response_enabled=true 时需要预备灭火能力）。

输出格式：
{
  "summary": "150字以内的中文整体分配策略说明",
  "assignments": [
    {
      "vehicle": "UAV_04",
      "role": "search",
      "sectors": ["S1", "S2"],
      "reason": "80字以内的分配理由（如就近、高速、覆盖高地/林道等）"
    },
    {
      "vehicle": "UAV_01",
      "role": "reserve",
      "sectors": [],
      "reason": "携带2枚灭火弹待命支援"
    }
  ]
}

硬性约束：
1. 只能使用 fleet 中 available=true 的无人机，每架飞机最多出现一次。
2. 所有 sectors（S1..Sk）必须被 role="search" 的无人机全部覆盖且不重复。
3. role 仅限 "search" 或 "reserve"；无灭火载荷的侦察机（UAV_04/UAV_05）不得设为 "reserve"。
4. 按航点数量与距离均衡分配工作量，减少无效跨区飞行。`;

const DYNAMIC_SYSTEM = `你是森林巡查多无人机动态调度器。仅在关键事件触发时，根据当前火情状态与各机实时位置、载荷与剩余队列，输出具体调度指令。
禁止输出代码块，仅输出一个合法 JSON 对象。

调度规则：
1. action 仅允许："respond"（指派有余弹的灭火机前往灭火）、"reassign_search"（把某架机队列中未飞完的搜索航点转交队友）、"monitor"（暂无可用余弹时保持观测等待基站补弹）。
2. 明火（kind="fire"）与烟雾（kind="smoke"）底层统一作为火情目标处理：只要 response_enabled=true、status="已确认" 且 attempts < 2，有余弹（remaining_payload > 0）灭火机时必须派发 "respond"；暂无余弹时返回 "monitor" 等待返航补弹再出动。
3. 仅当无人机已被召回（recalled=true）或你把原本在执行搜索任务的灭火机抽调去执行 "respond" 时，才可使用 "reassign_search"；严禁剥夺未召回侦察机剩余的 "review_zone" 扫描队列。

输出格式：
{
  "summary": "120字以内的调度研判与分工说明",
  "actions": [
    {
      "action": "respond",
      "incident_id": "INC-001",
      "vehicle": "UAV_01",
      "reason": "80字以内的中文理由"
    }
  ]
}
对于 reassign_search，字段为：{"action":"reassign_search","from_vehicle":"UAV_01","to_vehicle":"UAV_04","reason":"..."}。`;

const ZONE_ALLOCATION_SYSTEM = `你是森林巡查多无人机任务分配器。前序高空侦察机已完成区域全景俯瞰并利用动态规划算法将目标区域划分为若干风险矩形区（High / Low / Monitor）。
请根据各风险区的特征、高空初筛火点列表以及 5 架异构无人机实时状态，给出“直飞灭火 + 低空防漏检复查”的具体任务分配单。
禁止输出代码块，仅输出一个合法 JSON 对象。

机队异构能力与分工原则：
- UAV_01、UAV_02、UAV_03 为重型灭火支援机（can_extinguish=true，每机最多携带 remaining_payload 枚灭火弹）：
  * 对高空已识别的明火直接安排灭火机前往扑灭（优先处置 High 高风险区火点，就近均衡分配，不得超过各机 remaining_payload）。
  * 灭火机若有余力，也可协助承担附近区域的低空防漏检复查。
- UAV_04、UAV_05 为高速侦察机（can_extinguish=false，无灭火载荷）：
  * 严禁分配灭火任务（extinguish_incidents 必须为空）。
  * 专职各风险区的低空防漏检扫描复查（优先覆盖 Monitor 无明火背景区以防高空遮挡漏检，以及 High/Low 周边复查）。

硬性要求：
1. fires 中的火情目标（明火与烟雾统一按火点处置）分配给 can_extinguish=true 的灭火机，每架机分配的火点数绝不能超过它的 remaining_payload（1 枚弹只能扑灭 1 处火）。
   - 火点数 ≤ overview_summary.total_remaining_payload 时，每处火都要分配，不要遗漏。
   - 火点数 > total_remaining_payload 时，先按 High 优先、就近原则把弹派满，多出来的火点不要分配给任何无人机：系统会在灭火机打空后自动返航补弹，再出动处置剩余火点。请在 summary 里说明哪些火点留待补弹后处置。
2. zones 中的每一个风险区（zone_0..zone_k）必须至少被分配给一架无人机执行低空防漏检复查，优先并行分工、均衡航点数。
3. vehicle 只能选用 fleet 中的无人机编号且不得重复。

输出格式：
{
  "summary": "180字以内的整体分工策略（说明灭火编组、High/Low/Monitor 复查分工及防漏检安排）",
  "assignments": [
    {
      "vehicle": "UAV_01",
      "extinguish_incidents": ["INC-001", "INC-002"],
      "review_zones": [],
      "reason": "80字以内的分工理由"
    },
    {
      "vehicle": "UAV_04",
      "extinguish_incidents": [],
      "review_zones": ["zone_0", "zone_2"],
      "reason": "低空复查 high/monitor 区域防止林冠遮挡漏检"
    }
  ]
}`;

const BRIEFING_SYSTEM = `你是森林无人机巡查灭火系统的值班态势研判助手。请像值班同事交接一样，根据当前任务进度、分区火情与最新事件，用简洁自然的中文总结眼下情况，并指出接下来最值得关注的一件事。
禁止输出代码块，仅输出一个合法 JSON 对象。

撰写要求：
1. 严格依据输入的 current、events、trigger_ids 与 previous_update 事实陈述，严禁编造未出现的火点、坐标、无人机动作或已执行结果。
2. summary（240字以内）：用 1 到 3 句概括当前局势进展（例如哪些火点已扑灭或正在处置、哪些风险区已完成复查、机队是在补弹还是返航/完成），避免机械罗列原始计数或重复上一轮已交代过且无变化的细节。
3. next_focus（140字以内）：指出当前最需要留意或待确认的下一步重点（例如仍在处置中的火点、待低空防漏检的 Monitor/High 区、补弹再出动或返航落地情况），不要下达直接飞行控制指令。
4. evidence：从 events 中挑选 1 到 4 个不同的整数事件 id 作为依据，且其中至少 1 个必须来自 trigger_ids。
5. 火点数量、编号与状态一律以 current.incidents 为准。同一处火会在多张画面里被重复检出，不要从事件文字里的检出次数推算或声称"新增"火点；只有 current.incidents 里出现了新的火点编号，才能说有新增火点。

输出格式：
{
  "summary": "1到3句中文当前态势总结",
  "next_focus": "1句中文关注重点或建议",
  "evidence": [3, 5]
}`;

function clipText(value, maxLen) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function callModel(systemPrompt, context, signal, timeoutMs = 35000) {
  const cfg = configure();
  const timeout = AbortSignal.timeout(timeoutMs);
  const controller = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const endpoint = cfg.apiBase.replace(/\/$/, '') + '/chat/completions';
  const send = (includeThinkingFlag) =>
    fetch(endpoint, {
      method: 'POST',
      signal: controller,
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + cfg.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        ...(includeThinkingFlag ? { enable_thinking: Boolean(cfg.enableThinking) } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(context) },
        ],
      }),
    });

  let res = await send(!cfg.enableThinking);
  if (!cfg.enableThinking && (res.status === 400 || res.status === 422)) {
    res = await send(false);
  }
  if (!res.ok) throw Error('指挥模型请求失败 HTTP ' + res.status);
  const content = (await res.json()).choices?.[0]?.message?.content;
  const data = JSON.parse(content?.match(/\{[\s\S]*\}/)?.[0] || 'null');
  if (!data || Array.isArray(data) || typeof data !== 'object') throw Error('指挥模型未返回有效 JSON 方案');
  return data;
}

/** Build strictly allowlisted initial allocation context (never includes editor marks or truth). */
function initialContext(input, drones, sectors = []) {
  const normalized = geo.normalize(input?.area);
  const fleet = buildInitialFleet(drones, input?.profiles).filter((d) => d.available);
  return {
    mode: 'initial_allocation',
    area: {
      type: normalized.type,
      label: geo.label(normalized),
      total_points: sectors.reduce((sum, s) => sum + s.point_count, 0),
    },
    response_enabled: Boolean(input?.response),
    sectors: sectors.map(({ points: _pts, ...meta }) => meta),
    fleet,
  };
}

function validateInitial(raw, fleet, sectors, responseEnabled = false) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || !Array.isArray(raw.assignments)) {
    throw Error('初始分配方案格式无效：缺少 assignments 数组');
  }
  const availableFleet = (Array.isArray(fleet) ? fleet : []).filter((d) => d.available !== false);
  const fleetMap = new Map(availableFleet.map((d) => [d.id || d.name, d]));
  const sectorMap = new Map((Array.isArray(sectors) ? sectors : []).map((s) => [s.id, s]));
  const seenVehicles = new Set();
  const claimedSectors = new Set();
  const validated = [];

  for (const entry of raw.assignments) {
    if (!entry || typeof entry !== 'object') throw Error('分配项必须为对象');
    const vehicle = entry.vehicle;
    if (!fleetMap.has(vehicle)) throw Error(`指定无人机不可用或不存在：${vehicle}`);
    if (seenVehicles.has(vehicle)) throw Error(`无人机重复分配：${vehicle}`);
    seenVehicles.add(vehicle);

    const profile = getProfile(vehicle);
    const role = entry.role;
    if (!['search', 'reserve'].includes(role)) throw Error(`无效的任务角色：${role}`);
    if (role === 'reserve' && !profile?.can_extinguish) {
      throw Error(`${vehicle} 无灭火载荷，不能设为灭火预备队`);
    }

    const sectorIds = [];
    if (role === 'search') {
      if (!Array.isArray(entry.sectors)) throw Error(`${vehicle} 搜索分配缺少 sectors 数组`);
      for (const sid of entry.sectors) {
        if (!sectorMap.has(sid)) throw Error(`存在无效子区编号：${sid}`);
        if (!claimedSectors.has(sid)) {
          claimedSectors.add(sid);
          sectorIds.push(sid);
        }
      }
    }

    validated.push({
      vehicle,
      role,
      sectors: sectorIds,
      reason: clipText(
        entry.reason || (role === 'reserve' ? '灭火支援待命' : `负责 ${sectorIds.join('、')} 搜索`),
        120,
      ),
    });
  }

  let searchEntries = validated.filter((a) => a.role === 'search');
  if (!searchEntries.length) {
    throw Error('分配方案至少需要一架搜索无人机');
  }

  // Ensure all S1..Sk sectors are covered: attach any omitted sectors to least-loaded search UAV.
  const omitted = sectors.filter((s) => !claimedSectors.has(s.id));
  if (omitted.length) {
    const pointCountFor = (entry) =>
      entry.sectors.reduce((sum, sid) => sum + (sectorMap.get(sid)?.point_count || 0), 0);
    for (const sec of omitted) {
      const target = [...searchEntries].sort((a, b) => {
        const pa = pointCountFor(a);
        const pb = pointCountFor(b);
        if (pa !== pb) return pa - pb;
        const ra = getProfile(a.vehicle)?.role_type === 'scout' ? 0 : 1;
        const rb = getProfile(b.vehicle)?.role_type === 'scout' ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return (sec.distances_m?.[a.vehicle] ?? 0) - (sec.distances_m?.[b.vehicle] ?? 0);
      })[0];
      target.sectors.push(sec.id);
      claimedSectors.add(sec.id);
    }
  }

  // Drop empty search entries (only possible if more search UAVs than sectors).
  const activeAssignments = validated.filter((a) => a.role === 'reserve' || a.sectors.length > 0);
  searchEntries = activeAssignments.filter((a) => a.role === 'search');
  if (!searchEntries.length) throw Error('分配方案未分配任何搜索子区');

  if (responseEnabled) {
    const hasExtinguisher = activeAssignments.some((a) => getProfile(a.vehicle)?.can_extinguish);
    if (!hasExtinguisher) {
      const idleExtinguisher = availableFleet.find(
        (d) => getProfile(d.id || d.name)?.can_extinguish && !activeAssignments.some((a) => a.vehicle === (d.id || d.name)),
      );
      if (!idleExtinguisher) throw Error('协同处置需要至少一架空闲的 01–03 号灭火支援机');
      const vId = idleExtinguisher.id || idleExtinguisher.name;
      activeAssignments.push({
        vehicle: vId,
        role: 'reserve',
        sectors: [],
        reason: '补足灭火支援预备机',
      });
    }
  }

  return {
    summary: clipText(raw.summary || '按异构机队能力完成分区搜索与支援编组', 240),
    assignments: activeAssignments,
    response: Boolean(responseEnabled),
  };
}

/** Build strictly allowlisted dynamic reallocation snapshot (zero ground truth). */
function reallocationContext(mission, trigger, drones = []) {
  const byName = new Map((Array.isArray(drones) ? drones : []).map((d) => [d.name, d]));
  const tasks = mission.tasks || [];
  const vehicleIds = Object.keys(mission.home || mission.fleet || {});
  const fleet = vehicleIds.map((id) => {
    const profile = getProfile(id);
    const meta = mission.fleet?.[id];
    const drone = byName.get(id);
    const activeTask = tasks.find((t) => t.vehicle === id && t.status === 'running');
    const queuedSearch = tasks.filter(
      (t) => t.vehicle === id && t.status === 'queued' && ['search', 'review_zone'].includes(t.kind),
    );
    const queuedSectors = [...new Set(queuedSearch.map((t) => t.sector).filter(Boolean))];
    const pos = drone?.position_m || mission.home?.[id] || null;
    return {
      id,
      role_type: profile?.role_type || meta?.role_type || 'scout',
      label: profile?.label || meta?.label || '巡查机',
      position: Array.isArray(pos) ? pos.slice(0, 2).map((n) => Math.round(n * 10) / 10) : null,
      max_payload: meta?.max_payload ?? profile?.max_payload ?? 0,
      remaining_payload: meta?.remaining_payload ?? profile?.max_payload ?? 0,
      can_extinguish: Boolean(profile?.can_extinguish),
      recalled: Boolean(mission.recalled?.includes(id)),
      active_task: activeTask ? { id: activeTask.id, kind: activeTask.kind, incident: activeTask.incident || null } : null,
      queued_search_count: queuedSearch.length,
      queued_sectors: queuedSectors,
    };
  });

  return {
    mode: 'dynamic_reallocation',
    pipeline: mission.pipeline || null,
    trigger: {
      event: trigger?.event || 'incident_confirmed',
      incident_id: trigger?.incident_id || null,
      vehicle: trigger?.vehicle || null,
      detail: clipText(trigger?.detail || '', 200),
    },
    response_enabled: Boolean(mission.response),
    incidents: (mission.incidents || []).map((inc) => {
      const assignedTask = tasks.find(
        (t) => t.incident === inc.id && ['queued', 'running'].includes(t.status),
      );
      return {
        id: inc.id,
        kind: inc.kind,
        status: inc.status,
        position: Array.isArray(inc.position)
          ? inc.position.slice(0, 2).map((n) => Math.round(n * 10) / 10)
          : null,
        hits: inc.hits || 0,
        attempts: inc.attempts || 0,
        assigned_to: assignedTask?.vehicle || null,
      };
    }),
    fleet,
  };
}

function validateDynamic(raw, context) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || !Array.isArray(raw.actions)) {
    throw Error('动态调度方案格式无效：缺少 actions 数组');
  }
  const fleetMap = new Map((context.fleet || []).map((f) => [f.id, f]));
  const incidentMap = new Map((context.incidents || []).map((inc) => [inc.id, inc]));
  const actions = [];

  for (const item of raw.actions.slice(0, 4)) {
    if (!item || typeof item !== 'object') throw Error('调度动作必须为对象');
    const action = item.action;
    if (!['respond', 'reassign_search', 'monitor'].includes(action)) {
      throw Error(`不支持的调度动作：${action}`);
    }
    const reason = clipText(item.reason || '', 120);

    if (action === 'respond') {
      if (!context.response_enabled) throw Error('当前未开启协同灭火处置，禁止下发 respond');
      const inc = incidentMap.get(item.incident_id);
      if (!inc) throw Error(`找不到火情事件：${item.incident_id}`);
      if (!['fire', 'smoke'].includes(inc.kind) || inc.status !== '已确认' || inc.attempts >= 2) {
        throw Error(`事件 ${inc.id} 当前不满足灭火处置条件`);
      }
      const drone = fleetMap.get(item.vehicle);
      if (!drone || drone.recalled || !drone.can_extinguish || drone.remaining_payload <= 0) {
        throw Error(`无人机 ${item.vehicle} 不具备有效灭火载荷或已召回`);
      }
      actions.push({ action, incident_id: inc.id, vehicle: drone.id, reason: reason || '具备余弹且就近处置' });
    } else if (action === 'reassign_search') {
      const from = fleetMap.get(item.from_vehicle);
      const to = fleetMap.get(item.to_vehicle);
      if (!from || !to || from.id === to.id || to.recalled) {
        throw Error('搜索任务转交目标无效');
      }
      if (!(from.queued_search_count > 0)) {
        throw Error(`${from.id} 当前没有待转交的搜索航点`);
      }
      actions.push({
        action,
        from_vehicle: from.id,
        to_vehicle: to.id,
        reason: reason || `由 ${to.id} 接管剩余搜索航点`,
      });
    } else if (action === 'monitor') {
      const inc = incidentMap.get(item.incident_id);
      if (!inc) throw Error(`找不到监控事件：${item.incident_id}`);
      actions.push({ action, incident_id: inc.id, reason: reason || '保持观测' });
    }
  }

  return {
    summary: clipText(raw.summary || '完成动态任务分配调整', 200),
    actions,
  };
}

async function allocateInitial(context, signal) {
  return callModel(INITIAL_SYSTEM, context, signal);
}

/** Build strictly allowlisted risk-zone & fire context from high-altitude overview observations (no editor ground truth). */
function zoneAllocationContext(mission, zones = [], fires = [], drones = []) {
  const byName = new Map((Array.isArray(drones) ? drones : []).map((d) => [d.name, d]));
  const vehicleIds = Object.keys(mission.home || mission.fleet || {});
  const fleet = vehicleIds
    .filter((id) => !mission.recalled?.includes(id))
    .map((id) => {
      const profile = getProfile(id);
      const meta = mission.fleet?.[id];
      const drone = byName.get(id);
      const pos = drone?.position_m || mission.home?.[id] || null;
      return {
        id,
        role_type: profile?.role_type || meta?.role_type || 'scout',
        label: profile?.label || meta?.label || '巡查机',
        position: Array.isArray(pos) ? pos.slice(0, 2).map((n) => Math.round(n * 10) / 10) : null,
        max_payload: meta?.max_payload ?? profile?.max_payload ?? 0,
        remaining_payload: meta?.remaining_payload ?? profile?.max_payload ?? 0,
        can_extinguish: Boolean(profile?.can_extinguish),
        speed_m_s: meta?.speed_m_s ?? (profile?.role_type === 'scout' ? 45 : 30),
      };
    });

  const zoneSummaries = (zones || []).map((z) => {
    const distances_m = {};
    for (const d of fleet) {
      if (Array.isArray(d.position) && Array.isArray(z.center)) {
        distances_m[d.id] = Math.round(geo.dist(d.position, z.center));
      }
    }
    return {
      id: z.id,
      risk_level: z.risk_level || 'Monitor',
      fire_ids: [...(z.fire_ids || [])],
      fire_count: (z.fire_ids || []).length,
      smoke_count: z.smoke_count || 0,
      review_point_count: z.review_points?.length || 0,
      center: z.center || null,
      reason: clipText(z.reason || '', 140),
      distances_m,
    };
  });

  const zoneRiskMap = new Map(zoneSummaries.map((z) => [z.id, z.risk_level]));
  const fireSummaries = (fires || []).map((f) => ({
    id: f.id,
    zone_id: f.zone_id || null,
    risk_level: zoneRiskMap.get(f.zone_id) || 'High',
    position: Array.isArray(f.position) ? f.position.slice(0, 2).map((n) => Math.round(n * 10) / 10) : null,
    confidence: f.confidence ?? null,
    review_required: Boolean(f.review),
  }));

  return {
    mode: 'zone_allocation',
    overview_summary: {
      area_label: mission.name || (mission.area ? geo.label(mission.area) : '任务区域'),
      zone_count: zoneSummaries.length,
      detected_fires: fireSummaries.length,
      detected_smokes: mission.overview?.smoke_count ?? 0,
      total_remaining_payload: fleet.reduce((s, d) => s + (d.can_extinguish ? d.remaining_payload : 0), 0),
    },
    zones: zoneSummaries,
    fires: fireSummaries,
    fleet,
  };
}

function validateZoneAllocation(raw, context) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || !Array.isArray(raw.assignments)) {
    throw Error('风险分区分配方案格式无效：缺少 assignments 数组');
  }
  const fleet = context.fleet || [];
  const fleetMap = new Map(fleet.map((d) => [d.id, d]));
  const zoneMap = new Map((context.zones || []).map((z) => [z.id, z]));
  const fireMap = new Map((context.fires || []).map((f) => [f.id, f]));
  const seenVehicles = new Set();
  const claimedFires = new Set();
  const claimedZones = new Set();
  const entryMap = new Map();
  const adjustments = []; // 12-21：超出余弹的火点不再整单作废，截掉后交给有空余弹的机或留待补弹

  for (const item of raw.assignments) {
    if (!item || typeof item !== 'object') throw Error('风险分区分配项必须为对象');
    const vehicle = item.vehicle;
    const drone = fleetMap.get(vehicle);
    if (!drone) throw Error(`指定无人机不可用或不存在：${vehicle}`);
    if (seenVehicles.has(vehicle)) throw Error(`无人机重复分配：${vehicle}`);
    seenVehicles.add(vehicle);

    const extList = Array.isArray(item.extinguish_incidents) ? item.extinguish_incidents : [];
    const revList = Array.isArray(item.review_zones) ? item.review_zones : [];

    const validExt = [];
    if (extList.length && !drone.can_extinguish) {
      throw Error(`${vehicle} 无灭火载荷，不能指派灭火任务`);
    }
    for (const fid of extList) {
      if (!fireMap.has(fid)) throw Error(`无效火点编号：${fid}`);
      if (!claimedFires.has(fid)) {
        claimedFires.add(fid);
        validExt.push(fid);
      }
    }
    if (validExt.length > drone.remaining_payload) {
      const cut = validExt.splice(Math.max(0, drone.remaining_payload));
      for (const fid of cut) claimedFires.delete(fid);
      adjustments.push({ vehicle, payload: drone.remaining_payload, released: cut });
    }

    const validRev = [];
    for (const zid of revList) {
      if (!zoneMap.has(zid)) throw Error(`无效风险区编号：${zid}`);
      if (!claimedZones.has(zid)) {
        claimedZones.add(zid);
        validRev.push(zid);
      }
    }

    entryMap.set(vehicle, {
      vehicle,
      extinguish_incidents: validExt,
      review_zones: validRev,
      reason: clipText(item.reason || '', 120),
    });
  }

  const getOrCreateEntry = (drone) => {
    if (!entryMap.has(drone.id)) {
      entryMap.set(drone.id, {
        vehicle: drone.id,
        extinguish_incidents: [],
        review_zones: [],
        reason: '',
      });
    }
    return entryMap.get(drone.id);
  };

  // Auto-assign any omitted detected fires to extinguishers with remaining payload.
  for (const f of context.fires || []) {
    if (claimedFires.has(f.id)) continue;
    const candidate = fleet
      .filter((d) => {
        if (!d.can_extinguish) return false;
        const used = entryMap.get(d.id)?.extinguish_incidents.length || 0;
        return d.remaining_payload - used > 0;
      })
      .sort((a, b) => {
        const la = entryMap.get(a.id)?.extinguish_incidents.length || 0;
        const lb = entryMap.get(b.id)?.extinguish_incidents.length || 0;
        if (la !== lb) return la - lb;
        const da = Array.isArray(a.position) && Array.isArray(f.position) ? geo.dist(a.position, f.position) : 0;
        const db = Array.isArray(b.position) && Array.isArray(f.position) ? geo.dist(b.position, f.position) : 0;
        return da - db;
      })[0];
    if (candidate) {
      getOrCreateEntry(candidate).extinguish_incidents.push(f.id);
      claimedFires.add(f.id);
    }
  }

  // Ensure every risk zone is covered by at least one UAV for low-altitude anti-miss review.
  const reviewPointsFor = (vehicle) =>
    (entryMap.get(vehicle)?.review_zones || []).reduce(
      (sum, zid) => sum + (zoneMap.get(zid)?.review_point_count || 1),
      0,
    );
  for (const z of context.zones || []) {
    if (claimedZones.has(z.id)) continue;
    const candidate = [...fleet].sort((a, b) => {
      const ra = a.role_type === 'scout' ? 0 : 1;
      const rb = b.role_type === 'scout' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const pa = reviewPointsFor(a.id);
      const pb = reviewPointsFor(b.id);
      if (pa !== pb) return pa - pb;
      return (z.distances_m?.[a.id] ?? 0) - (z.distances_m?.[b.id] ?? 0);
    })[0];
    if (candidate) {
      getOrCreateEntry(candidate).review_zones.push(z.id);
      claimedZones.add(z.id);
    }
  }

  const assignments = [];
  for (const entry of entryMap.values()) {
    const extCount = entry.extinguish_incidents.length;
    const revCount = entry.review_zones.length;
    if (!extCount && !revCount) continue;
    const profile = getProfile(entry.vehicle);
    const role =
      extCount && revCount ? 'extinguish_and_review' : extCount ? 'extinguish' : 'review';
    const pointCount = entry.review_zones.reduce(
      (sum, zid) => sum + (zoneMap.get(zid)?.review_point_count || 0),
      0,
    );
    const defaultReason = [
      extCount ? `直飞扑灭 ${entry.extinguish_incidents.join('、')}` : '',
      revCount ? `低空复查 ${entry.review_zones.join('、')}` : '',
    ]
      .filter(Boolean)
      .join('；');
    assignments.push({
      vehicle: entry.vehicle,
      role_type: profile?.role_type || 'scout',
      label: profile?.label || '巡查机',
      max_payload: profile?.max_payload ?? 0,
      role,
      extinguish_incidents: entry.extinguish_incidents,
      review_zones: entry.review_zones,
      sectors: entry.review_zones,
      point_count: pointCount,
      reason: entry.reason || defaultReason,
    });
  }

  if (!assignments.length) throw Error('风险分区分配方案未产生任何可执行任务');

  const assignedFires = new Set(assignments.flatMap((a) => a.extinguish_incidents));
  const pendingFires = (context.fires || []).map((f) => f.id).filter((id) => !assignedFires.has(id));
  const notes = adjustments.map((a) => {
    const moved = a.released.filter((id) => assignedFires.has(id));
    const left = a.released.filter((id) => !assignedFires.has(id));
    return `${a.vehicle} 余弹 ${a.payload}，超额火点 ${a.released.join('、')} 已截掉` +
      (moved.length ? `，${moved.join('、')} 改派有余弹的灭火机` : '') +
      (left.length ? `，${left.join('、')} 留待补弹后处置` : '');
  });
  return {
    summary: clipText(raw.summary || '已完成高空风险分区灭火与低空防漏检任务分配', 220),
    assignments,
    adjustments,
    pending_fires: pendingFires,
    note: notes.join('；'),
  };
}

/** Build strictly allowlisted situation briefing context (zero editor marks or ground truth). */
function briefingContext(mission, events = [], triggerIds = [], previousUpdate = null) {
  const tasks = mission?.tasks || [];
  const fleet = Object.values(mission?.fleet || {}).map((meta) => {
    const activeTask = tasks.find((t) => t.vehicle === meta.id && t.status === 'running');
    return {
      id: meta.id,
      label: meta.label,
      role_type: meta.role_type,
      remaining_payload: meta.remaining_payload ?? meta.max_payload ?? 0,
      max_payload: meta.max_payload ?? 0,
      recalled: Boolean(mission?.recalled?.includes(meta.id)),
      active_task: activeTask
        ? {
            kind: activeTask.kind,
            sector: activeTask.sector || null,
            incident: activeTask.incident || null,
          }
        : null,
    };
  });

  return {
    mode: 'mission_briefing',
    current: {
      area_label: mission?.name || (mission?.area ? geo.label(mission.area) : '任务区域'),
      phase: mission?.phase || null,
      status: mission?.status || null,
      completed_waypoints: mission?.completed ?? 0,
      total_waypoints: mission?.count ?? 0,
      coverage_pct: mission?.coverage ?? 0,
      replans: mission?.replans ?? 0,
      zones: (mission?.zones || []).map((z) => ({
        id: z.id,
        risk_level: z.risk_level || 'Monitor',
        fire_count: z.fire_ids?.length || 0,
        review_vehicles: [...(z.review_vehicles || [])],
        extinguish_vehicles: [...(z.extinguish_vehicles || [])],
      })),
      incidents: (mission?.incidents || []).map((inc) => ({
        id: inc.id,
        kind: inc.kind,
        status: inc.status,
        zone_id: inc.zone_id || null,
        hits: inc.hits || 0,
      })),
      fleet,
    },
    events: (events || []).map((e) => ({
      id: e.id,
      time: e.time,
      message: e.message,
    })),
    trigger_ids: [...(triggerIds || [])],
    previous_update: previousUpdate
      ? {
          summary: clipText(previousUpdate.summary, 240),
          next_focus: clipText(previousUpdate.next_focus, 140),
        }
      : null,
  };
}

function validateBriefing(raw, events = [], triggerIds = []) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') {
    throw Error('态势研判返回格式无效：需要 JSON 对象');
  }
  const summary = clipText(raw.summary, 240);
  const next_focus = clipText(raw.next_focus, 140);
  if (!summary || !next_focus) {
    throw Error('态势研判缺少 summary 或 next_focus');
  }
  const eventMap = new Map(
    (events || [])
      .filter((e) => Number.isInteger(e?.id))
      .map((e) => [e.id, e]),
  );
  if (!eventMap.size) {
    throw Error('态势研判缺少有效的事件集合');
  }
  const validTriggers = [...new Set((triggerIds || []).filter((id) => eventMap.has(id)))];
  const triggerSet = new Set(validTriggers);
  const matchedIds = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.evidence) ? raw.evidence : []) {
    const parsed = typeof item === 'number' ? item : Number(String(item ?? '').trim().replace(/^#/, ''));
    if (!Number.isInteger(parsed) || !eventMap.has(parsed) || seen.has(parsed)) continue;
    seen.add(parsed);
    matchedIds.push(parsed);
    if (matchedIds.length >= 4) break;
  }
  if (!matchedIds.some((id) => triggerSet.has(id))) {
    const fallbackTriggers = validTriggers.length ? validTriggers.slice(-2) : [...eventMap.keys()].slice(-1);
    for (const tid of fallbackTriggers.reverse()) {
      if (!seen.has(tid)) {
        seen.add(tid);
        matchedIds.unshift(tid);
      }
    }
  }
  const finalIds = matchedIds.slice(0, 4);
  if (!finalIds.length) {
    throw Error('态势研判缺少可引用的事件编号');
  }
  return {
    summary,
    next_focus,
    evidence: finalIds.map((id) => ({
      id,
      message: eventMap.get(id).message,
      time: eventMap.get(id).time,
    })),
  };
}

async function allocateZones(context, signal) {
  return callModel(ZONE_ALLOCATION_SYSTEM, context, signal);
}

async function allocateDynamic(context, signal) {
  return callModel(DYNAMIC_SYSTEM, context, signal, 25000);
}

async function summarizeBriefing(context, signal) {
  return callModel(BRIEFING_SYSTEM, context, signal, 20000);
}

async function ask(context, signal) {
  if (context?.mode === 'zone_allocation') return allocateZones(context, signal);
  if (context?.mode === 'dynamic_reallocation') return allocateDynamic(context, signal);
  if (context?.mode === 'mission_briefing') return summarizeBriefing(context, signal);
  return allocateInitial(context, signal);
}

// Legacy helper kept out of active runtime? Only free export if external diagnostics reference it.
module.exports = {
  allocateInitial,
  allocateZones,
  allocateDynamic,
  summarizeBriefing,
  initialContext,
  zoneAllocationContext,
  reallocationContext,
  briefingContext,
  validateInitial,
  validateZoneAllocation,
  validateDynamic,
  validateBriefing,
  ask,
  free,
};
