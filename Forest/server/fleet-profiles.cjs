'use strict';

const ORDERED_IDS = ['UAV_04', 'UAV_05', 'UAV_01', 'UAV_02', 'UAV_03'];

const FLEET_PROFILES = Object.freeze({
  UAV_01: Object.freeze({
    id: 'UAV_01',
    role_type: 'extinguisher',
    label: '灭火支援机',
    max_payload: 2,
    can_search: true,
    can_extinguish: true,
    can_review: true,
    description: '重型灭火机，满载 2 枚灭火弹，主职确认明火后扑灭处置，大区域时也可协助搜索。',
  }),
  UAV_02: Object.freeze({
    id: 'UAV_02',
    role_type: 'extinguisher',
    label: '灭火支援机',
    max_payload: 2,
    can_search: true,
    can_extinguish: true,
    can_review: true,
    description: '重型灭火机，满载 2 枚灭火弹，主职确认明火后扑灭处置，大区域时也可协助搜索。',
  }),
  UAV_03: Object.freeze({
    id: 'UAV_03',
    role_type: 'extinguisher',
    label: '灭火支援机',
    max_payload: 2,
    can_search: true,
    can_extinguish: true,
    can_review: true,
    description: '重型灭火机，满载 2 枚灭火弹，主职确认明火后扑灭处置，大区域时也可协助搜索。',
  }),
  UAV_04: Object.freeze({
    id: 'UAV_04',
    role_type: 'scout',
    label: '高速侦察机',
    max_payload: 0,
    can_search: true,
    can_extinguish: false,
    can_review: true,
    description: '高速侦察机，无灭火载荷，专职大范围扫描、疑似火情复查与灭火后复核。',
  }),
  UAV_05: Object.freeze({
    id: 'UAV_05',
    role_type: 'scout',
    label: '高速侦察机',
    max_payload: 0,
    can_search: true,
    can_extinguish: false,
    can_review: true,
    description: '高速侦察机，无灭火载荷，专职大范围扫描、疑似火情复查与灭火后复核。',
  }),
});

function getProfile(id) {
  return FLEET_PROFILES[id] || null;
}

function resolveSpeed(id, speeds = {}) {
  const custom = Number(speeds?.[id]?.speed ?? speeds?.[id]);
  if (Number.isFinite(custom) && custom >= 3 && custom <= 90) return custom;
  const fallback = Number(speeds?.defaultSpeed);
  if (Number.isFinite(fallback) && fallback >= 3 && fallback <= 90) return fallback;
  const p = getProfile(id);
  return p?.role_type === 'scout' ? 45 : 30;
}

/** Build sanitized fleet state + capability profiles for LLM planning. */
function buildInitialFleet(drones, speeds = {}) {
  const byName = new Map((Array.isArray(drones) ? drones : []).map((d) => [d.name, d]));
  const result = [];
  for (const id of ORDERED_IDS) {
    const profile = FLEET_PROFILES[id];
    const drone = byName.get(id);
    if (Array.isArray(drones) && !drone) continue;
    const position = Array.isArray(drone?.position_m)
      ? drone.position_m.slice(0, 2).map((n) => Math.round(n * 10) / 10)
      : [700, -270];
    const available = drone
      ? Boolean(drone.available) && Number(drone.speed_m_s ?? 0) <= 2 && Array.isArray(drone.position_m)
      : true;
    result.push({
      id,
      role_type: profile.role_type,
      label: profile.label,
      position_m: position,
      speed_m_s: resolveSpeed(id, speeds),
      available,
      max_payload: profile.max_payload,
      remaining_payload: profile.max_payload,
      can_search: profile.can_search,
      can_extinguish: profile.can_extinguish,
      can_review: profile.can_review,
      description: profile.description,
    });
  }
  return result;
}

/** Build runtime fleet map keyed by UAV id for mission preview & execution. */
function initMissionFleet(drones, assignments = [], speeds = {}) {
  const byAssign = new Map((Array.isArray(assignments) ? assignments : []).map((a) => [a.vehicle, a]));
  const byName = new Map((Array.isArray(drones) ? drones : []).map((d) => [d.name, d]));
  const fleet = {};
  for (const id of ORDERED_IDS) {
    const profile = FLEET_PROFILES[id];
    const assign = byAssign.get(id);
    if (byAssign.size > 0 && !assign) continue;
    const drone = byName.get(id);
    if (!assign && Array.isArray(drones) && !drone) continue;
    fleet[id] = {
      id,
      role_type: profile.role_type,
      label: profile.label,
      max_payload: profile.max_payload,
      remaining_payload: profile.max_payload,
      can_search: profile.can_search,
      can_extinguish: profile.can_extinguish,
      can_review: profile.can_review,
      speed_m_s: resolveSpeed(id, speeds),
      initial_role: assign?.role || 'idle',
      sectors: Array.isArray(assign?.sectors) ? [...assign.sectors] : [],
      reason: assign?.reason || '',
    };
  }
  return fleet;
}

module.exports = {
  ORDERED_IDS,
  FLEET_PROFILES,
  getProfile,
  buildInitialFleet,
  initMissionFleet,
};
