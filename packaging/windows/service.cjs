'use strict';
const path = require('node:path');
const fs = require('node:fs');
const {spawn, execFileSync} = require('node:child_process');
const readline = require('node:readline');
const net = require('node:net');

const root = path.dirname(__dirname);
const python = path.join(root, 'python');
const exe = path.join(python, 'python.exe');
const launcherExe = path.join(root, 'UAV_Planner.exe');

delete process.env.PYTHONPATH;
delete process.env.PYTHONHOME;
Object.assign(process.env, {
  PLANNER_ROOT: root,
  CITY_UAV_PYTHON: exe,
  FOREST_PYTHON: exe,
  PYTHONNOUSERSITE: '1',
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONUTF8: '1',
  LLM_BACKEND: 'openai',
  FOREST_RPC_PORT: '41452',
  FOREST_OFFLINE: '0',
  UAV_CONFIG_REV: '1',
  PATH: [python, path.join(python, 'Library', 'bin'), process.env.PATH].join(';')
});

const scenes = {
  City: {project: 'projectt7_UE427', port: 41451, video: 41460, count: 10},
  Forest: {project: 'PLEProceduralLandsc', port: 41452, video: 41461, count: 5}
};

let sim = null, active = '', busy = false, quitting = false, urls = null, city = null, forest = null;
let configRev = 1;
let fleetReady = false;

const send = (type, message) => console.log('@' + type + ' ' + message);

function inferVisionApi(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (u.hostname.toLowerCase() === 'api.openai.com') return 'responses';
  } catch {}
  return 'qwen_chat';
}

function maskKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 4) + '****' + s.slice(-4);
}

function currentConfigView() {
  const key = String(process.env.OPENAI_API_KEY || '').trim();
  return {
    hasApiKey: Boolean(key),
    apiKeyMasked: maskKey(key),
    baseUrl: String(process.env.OPENAI_BASE_URL || 'https://maas.qianwenaiapi.com/compatible-mode/v1').trim(),
    model: String(process.env.OPENAI_MODEL || 'qwen3.8-flash').trim(),
    visionModel: process.env.OPENAI_VISION_MODEL !== undefined ? String(process.env.OPENAI_VISION_MODEL).trim() : 'qwen3-vl-plus'
  };
}

function persistConfig(values) {
  const payload = [values.apiKey, values.baseUrl, values.model, values.visionModel].join('\n');
  if (fs.existsSync(launcherExe)) {
    execFileSync(launcherExe, ['--write-config'], {
      input: payload,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000
    });
  }
}

function free(port) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', () => reject(Error('端口 ' + port + ' 已被占用')));
    s.listen(port, '127.0.0.1', () => s.close(resolve));
  });
}

async function stopSim() {
  const old = sim;
  sim = null;
  active = '';
  fleetReady = false;
  if (old && old.exitCode === null && !old.signalCode) {
    await new Promise(resolve => {
      old.once('exit', resolve);
      old.kill();
      setTimeout(resolve, 4500).unref();
    });
  }
}

async function launch(name) {
  if (!Object.hasOwn(scenes, name) || quitting) throw Error('场景不可用');
  if (busy) throw Error('仿真正在启动中，请稍候');
  if (name === active && sim && sim.exitCode === null) {
    busy = true;
    try {
      fleetReady = false;
      await waitForFleet(name, fleetNames(name), sim);
      fleetReady = true;
      return {alreadyRunning: true, simActive: active};
    } finally { busy = false; }
  }
  busy = true;
  try { return await startScene(name, false); }
  finally { busy = false; }
}

