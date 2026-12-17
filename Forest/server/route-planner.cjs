'use strict';
const { PATHS } = require('./config.cjs');
const { sampleGroundZ } = require('./dem.cjs');
const { ORDERED_IDS, getProfile } = require('./fleet-profiles.cjs');
const geo = require('../web/js/spatial.js')(
  require(PATHS.forestMap).terrain_bounds,
  require(PATHS.forestRoads).lines,
);
const ids = ORDERED_IDS;

function free(d) {
  return (
    ids.includes(d.name) &&
    d.available &&
    d.speed_m_s <= 2 &&
    Array.isArray(d.position_m) &&
    geo.inside(d.position_m)
  );
}

function region(spec, selection, incidents = []) {
  const [x, y, u, v] = geo.bounds;
  if (!spec || spec.type === 'selection') return geo.normalize(selection);
  if (spec.type === 'highland' || spec.type === 'valley') {
    // DEM percentiles for high ground / low ground prioritisation only.
    const heights = [];
    for (let a = x + 50; a < u; a += 100)
      for (let b = y + 50; b < v; b += 100) {
        const z = sampleGroundZ(a, b);
        if (z !== null) heights.push(z);
      }
    heights.sort((a, b) => a - b);
    return {
      type: spec.type,
      z: heights[Math.floor(heights.length * (spec.type === 'highland' ? 0.25 : 0.75))],
    };
  }
  if (spec.type === 'incident') {
    const obj = incidents.find((i) => i.id === spec.id);
    if (!obj) throw Error('找不到该事件，请核对事件编号');
    return geo.normalize({ type: 'circle', center: obj.position, radius: spec.radius || 200 });
  }
  if (
    ['north', 'south', 'east', 'west', 'northwest', 'northeast', 'southwest', 'southeast'].includes(spec.type)
  ) {
    const a = spec.type;
    return geo.normalize({
      type: 'polygon',
      points: geo.rect(
        [a.includes('north') ? (x + u) / 2 : x, a.includes('east') ? (y + v) / 2 : y],
        [a.includes('south') ? (x + u) / 2 : u, a.includes('west') ? (y + v) / 2 : v],
      ),
    });
  }
  return geo.normalize(spec);
}

function targets(area, priority = []) {
  if (['highland', 'valley'].includes(area.type)) throw Error('地势条件可作为搜索优先级，请同时指定任务范围');
  const rows = geo.lanes(area);
  const points = [];
  for (const [a, b] of rows) {
    const n = Math.ceil(geo.dist(a, b) / 175);
    for (let i = 0; i < n; i++) {
      const p = [a[0], a[1] + ((b[1] - a[1]) * (i + 0.5)) / n];
      if (sampleGroundZ(...p) === null) continue;
      const group = priority.findIndex((q) =>
        q.type === 'highland'
          ? sampleGroundZ(...p) <= q.z
          : q.type === 'valley'
            ? sampleGroundZ(...p) >= q.z
            : geo.contains(q, p),
      );
      points.push({ position: p, rank: group < 0 ? priority.length : group });
    }
  }
  if (!points.length) throw Error('选区内没有有效采样点，请调整范围');
  if (points.length > 1800) throw Error('选区过于复杂，请拆分任务');
  return points.sort((a, b) => a.rank - b.rank);
}

function sectorDirectionLabel(center, areaCenter, rows, cols) {
  if (rows === 1 && cols === 1) return '主任务区';
  const dx = center[0] - areaCenter[0];
  const dy = center[1] - areaCenter[1];
  const ns = Math.abs(dx) < 25 ? '' : dx > 0 ? '北' : '南';
  const ew = Math.abs(dy) < 25 ? '' : dy > 0 ? '东' : '西';
  if (ns && ew) return `${ns}${ew}片区`;
  if (ns) return `${ns}侧片区`;
  if (ew) return `${ew}侧片区`;
  return '中部片区';
}

