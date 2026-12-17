'use strict';
const { geo } = require('./route-planner.cjs');
const { sampleGroundZ } = require('./dem.cjs');

// Uniform 20 m samples; a very small AOI falls back to its flight checkpoints.
// This estimates the camera footprint, without modelling canopy or occlusion.
class Coverage {
  rows = new Map();
  total = 0;
  seen = 0;
  constructor(area, points) {
    this.expand(area, points);
  }
  expand(area, points) {
    let count = 0;
    const [lo, , hi] = geo.box(area);
    const add = (x, y) => {
      const row = this.rows.get(x) || new Map();
      ++count;
      if (row.has(y)) return;
      const z = sampleGroundZ(x, y);
      if (z === null) return;
      row.set(y, { z, seen: false });
      this.rows.set(x, row);
      this.total++;
    };
    for (let x = Math.ceil(lo / 20) * 20; x < hi; x += 20) {
      for (const [low, high] of geo.spans(area, x)) {
        for (let y = Math.ceil(low / 20) * 20; y < high; y += 20) add(x, y);
      }
    }
    if (!count) for (const p of points) add(...p);
  }
  capture({ cx, cy, cz, yaw_deg, width, height, fov_deg = 90 }) {
    const a = (yaw_deg * Math.PI) / 180,
      c = Math.cos(a),
      s = Math.sin(a);
    const h = Math.tan((fov_deg * Math.PI) / 360),
      v = (h * height) / width;
    const maxRadius = Math.hypot(h, v) * (266 - cz);
    for (const [x, row] of this.rows) {
      const dx = x - cx;
      if (Math.abs(dx) > maxRadius) continue;
      for (const [y, cell] of row) {
        if (cell.seen) continue;
        const dy = y - cy,
          alt = cell.z - cz;
        if (Math.abs(dx * c + dy * s) <= alt * v && Math.abs(-dx * s + dy * c) <= alt * h) {
          cell.seen = true;
          this.seen++;
        }
      }
    }
    return this.percent();
  }
  percent() {
    return this.total ? Math.floor((1000 * this.seen) / this.total) / 10 : 0;
  }
}
module.exports = Coverage;