async function startScene(name, reset, onStarted) {
  const {project, port, video} = scenes[name];
  const dir = path.join(root, 'sim', name);
  const file = path.join(dir, project, 'Binaries', 'Win64', project + '.exe');
  const settings = path.join(dir, 'settings.json');
  fs.accessSync(file);
  fs.accessSync(settings);
  const names = fleetNames(name);
  if (!reset) {
    // Each scene uses distinct ports. Check before touching the current process.
    await free(port);
    await free(video);
  } else {
    await stopSim();
    const deadline = Date.now() + 8000;
    for (;;) {
      try { await free(port); await free(video); break; }
      catch (err) {
        if (Date.now() >= deadline) throw err;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    cleanRuntimeSaved(name);
  }
  if (quitting) return {alreadyRunning: false, simActive: ''};
  const env = {...process.env};
  delete env.OPENAI_API_KEY;
  const frameLimit = name === 'City' ? ['-ExecCmds="t.MaxFPS 45"'] : [];
  const proc = spawn(file, [...frameLimit, '-settings="' + settings + '"', '-windowed', '-ResX=1440', '-ResY=810'], {
    cwd: path.dirname(file),
    stdio: 'ignore',
    env,
    windowsVerbatimArguments: true,
    argv0: '"' + file + '"'
  });
  await new Promise((resolve, reject) => {
    proc.once('spawn', resolve);
    proc.once('error', reject);
  });
  // Spawn errors leave the previous scene running. Avoid simultaneous rendering.
  if (!reset && sim) await stopSim();
  if (quitting || proc.exitCode !== null) {
    if (proc.exitCode === null) proc.kill();
    throw Error('仿真进程在启动期间退出');
  }
  sim = proc;
  active = name;
  send('SCENE', name);
  proc.once('exit', code => {
    if (sim !== proc) return;
    sim = null;
    active = '';
    fleetReady = false;
    send('CLOSED', String(code));
  });
  await waitPortOpen(port, 90000);
  await onStarted?.();
  await waitForFleet(name, names, proc);
  fleetReady = true;
  return {alreadyRunning: false, simActive: name};
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req, limit = 16384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function isLocalOrigin(req) {
  const port = req.socket.localPort;
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function waitPortOpen(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (quitting) return reject(Error('服务正在退出'));
      if (!sim || sim.exitCode !== null) return reject(Error('仿真进程已提前退出'));
      const sock = net.createConnection({host: '127.0.0.1', port});
      sock.setTimeout(1000);
      sock.once('connect', () => { sock.destroy(); resolve(); });
      const retry = () => {
        sock.destroy();
        if (Date.now() >= deadline) return reject(Error('等待仿真端口 ' + port + ' 就绪超时'));
        setTimeout(probe, 400);
      };
      sock.once('error', retry);
      sock.once('timeout', retry);
    };
    probe();
  });
}

function cleanRuntimeSaved(name) {
  const proj = scenes[name].project;
  const saved = path.join(root, 'sim', name, proj, 'Saved');
  const folders = name === 'City'
    ? ['Planner', 'MedicalDelivery', 'ArmedResponse']
    : ['Planner', 'ForestFireFX'];
  for (const sub of folders) {
    try { fs.rmSync(path.join(saved, sub), {recursive: true, force: true}); } catch {}
  }
}

function fleetNames(name) {
  const settings = path.join(root, 'sim', name, 'settings.json');
  const {port} = scenes[name];
  const config = JSON.parse(fs.readFileSync(settings, 'utf8').replace(/^\uFEFF/, ''));
  const names = Object.keys(config.Vehicles || {});
  if (names.length !== scenes[name].count || config.ApiServerPort !== port)
    throw Error('场景机队或端口配置不正确');
  return names;
}

async function waitForFleet(name, names, proc) {
  const endpoint = new URL('/api/airsim/state?capture=false', urls[name]);
  const deadline = Date.now() + 45000;
  // Ignore frames and cached state from the previous process.
  const freshAfter = Date.now() + 2600;
  while (Date.now() < deadline) {
    if (quitting || sim !== proc || proc.exitCode !== null) throw Error('仿真进程已退出');
    let state;
    try {
      const response = await fetch(endpoint, {signal: AbortSignal.timeout(2000)});
      if (response.ok) state = await response.json();
    } catch { /* bridge may still be starting */ }
    if (Date.now() >= freshAfter && sim === proc && state?.connected &&
        Array.isArray(state.drones) && names.every(id => state.drones.some(d =>
          d.name === id && Array.isArray(d.position_m) && d.position_m.length >= 3 &&
          d.position_m.slice(0, 3).every(Number.isFinite)))) return;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  throw Error('机队连接超时，未确认全部 ' + names.length + ' 架无人机的位置，请检查仿真后重试');
}

// Reserve before the mission controller cancels any work. Keep the lock
// through bridge reconnection and release it even on a controller error.
global.desktopReserveReset = name => {
  if (busy || quitting) throw Error('仿真正在切换或复位，请稍后重试');
  if (!sim || active !== name) throw Error('请先启动当前页面对应的仿真场景');
  const original = sim;
  busy = true;
  let released = false;
  return {
    async restart(onStarted) {
      if (released || sim !== original || quitting) throw Error('场景状态已改变，请重试');
      await startScene(name, true, onStarted);
    },
    release() { if (!released) busy = false; released = true; }
  };
};

global.desktopApi = async (req, res, url) => {
  const port = req.socket.localPort;
  const pageScene = port === 8765 ? 'City' : 'Forest';
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/desktop/status') {
    sendJson(res, 200, {
      scene: pageScene,
      simActive: active,
      simBusy: busy,
      fleetReady,
      config: currentConfigView()
    });
    return;
  }

  if (req.method !== 'POST' || !isLocalOrigin(req) || req.headers['x-uav-desktop'] !== '1') {
    res.writeHead(403).end('Forbidden');
    return;
  }

  if (pathname === '/desktop/sim/launch') {
    try {
      const result = await launch(pageScene);
      sendJson(res, 200, {ok: true, ...result});
    } catch (e) {
      sendJson(res, 409, {ok: false, error: e.message});
    }
    return;
  }

  if (pathname === '/desktop/config') {
    try {
      const body = await readJsonBody(req);
      const rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      const visionModel = typeof body.visionModel === 'string' ? body.visionModel.trim() : '';
      let parsed;
      try { parsed = new URL(baseUrl); } catch { parsed = null; }
      if (!parsed || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)))) {
        sendJson(res, 400, {ok: false, error: '请填写有效的 HTTPS 接口地址（或本机地址）。'});
        return;
      }
      if (!model) {
        sendJson(res, 400, {ok: false, error: '规划模型不能为空。'});
        return;
      }
      if (parsed.username || parsed.password || [rawKey, baseUrl, model, visionModel].some(v => /[\r\n]/.test(v))) {
        return sendJson(res, 400, {ok: false, error: '配置不能包含换行或内嵌登录凭据'});
      }
      const clear = body.clearKey === true;
      const prior = String(process.env.OPENAI_API_KEY || '').trim();
      let sameOrigin = false;
      try { sameOrigin = parsed.origin === new URL(currentConfigView().baseUrl).origin; } catch {}
      if (!sameOrigin && prior && !rawKey && !clear) {
        return sendJson(res, 400, {ok: false, error: '更换服务时请填写新 API Key，或选择清除已保存的密钥'});
      }
      const finalKey = clear ? '' : rawKey || (sameOrigin ? prior : '');
      const visionApi = inferVisionApi(baseUrl);
      persistConfig({apiKey: finalKey, baseUrl, model, visionModel});
      process.env.OPENAI_API_KEY = finalKey;
      process.env.OPENAI_BASE_URL = baseUrl;
      process.env.OPENAI_MODEL = model;
      process.env.OPENAI_VISION_MODEL = visionModel;
      process.env.OPENAI_VISION_API = visionApi;
      process.env.UAV_CONFIG_REV = String(++configRev);
      sendJson(res, 200, {ok: true, config: currentConfigView()});
    } catch (e) {
      sendJson(res, 500, {ok: false, error: '保存配置失败：' + e.message});
    }
    return;
  }

  if (pathname === '/desktop/switch') {
    const target = port === 8765 ? 'Forest' : 'City';
    try {
      await launch(target);
      res.writeHead(200, {'Content-Type': 'text/plain'}).end(urls[target]);
    } catch (e) {
      res.writeHead(409).end(e.message);
    }
    return;
  }

  res.writeHead(404).end('Not found');
};