function partitionArea(area, drones = []) {
  const normalized = geo.normalize(area);
  const sampled = targets(normalized);
  const pts = sampled.map((s) => s.position);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);

  let rows = 1;
  let cols = 1;
  if (pts.length <= 2) {
    rows = 1;
    cols = 1;
  } else if (pts.length <= 6) {
    if (spanX >= spanY) {
      rows = 2;
      cols = 1;
    } else {
      rows = 1;
      cols = 2;
    }
  } else if (pts.length <= 18) {
    rows = 2;
    cols = 2;
  } else if (spanX >= spanY) {
    rows = 3;
    cols = 2;
  } else {
    rows = 2;
    cols = 3;
  }

  const cells = new Map();
  for (const p of pts) {
    const r = Math.min(rows - 1, Math.max(0, Math.floor(((maxX - p[0]) / spanX) * rows)));
    const c = Math.min(cols - 1, Math.max(0, Math.floor(((p[1] - minY) / spanY) * cols)));
    const key = `${r}:${c}`;
    if (!cells.has(key)) cells.set(key, { r, c, points: [] });
    cells.get(key).points.push(p);
  }

  const allZ = pts.map((p) => sampleGroundZ(...p)).filter((z) => z !== null).sort((a, b) => a - b);
  const q25 = allZ[Math.floor(allZ.length * 0.25)] ?? 0;
  const q75 = allZ[Math.floor(allZ.length * 0.75)] ?? 0;
  const areaCenter = [(minX + maxX) / 2, (minY + maxY) / 2];
  const roadZone = { type: 'road', radius: 120 };
  const activeDrones = (Array.isArray(drones) ? drones : []).filter((d) => Array.isArray(d?.position_m));

  const sortedCells = [...cells.values()].sort((a, b) => (a.r !== b.r ? a.r - b.r : a.c - b.c));
  const usedLabels = new Map();

  return sortedCells.map((cell, index) => {
    const id = `S${index + 1}`;
    const cxs = cell.points.map((p) => p[0]);
    const cys = cell.points.map((p) => p[1]);
    const avgX = cxs.reduce((n, v) => n + v, 0) / cell.points.length;
    const avgY = cys.reduce((n, v) => n + v, 0) / cell.points.length;
    const center = [Math.round(avgX * 10) / 10, Math.round(avgY * 10) / 10];
    const bounds = [Math.min(...cxs), Math.min(...cys), Math.max(...cxs), Math.max(...cys)];
    const roadCount = cell.points.filter((p) => geo.contains(roadZone, p)).length;
    const zs = cell.points.map((p) => sampleGroundZ(...p)).filter((z) => z !== null);
    const avgZ = zs.length ? zs.reduce((n, v) => n + v, 0) / zs.length : 0;
    const elevation_tier =
      q25 === q75 ? 'midland' : avgZ <= q25 ? 'highland' : avgZ >= q75 ? 'valley' : 'midland';
    const baseLabel = sectorDirectionLabel(center, areaCenter, rows, cols);
    const count = (usedLabels.get(baseLabel) || 0) + 1;
    usedLabels.set(baseLabel, count);
    const label = count > 1 ? `${baseLabel}${count}` : baseLabel;
    const distances_m = {};
    for (const d of activeDrones) {
      distances_m[d.name] = Math.round(geo.dist(d.position_m, center));
    }
    return {
      id,
      label,
      bounds,
      center,
      point_count: cell.points.length,
      points: cell.points,
      road_ratio: Math.round((roadCount / cell.points.length) * 100) / 100,
      elevation_tier,
      avg_altitude_m: Math.round(-avgZ),
      distances_m,
    };
  });
}

function orderSectorPoints(points, anchor) {
  if (points.length <= 1 || !Array.isArray(anchor)) return [...points];
  return geo.dist(anchor, points[points.length - 1]) < geo.dist(anchor, points[0])
    ? [...points].reverse()
    : [...points];
}

function resolveSpeed(vehicle, inputSpeed, profiles = {}) {
  const custom = Number(profiles?.[vehicle]?.speed);
  if (Number.isFinite(custom) && custom >= 3 && custom <= 90) return custom;
  return inputSpeed;
}

