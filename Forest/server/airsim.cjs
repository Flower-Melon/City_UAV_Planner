'use strict';

const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');
const path = require('node:path');
const {loadEnv, resolvePython} = require('./config.cjs');
const ForestVideo = require('./forest-video.cjs');

const FRAME_INTERVAL_MS = 1000 / 15;
const NATIVE_STARTUP_GRACE_MS = 350;
const NATIVE_FRAME_TIMEOUT_MS = 1000;

module.exports = class AirSim {
  constructor(root, onEvent) {
    this.root = root; this.onEvent = onEvent;
    this.pending = new Map(); this.sources = new Map(); this.sequence = 0; this.session = 0;
    this.state = {connected: false, drones: []};
    this.video = new ForestVideo((name, jpeg, time) => {
      const source = this.sources.get(name);
      if (!source?.size || !this.state.connected || this.closing) return;
      source.nativeAt = performance.now();
      this.broadcast(source, jpeg, time, 'ue');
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
  stream(name, response) {
    if (!this.state.drones.some(drone => drone.name === name)) { response.writeHead(404).end(); return; }
    response.writeHead(200, {'Content-Type': 'multipart/x-mixed-replace; boundary=uavframe',
      'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no'});
    response.flushHeaders();
    let set = this.sources.get(name);
    if (!set) { set = new Set(); this.sources.set(name, set); }
    set.add(response);
    response.on('close', () => {
      set.delete(response);
      if (!set.size) this.updateVideoSubscriptions();
    });
    if (set.size === 1) this.updateVideoSubscriptions();
    if (set.size === 1 && !set.running) void this.capture(name, set);
  }
  updateVideoSubscriptions() {
    this.video.subscribe([...this.sources].filter(([, source]) => source.size).map(([name]) => name));
  }
  broadcast(source, jpeg, time, transport) {
    const header = Buffer.from(
      `--uavframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n` +
      `X-Frame-Time: ${time}\r\nX-Video-Source: ${transport}\r\n\r\n`
    );
    const part = Buffer.concat([header, jpeg, Buffer.from('\r\n')]);
    for (const response of source) {
      if (!response.destroyed && !response.writableNeedDrain) response.write(part);
    }
  }
  async capture(name, set) {
    set.running = true;
    let cameraSession;
    const nativeActive = () => performance.now() - (set.nativeAt ?? -Infinity) < NATIVE_FRAME_TIMEOUT_MS;
    try {
      await delay(NATIVE_STARTUP_GRACE_MS);
      while (set.size && this.state.connected && !this.closing) {
        if (nativeActive()) {
          await delay(FRAME_INTERVAL_MS);
          continue;
        }
        if (![...set].some(res => !res.destroyed && !res.writableNeedDrain)) {
          await delay(FRAME_INTERVAL_MS);
          continue;
        }
        const start = performance.now();
        const session = this.session;
        let frame;
        try {
          frame = await this.request('camera', {name, configure: cameraSession !== session});
        } catch (error) {
          if (nativeActive()) continue;
          throw error;
        }
        if (session !== this.session || !set.size || this.closing) continue;
        cameraSession = session;
        if (!nativeActive()) {
          this.broadcast(set, Buffer.from(frame.jpeg, 'base64'), frame.time, 'airsim');
        }
        await delay(Math.max(0, FRAME_INTERVAL_MS - (performance.now() - start)));
      }
    } catch { /* The browser reconnects after a stream ends. */ }
    finally {
      this.sources.delete(name);
      if (!this.closing) this.updateVideoSubscriptions();
      for (const res of set) res.end();
    }
  }
  close() {
    this.closing = true; clearTimeout(this.timer);
    this.video.subscribe([]);
    for (const set of this.sources.values()) for (const res of set) res.destroy();
    this.child?.stdin.end();
  }
};
