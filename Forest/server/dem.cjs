'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {PATHS} = require('./config.cjs');
const map = require(PATHS.forestMap);

const demMetaPath = PATHS.forestDemMeta;
const demMeta = JSON.parse(fs.readFileSync(demMetaPath, 'utf8'));
const demBuffer = fs.readFileSync(path.resolve(path.dirname(demMetaPath), demMeta.file));
const demValues = new Float32Array(demBuffer.buffer, demBuffer.byteOffset, demBuffer.byteLength / 4);

function inBox([x, y], [x0, y0, x1, y1]) {
  return x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

function sampleGroundZ(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!inBox([x, y], map.terrain_bounds)) return null;
  const [x0, y0] = demMeta.bounds;
  const {step_m: step, nx, ny} = demMeta;
  const fx = (x - x0) / step;
  const fy = (y - y0) / step;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  if (ix < 0 || iy < 0 || ix >= nx - 1 || iy >= ny - 1) return null;
  const tx = fx - ix;
  const ty = fy - iy;
  const z00 = demValues[ix * ny + iy];
  const z10 = demValues[(ix + 1) * ny + iy];
  const z01 = demValues[ix * ny + (iy + 1)];
  const z11 = demValues[(ix + 1) * ny + (iy + 1)];
  const finite = [z00, z10, z01, z11].filter(Number.isFinite);
  if (!finite.length) return null;
  if (finite.length < 4) return finite.reduce((sum, v) => sum + v, 0) / finite.length;
  return z00 * (1 - tx) * (1 - ty) + z10 * tx * (1 - ty) + z01 * (1 - tx) * ty + z11 * tx * ty;
}

module.exports = {inBox, sampleGroundZ, demMeta};
