'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { PATHS, resolvePython } = require('./config.cjs');
const { pixelToWorld } = require('./camera-projection.cjs');
const { reconDir } = require('./mission-store.cjs');

const removeFileSafe = (filePath) =>
  filePath ? fs.promises.unlink(filePath).catch(() => {}) : Promise.resolve();

const resolveTargetReconDir = ({ missionId = null, outputDir = null } = {}) =>
  reconDir(outputDir || PATHS.outputDir, missionId || null);

const visualizedUrlFor = (frame, missionId = null) =>
  missionId
    ? `/api/recon/image/${missionId}/${frame}/visualized`
    : `/api/recon/image/${frame}/visualized`;

function validCamera(camera) {
  return (
    camera &&
    ['cx', 'cy', 'cz', 'yaw_deg', 'width', 'height', 'ref_ground_z'].every((k) =>
      Number.isFinite(camera[k]),
    ) &&
    camera.width > 0 &&
    camera.height > 0
  );
}

// 12-21：友机剔除。拍照时 bridge 同时记下其他无人机位置（camera.others），
// 把每架友机投到画面上，凡检出框落在友机像素范围内的一律剔除（机身红色部件和挂弹会被 YOLO + 火焰色当成火）。
const FRIENDLY_RADIUS_M = 3.0; // 机身半径 + 机腹下 0.5 m 挂弹 + 约 2 m 位姿误差余量（12-21 PIE 实拍偏差 33 px@40 m）
const FRIENDLY_MIN_PX = 10;
function friendlyPixel(other, camera) {
  const depth = other.z - camera.cz; // NED：向下为正，友机须在相机下方才拍得到
  if (!(depth > 0.5)) return null;
  const yaw = (camera.yaw_deg * Math.PI) / 180;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const horizontal = Math.tan(((camera.fov_deg || 90) * Math.PI) / 360);
  const vertical = (horizontal * camera.height) / camera.width;
  const rx = other.x - camera.cx, ry = other.y - camera.cy;
  const forward = (rx * c + ry * s) / depth, right = (-rx * s + ry * c) / depth;
  const u = (right / horizontal + 1) / 2, v = (1 - forward / vertical) / 2;
  const radiusPx = Math.max(FRIENDLY_MIN_PX, (FRIENDLY_RADIUS_M / (depth * horizontal)) * (camera.width / 2));
  return { u, v, radiusPx, depth };
}
function friendlyMaskFor(d, camera) {
  for (const other of Array.isArray(camera?.others) ? camera.others : []) {
    const p = friendlyPixel(other, camera);
    if (!p) continue;
    const W = camera.width, H = camera.height;
    const [x0, y0, x1, y1] = Array.isArray(d.bbox) && d.bbox.length === 4 ? d.bbox : [d.point[0], d.point[1], d.point[0], d.point[1]];
    const px = Math.min(Math.max(p.u, x0), x1), py = Math.min(Math.max(p.v, y0), y1);
    const dist = Math.hypot((px - p.u) * W, (py - p.v) * H);
    if (dist <= p.radiusPx) return { name: other.name, dist_px: Math.round(dist), radius_px: Math.round(p.radiusPx), depth_m: Math.round(p.depth * 10) / 10 };
  }
  return null;
}

function projectCorner(u, v, camera) {
  const direct = pixelToWorld(u, v, camera);
  if (direct) return direct;
  // Pull extreme corners gently inward along the ray toward image center if they overshoot DEM bounds.
  for (let s = 0.92; s >= 0.08; s -= 0.08) {
    const pt = pixelToWorld(0.5 + (u - 0.5) * s, 0.5 + (v - 0.5) * s, camera);
    if (pt) return pt;
  }
  return [camera.cx, camera.cy];
}

function flatPlaneCorner(u, v, camera) {
  const alt = Math.max(10, camera.ref_ground_z - camera.cz);
  const yaw = (camera.yaw_deg * Math.PI) / 180;
  const horizontal = Math.tan(((camera.fov_deg || 90) * Math.PI) / 360);
  const vertical = (horizontal * camera.height) / camera.width;
  const forward = (1 - 2 * v) * vertical * alt;
  const right = (2 * u - 1) * horizontal * alt;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return [camera.cx + forward * c - right * s, camera.cy + forward * s + right * c];
}

