'use strict';

const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const path = require('node:path');
const {loadEnv, resolvePython} = require('./config.cjs');
const ForestVideo = require('./forest-video.cjs');

module.exports = class AirSim {
  constructor(root, onEvent) {
    this.root = root; this.onEvent = onEvent;
    this.pending = new Map(); this.clients = new Set(); this.sequence = 0; this.session = 0;
    this.state = {connected: false, drones: []};
    this.video = new ForestVideo((name, jpeg, time) => {
      if (!this.closing) this.broadcast(name, jpeg, time);
    });
  }
  open() {
    if (this.child) return this.child;
    const {merged, get} = loadEnv(this.root, process.env);
    const python = resolvePython(this.root, process.env, merged);
    const rpcPort = get('FOREST_RPC_PORT') || '41452';
    const child = spawn(python, ['-u', path.join(this.root, 'uav', 'bridge.py'), rpcPort], {
      cwd: this.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env, PYTHONIOENCODING: 'utf-8'},
    });
    this.child = child;
    const stopped = error => {
      if (this.child !== child) return;
      this.child = null;
      for (const request of this.pending.values()) request.reject(error);
      this.state = {connected: false, drones: [], error: error.message};
      this.onEvent({event: 'failed', error: error.message});
    };
    child.on('error', stopped);
    child.on('exit', () => stopped(Error('AirSim 桥接进程已退出')));
    child.stdin.on('error', stopped);
    child.stderr.on('data', data => process.stderr.write(data));
    createInterface({input: child.stdout}).on('line', line => {
      if (this.child !== child) return;
      try {
        const msg = JSON.parse(line);
        if (msg.event) this.onEvent(msg);
        else if (msg.error) this.pending.get(msg.id)?.reject(Error(msg.error));
        else this.pending.get(msg.id)?.resolve(msg.result);
      } catch (error) { console.error(error.message); }
    });
    return child;
  }
  request(op, args = {}, timeoutMs = 6500) {
    const child = this.open(), id = ++this.sequence;
    let timeout;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      timeout = setTimeout(() => reject(Error('AirSim 请求超时')), timeoutMs);
      child.stdin.write(JSON.stringify({id, op, args}) + '\n');
    }).finally(() => { clearTimeout(timeout); this.pending.delete(id); });
  }
  async update() {
    if (this.closing) return;
    try {
      const state = await this.request('state');
      const opened = !this.state.connected;
      if (opened) this.session++;
      this.state = {...state, session_id: this.session};
      if (opened) this.onEvent({event:'connected'});
    } catch (error) {
      this.state = {connected: false, drones: [], error: error.message};
    }
    if (!this.closing) this.timer = setTimeout(() => void this.update(), this.state.connected ? 300 : 1400);
  }
  // 画面流：一条连接合并传多架（cameras=A,B,C，每帧带 X-Drone 头），浏览器对同一地址最多 6 个连接，
  // 逐架开流会挤掉状态轮询。画面只来自 UE 内 ForestUAV 插件；连接断开或无人看时 UE 不采集。
  // 每个连接只保留最新帧：上一帧还没写出就丢掉，避免积压延迟。
  stream(url, response) {
    const names = (url.searchParams.get('cameras') || url.searchParams.get('camera') || '').split(',').filter(Boolean);
    if (!names.length || names.length > 32 || names.some(name => name.length > 64 || /[^\w.-]/.test(name))) {
      response.writeHead(400, {'Content-Type': 'application/json; charset=utf-8'});
      response.end(JSON.stringify({error: '无效的无人机名称'}));
      return;
    }
    response.writeHead(200, {'Content-Type': 'multipart/x-mixed-replace; boundary=uavframe',
      'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no'});
    response.flushHeaders();
    const fps = url.searchParams.get('fps');
    const client = {response, cameras: new Set(names), busy: false, dropped: 0,
      mode: url.searchParams.get('mode') === 'off' ? 'off' : 'capture',
      fps: fps === null ? 30 : Math.max(0, Math.min(120, Number(fps) || 0)),
      width: Math.max(0, Math.min(1920, Number(url.searchParams.get('width')) || 0))};
    this.clients.add(client);
    response.on('close', () => { this.clients.delete(client); this.updateVideoSubscriptions(); });
    this.updateVideoSubscriptions();
  }
  // 所有连接要看的无人机合成一份机单交给 UE 轮换；fps 取最大（任一为 0 即每帧），宽度取最大。
  updateVideoSubscriptions() {
    const clients = [...this.clients].filter(client => !client.response.destroyed);
    const drones = [...new Set(clients.flatMap(client => [...client.cameras]))].sort();
    if (!drones.length || this.closing) { this.video.subscribe(null); return; }
    const fps = clients.some(client => client.fps === 0) ? 0 : Math.max(...clients.map(client => client.fps));
    const width = Math.max(0, ...clients.map(client => client.width));
    const mode = clients.some(client => client.mode === 'capture') ? 'capture' : 'off';
    this.video.subscribe({drones, fps, width, mode});
  }
  broadcast(name, jpeg, time) {
    const header = Buffer.from(
      `--uavframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n` +
      `X-Drone: ${encodeURIComponent(name)}\r\nX-Frame-Time: ${time}\r\nX-Sent-Time: ${Date.now()}\r\n` +
      `X-Video-Source: ue\r\n\r\n`
    );
    const part = Buffer.concat([header, jpeg, Buffer.from('\r\n')]);
    for (const client of this.clients) {
      if (!client.cameras.has(name) || client.response.destroyed) continue;
      if (client.busy) { client.dropped++; continue; }
      if (!client.response.write(part)) {
        client.busy = true;
        client.response.once('drain', () => { client.busy = false; });
      }
    }
  }
  close() {
    this.closing = true; clearTimeout(this.timer);
    this.video.subscribe(null);
    for (const client of this.clients) client.response.destroy();
    this.clients.clear();
    this.child?.stdin.end();
  }
};