async function quit() {
  if (quitting) return;
  quitting = true;
  await stopSim();
  try { forest?.shutdown(); } catch {}
  process.exit(0);
}

async function startServers() {
  if (urls) return urls;
  city = require('./City/server/index.cjs');
  forest = require('./Forest/server/index.cjs');
  urls = {City: await city.start(), Forest: await forest.start()};
  return urls;
}

const input = readline.createInterface({input: process.stdin});
input.on('close', quit);
input.on('line', async line => {
  const cmd = line.trim();
  if (!cmd) return;
  if (cmd === 'quit') return quit();
  try {
    await startServers();
    if (cmd === 'serve') {
      send('WEB_READY', urls.City);
      return;
    }
    if (Object.hasOwn(scenes, cmd)) {
      await launch(cmd);
      send('OPEN', urls[cmd]);
    }
  } catch (e) {
    send('ERROR', e.message);
    if (!urls) await quit();
  }
});

process.on('SIGTERM', quit);

// Auto-start both web servers immediately when launched directly without waiting for stdin commands
if (process.argv.includes('--serve')) {
  startServers()
    .then(u => send('WEB_READY', u.City))
    .catch(async e => {
      send('ERROR', e.code === 'EADDRINUSE' ? '端口 ' + e.port + ' 已被占用，请先关闭占用程序。' : e.message);
      await quit();
    });
}