function tileWorldCorners(camera) {
  return [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ].map(([u, v]) => pixelToWorld(u, v, camera) || flatPlaneCorner(u, v, camera));
}

function formatZone(z, idx, projectPoint, fallbackCenter) {
  const coords = Array.isArray(z.coordinates) ? z.coordinates : [];
  const world_polygon = coords.map(projectPoint);
  const xs = world_polygon.map((p) => p[0]);
  const ys = world_polygon.map((p) => p[1]);
  const center = world_polygon.length
    ? [
        Math.round((xs.reduce((a, b) => a + b, 0) / world_polygon.length) * 10) / 10,
        Math.round((ys.reduce((a, b) => a + b, 0) / world_polygon.length) * 10) / 10,
      ]
    : fallbackCenter;
  const fire_points = (z.fire_points || []).map(projectPoint).filter(Boolean);
  return {
    id: z.id || `zone_${idx}`,
    risk_level: z.risk_level || 'Monitor',
    coordinates: coords,
    world_polygon,
    bounds: world_polygon.length
      ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
      : [fallbackCenter[0] - 50, fallbackCenter[1] - 50, fallbackCenter[0] + 50, fallbackCenter[1] + 50],
    center,
    fire_points,
    smoke_count: z.smoke_count ?? 0,
    reason: z.reason || '',
  };
}

