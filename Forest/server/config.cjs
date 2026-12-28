'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {parseEnv} = require('node:util');

const ROOT = path.resolve(__dirname, '..');
const MAP_DIR = path.join(ROOT, 'map');

const PATHS = {
  root: ROOT,
  mapDir: MAP_DIR,
  forestMap: path.join(MAP_DIR, 'forest.json'),
  forestDemMeta: path.join(MAP_DIR, 'forest-dem.json'),
  forestRoads: path.join(MAP_DIR, 'forest-roads.json'),
  modelsDir: path.join(ROOT, 'models'),
  defaultYoloWeights: path.join(ROOT, 'models', 'yolov8.pt'),
  webDir: path.join(ROOT, 'web'),
  uavDir: path.join(ROOT, 'uav'),
  outputDir: path.join(ROOT, 'output'),
};

function configError(message, statusCode = 503) {
  return Object.assign(new Error(message), {statusCode});
}

function readEnvFile(filePath, {ignoreMissing = true, errorMessage = '无法读取 .env 配置文件。'} = {}) {
  try {
    return parseEnv(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (ignoreMissing && error.code === 'ENOENT') return {};
    throw configError(errorMessage, 503);
  }
}

function loadEnv(root = ROOT, env = process.env) {
  const fileValues = readEnvFile(path.join(root || ROOT, '..', '.env'));
  const merged = {...fileValues, ...env};
  const get = key => String(merged[key] ?? '').trim();
  return {fileValues, merged, get};
}

function parseCondarcEnvsDirs(condarcPath) {
  let content;
  try {
    content = fs.readFileSync(condarcPath, 'utf8');
  } catch {
    return [];
  }
  const dirs = [];
  let inEnvsDirs = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!inEnvsDirs) {
      if (/^envs_dirs\s*:\s*$/i.test(trimmed)) inEnvsDirs = true;
      continue;
    }
    const itemMatch = /^\s*-\s*(.+)$/.exec(rawLine);
    if (itemMatch) {
      const value = itemMatch[1].trim().replace(/^['"]|['"]$/g, '');
      if (value) dirs.push(value);
    } else if (!/^\s+/.test(rawLine)) {
      break;
    }
  }
  return dirs;
}

function discoverCondaEnvsDirs(env = process.env) {
  const dirs = [];
  const seen = new Set();
  const addDir = dirPath => {
    if (!dirPath) return;
    const resolved = path.resolve(dirPath);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    if (fs.existsSync(resolved)) {
      seen.add(key);
      dirs.push(resolved);
    }
  };

  const condaPrefix = String(env.CONDA_PREFIX ?? '').trim();
  if (condaPrefix) {
    const parent = path.dirname(condaPrefix);
    if (path.basename(parent).toLowerCase() === 'envs') addDir(parent);
    addDir(path.join(condaPrefix, 'envs'));
  }

  const condaExe = String(env.CONDA_EXE ?? '').trim();
  if (condaExe) {
    addDir(path.resolve(path.dirname(condaExe), '..', 'envs'));
  }

  const home = String(env.USERPROFILE || os.homedir() || '').trim();
  if (home) {
    for (const dir of parseCondarcEnvsDirs(path.join(home, '.condarc'))) {
      addDir(dir);
    }
    for (const distro of ['anaconda3', 'miniconda3', 'Anaconda3', 'Miniconda3']) {
      addDir(path.join(home, distro, 'envs'));
    }
  }

  return dirs;
}

function resolvePython(root = ROOT, env = process.env, merged = null) {
  const projectRoot = root || ROOT;
  const resolvedEnv = merged || loadEnv(projectRoot, env).merged;
  const custom = String(resolvedEnv.FOREST_PYTHON ?? '').trim();
  if (custom) return custom;

  const preferredEnvs = ['pipeline', 'airsim_env', 'llmapi', 'airsim', 'llm', 'yolo'];
  const candidates = [
    path.join(projectRoot, '.venv', 'Scripts', 'python.exe'),
  ];
  for (const name of preferredEnvs) {
    candidates.push(path.join(projectRoot, `.venv-${name}`, 'Scripts', 'python.exe'));
  }

  const envsDirs = discoverCondaEnvsDirs(resolvedEnv);
  for (const envsDir of envsDirs) {
    for (const name of preferredEnvs) {
      candidates.push(path.join(envsDir, name, 'python.exe'));
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'python';
}

module.exports = {
  PATHS,
  configError,
  loadEnv,
  discoverCondaEnvsDirs,
  resolvePython,
};
