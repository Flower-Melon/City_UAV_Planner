'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { sampleGroundZ } = require('./dem.cjs');

const FRAME_INTERVAL_MS = 1000 / 12;

function closeupCamera(point) {
  const [tx, ty, tz] = point.position;
  const aim = [tx, ty, tz - (point.kind === 'fire' ? 4.0 : 6.0)];
  const dist = point.kind === 'fire_smoke' ? 36 : 32;
  const baseHeight = point.kind === 'fire_smoke' ? 52 : 46;
  let best = null;
  for (const deg of [180, 225, 135, 270, 90, 315, 45, 0]) {
    const rad = (deg * Math.PI) / 180;
    const cx = tx + dist * Math.cos(rad);
    const cy = ty + dist * Math.sin(rad);
    const gz = sampleGroundZ(cx, cy) ?? tz;
    if (!best || gz > best.gz) best = { cx, cy, gz };
  }
  const camX = best.cx;
  const camY = best.cy;
  const camZ = Math.min(tz - baseHeight, best.gz - 28.0);
  const horiz = Math.hypot(aim[0] - camX, aim[1] - camY);
  const yaw = Math.atan2(aim[1] - camY, aim[0] - camX);
  const pitch = -Math.atan2(aim[2] - camZ, Math.max(horiz, 0.1));
  return { position: [camX, camY, camZ], pitch, yaw };
}

function writeJsonError(res, status, error) {
  if (res.headersSent || res.destroyed) return;
  res
    .writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(JSON.stringify({ error }));
}

class SceneCamera {
  constructor() {
    this.last = null;
    this.pending = null;
    this.activeStream = null;
    this.closed = false;
  }

  async snapshot(id, sim, fires) {
    if (!sim.state.connected) return { status: 503, error: '等待森林仿真连接' };
    await fires.ensureSynced(sim);
    const point = fires.get(id);
    if (!point) return { status: 404, error: '没有该动态火点' };
    const session = sim.state.session_id;
    const frame = this.last;
    if (frame && frame.session === session && frame.id === id && Date.now() - frame.time < 600) return frame;
    if (this.pending)
      return this.pending.id === id && this.pending.session === session
        ? this.pending.result
        : { status: 429, error: '场景相机正在切换点位' };
    const camera = point.camera || closeupCamera(point);
    const result = (async () => {
      try {
        const { jpeg, time } = await sim.request(
          'scene-camera',
          {
            id: point.id,
            actor: point.actor,
            position: point.position,
            camera,
            configure: true,
          },
          10000,
        );
        return (this.last = { status: 200, id, time, session, image: Buffer.from(jpeg, 'base64') });
      } catch (error) {
        return { status: 503, error: error.message || '场景画面暂不可用' };
      }
    })();
    this.pending = { id, session, result };
    try {
      return await result;
    } finally {
      this.pending = null;
    }
  }

  broadcast(responses, jpeg, time) {
    const header = Buffer.from(
      `--uavframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n` +
        `X-Frame-Time: ${time}\r\nX-Video-Source: airsim\r\n\r\n`,
    );
    const part = Buffer.concat([header, jpeg, Buffer.from('\r\n')]);
    for (const res of responses) {
      if (!res.destroyed && !res.writableNeedDrain) res.write(part);
    }
  }

  async stream(id, sim, fires, response) {
    if (this.closed) {
      writeJsonError(response, 503, '服务已关闭');
      return;
    }
    if (!sim.state.connected) {
      writeJsonError(response, 503, '等待森林仿真连接');
      return;
    }
    await fires.ensureSynced(sim);
    const point = fires.get(id);
    if (!point) {
      writeJsonError(response, 404, '没有该动态火点');
      return;
    }
    if (response.destroyed || response.writableEnded) return;

    const session = sim.state.session_id;
    if (this.activeStream && (this.activeStream.id !== id || this.activeStream.session !== session)) {
      this.stopStream();
    }

    response.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=uavframe',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();

    if (this.activeStream) {
      const stream = this.activeStream;
      stream.responses.add(response);
      response.on('close', () => {
        stream.responses.delete(response);
        if (!stream.responses.size && this.activeStream === stream) this.stopStream();
      });
      if (this.last && this.last.id === id && this.last.session === session) {
        this.broadcast([response], this.last.image, this.last.time);
      }
      return;
    }

    const stream = {
      id,
      session,
      actor: point.actor,
      position: point.position,
      camera: point.camera || closeupCamera(point),
      responses: new Set([response]),
      stopped: false,
    };
    this.activeStream = stream;
    response.on('close', () => {
      stream.responses.delete(response);
      if (!stream.responses.size && this.activeStream === stream) this.stopStream();
    });

    void this.pump(stream, sim, fires);
  }

  async pump(stream, sim, fires) {
    let cameraSession = null;
    try {
      while (
        !stream.stopped &&
        this.activeStream === stream &&
        !this.closed &&
        stream.responses.size &&
        sim.state.connected
      ) {
        const livePoint = fires.get(stream.id);
        if (!livePoint || livePoint.actor !== stream.actor) break;
        if (![...stream.responses].some((res) => !res.destroyed && !res.writableNeedDrain)) {
          await delay(FRAME_INTERVAL_MS);
          continue;
        }
        const start = performance.now();
        const session = sim.state.session_id;
        const configure = cameraSession !== session;
        const frame = await sim.request(
          'scene-camera',
          {
            id: stream.id,
            actor: stream.actor,
            position: livePoint.position,
            camera: livePoint.camera || stream.camera,
            configure,
          },
          10000,
        );
        if (
          stream.stopped ||
          this.activeStream !== stream ||
          this.closed ||
          !stream.responses.size ||
          session !== sim.state.session_id
        ) {
          continue;
        }
        cameraSession = session;
        const jpeg = Buffer.from(frame.jpeg, 'base64');
        this.last = { status: 200, id: stream.id, time: frame.time, session, image: jpeg };
        this.broadcast(stream.responses, jpeg, frame.time);
        await delay(Math.max(0, FRAME_INTERVAL_MS - (performance.now() - start)));
      }
    } catch {
      /* Client reconnects if stream stops due to transient RPC error. */
    } finally {
      if (this.activeStream === stream) this.stopStream();
    }
  }

  stopStream() {
    const stream = this.activeStream;
    if (!stream) return;
    this.activeStream = null;
    stream.stopped = true;
    for (const res of stream.responses) {
      if (!res.destroyed) res.end();
    }
    stream.responses.clear();
  }

  close() {
    this.closed = true;
    this.stopStream();
  }
}

SceneCamera.closeupCamera = closeupCamera;
module.exports = SceneCamera;