function plan(input, drones, decision = {}, incidents = []) {
  const area = region(decision.area, input.area, incidents);
  const priority = (decision.priority || []).slice(0, 4).map((q) => region(q, input.area, incidents));
  const points = targets(area, priority);
  const availableDrones = !drones
    ? ids.map((name) => ({ name, available: true, speed_m_s: 0, position_m: [700, -270] }))
    : drones.filter(free);
  const available = ids.filter((id) => availableDrones.some((d) => d.name === id));
  const speed = Number(input.speed ?? 45);
  if (!(speed >= 3 && speed <= 90)) throw Error('巡航速度范围为 3–90 m/s');

  const sectors = partitionArea(area, availableDrones);
  const sectorMap = new Map(sectors.map((s) => [s.id, s]));
  const dronePosMap = new Map(availableDrones.map((d) => [d.name, d.position_m]));

  let routes = [];
  let chosen = [];
  let reserves = [];
  let assignments = [];
  const sectorOwner = new Map();

  const response = decision.response ?? input.response ?? false;
  if (typeof response !== 'boolean') throw Error('处置模式无效');

  if (Array.isArray(decision.assignments) && decision.assignments.length) {
    const requestedVehicles = decision.assignments.map((a) => a.vehicle);
    if (requestedVehicles.some((id) => !available.includes(id))) throw Error('指定无人机当前不可用');

    for (const entry of decision.assignments) {
      const profile = getProfile(entry.vehicle);
      const role = entry.role === 'reserve' ? 'reserve' : 'search';
      const sectorIds = role === 'search' ? (entry.sectors || []).filter((sid) => sectorMap.has(sid)) : [];
      if (role === 'search' && sectorIds.length) {
        chosen.push(entry.vehicle);
        let anchor = dronePosMap.get(entry.vehicle);
        const routePoints = [];
        const pointSectors = [];
        for (const sid of sectorIds) {
          sectorOwner.set(sid, entry.vehicle);
          const ordered = orderSectorPoints(sectorMap.get(sid).points, anchor);
          for (const pos of ordered) {
            routePoints.push(pos);
            pointSectors.push(sid);
          }
          if (ordered.length) anchor = ordered[ordered.length - 1];
        }
        routes.push({ vehicle: entry.vehicle, points: routePoints, sectors: sectorIds, point_sectors: pointSectors });
        assignments.push({
          vehicle: entry.vehicle,
          role_type: profile?.role_type || 'scout',
          label: profile?.label || '巡查机',
          max_payload: profile?.max_payload ?? 0,
          role: 'search',
          sectors: sectorIds,
          point_count: routePoints.length,
          reason: entry.reason || `负责 ${sectorIds.join('、')} 区域搜索`,
        });
      } else if (role === 'reserve' && profile?.can_extinguish) {
        reserves.push(entry.vehicle);
        assignments.push({
          vehicle: entry.vehicle,
          role_type: profile.role_type,
          label: profile.label,
          max_payload: profile.max_payload,
          role: 'reserve',
          sectors: [],
          point_count: 0,
          reason: entry.reason || '灭火支援待命，确认明火后立即出动',
        });
      }
    }

    if (!chosen.length) throw Error('分配方案未包含有效搜索航线');

    const hasExtinguisher = [...chosen, ...reserves].some((id) => getProfile(id)?.can_extinguish);
    if (response && !hasExtinguisher) {
      const idleExtinguisher = available.find(
        (id) => getProfile(id)?.can_extinguish && !chosen.includes(id) && !reserves.includes(id),
      );
      if (!idleExtinguisher) throw Error('协同处置需要至少一架空闲的 01–03 号支援机');
      reserves.push(idleExtinguisher);
      const p = getProfile(idleExtinguisher);
      assignments.push({
        vehicle: idleExtinguisher,
        role_type: p.role_type,
        label: p.label,
        max_payload: p.max_payload,
        role: 'reserve',
        sectors: [],
        point_count: 0,
        reason: '补足灭火支援预备机',
      });
    }
  } else {
    const requested = decision.scouts || input.scouts || [];
    if (!Array.isArray(requested) || requested.some((id) => !available.includes(id)))
      throw Error('指定无人机当前不可用');
    chosen = [...new Set(requested.length ? requested : available.slice(0, 2))].slice(0, points.length);
    if (!chosen.length) throw Error('未找到可用无人机');

    if (priority.length) {
      // Preserve explicit priority-band interleaving when legacy priority spec is provided.
      routes = chosen.map((vehicle) => ({ vehicle, points: [], sectors: [], point_sectors: [] }));
      let offset = 0;
      for (let rank = 0; rank <= priority.length; rank++) {
        const band = points.filter((p) => p.rank === rank);
        for (let i = 0; i < routes.length; i++) {
          const start = Math.ceil((band.length * i) / routes.length),
            end = Math.ceil((band.length * (i + 1)) / routes.length);
          for (const p of band.slice(start, end)) {
            routes[(i + offset) % routes.length].points.push(p.position);
          }
        }
        offset = (offset + band.length) % routes.length;
      }
      for (let i = 0; i < sectors.length; i++) {
        sectorOwner.set(sectors[i].id, chosen[i % chosen.length]);
      }
      assignments = routes.map((r) => {
        const profile = getProfile(r.vehicle);
        const ownedSectors = sectors.filter((s) => sectorOwner.get(s.id) === r.vehicle).map((s) => s.id);
        r.sectors = ownedSectors;
        return {
          vehicle: r.vehicle,
          role_type: profile?.role_type || 'scout',
          label: profile?.label || '巡查机',
          max_payload: profile?.max_payload ?? 0,
          role: 'search',
          sectors: ownedSectors,
          point_count: r.points.length,
          reason: ownedSectors.length ? `按优先区域规则分配 ${ownedSectors.join('、')}` : '按规则均匀分配搜索航点',
        };
      });
    } else if (sectors.length < chosen.length) {
      // When there are more selected scouts than sectors (e.g. small multi-point region), slice points across scouts.
      for (let i = 0; i < chosen.length; i++) {
        const vehicle = chosen[i];
        const start = Math.ceil((points.length * i) / chosen.length);
        const end = Math.ceil((points.length * (i + 1)) / chosen.length);
        const pts = points.slice(start, end).map((p) => p.position);
        if (!pts.length) continue;
        const owned = sectors.filter((s) => s.points.some((sp) => pts.some((p) => p[0] === sp[0] && p[1] === sp[1]))).map((s) => s.id);
        for (const sid of owned) if (!sectorOwner.has(sid)) sectorOwner.set(sid, vehicle);
        routes.push({
          vehicle,
          points: pts,
          sectors: owned,
          point_sectors: pts.map(() => owned[0] || 'S1'),
        });
        const profile = getProfile(vehicle);
        assignments.push({
          vehicle,
          role_type: profile?.role_type || 'scout',
          label: profile?.label || '巡查机',
          max_payload: profile?.max_payload ?? 0,
          role: 'search',
          sectors: owned,
          point_count: pts.length,
          reason: `协同搜索分配 ${pts.length} 个航点`,
        });
      }
      chosen = routes.map((r) => r.vehicle);
    } else {
      // Balance sectors evenly across chosen scouts using spatial proximity & workload.
      const buckets = new Map(chosen.map((v) => [v, { vehicle: v, sectorIds: [], count: 0 }]));
      const orderedSectors = [...sectors].sort((a, b) => b.point_count - a.point_count);
      for (const s of orderedSectors) {
        const targetBucket = [...buckets.values()].sort((a, b) => {
          if (a.count !== b.count) return a.count - b.count;
          return (s.distances_m[a.vehicle] ?? 0) - (s.distances_m[b.vehicle] ?? 0);
        })[0];
        targetBucket.sectorIds.push(s.id);
        targetBucket.count += s.point_count;
        sectorOwner.set(s.id, targetBucket.vehicle);
      }
      // Re-order assigned sectors per UAV by nearest-neighbor from start position.
      for (const vehicle of chosen) {
        const pendingIds = [...buckets.get(vehicle).sectorIds];
        const orderedIds = [];
        let anchor = dronePosMap.get(vehicle) || [0, 0];
        const routePoints = [];
        const pointSectors = [];
        while (pendingIds.length) {
          pendingIds.sort(
            (a, b) => geo.dist(anchor, sectorMap.get(a).center) - geo.dist(anchor, sectorMap.get(b).center),
          );
          const nextId = pendingIds.shift();
          orderedIds.push(nextId);
          const pts = orderSectorPoints(sectorMap.get(nextId).points, anchor);
          for (const pos of pts) {
            routePoints.push(pos);
            pointSectors.push(nextId);
          }
          if (pts.length) anchor = pts[pts.length - 1];
        }
        if (!routePoints.length) continue;
        routes.push({ vehicle, points: routePoints, sectors: orderedIds, point_sectors: pointSectors });
        const profile = getProfile(vehicle);
        assignments.push({
          vehicle,
          role_type: profile?.role_type || 'scout',
          label: profile?.label || '巡查机',
          max_payload: profile?.max_payload ?? 0,
          role: 'search',
          sectors: orderedIds,
          point_count: routePoints.length,
          reason: `均衡分区搜索（${orderedIds.join('、')}）`,
        });
      }
      chosen = routes.map((r) => r.vehicle);
    }

    reserves = available.filter((id) => !chosen.includes(id) && getProfile(id)?.can_extinguish);
    const hasExtinguisher = [...chosen, ...reserves].some((id) => getProfile(id)?.can_extinguish);
    if (response && !hasExtinguisher) throw Error('协同处置需要至少一架空闲的 01–03 号支援机');
    if (response) {
      for (const id of reserves) {
        const profile = getProfile(id);
        assignments.push({
          vehicle: id,
          role_type: profile.role_type,
          label: profile.label,
          max_payload: profile.max_payload,
          role: 'reserve',
          sectors: [],
          point_count: 0,
          reason: '灭火支援待命，确认明火后立即出动',
        });
      }
    } else {
      reserves = [];
    }
  }

  const sectorSummaries = sectors.map(({ points: _pts, distances_m: _dist, ...meta }) => ({
    ...meta,
    vehicle: sectorOwner.get(meta.id) || chosen[0] || null,
  }));

  return {
    area,
    priority,
    scouts: chosen,
    reserves: response ? reserves : [],
    speed,
    response,
    instruction: String(input.instruction || '异构多机分区巡查').slice(0, 800),
    sectors: sectorSummaries,
    assignments,
    routes,
    name: geo.label(area),
    count: points.length,
    source: input.source || 'manual',
    summary: decision.summary || '',
    length_m: Math.round(
      routes.reduce((n, r) => n + r.points.slice(1).reduce((v, p, i) => v + geo.dist(p, r.points[i]), 0), 0),
    ),
    profiles: Object.fromEntries(ids.map((id) => [id, resolveSpeed(id, speed, input.profiles)])),
  };
}

