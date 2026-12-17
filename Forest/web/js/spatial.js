'use strict';

// Forest coordinates throughout: X north, Y east, metres. Scan lines run west to east.
function spatial(bounds, lines) {
  const [x0, y0, x1, y1] = bounds;
  const inside = (p) =>
    Array.isArray(p) &&
    Number.isFinite(p[0]) &&
    Number.isFinite(p[1]) &&
    p[0] >= x0 &&
    p[0] <= x1 &&
    p[1] >= y0 &&
    p[1] <= y1;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const rect = ([a, b], [c, d]) => [
    [a, b],
    [a, d],
    [c, d],
    [c, b],
  ];
  const roads = lines
    .flatMap((line) => line.slice(1).map((b, i) => [line[i], b]))
    .filter(([a, b]) => dist(a, b) > 0);
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  function intersects(a, b, c, d) {
    return (
      [0, 1].every(
        (i) => Math.max(a[i], b[i]) >= Math.min(c[i], d[i]) && Math.max(c[i], d[i]) >= Math.min(a[i], b[i]),
      ) &&
      cross(a, b, c) * cross(a, b, d) <= 0 &&
      cross(c, d, a) * cross(c, d, b) <= 0
    );
  }
  function normalize(raw) {
    const { type, points, center, radius } = raw || {};
    if (type === 'all') return { type };
    if (type === 'polygon') {
      if (!Array.isArray(points) || points.length < 3 || points.length > 256 || !points.every(inside))
        throw Error('请在地形内选择 3–256 个顶点');
      const n = points.length,
        at = (i) => points[i % n];
      let area = 0;
      for (let i = 0; i < n; i++) {
        if (dist(at(i), at(i + 1)) < 0.1) throw Error('请去除重复顶点');
        area += cross([0, 0], at(i), at(i + 1));
        for (let j = i + 2; j < n; j++)
          if ((i || j < n - 1) && intersects(at(i), at(i + 1), at(j), at(j + 1)))
            throw Error('范围边界不能自交');
      }
      if (Math.abs(area) < 2) throw Error('选区面积过小');
      return { type, points: points.map((p) => p.slice(0, 2)) };
    }
    if (type === 'circle' || type === 'road') {
      if (!Number.isFinite(radius) || radius < 10 || radius > 4500) throw Error('距离应为 10–4500 米');
      if (type === 'road') return { type, radius };
      if (!inside(center)) throw Error('中心点应在地形内');
      return { type, radius, center: center.slice(0, 2) };
    }
    throw Error('需要有效的任务范围');
  }
  function box(a) {
    if (a.type === 'circle') {
      const [x, y] = a.center,
        r = a.radius;
      return [Math.max(x0, x - r), Math.max(y0, y - r), Math.min(x1, x + r), Math.min(y1, y + r)];
    }
    if (a.type !== 'polygon') return bounds;
    const xs = a.points.map((p) => p[0]),
      ys = a.points.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  function segmentDistance([x, y], [a, b], [c, d]) {
    const t = Math.max(
      0,
      Math.min(1, ((x - a) * (c - a) + (y - b) * (d - b)) / ((c - a) ** 2 + (d - b) ** 2)),
    );
    return Math.hypot(x - a - t * (c - a), y - b - t * (d - b));
  }
  function contains(a, p) {
    if (!inside(p)) return false;
    if (a.type === 'all') return true;
    if (a.type === 'circle') return dist(a.center, p) <= a.radius + 1e-6;
    if (a.type === 'road') return roads.some(([u, v]) => segmentDistance(p, u, v) <= a.radius + 1e-6);
    const pts = a.points;
    return (
      pts.some((u, i) => segmentDistance(p, u, pts[(i + 1) % pts.length]) < 1e-6) ||
      polygonSpans(pts, p[0]).some(([l, h]) => p[1] >= l && p[1] <= h)
    );
  }
  function polygonSpans(pts, x) {
    const ys = [],
      out = [];
    pts.forEach(([a, b], i) => {
      const [c, d] = pts[(i + 1) % pts.length];
      if (a > x !== c > x) ys.push(b + ((x - a) * (d - b)) / (c - a));
    });
    ys.sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i += 2) out.push([ys[i - 1], ys[i]]);
    return out;
  }
  function spans(a, x) {
    if (x < x0 || x > x1) return [];
    if (a.type === 'all') return [[y0, y1]];
    if (a.type === 'polygon') return polygonSpans(a.points, x);
    const r = a.radius,
      parts = [];
    function cap([u, v]) {
      if (Math.abs(x - u) > r) return;
      const dy = Math.sqrt(Math.max(0, r * r - (x - u) ** 2));
      parts.push([v - dy, v + dy]);
    }
    if (a.type === 'circle') cap(a.center);
    else
      for (const [u, v] of roads) {
        if (x < Math.min(u[0], v[0]) - r || x > Math.max(u[0], v[0]) + r) continue;
        cap(u);
        cap(v);
        const f = r / dist(u, v),
          dx = f * (v[1] - u[1]),
          dy = f * (u[0] - v[0]);
        const edge = ([b, c], k) => [b + k * dx, c + k * dy];
        parts.push(...polygonSpans([edge(u, 1), edge(v, 1), edge(v, -1), edge(u, -1)], x));
      }
    const merged = [];
    for (const [l, h] of parts.sort((p, q) => p[0] - q[0])) {
      const prev = merged.at(-1);
      if (h < y0 || l > y1) continue;
      if (prev && prev[1] >= l - 1e-7) prev[1] = Math.min(y1, Math.max(prev[1], h));
      else merged.push([Math.max(l, y0), Math.min(h, y1)]);
    }
    return merged;
  }
  function lanes(a, step = 110) {
    const [lo, , hi] = box(a),
      rows = Math.max(1, Math.ceil((hi - lo) / step)),
      out = [];
    for (let i = 0; i < rows; i++) {
      const x = hi - ((i + 0.5) * (hi - lo)) / rows;
      const row = spans(a, x)
        .filter(([l, h]) => h - l > 1e-5)
        .map((pair) => pair.map((y) => [x, y]));
      out.push(...(i % 2 ? row.reverse().map((pair) => pair.reverse()) : row));
    }
    return out;
  }
  const label = (a) =>
    ({
      all: '全图',
      polygon: '自定义 · ' + a.points?.length + ' 个顶点',
      circle: '圆形 · ' + a.radius + ' m',
      road: '林道两侧各 ' + a.radius + ' m',
    })[a.type];
  return { bounds, inside, dist, rect, normalize, box, contains, spans, lanes, label };
}
if (typeof module !== 'undefined') module.exports = spatial;