// Serialize inference on one warm model. Flight and video streams remain independent.
class Observer {
  queue = Promise.resolve();
  generation = 0;
  _runObservation(
    frame,
    camera,
    { observationsOnly, maxZones = 5, keepRaw = false, missionId = null, outputDir = null },
  ) {
    const generation = this.generation;
    const next = this.queue.then(async () => {
      if (this.generation !== generation) throw Error('识别已取消');
      const dir = resolveTargetReconDir({ missionId, outputDir });
      fs.mkdirSync(dir, { recursive: true });
      const base = path.join(dir, frame);
      const rawPath = base + '_raw.png';
      try {
        const result = await this.infer({
          observations_only: observationsOnly,
          max_zones: maxZones,
          image_path: rawPath,
          visualized_path: base + '_visualized.jpg',
        });
        if (!Array.isArray(result.detections) || !validCamera(camera)) {
          throw Error('缺少相机标定或识别结果');
        }
        if (
          result.detections.some(
            (d) =>
              !Array.isArray(d.point) ||
              d.point.length !== 2 ||
              !d.point.every((n) => Number.isFinite(n) && n >= 0 && n <= 1),
          )
        ) {
          throw Error('识别结果坐标无效');
        }
        const masked = [];
        const kept = result.detections.filter((d) => {
          const hit = friendlyMaskFor(d, camera);
          if (hit) masked.push({ ...hit, kind: d.class_name, confidence: d.confidence, point: d.point });
          return !hit;
        });
        if (masked.length) {
          console.log(`[observer] ${frame}${missionId ? ' @' + missionId : ''} 剔除友机检出 ${JSON.stringify(masked)}`);
        }
        const projectedDetections = kept
          .map((d) => ({
            id: d.id || null,
            kind: d.class_name.toLowerCase(),
            confidence: d.confidence,
            review: !!d.review_required,
            point: d.point,
            position: pixelToWorld(...d.point, camera),
          }))
          .filter((d) => d.position && ['fire', 'smoke'].includes(d.kind));

        if (observationsOnly) {
          return projectedDetections.map(({ kind, confidence, review, position }) => ({
            kind,
            confidence,
            review,
            position,
          }));
        }

        const zones = (result.zones || []).map((z, idx) =>
          formatZone(z, idx, ([u, v]) => projectCorner(u, v, camera), [camera.cx, camera.cy]),
        );

        return {
          frame,
          visualized_url: visualizedUrlFor(frame, missionId),
          detections: projectedDetections,
          zones,
          fire_count: result.fire_count ?? projectedDetections.filter((d) => d.kind === 'fire').length,
          smoke_count: result.smoke_count ?? projectedDetections.filter((d) => d.kind === 'smoke').length,
        };
      } finally {
        if (!keepRaw) await removeFileSafe(rawPath);
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }
  observe(frame, camera, options = {}) {
    return this._runObservation(frame, camera, {
      observationsOnly: true,
      keepRaw: !!options.keepRaw,
      missionId: options.missionId || null,
      outputDir: options.outputDir || null,
    });
  }
  observeOverview(frame, camera, options = {}) {
    return this._runObservation(frame, camera, {
      observationsOnly: false,
      maxZones: options.max_zones ?? 5,
      keepRaw: !!options.keepRaw,
      missionId: options.missionId || null,
      outputDir: options.outputDir || null,
    });
  }
  observeOverviewMosaic(frameId, areaBox, tiles, detections = [], options = {}) {
    const generation = this.generation;
    const next = this.queue.then(async () => {
      if (this.generation !== generation) throw Error('识别已取消');
      if (!Array.isArray(areaBox) || areaBox.length !== 4) {
        throw Error('缺少有效的任务区边界');
      }
      const missionId = options.missionId || null;
      const dir = resolveTargetReconDir({ missionId, outputDir: options.outputDir || null });
      fs.mkdirSync(dir, { recursive: true });
      const [minX, minY, maxX, maxY] = areaBox.map(Number);
      const spanX = Math.max(10, maxX - minX);
      const spanY = Math.max(10, maxY - minY);
      const validTiles = (Array.isArray(tiles) ? tiles : [])
        .filter((t) => t?.frame && validCamera(t.camera))
        .map((t) => ({
          image_path: path.join(dir, `${t.frame}_raw.png`),
          corners_world: tileWorldCorners(t.camera),
        }));
      if (!validTiles.length) throw Error('缺少可用的高空俯瞰分片图像');

      try {
        const result = await this.infer({
          mosaic_partition: true,
          area_box: [minX, minY, maxX, maxY],
          max_zones: options.max_zones ?? 5,
          tiles: validTiles,
          detections: Array.isArray(detections) ? detections : [],
          visualized_path: path.join(dir, `${frameId}_visualized.jpg`),
        });
        const fallbackCenter = [(minX + maxX) / 2, (minY + maxY) / 2];
        const boxToWorld = ([u, v]) => [
          Math.round((maxX - v * spanX) * 10) / 10,
          Math.round((minY + u * spanY) * 10) / 10,
        ];
        const zones = (result.zones || []).map((z, idx) =>
          formatZone(z, idx, boxToWorld, fallbackCenter),
        );
        const cleanDetections = (Array.isArray(detections) ? detections : []).filter(
          (d) => Array.isArray(d?.position) && ['fire', 'smoke'].includes(d.kind),
        );
        return {
          frame: frameId,
          visualized_url: visualizedUrlFor(frameId, missionId),
          detections: cleanDetections,
          zones,
          fire_count: result.fire_count ?? cleanDetections.filter((d) => d.kind === 'fire').length,
          smoke_count: result.smoke_count ?? cleanDetections.filter((d) => d.kind === 'smoke').length,
        };
      } finally {
        if (!options.keepRaw) {
          await Promise.all(validTiles.map((t) => removeFileSafe(t.image_path)));
        }
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }
  infer(job) {
    if (!this.proc) {
      const child = spawn(
        resolvePython(),
        ['-u', '-X', 'utf8', path.join(PATHS.uavDir, 'observe.py')],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
      );
      this.proc = child;
      const fail = (err) => {
        if (this.proc !== child) return;
        this.proc = null;
        this.pending?.(err);
      };
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.on('close', () => fail(Error('识别进程退出')));
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (this.proc !== child || !this.pending) return;
        try {
          const result = JSON.parse(line);
          this.pending(result.ok ? null : Error(result.error || '识别失败'), result);
        } catch (e) {
          fail(e);
          child.kill();
        }
      });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(Error('航拍识别超时'));
        this.close();
      }, 120000);
      this.pending = (err, data) => {
        clearTimeout(timer);
        this.pending = null;
        err ? reject(err) : resolve(data);
      };
      this.proc.stdin.write(JSON.stringify(job) + '\n');
    });
  }
  close() {
    this.generation++;
    this.proc?.kill();
    this.proc = null;
    this.pending?.(Error('识别已中止'));
  }
}
module.exports = Observer;
module.exports.friendlyMaskFor = friendlyMaskFor;