function overviewVantage(area) {
  const normalized = geo.normalize(area);
  const box = geo.box(normalized);
  const [minX, minY, maxX, maxY] = box;
  const center = [
    Math.round(((minX + maxX) / 2) * 10) / 10,
    Math.round(((minY + maxY) / 2) * 10) / 10,
  ];
  const spanX = Math.max(120, maxX - minX);
  const spanY = Math.max(120, maxY - minY);
  const agl = Math.round(
    Math.min(240, Math.max(160, Math.max(spanY / 2, spanX / (2 * 0.5625)) * 1.08)),
  );
  const groundSamples = [];
  for (let i = 0; i <= 4; i++) {
    for (let j = 0; j <= 4; j++) {
      const gx = minX + ((maxX - minX) * i) / 4;
      const gy = minY + ((maxY - minY) * j) / 4;
      const gz = sampleGroundZ(gx, gy);
      if (gz !== null) groundSamples.push(gz);
    }
  }
  const centerZ = sampleGroundZ(...center);
  if (centerZ !== null) groundSamples.push(centerZ);
  const minGroundZ = groundSamples.length ? Math.min(...groundSamples) : 0;
  const ground = centerZ ?? minGroundZ;
  const z = minGroundZ - agl;
  const transit = Math.min(z, minGroundZ - 120);
  return { center, agl, z, transit, ground, box };
}

