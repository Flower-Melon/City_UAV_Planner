'use strict';
const { sampleGroundZ } = require('./dem.cjs');

// Nadir pinhole camera. Normalized image coordinates are measured from the upper left.
function axes(camera) {
  const yaw = (camera.yaw_deg * Math.PI) / 180;
  const horizontal = Math.tan(((camera.fov_deg || 90) * Math.PI) / 360);
  return {
    c: Math.cos(yaw),
    s: Math.sin(yaw),
    horizontal,
    vertical: (horizontal * camera.height) / camera.width,
  };
}
function pixelToWorld(u, v, camera) {
  const { c, s, horizontal, vertical } = axes(camera);
  const forward = (1 - 2 * v) * vertical,
    right = (2 * u - 1) * horizontal;
  const dx = forward * c - right * s,
    dy = forward * s + right * c;
  const point = (t) => [camera.cx + t * dx, camera.cy + t * dy];
  // Find the first terrain intersection. Never move an out-of-map observation onto the boundary.
  for (let t = 0; t < 3500; t += 8) {
    const ground = sampleGroundZ(...point(t));
    if (ground === null) return null;
    if (camera.cz + t < ground) continue;
    let lo = Math.max(0, t - 8),
      hi = t;
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) / 2;
      if (camera.cz + mid < sampleGroundZ(...point(mid))) lo = mid;
      else hi = mid;
    }
    return point(hi);
  }
  return null;
}
function worldToPixel(x, y, camera) {
  const z = sampleGroundZ(x, y);
  if (z === null || z <= camera.cz) return [-1, -1];
  const { c, s, horizontal, vertical } = axes(camera);
  const dx = x - camera.cx,
    dy = y - camera.cy,
    alt = z - camera.cz;
  return [0.5 + (-dx * s + dy * c) / (2 * alt * horizontal), 0.5 - (dx * c + dy * s) / (2 * alt * vertical)];
}
module.exports = { pixelToWorld, worldToPixel };
