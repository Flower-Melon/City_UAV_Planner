'use strict';
const DRONE_FONT = '12px "Segoe UI", "Microsoft YaHei", sans-serif';
const UAV_COLORS = {
  UAV_01: '#ffcf67',
  UAV_02: '#ff958b',
  UAV_03: '#e5a6ff',
  UAV_04: '#87ffe5',
  UAV_05: '#8cc9ff',
};
const UAV_FALLBACK_COLORS = ['#87ffe5', '#ffcf67', '#8cc9ff', '#e5a6ff', '#ff958b'];
function uavColorFor(name, index = 0) {
  return UAV_COLORS[name] || UAV_FALLBACK_COLORS[index % UAV_FALLBACK_COLORS.length];
}
const RESOLVED_INCIDENT_STATUSES = new Set(['复查通过', '已扑灭']);
function isIncidentResolved(inc) {
  return Boolean(inc && RESOLVED_INCIDENT_STATUSES.has(inc.status));
}
function visibleMapIncidents(incidents) {
  return (incidents || []).filter((inc) => inc && !isIncidentResolved(inc));
}
function isMarkHiddenByResolvedIncident(mark, incidents, distFn, radiusM = 35) {
  if (!mark || !Array.isArray(mark.position) || !Array.isArray(incidents) || !incidents.length) {
    return false;
  }
  return incidents.some(
    (inc) => isIncidentResolved(inc) && Array.isArray(inc.position) && distFn(mark.position, inc.position) < radiusM,
  );
}
if (typeof window !== 'undefined') {
  window.UAV_COLORS = UAV_COLORS;
  window.uavColorFor = uavColorFor;
}