function orientTileChunk(points, anchor) {
  if (points.length <= 1 || !Array.isArray(anchor)) return [...points];
  return geo.dist(anchor, points[points.length - 1]) < geo.dist(anchor, points[0])
    ? [...points].reverse()
    : [...points];
}

function splitOverviewTiles(points, scouts, drones, spanX, spanY, center) {
  if (scouts.length <= 1 || points.length <= 1) {
    return [{ vehicle: scouts[0], points: [...points] }];
  }
  const [s0, s1] = scouts.slice(0, 2);
  const posOf = (name) => drones.find((d) => d?.name === name)?.position_m;
  const splitEW = spanY >= spanX;
  let chunkA = points.filter((p) => (splitEW ? p[1] <= center[1] : p[0] >= center[0]));
  let chunkB = points.filter((p) => (splitEW ? p[1] > center[1] : p[0] < center[0]));
  if (!chunkA.length || !chunkB.length) {
    const mid = Math.ceil(points.length / 2);
    chunkA = points.slice(0, mid);
    chunkB = points.slice(mid);
  }
  const p0 = posOf(s0);
  const p1 = posOf(s1);
  if (Array.isArray(p0) && Array.isArray(p1) && chunkA.length && chunkB.length) {
    const ca = chunkA[0];
    const cb = chunkB[0];
    const directCost = geo.dist(p0, ca) + geo.dist(p1, cb);
    const swapCost = geo.dist(p0, cb) + geo.dist(p1, ca);
    if (swapCost < directCost) [chunkA, chunkB] = [chunkB, chunkA];
  }
  return [
    { vehicle: s0, points: orientTileChunk(chunkA, p0) },
    { vehicle: s1, points: orientTileChunk(chunkB, p1) },
  ].filter((r) => r.points.length > 0);
}

