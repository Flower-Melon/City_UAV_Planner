'use strict';
const { geo } = require('./route-planner.cjs');

const isFireTarget = (kind) => kind === 'fire' || kind === 'smoke';

function observe(m, _task, _camera, detections) {
  const touched = new Set(),
    changed = [];
  const update = (incident, status) => {
    if (incident.status === status) return;
    incident.status = status;
    changed.push(incident);
  };
  for (const d of detections) {
    if (!isFireTarget(d?.kind) || !m.areas.some((a) => geo.contains(a, d.position))) continue;
    let inc = m.incidents
      .filter((i) => isFireTarget(i.kind) && !touched.has(i) && geo.dist(i.position, d.position) < 30)
      .sort((a, b) => geo.dist(a.position, d.position) - geo.dist(b.position, d.position))[0];
    if (!inc) {
      inc = {
        id: 'INC-' + String(m.incidents.length + 1).padStart(3, '0'),
        kind: d.kind,
        position: d.position,
        hits: 0,
        strong: 0,
        misses: 0,
        reviews: 0,
        attempts: 0,
      };
      m.incidents.push(inc);
      d.new_incident = true; // 12-21：复查事件按"已知/新增火点"计数，不再报检测框累计数
    } else if (d.kind === 'fire') {
      inc.kind = 'fire';
    }
    touched.add(inc);
    d.incident_id = inc.id;
    inc.hits++;
    inc.misses = 0;
    inc.position = inc.position.map((n, i) => n + (d.position[i] - n) / inc.hits);
    inc.confidence = d.confidence;
    inc.frame = _task.frame;
    inc.strong = Math.max(inc.strong, 1);
    if (inc.status === '处置中') continue;
    if (['复查通过', '已扑灭'].includes(inc.status)) {
      inc.reviews = 0;
      inc.attempts = 0;
      inc.hits = 1;
    }
    update(inc, '已确认');
  }
  return changed;
}

// Called after termination only. Match a ground-truth fire/smoke to at most one observation.
function evaluate(m, truth) {
  const fires = truth.filter((p) => m.areas.some((a) => geo.contains(a, p.position)));
  const observed = m.incidents.filter((i) => isFireTarget(i.kind));
  const pairs = fires
    .flatMap((f) => observed.map((i) => ({ f, i, d: geo.dist(i.position, f.position) })))
    .filter((p) => p.d <= 35)
    .sort((a, b) => a.d - b.d);
  const known = new Set(),
    used = new Set();
  let error = 0;
  for (const { f, i, d } of pairs)
    if (!known.has(f) && !used.has(i)) {
      known.add(f);
      used.add(i);
      error += d;
    }
  return {
    fires: fires.length,
    found: known.size,
    missed: fires.length - known.size,
    unmatched: observed.length - used.size,
    meanError: known.size ? Math.round((10 * error) / known.size) / 10 : null,
  };
}
module.exports = { observe, evaluate };
