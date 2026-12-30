'use strict';

const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { PATHS, loadEnv } = require('./config.cjs');
const AirSim = require('./airsim.cjs');
const Missions = require('./missions.cjs');
const { ORDERED_IDS, FLEET_PROFILES } = require('./fleet-profiles.cjs');
const SceneCamera = require('./scene-camera.cjs');
const Fires = require('./fires.cjs');
const { resolveReconImage } = require('./mission-store.cjs');
const { configure } = require('../llm/client.cjs');
const llm = require('../llm/planner.cjs');
const root = PATHS.root;
const { get: envGet } = loadEnv(root);
const sim = new AirSim(root, ({event}) => {
  if(event==='connected') void fires.state(sim).catch(e => console.error('初始化仿真场景失败',e.message));
});
const sceneCamera = new SceneCamera();
const fires = new Fires();
const missions = new Missions(root, sim, fires, undefined, llm.ask, llm.summarizeBriefing);
let llmPending = false;

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
};
function resolveStaticFile(pathname) {
  if (pathname === '/index.html') return path.join(PATHS.webDir, 'index.html');
  if (/^\/(?:js\/[a-z-]+\.js|css\/[a-z-]+\.css|assets\/forest-map\.webp)$/.test(pathname)) {
    return path.join(PATHS.webDir, pathname.slice(1));
  }
  // 城市、森林共用的样式和脚本（12-19）：/shared/css|js/xxx → 仓库根 Shared/
  if (/^\/shared\/(?:js\/[a-z-]+\.js|css\/[a-z-]+\.css)$/.test(pathname)) {
    return path.join(PATHS.webDir, '..', '..', 'Shared', pathname.slice('/shared/'.length));
  }
  if (pathname === '/data/map/forest-roads.json') {
    return path.join(PATHS.mapDir, path.basename(pathname));
  }
  return null;
}
function json(res, status, value) {
  res
    .writeHead(status, { 'Content-Type': types['.json'], 'Cache-Control': 'no-store' })
    .end(JSON.stringify(value));
}
async function readJson(req, limit = 4096) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw Error('需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Error('请求过大');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('需要 JSON 对象');
  return value;
}
async function handle(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'",
  );
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  if (pathname === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }
  if (pathname === '/data/map/forest.json') {
    const { frame, scene, bounds, terrain_bounds } = require(PATHS.forestMap);
    json(res, 200, { frame, scene, bounds, terrain_bounds });
    return;
  }
  if (pathname.startsWith('/api/')) {
    if (req.method === 'GET') {
      if (pathname === '/api/airsim/state') {
        json(res, 200, sim.state);
        return;
      }
      // 机型与满载弹量（只读）：网页左栏「可用机队」和右栏灭火弹余量用。
      if (pathname === '/api/fleet/profiles') {
        json(res, 200, { order: ORDERED_IDS, profiles: FLEET_PROFILES });
        return;
      }
      if (pathname === '/api/airsim/stream') {
        sim.stream(url, res);
        return;
      }
      if (missions.resetting && pathname === '/api/fires') {
        json(res, 409, { error: '正在复位机队，请稍候' });
        return;
      }
      if (missions.resetting && ['/api/airsim/scene-image', '/api/airsim/scene-stream'].includes(pathname)) {
        json(res, 409, { error: '正在复位机队，请稍候' });
        return;
      }
      if (pathname === '/api/airsim/scene-stream') {
        await sceneCamera.stream(url.searchParams.get('point'), sim, fires, res);
        return;
      }
      if (pathname === '/api/airsim/scene-image') {
        const frame = await sceneCamera.snapshot(url.searchParams.get('point'), sim, fires);
        if (frame.status !== 200) {
          json(res, frame.status, { error: frame.error });
          return;
        }
        res
          .writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': frame.image.length,
            'X-Frame-Time': String(frame.time),
            'Cache-Control': 'private, no-store, no-transform',
          })
          .end(frame.image);
        return;
      }
      if (pathname === '/api/fires') {
        json(res, 200, await fires.state(sim));
        return;
      }
      const scopedReconMatch =
        /^\/api\/recon\/image\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\/(raw|visualized)$/.exec(pathname);
      const legacyReconMatch =
        !scopedReconMatch &&
        /^\/api\/recon\/image\/([a-zA-Z0-9_-]+)\/(raw|visualized)$/.exec(pathname);
      const reconMatch = scopedReconMatch || legacyReconMatch;
      if (reconMatch) {
        const missionId = scopedReconMatch ? reconMatch[1] : null;
        const frame = scopedReconMatch ? reconMatch[2] : reconMatch[1];
        const kind = scopedReconMatch ? reconMatch[3] : reconMatch[2];
        const imgPath = resolveReconImage(path.join(root, 'output'), missionId, frame, kind);
        const stat = imgPath ? fs.statSync(imgPath, { throwIfNoEntry: false }) : null;
        if (!stat?.isFile()) {
          json(res, 404, { error: '未找到航拍图像' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': kind === 'raw' ? 'image/png' : 'image/jpeg',
          'Content-Length': stat.size,
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(imgPath)
          .on('error', () => res.destroy())
          .pipe(res);
        return;
      }
      if (pathname === '/api/mission/state') {
        const m = missions.current;
        const unchanged = m && url.searchParams.get('since') === m.id + '.' + m.version;
        json(res, 200, { current: unchanged ? undefined : (m ?? null), history: missions.history });
        return;
      }
      if (pathname === '/api/mission/history') {
        json(res, 200, missions.read(url.searchParams.get('id')));
        return;
      }
      if (pathname === '/api/llm/status') {
        try {
          const { model } = configure(root);
          json(res, 200, { configured: true, model });
        } catch (error) {
          json(res, 200, { configured: false, message: error.message });
        }
        return;
      }
    }
    if (
      req.method === 'POST' &&
      (pathname.startsWith('/api/mission/') ||
        pathname === '/api/llm/plan' ||
        pathname.startsWith('/api/fires/'))
    ) {
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
        json(res, 403, { error: '不允许跨站操作' });
        return;
      }
      const body = await readJson(req, 128 * 1024);
      if (pathname === '/api/fires/apply') {
        if (missions.resetting) {
          json(res, 409, { error: '正在复位机队，请稍候' });
          return;
        }
        if (missions.active() || missions.editing) {
          json(res, 409, { error: '当前无法编辑场景' });
          return;
        }
        missions.editing = true;
        try {
          json(res, 200, await fires.apply(body, sim));
        } finally {
          missions.editing = false;
        }
        return;
      }
      if (pathname === '/api/mission/plan' || pathname === '/api/llm/plan') {
        if (missions.resetting) {
          json(res, 409, { error: '正在复位机队，请稍候' });
          return;
        }
        if (missions.active() || llmPending) throw Error('已有任务或模型请求在处理');
        llmPending = true;
        try {
          json(res, 200, await missions.preview(body, pathname === '/api/llm/plan'));
        } finally {
          llmPending = false;
        }
        return;
      }
      if (pathname === '/api/mission/start') {
        if (missions.resetting) {
          json(res, 409, { error: '正在复位机队，请稍候' });
          return;
        }
        sceneCamera.stopStream();
        json(res, 202, await missions.startAuto(body));
        return;
      }
      if (pathname === '/api/mission/run') {
        if (missions.resetting) {
          json(res, 409, { error: '正在复位机队，请稍候' });
          return;
        }
        sceneCamera.stopStream();
        json(res, 202, await missions.run(body.id));
        return;
      }
      if (pathname === '/api/mission/command') {
        json(res, 200, await missions.command(body));
        return;
      }
      if (pathname === '/api/mission/stop') {
        json(res, 202, missions.stop(body.id));
        return;
      }
      if (pathname === '/api/mission/reset') {
        if (missions.editing) {
          json(res, 409, { error: '正在同步场景，请稍候再复位' });
          return;
        }
        let reservation;
        try { reservation = global.desktopReserveReset?.('Forest'); }
        catch (err) { json(res, 409, {error: err.message}); return; }
        try {
          sceneCamera.stopStream();
          json(res, 200, await missions.reset(reservation));
        } finally { reservation?.release(); }
        return;
      }
    }
    json(res, 404, { error: '接口不存在' });
    return;
  }
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  if (pathname === '/') {
    res.writeHead(302, { Location: '/index.html' }).end();
    return;
  }
  const file = resolveStaticFile(pathname);
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': types[path.extname(file)],
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') res.end();
  else
    fs.createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
}

const server = http.createServer((req, res) =>
  handle(req, res).catch((error) => {
    if (!res.headersSent && !res.destroyed) json(res, error.statusCode || 400, { error: error.message });
    else res.destroy();
  }),
);
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  sceneCamera.close();
  missions.close();
  sim.close();
  server.close();
}
function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}
async function start(port = 8775) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('FOREST_PORT: invalid port');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  if (shuttingDown) return;
  const address = `http://127.0.0.1:${server.address().port}`;
  const url = `${address}/index.html`;
  if (envGet('FOREST_OFFLINE') !== '1') void sim.update();
  return url;
}
if (require.main === module) {
  const port = Number(envGet('FOREST_PORT') || 8775);
  start(port).then(url => {
    if (!url) return;
    console.log(`森林无人机巡查平台：${url}`);
    if (envGet('FOREST_NO_OPEN') !== '1') openBrowser(url);
  }).catch(error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。` : error.message);
    process.exitCode = 1;
    shutdown();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
}
module.exports = { start, shutdown, openBrowser };