function overviewVantages(area, drones = []) {
  const normalized = geo.normalize(area);
  const box = geo.box(normalized);
  const [minX, minY, maxX, maxY] = box;
  const center = [
    Math.round(((minX + maxX) / 2) * 10) / 10,
    Math.round(((minY + maxY) / 2) * 10) / 10,
  ];
  const spanX = Math.max(120, maxX - minX);
  const spanY = Math.max(120, maxY - minY);

  const list = Array.isArray(drones) ? drones : [];
  const preferredScouts = ['UAV_04', 'UAV_05'].filter((id) => list.some((d) => d?.name === id));
  const scouts = preferredScouts.length
    ? preferredScouts
    : list[0]?.name
      ? [list[0].name]
      : ['UAV_04'];

  const neededAgl = Math.max(spanY / 2, spanX / (2 * 0.5625)) * 1.08;
  if (neededAgl <= 240) {
    const agl = Math.round(Math.max(160, Math.min(240, neededAgl)));
    let pt = center;
    if (sampleGroundZ(...pt) === null) {
      const valid = targets(normalized).sort(
        (a, b) => geo.dist(a.position, center) - geo.dist(b.position, center),
      );
      if (valid.length) pt = valid[0].position;
    }
    return {
      agl,
      box,
      center,
      mode: 'single',
      points: [pt],
      routes: [{ vehicle: scouts[0], points: [pt] }],
    };
  }

  const agl = 240;
  const stepY = 400;
  const stepX = 225;
  const cols = Math.max(1, Math.ceil(spanY / stepY));
  const rows = Math.max(1, Math.ceil(spanX / stepX));
  const probeOffsets = [
    [0, 0],
    [-110, -200],
    [-110, 0],
    [-110, 200],
    [0, -200],
    [0, 200],
    [110, -200],
    [110, 0],
    [110, 200],
  ];

  const points = [];
  for (let r = 0; r < rows; r++) {
    const x = maxX - ((r + 0.5) / rows) * spanX;
    for (let c = 0; c < cols; c++) {
      const col = r % 2 === 0 ? c : cols - 1 - c;
      const y = minY + ((col + 0.5) / cols) * spanY;
      const p = [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
      if (sampleGroundZ(p[0], p[1]) === null) continue;
      const overlaps = probeOffsets.some(([dx, dy]) => geo.contains(normalized, [p[0] + dx, p[1] + dy]));
      if (overlaps) points.push(p);
    }
  }

  if (!points.length) {
    if (sampleGroundZ(...center) !== null) points.push(center);
    else {
      const fallback = targets(normalized);
      if (fallback.length) points.push(fallback[0].position);
    }
  }

  const routes = splitOverviewTiles(points, scouts, list, spanX, spanY, center);
  return {
    agl,
    box,
    center,
    mode: points.length > 1 ? 'mosaic' : 'single',
    points,
    routes,
  };
}

function zoneReviewPoints(zonePolygon, missionArea, step = 110) {
  const normalizedMission = geo.normalize(missionArea);
  let poly = null;
  if (Array.isArray(zonePolygon) && zonePolygon.length >= 3) {
    try {
      poly = geo.normalize({ type: 'polygon', points: zonePolygon });
    } catch {
      const xs = zonePolygon.map((p) => p[0]);
      const ys = zonePolygon.map((p) => p[1]);
      const minX = Math.max(geo.bounds[0], Math.min(...xs));
      const minY = Math.max(geo.bounds[1], Math.min(...ys));
      const maxX = Math.min(geo.bounds[2], Math.max(...xs));
      const maxY = Math.min(geo.bounds[3], Math.max(...ys));
      if (maxX - minX >= 2 && maxY - minY >= 2) {
        try {
          poly = geo.normalize({ type: 'polygon', points: geo.rect([minX, minY], [maxX, maxY]) });
        } catch {}
      }
    }
  }
  poly ||= normalizedMission;
  const rows = geo.lanes(poly, step);
  const points = [];
  for (const [a, b] of rows) {
    const n = Math.max(1, Math.ceil(geo.dist(a, b) / 175));
    for (let i = 0; i < n; i++) {
      const p = [a[0], a[1] + ((b[1] - a[1]) * (i + 0.5)) / n];
      if (sampleGroundZ(...p) === null) continue;
      if (!geo.contains(normalizedMission, p)) continue;
      points.push(p);
      if (points.length >= 240) return points;
    }
  }
  if (!points.length) {
    const [bx0, by0, bx1, by1] = geo.box(poly);
    const c = [(bx0 + bx1) / 2, (by0 + by1) / 2];
    if (sampleGroundZ(...c) !== null && geo.contains(normalizedMission, c)) {
      points.push(c);
    } else {
      const fallback = targets(normalizedMission).find((t) =>
        t.position[0] >= bx0 - 60 &&
        t.position[0] <= bx1 + 60 &&
        t.position[1] >= by0 - 60 &&
        t.position[1] <= by1 + 60,
      );
      if (fallback) points.push(fallback.position);
    }
  }
  return points;
}

// AGL over the observation point. Use the highest terrain along this leg for transit.
function flightLevels(from, target, vehicle, kind, customAltitude = null) {
  const band = ids.indexOf(vehicle) * 18;
  const ground = sampleGroundZ(...target);
  if (ground === null || band < 0) throw Error('航段目标无效');
  const altitude =
    kind === 'home' || kind === 'resupply'
      ? 18 + band / 3
      : kind === 'overview'
        ? Math.max(160, Math.min(260, Number(customAltitude) || 240)) + Math.round(band * 0.2)
        : kind === 'review_zone'
          ? 98 + band
          : 145 + band;
  const z = ground - altitude;
  let transit = z;
  const n = Math.max(1, Math.ceil(geo.dist(from, target) / 10));
  for (let i = 0; i <= n; i++) {
    const x = from[0] + ((target[0] - from[0]) * i) / n;
    const y = from[1] + ((target[1] - from[1]) * i) / n;
    const height = sampleGroundZ(x, y);
    if (height === null) throw Error('航段缺少地形数据');
    transit = Math.min(transit, height - 78 - band);
  }
  return { z, transit, ground };
}

module.exports = {
  flightLevels,
  geo,
  free,
  ids,
  overviewVantage,
  overviewVantages,
  partitionArea,
  plan,
  region,
  targets,
  zoneReviewPoints,
};