function layoutDroneMarkers(drones, screen, inside, width, height, measureText) {
  const CLUSTER_DIST = 34;
  const DOT_R = 5.5;
  const BOX_H = 20;
  const LABEL_GAP = 10;
  const ROW_H = 26;
  const EDGE_PAD = 8;

  const visible = [];
  for (const drone of drones || []) {
    if (!inside(drone?.position_m)) continue;
    const anchor = screen(drone.position_m);
    if (!Number.isFinite(anchor[0]) || !Number.isFinite(anchor[1])) continue;
    const name = String(drone.name || '');
    const labelW = Math.ceil(measureText(name)) + 14;
    visible.push({ drone, anchor, labelW });
  }

  const visited = new Array(visible.length).fill(false);
  const components = [];
  for (let i = 0; i < visible.length; i++) {
    if (visited[i]) continue;
    visited[i] = true;
    const queue = [i];
    const group = [];
    for (let head = 0; head < queue.length; head++) {
      const idx = queue[head];
      const cur = visible[idx];
      group.push(cur);
      for (let j = 0; j < visible.length; j++) {
        if (visited[j]) continue;
        const other = visible[j];
        if (Math.hypot(cur.anchor[0] - other.anchor[0], cur.anchor[1] - other.anchor[1]) < CLUSTER_DIST) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    group.sort((a, b) => String(a.drone.name).localeCompare(String(b.drone.name), undefined, { numeric: true }));
    components.push(group);
  }

  components.sort(
    (a, b) =>
      (b.length > 1 ? 1 : 0) - (a.length > 1 ? 1 : 0) ||
      String(a[0].drone.name).localeCompare(String(b[0].drone.name), undefined, { numeric: true }),
  );

  const items = [];
  const clusters = [];
  const singletonAnchors = components.filter((g) => g.length === 1).map((g) => g[0]);

  for (const group of components) {
    if (group.length > 1) {
      const cx = group.reduce((sum, m) => sum + m.anchor[0], 0) / group.length;
      const cy = group.reduce((sum, m) => sum + m.anchor[1], 0) / group.length;
      const spread = Math.max(...group.map((m) => Math.hypot(m.anchor[0] - cx, m.anchor[1] - cy)));
      const maxLabelW = Math.max(...group.map((m) => m.labelW));
      const reach = 28 + LABEL_GAP + maxLabelW;

      let leftCount = Math.floor(group.length / 2);
      if (cx - reach < EDGE_PAD && cx + reach <= width - EDGE_PAD) leftCount = 0;
      else if (cx + reach > width - EDGE_PAD && cx - reach >= EDGE_PAD) leftCount = group.length;

      const leftGroup = group.slice(0, leftCount);
      const rightGroup = group.slice(leftCount);
      const bilateral = leftGroup.length > 0 && rightGroup.length > 0;

      for (const [side, list] of [
        [-1, leftGroup],
        [1, rightGroup],
      ]) {
        if (!list.length) continue;
        const m = list.length;
        const span = (m - 1) * ROW_H;
        const minColCy = EDGE_PAD + BOX_H / 2 + span / 2;
        const maxColCy = height - EDGE_PAD - BOX_H / 2 - span / 2;
        const colCy = height >= span + BOX_H + 2 * EDGE_PAD ? Math.max(minColCy, Math.min(maxColCy, cy)) : height / 2;

        for (let i = 0; i < m; i++) {
          const entry = list[i];
          const my = colCy + (i - (m - 1) / 2) * ROW_H;
          const dy = my - colCy;
          const offsetX = bilateral ? Math.max(22, 28 - Math.abs(dy) * 0.08) : 24;
          let mx = cx + side * offsetX;
          let lx = side === 1 ? mx + LABEL_GAP : mx - LABEL_GAP - entry.labelW;

          const minX = Math.min(mx - DOT_R, lx);
          const maxX = Math.max(mx + DOT_R, lx + entry.labelW);
          let shiftX = 0;
          if (minX < EDGE_PAD) shiftX = EDGE_PAD - minX;
          else if (maxX > width - EDGE_PAD) shiftX = width - EDGE_PAD - maxX;
          mx += shiftX;
          lx += shiftX;

          const ly = my - BOX_H / 2;
          items.push({
            drone: entry.drone,
            anchor: entry.anchor,
            marker: [mx, my],
            labelRect: [lx, ly, entry.labelW, BOX_H],
            clustered: true,
            side,
          });
        }
      }
      clusters.push({ centroid: [cx, cy], spread, anchors: group.map((m) => m.anchor) });
    } else {
      const entry = group[0];
      const [mx, my] = entry.anchor;
      const w = entry.labelW;
      const candidates = [
        [mx + LABEL_GAP, my - BOX_H / 2, w, BOX_H],
        [mx - LABEL_GAP - w, my - BOX_H / 2, w, BOX_H],
        [mx - w / 2, my - LABEL_GAP - BOX_H, w, BOX_H],
        [mx - w / 2, my + LABEL_GAP, w, BOX_H],
      ];

      const insideCanvas = ([x, y, rw, rh]) =>
        x >= EDGE_PAD && y >= EDGE_PAD && x + rw <= width - EDGE_PAD && y + rh <= height - EDGE_PAD;
      const rectsOverlap = (a, b, pad = 2) =>
        a[0] - pad < b[0] + b[2] &&
        a[0] + a[2] + pad > b[0] &&
        a[1] - pad < b[1] + b[3] &&
        a[1] + a[3] + pad > b[1];
      const circleOverlap = ([rx, ry, rw, rh], [px, py], r) => {
        const nx = Math.max(rx, Math.min(px, rx + rw));
        const ny = Math.max(ry, Math.min(py, ry + rh));
        return Math.hypot(px - nx, py - ny) < r;
      };

      let chosen = candidates.find(
        (rect) =>
          insideCanvas(rect) &&
          !items.some(
            (placed) =>
              rectsOverlap(rect, placed.labelRect, 2) || circleOverlap(rect, placed.marker, DOT_R + 3),
          ) &&
          !singletonAnchors.some(
            (other) => other !== entry && circleOverlap(rect, other.anchor, DOT_R + 3),
          ),
      );
      if (!chosen) {
        const [fx, fy] = candidates[0];
        const cx = Math.max(EDGE_PAD, Math.min(width - EDGE_PAD - w, fx));
        const cy = Math.max(EDGE_PAD, Math.min(height - EDGE_PAD - BOX_H, fy));
        chosen = [cx, cy, w, BOX_H];
      }

      items.push({
        drone: entry.drone,
        anchor: entry.anchor,
        marker: [mx, my],
        labelRect: chosen,
        clustered: false,
        side: chosen[0] < mx ? -1 : 1,
      });
    }
  }

  return { items, clusters };
}

function forestCanvas(geo, map, lines, state, actions) {
  const $ = (id) => document.getElementById(id);
  const canvas = $('map'),
    ctx = canvas.getContext('2d'),
    image = new Image();
  const [x0, y0, x1, y1] = geo.bounds;
  const mid = [(x0 + x1) / 2, (y0 + y1) / 2];
  let center = mid,
    zoom = 1,
    drag,
    ghost,
    draft = [],
    width,
    height,
    scale,
    frame,
    cameraDrone,
    droneLayouts = [],
    incidentHits = [];
  const droneTrails = new Map();
  const TRAIL_MAX_AGE_MS = 10000;
  const TRAIL_MAX_POINTS = 48;
  const TRAIL_MIN_STEP_M = 1.5;
  const placedLabels = [];
  function placeLabelBox(x, y, bw, bh) {
    const pad = 2;
    const clampX = (rx) => Math.max(6, Math.min(Math.max(6, width - bw - 6), rx));
    const clampY = (ry) => Math.max(6, Math.min(Math.max(6, height - bh - 6), ry));
    const overlaps = (a, b) =>
      a[0] - pad < b[0] + b[2] &&
      a[0] + a[2] + pad > b[0] &&
      a[1] - pad < b[1] + b[3] &&
      a[1] + a[3] + pad > b[1];
    const stepY = bh + 4;
    const offsets = [
      [0, 0],
      [0, -stepY],
      [0, stepY],
      [-(bw + 20), 0],
      [bw + 16, 0],
      [-(bw + 16), -stepY],
      [-(bw + 16), stepY],
      [bw + 16, -stepY],
      [bw + 16, stepY],
      [0, -2 * stepY],
      [0, 2 * stepY],
      [-(bw + 20), -2 * stepY],
      [-(bw + 20), 2 * stepY],
      [0, -3 * stepY],
      [0, 3 * stepY],
    ];
    let chosen = [clampX(x), clampY(y), bw, bh];
    for (const [dx, dy] of offsets) {
      const candidate = [clampX(x + dx), clampY(y + dy), bw, bh];
      if (!placedLabels.some((placed) => overlaps(candidate, placed))) {
        chosen = candidate;
        break;
      }
    }
    placedLabels.push(chosen);
    return chosen;
  }
  const screen = ([x, y]) => [width / 2 + (y - center[1]) * scale, height / 2 - (x - center[0]) * scale];
  const world = ([u, v]) => [center[0] + (height / 2 - v) / scale, center[1] + (u - width / 2) / scale];
  const clip = ([x, y]) => [Math.max(x0, Math.min(x, x1)), Math.max(y0, Math.min(y, y1))];
  const redraw = () => {
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const roadPath = new Path2D();
  for (const pts of lines) pts.forEach(([x, y], i) => (i ? roadPath.lineTo(y, -x) : roadPath.moveTo(y, -x)));
  function roads(color, width) {
    ctx.save();
    ctx.translate(...screen([0, 0]));
    ctx.scale(scale, scale);
    ctx.lineCap = 'round';
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke(roadPath);
    ctx.restore();
  }
  function line(points, color, lw = 1.5, fill = null, dash = [], closed = false) {
    if (!points?.length) return;
    ctx.beginPath();
    points.forEach((p, i) => (i ? ctx.lineTo(...screen(p)) : ctx.moveTo(...screen(p))));
    if (fill || closed) ctx.closePath();
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  function dotPx([u, v], r, color, border = '#fff', square = false) {
    ctx.save();
    ctx.translate(u, v);
    ctx.beginPath();
    if (square) {
      ctx.rotate(Math.PI / 4);
      ctx.rect(-r * 0.76, -r * 0.76, r * 1.52, r * 1.52);
    } else ctx.arc(0, 0, r, 0, Math.PI * 2);
    if (color) {
      ctx.fillStyle = color;
      ctx.fill();
    }
    if (border) {
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawFadingTrail(points, color) {
    if (!Array.isArray(points) || points.length < 2) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const n = points.length;
    for (let i = 1; i < n; i++) {
      const a = screen(points[i - 1]);
      const b = screen(points[i]);
      const t = i / (n - 1);
      ctx.globalAlpha = 0.12 + 0.78 * t * t;
      ctx.lineWidth = 1.1 + 1.6 * t;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawHeadingChevrons(fromWorld, toWorld, color, alpha = 0.85, size = 5.0, spacingPx = 75) {
    const a = screen(fromWorld);
    const b = screen(toWorld);
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 10) return;
    const count = spacingPx > 0 && len >= spacingPx * 1.4 ? Math.min(6, Math.floor(len / spacingPx)) : 1;
    const ang = Math.atan2(dy, dx);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let k = 1; k <= count; k++) {
      const t = k / (count + 1);
      ctx.save();
      ctx.translate(a[0] + dx * t, a[1] + dy * t);
      ctx.rotate(ang);
      ctx.beginPath();
      ctx.moveTo(-size * 0.65, -size * 0.62);
      ctx.lineTo(size * 0.45, 0);
      ctx.lineTo(-size * 0.65, size * 0.62);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }
  function dot(p, r, color, border = '#fff', square = false) {
    dotPx(screen(p), r, color, border, square);
  }
  function ringPx([u, v], r, color, lw = 2) {
    ctx.save();
    ctx.translate(u, v);
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.stroke();
    ctx.restore();
  }
  function ring(p, r, color, lw = 2) {
    ringPx(screen(p), r, color, lw);
  }
  function label(p, text, color) {
    const [u, v] = screen(p);
    ctx.font = DRONE_FONT;
    const boxW = ctx.measureText(text).width + 12;
    const [x, y] = placeLabelBox(u + 10, v - 11, boxW, 21);
    ctx.save();
    ctx.fillStyle = '#0e1d26e8';
    ctx.strokeStyle = '#3b5666aa';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, boxW, 21, 5);
    else ctx.rect(x, y, boxW, 21);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillText(text, x + 6, y + 14.5);
    ctx.restore();
    return [x, y, boxW, 21];
  }
  function droneBadge([x, y, w, h], text, accentColor, isCam) {
    ctx.save();
    ctx.font = DRONE_FONT;
    ctx.fillStyle = '#0e1d26eb';
    ctx.strokeStyle = isCam ? '#b4f3e0' : '#3b5666cc';
    ctx.lineWidth = isCam ? 1.4 : 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, 5);
    else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = accentColor;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x + 3, y + 4, 3, h - 8, 1.5);
    else ctx.rect(x + 3, y + 4, 3, h - 8);
    ctx.fill();

    ctx.fillStyle = isCam ? '#e8fff8' : '#b4f3e0';
    ctx.fillText(text, x + 9, y + 14);
    ctx.restore();
  }
  function region(a, color = '#7bffdc', filled = true) {
    if (a?.type === 'all') line(geo.rect([x0, y0], [x1, y1]), color, 2, null, [6, 4], true);
    if (a?.type === 'road') roads(color + '50', 2 * a.radius);
    if (a?.type === 'polygon') line(a.points, color, 2, filled ? color + '28' : null, [], true);
    if (a?.type === 'circle') dot(a.center, scale * a.radius, filled ? color + '29' : null, color);
  }
  function clipToArea(a) {
    if (a?.type === 'circle' && Array.isArray(a.center) && Number.isFinite(a.radius)) {
      const [cu, cv] = screen(a.center);
      ctx.beginPath();
      ctx.arc(cu, cv, scale * a.radius, 0, Math.PI * 2);
      ctx.clip();
    } else if (a?.type === 'polygon' && Array.isArray(a.points) && a.points.length >= 3) {
      ctx.beginPath();
      a.points.forEach((p, i) => (i ? ctx.lineTo(...screen(p)) : ctx.moveTo(...screen(p))));
      ctx.closePath();
      ctx.clip();
    }
  }
  function zoneLabelAnchor(z, area) {
    if (!area || area.type === 'all') return z.center;
    const centerIn = geo.contains(area, z.center);
    if (centerIn && (area.type !== 'circle' || geo.dist(z.center, area.center) <= area.radius * 0.8)) {
      return z.center;
    }
    const pts = Array.isArray(z.world_polygon) && z.world_polygon.length >= 3 ? z.world_polygon : null;
    const b = Array.isArray(z.bounds) && z.bounds.length >= 4
      ? z.bounds
      : pts
        ? [
            Math.min(...pts.map((p) => p[0])),
            Math.min(...pts.map((p) => p[1])),
            Math.max(...pts.map((p) => p[0])),
            Math.max(...pts.map((p) => p[1])),
          ]
        : null;
    if (!b) return z.center;
    const poly = pts ? { type: 'polygon', points: pts } : null;
    let sx = 0,
      sy = 0,
      count = 0;
    const steps = 7;
    for (let ix = 0; ix < steps; ix++) {
      const px = b[0] + ((ix + 0.5) / steps) * (b[2] - b[0]);
      for (let iy = 0; iy < steps; iy++) {
        const py = b[1] + ((iy + 0.5) / steps) * (b[3] - b[1]);
        const pt = [px, py];
        if (geo.contains(area, pt) && (!poly || geo.contains(poly, pt))) {
          sx += px;
          sy += py;
          count++;
        }
      }
    }
    return count ? [sx / count, sy / count] : z.center;
  }
  const currentPlan = () => (state.sceneEditing && !state.missionActive ? null : state.view);
  const visibleMarks = () => {
    if (state.mode === 'history') return [];
    const plan = currentPlan();
    return state.marks.filter((m) => !isMarkHiddenByResolvedIncident(m, plan?.incidents, geo.dist));
  };
  function paint() {
    frame = null;
    placedLabels.length = 0;
    incidentHits = [];
    const ratio = Math.min(devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height) return;
    const w = Math.round(width * ratio),
      h = Math.round(height * ratio);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    scale = Math.min(width / (y1 - y0), height / (x1 - x0)) * zoom;
    const [bx, by, u, v] = map.bounds;
    ctx.save();
    ctx.beginPath();
    ctx.rect(...screen([x1, y0]), (y1 - y0) * scale, (x1 - x0) * scale);
    ctx.clip();
    if (image.naturalWidth) ctx.drawImage(image, ...screen([u, by]), (v - by) * scale, (u - bx) * scale);
    ctx.fillStyle = '#00101925';
    ctx.fillRect(0, 0, width, height);
    const plan = currentPlan();
    const hasZones = Boolean(plan?.zones?.length);
    const clipArea = plan?.area || plan?.areas?.[0] || state.area;
    const tasks = plan?.tasks || [];
    const postRecon =
      Boolean(plan) &&
      (hasZones ||
        ['zoning', 'allocating', 'executing', 'returning'].includes(plan.phase) ||
        ['completed', 'stopped'].includes(plan.status) ||
        tasks.some((t) => t.kind !== 'overview'));
    if (plan?.areas) {
      for (const [idx, a] of plan.areas.entries()) {
        if (hasZones && idx === 0) continue;
        region(a, '#8dc5ff', !hasZones);
      }
    }
    if (state.mode !== 'history' && !hasZones) region(ghost || state.area);
    for (const a of plan?.priority || []) region(a, '#eec070');
    roads('#0009', 3 / scale);
    roads('#fce7be', 1.3 / scale);
    if (plan) {
      const colorFor = uavColorFor;
      ctx.save();
      clipToArea(clipArea);
      for (const t of tasks)
        if (t.status === 'done' && t.camera && t.kind !== 'overview') {
          const c = t.camera,
            half = (c.ref_ground_z - c.cz) * scale;
          ctx.save();
          ctx.translate(...screen([c.cx, c.cy]));
          ctx.rotate((c.yaw_deg * Math.PI) / 180);
          ctx.fillStyle = '#4be1b10d';
          ctx.fillRect(-half, (-half * c.height) / c.width, half * 2, (2 * half * c.height) / c.width);
          ctx.restore();
        }
      const riskStyles = {
        High: { stroke: '#ff6e40cc', fill: '#ff572222', dash: [], badge: '#ffab91' },
        Low: { stroke: '#ffd54fbb', fill: '#ffd54f1a', dash: [], badge: '#ffe082' },
        Monitor: { stroke: '#90a4ae88', fill: '#90a4ae10', dash: [5, 4], badge: '#cfd8dc' },
      };
      for (const z of plan.zones || []) {
        if (!Array.isArray(z.world_polygon) || z.world_polygon.length < 3) continue;
        const st = riskStyles[z.risk_level] || riskStyles.Monitor;
        line(z.world_polygon, st.stroke, 1.5, st.fill, st.dash);
      }
      if (!hasZones) {
        for (const [i, sec] of (plan.sectors || []).entries()) {
          if (!Array.isArray(sec.bounds) || sec.bounds.length < 4) continue;
          const [sx0, sy0, sx1, sy1] = sec.bounds;
          const padX = Math.max(45, (sx1 - sx0) * 0.08);
          const padY = Math.max(55, (sy1 - sy0) * 0.08);
          const box = geo.rect(
            [Math.max(x0, sx0 - padX), Math.max(y0, sy0 - padY)],
            [Math.min(x1, sx1 + padX), Math.min(y1, sy1 + padY)],
          );
          const c = colorFor(sec.vehicle, i);
          line(box, c + 'aa', 1.2, c + '14', [4, 3]);
        }
      }
      ctx.restore();
      if (hasZones) region(ghost || plan?.area || state.area, '#7bffdc', false);
      const trackKinds = postRecon ? ['search', 'review_zone'] : ['overview'];
      const routeVehicles = new Set((plan.routes || []).map((r) => r.vehicle));
      const taskVehicles = new Set(tasks.map((t) => t.vehicle));
      const allVehicles = [...new Set([...routeVehicles, ...taskVehicles])];
      for (const [i, vehicle] of allVehicles.entries()) {
        const c = colorFor(vehicle, i);
        const scoutTasks = tasks.filter((t) => t.vehicle === vehicle && trackKinds.includes(t.kind));
        if (!scoutTasks.length) {
          if (!tasks.length) {
            const route = (plan.routes || []).find((r) => r.vehicle === vehicle);
            if (route && Array.isArray(route.points) && route.points.length >= 2) {
              line(route.points, c + '52', 1.2, null, [4, 4]);
              for (let k = 1; k < route.points.length; k++) {
                drawHeadingChevrons(route.points[k - 1], route.points[k], c, 0.75, 4.8, 75);
              }
              if (zoom >= 2.5) {
                for (const p of route.points) dot(p, 1.6, c + 'aa', null);
              }
            }
          }
          continue;
        }
        const bySector = new Map();
        for (const t of scoutTasks) {
          const secKey = t.sector || '';
          if (!bySector.has(secKey)) bySector.set(secKey, []);
          bySector.get(secKey).push(t);
        }
        for (const secTasks of bySector.values()) {
          const donePts = secTasks
            .filter((t) => t.status === 'done')
            .sort((a, b) => String(a.end || '').localeCompare(String(b.end || '')))
            .map((t) => t.position);
          const runningTask = secTasks.find((t) => t.status === 'running') || null;
          const queuedPts = secTasks.filter((t) => t.status === 'queued').map((t) => t.position);
          if (donePts.length >= 2) {
            line(donePts, c, 2.3);
            for (let k = 1; k < donePts.length; k++) {
              drawHeadingChevrons(donePts[k - 1], donePts[k], c, 0.5, 4.2, 95);
            }
          }
          const remainPts = [];
          if (runningTask) {
            if (donePts.length) {
              drawHeadingChevrons(donePts.at(-1), runningTask.position, c, 0.95, 5.8, 0);
              remainPts.push(donePts.at(-1));
            }
            remainPts.push(runningTask.position);
          } else if (donePts.length && queuedPts.length) {
            remainPts.push(donePts.at(-1));
          }
          remainPts.push(...queuedPts);
          if (remainPts.length >= 2) {
            line(remainPts, c + '52', 1.2, null, [4, 4]);
            for (let k = 1; k < remainPts.length; k++) {
              drawHeadingChevrons(remainPts[k - 1], remainPts[k], c, 0.8, 4.8, 75);
            }
          }
          if (zoom >= 2.5) {
            if (runningTask) dot(runningTask.position, 1.8, c, null);
            for (const p of queuedPts) dot(p, 1.5, c + '99', null);
          }
        }
      }
      for (const t of tasks) {
        if (t.kind === 'respond' && t.status === 'running') {
          dot(t.position, 9, '#ff572222', '#ff8a65aa');
        }
      }
      const nowMs = Date.now();
      const extinguisherVehicles = allVehicles.filter((v) => {
        const d = state.drones.find((item) => item.name === v);
        if (d && (d.can_extinguish || d.role === 'extinguisher')) return true;
        return tasks.some((t) => t.vehicle === v && ['respond', 'home', 'resupply'].includes(t.kind));
      });
      for (const vehicle of extinguisherVehicles) {
        const c = colorFor(vehicle, allVehicles.indexOf(vehicle));
        const drone = state.drones.find((d) => d.name === vehicle);
        const curPos = drone?.position_m ? drone.position_m.slice(0, 2) : null;
        const trail = (droneTrails.get(vehicle) || []).filter((pt) => nowMs - pt.ts <= TRAIL_MAX_AGE_MS);
        let pts = trail.map((pt) => pt.pos);
        if (curPos && pts.length) {
          const last = pts.at(-1);
          if (Math.hypot(curPos[0] - last[0], curPos[1] - last[1]) <= 120) {
            pts = [...pts, curPos];
          } else {
            pts = [];
          }
        }
        if (pts.length < 2 && state.mode === 'history') {
          const activeExt = tasks.find(
            (t) => t.vehicle === vehicle && ['respond', 'home', 'resupply'].includes(t.kind) && t.status === 'running',
          );
          if (activeExt && curPos) {
            const doneExt = tasks
              .filter(
                (t) =>
                  t.vehicle === vehicle && ['respond', 'home', 'resupply'].includes(t.kind) && t.status === 'done',
              )
              .sort((a, b) => String(a.end || '').localeCompare(String(b.end || '')));
            const origin = (doneExt.at(-1)?.position || plan.home?.[vehicle] || []).slice(0, 2);
            if (origin.length === 2) {
              const dx = curPos[0] - origin[0];
              const dy = curPos[1] - origin[1];
              const dist = Math.hypot(dx, dy);
              if (dist >= 6) {
                const tailLen = Math.min(dist, 90);
                const sx = curPos[0] - (dx / dist) * tailLen;
                const sy = curPos[1] - (dy / dist) * tailLen;
                pts = Array.from({ length: 8 }, (_, idx) => {
                  const u = idx / 7;
                  return [sx + (curPos[0] - sx) * u, sy + (curPos[1] - sy) * u];
                });
              }
            }
          }
        }
        if (pts.length >= 2) drawFadingTrail(pts, c);
      }
    }
    const drawIncidentDots = () => {
      for (const inc of visibleMapIncidents(plan?.incidents)) {
        const color = inc.kind === 'smoke' ? '#bddbff' : '#ff854a';
        dot(inc.position, 6, color, '#fff', inc.kind === 'smoke');
      }
    };
    const drawMarks = () => {
      for (const mark of visibleMarks()) {
        const p = drag?.key === mark.key ? drag.point : mark.position;
        const selected = state.selected.has(mark.key);
        if (selected || state.failed.has(mark.key)) dot(p, 12, '#0003', selected ? '#81ffe2' : '#ff4840');
        dot(
          p,
          6,
          { fire: '#ff5e28', smoke: '#94b4d5', fire_smoke: '#ffba44' }[mark.kind],
          '#fff',
          mark.kind === 'smoke',
        );
      }
    };
    if (state.sceneEditing) {
      if (plan) drawIncidentDots();
      drawMarks();
    } else {
      drawMarks();
      if (plan) drawIncidentDots();
    }
    if (draft.length) {
      line(draft, '#fff', 2);
      for (const p of draft) dot(p, 4, '#1f6556');
    }
    ctx.restore();

    let droneRender = null;
    if (state.mode !== 'history') {
      ctx.font = DRONE_FONT;
      droneRender = layoutDroneMarkers(
        state.drones,
        screen,
        geo.inside,
        width,
        height,
        (t) => ctx.measureText(t).width,
      );
      droneLayouts = droneRender.items;
      for (const item of droneRender.items) {
        placedLabels.push(item.labelRect);
        placedLabels.push([item.marker[0] - 8, item.marker[1] - 8, 16, 16]);
      }
    } else {
      droneLayouts = [];
    }

    if (plan) {
      const colorFor = uavColorFor;
      const tasks = plan.tasks || [];
      const riskStyles = {
        High: { stroke: '#ff6e40', badge: '#ffab91' },
        Low: { stroke: '#ffd54f', badge: '#ffe082' },
        Monitor: { stroke: '#b0bec5', badge: '#cfd8dc' },
      };
      if (state.mode === 'history') {
        const vehicles = [...new Set(tasks.map((t) => t.vehicle))];
        for (const [i, vehicle] of vehicles.entries()) {
          const c = colorFor(vehicle, i);
          let doneTasks = tasks.filter(
            (t) => t.vehicle === vehicle && t.status === 'done' && (!postRecon || t.kind !== 'overview'),
          );
          if (!doneTasks.length) {
            doneTasks = tasks.filter((t) => t.vehicle === vehicle && t.status === 'done');
          }
          const pts = doneTasks
            .sort((a, b) => String(a.end || '').localeCompare(String(b.end || '')))
            .map((t) => t.position);
          if (pts.length) label(pts.at(-1), vehicle, c);
        }
      }
      for (const inc of visibleMapIncidents(plan.incidents)) {
        const color = inc.kind === 'smoke' ? '#bddbff' : '#ff854a';
        const rect = label(inc.position, inc.id, color);
        incidentHits.push({ incident: inc, rect });
      }
      const zoneIds = new Set((plan.zones || []).map((z) => z.id));
      for (const z of plan.zones || []) {
        if (!Array.isArray(z.center)) continue;
        const st = riskStyles[z.risk_level] || riskStyles.Monitor;
        const fireTag = z.fire_ids?.length ? ` · ${z.fire_ids.length}火` : '';
        const revTag = z.review_vehicles?.length ? ` · ${z.review_vehicles.join('/')}` : '';
        const tag = `${z.id} ${z.risk_level}${fireTag}${revTag}`;
        const [u, v] = screen(zoneLabelAnchor(z, clipArea));
        ctx.save();
        ctx.font = '600 10.5px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
        const bw = ctx.measureText(tag).width + 10;
        const [bx, by] = placeLabelBox(u - bw / 2, v - 9, bw, 18);
        ctx.fillStyle = '#0d1d27e6';
        ctx.strokeStyle = st.stroke;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, by, bw, 18, 4);
        else ctx.rect(bx, by, bw, 18);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = st.badge;
        ctx.fillText(tag, bx + 5, by + 12.5);
        ctx.restore();
      }
      for (const [i, sec] of (plan.sectors || []).entries()) {
        if (!Array.isArray(sec.center) || zoneIds.has(sec.id)) continue;
        const c = colorFor(sec.vehicle, i);
        const tag = sec.vehicle ? `${sec.id} · ${sec.vehicle}` : sec.id;
        const [u, v] = screen(sec.center);
        ctx.save();
        ctx.font = '600 10.5px "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
        const bw = ctx.measureText(tag).width + 10;
        const [bx, by] = placeLabelBox(u - bw / 2, v - 9, bw, 18);
        ctx.fillStyle = '#0d1d27d9';
        ctx.strokeStyle = c + 'b8';
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, by, bw, 18, 4);
        else ctx.rect(bx, by, bw, 18);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = c;
        ctx.fillText(tag, bx + 5, by + 12.5);
        ctx.restore();
      }
    }

    if (droneRender) {
      const { items, clusters } = droneRender;

      for (const item of items) {
        if (!item.clustered) continue;
        const color = item.drone.color || '#80e8c7';
        ctx.save();
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(...item.anchor);
        ctx.lineTo(...item.marker);
        ctx.strokeStyle = '#0e1d26b8';
        ctx.lineWidth = 2.6;
        ctx.stroke();
        ctx.globalAlpha = 0.8;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.restore();
      }

      for (const cluster of clusters) {
        if (cluster.spread < 5) {
          dotPx(cluster.centroid, 3, '#0e1d26', '#b4f3e0cc');
        } else {
          for (const anchor of cluster.anchors) {
            dotPx(anchor, 2.5, '#0e1d26', '#b4f3e0cc');
          }
        }
      }

      for (const item of items) {
        const color = item.drone.color || '#80e8c7';
        const isCam = item.drone.name === cameraDrone;
        if (isCam) ringPx(item.marker, 10, '#b4f3e0', 2);
        dotPx(item.marker, 5.5, color, '#edf7f4');
        droneBadge(item.labelRect, item.drone.name, color, isCam);
      }
    } else {
      droneLayouts = [];
    }
    const meters = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].filter((n) => n * scale < 115).at(-1) || 1;
    $('scale').style.width = meters * scale + 'px';
    $('scale').textContent = meters + ' m';
  }
  function clear() {
    drag = null;
    ghost = null;
    draft = [];
    redraw();
  }
  function changeZoom(factor, p = [width / 2, height / 2]) {
    if (!scale) return;
    const before = world(p),
      z = Math.min(35, Math.max(1, zoom * factor));
    center = z === 1 ? mid : clip(center.map((n, i) => before[i] + ((n - before[i]) * zoom) / z));
    zoom = z;
    redraw();
  }
  function focus(p, minZoom = 3) {
    center = clip(p);
    zoom = Math.max(zoom, minZoom);
    redraw();
  }
  function finish() {
    if (actions.setArea({ type: 'polygon', points: draft })) clear();
  }
  const at = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const hitMark = (p) => visibleMarks().findLast((m) => geo.dist(p, m.position) * scale < 12) || null;
  const hitIncident = (p, pixel) => {
    const plan = currentPlan();
    if (!plan || state.mode === 'history') return null;
    if (pixel) {
      const [u, v] = pixel;
      for (let i = incidentHits.length - 1; i >= 0; i--) {
        const {
          incident,
          rect: [rx, ry, rw, rh],
        } = incidentHits[i];
        if (u >= rx && u <= rx + rw && v >= ry && v <= ry + rh) return incident;
      }
    }
    return visibleMapIncidents(plan.incidents).findLast((inc) => geo.dist(p, inc.position) * scale < 12) || null;
  };
  const hitTarget = (p, pixel) => {
    const mark = hitMark(p);
    if (mark) return { type: 'mark', mark };
    const inc = hitIncident(p, pixel);
    if (inc) return { type: 'incident', incident: inc };
    return null;
  };
  const hitDrone = ([u, v]) => {
    if (state.mode === 'history') return null;
    for (let i = droneLayouts.length - 1; i >= 0; i--) {
      const item = droneLayouts[i];
      const [mx, my] = item.marker;
      const [lx, ly, lw, lh] = item.labelRect;
      if (Math.hypot(u - mx, v - my) <= 12 || (u >= lx && u <= lx + lw && v >= ly && v <= ly + lh)) {
        return item.drone;
      }
    }
    return null;
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    changeZoom(e.deltaY < 0 ? 1.23 : 1 / 1.23, at(e));
  };
  canvas.oncontextmenu = (e) => {
    e.preventDefault();
    if (draft.length) {
      draft.pop();
      redraw();
      return;
    }
    if (state.sceneEditing && !state.sceneLocked && !state.missionActive) {
      const m = hitMark(world(at(e)));
      if (m) actions.edit(m);
    }
  };
  canvas.onpointerdown = (e) => {
    if (!e.isPrimary || e.button === 2 || !scale) return;
    const pixel = at(e),
      p = world(pixel),
      mark = state.sceneEditing && !state.sceneLocked && !state.missionActive ? hitMark(p) : null;
    let mode = e.button === 1 || e.shiftKey || state.mode === 'history' ? 'pan' : state.tool;
    if (mode !== 'pan' && !geo.inside(p)) return actions.message('请点击森林地形内部', true);
    if (mode === 'polygon') {
      if (draft.length >= 3 && geo.dist(p, draft[0]) * scale < 11) return finish();
      if (!draft.length || geo.dist(p, draft.at(-1)) * scale > 2) draft.push(p);
      redraw();
      return;
    }
    if (mark && ['pan', 'fire', 'smoke'].includes(mode) && !e.shiftKey && e.button === 0)
      mode = 'move';
    drag = { mode, pixel, center, start: p, point: p, key: mode === 'move' ? mark.key : null };
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = (e) => {
    const pixel = at(e),
      p = world(pixel);
    $('coords').textContent = geo.inside(p)
      ? 'X ' + p[0].toFixed(1) + ' · Y ' + p[1].toFixed(1) + ' m'
      : 'X — · Y — m';
    if (!drag && state.tool === 'pan' && state.mode !== 'history') {
      canvas.style.cursor = hitDrone(pixel) || hitTarget(p, pixel) ? 'pointer' : 'grab';
    }
    if (!drag || !e.isPrimary) return;
    const d = drag;
    d.point = clip(p);
    if (
      d.mode === 'pan' ||
      (['fire', 'smoke'].includes(d.mode) &&
        (d.panned || Math.hypot(pixel[0] - d.pixel[0], pixel[1] - d.pixel[1]) >= 4))
    ) {
      if (d.mode !== 'pan') d.panned = true;
      center = clip([
        d.center[0] + (pixel[1] - d.pixel[1]) / scale,
        d.center[1] - (pixel[0] - d.pixel[0]) / scale,
      ]);
    }
    if (d.mode === 'rect') ghost = { type: 'polygon', points: geo.rect(d.start, d.point) };
    if (d.mode === 'circle')
      ghost = {
        type: 'circle',
        center: d.start,
        radius: Math.max(10, Math.round(geo.dist(d.point, d.start))),
      };
    redraw();
  };
  canvas.onpointerleave = () => {
    $('coords').textContent = 'X — · Y — m';
  };
  canvas.onpointerup = (e) => {
    if (!drag || !e.isPrimary) return;
    const d = drag,
      a = ghost,
      pixel = at(e);
    drag = ghost = null;
    redraw();
    if (d.mode === 'pan' && Math.hypot(pixel[0] - d.pixel[0], pixel[1] - d.pixel[1]) < 4) {
      const target = hitTarget(d.start, pixel);
      const drone = hitDrone(pixel);
      if (state.sceneEditing) {
        if (target) {
          actions.inspect(target);
          return;
        }
        if (drone) {
          window.dispatchEvent(new CustomEvent('map:drone', { detail: drone.name }));
          return;
        }
      } else {
        if (drone) {
          window.dispatchEvent(new CustomEvent('map:drone', { detail: drone.name }));
          return;
        }
        if (target) {
          actions.inspect(target);
          return;
        }
      }
    }
    if (d.mode === 'rect' && a) actions.setArea(a);
    if (d.mode === 'circle')
      actions.setArea(a || { type: 'circle', center: d.start, radius: Number($('radius').value) });
    if (d.key) {
      if (geo.dist(d.start, d.point) * scale > 2) actions.move(d.key, d.point);
      else {
        const mark = state.marks.find((m) => m.key === d.key);
        if (mark) actions.inspect({ type: 'mark', mark });
      }
    }
    if (['fire', 'smoke'].includes(d.mode) && !d.panned) actions.add(d.mode, d.start);
  };
  canvas.onpointercancel = () => {
    drag = ghost = null;
    redraw();
  };
  canvas.ondblclick = () => {
    if (draft.length >= 3) finish();
  };
  $('plus').onclick = () => changeZoom(1.4);
  $('minus').onclick = () => changeZoom(1 / 1.4);
  $('fit').onclick = () => {
    zoom = 1;
    center = mid;
    redraw();
  };
  $('finish').onclick = finish;
  image.onload = redraw;
  image.src = '/assets/forest-map.webp';
  new ResizeObserver(redraw).observe(canvas);
  window.addEventListener('mission:reset', () => {
    droneTrails.clear();
    redraw();
  });

  window.liveMap = {
    isReady: () => true,
    centerDrone: (name, minZoom = 3) => {
      const d = state.drones.find((d) => d.name === name);
      if (d) focus(d.position_m, minZoom);
    },
    setDrones: (rows) => {
      state.drones = rows;
      const now = Date.now();
      const activeNames = new Set();
      for (const d of rows || []) {
        if (!d?.name || !Array.isArray(d.position_m)) continue;
        activeNames.add(d.name);
        const pos = d.position_m.slice(0, 2);
        const isStatic = ['ready', 'landed'].includes(d.status);
        let list = droneTrails.get(d.name);
        if (!list) {
          list = [];
          droneTrails.set(d.name, list);
        }
        while (list.length && now - list[0].ts > TRAIL_MAX_AGE_MS) list.shift();
        if (isStatic) continue;
        const prev = list.at(-1);
        if (!prev || Math.hypot(pos[0] - prev.pos[0], pos[1] - prev.pos[1]) >= TRAIL_MIN_STEP_M) {
          if (prev && Math.hypot(pos[0] - prev.pos[0], pos[1] - prev.pos[1]) > 100) {
            list.length = 0;
          }
          list.push({ pos, ts: now });
          if (list.length > TRAIL_MAX_POINTS) list.shift();
        }
      }
      for (const name of droneTrails.keys()) {
        if (!activeNames.has(name)) droneTrails.delete(name);
      }
      redraw();
    },
    setCameraDrone: (name) => {
      if (cameraDrone === name) return;
      cameraDrone = name;
      redraw();
    },
  };
  return { redraw, clear, focus };
}
if (typeof module !== 'undefined')
  module.exports = { layoutDroneMarkers, visibleMapIncidents, isMarkHiddenByResolvedIncident };
