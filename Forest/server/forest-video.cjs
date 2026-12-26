'use strict';
// 机载画面：连 UE 内的 ForestUAV 视频插件（端口 41461，与城市 CityDroneVideo 同一套协议）。
// 控制行 {drone, drones, mode, fps, width}：多架时 UE 每采一帧换下一架（帧头 rot:1），fps 为总预算（0 = 每帧）。
// 帧：[u32 头长][头 JSON {t, drone, seq, w, h, mode, rot, source:"forest"}][u32 JPEG 长][JPEG]。

const {createConnection} = require('node:net');

const VIDEO_PORT = 41461;
const MAX_HEADER_BYTES = 1024;
const MAX_JPEG_BYTES = 4 * 1024 * 1024;

module.exports = class ForestVideo {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.control = '';
  }

  // wanted: {drones: [...], fps, width, mode}；drones 为空则断开（UE 无连接时不采集、不占帧）。
  subscribe(wanted) {
    const drones = wanted?.drones || [];
    const control = drones.length ? JSON.stringify({
      drone: drones[0], drones, mode: wanted.mode || 'capture',
      fps: Number.isFinite(wanted.fps) ? wanted.fps : 30, ...(wanted.width ? {width: wanted.width} : {}),
    }) + '\n' : '';
    if (control === this.control) return;
    this.control = control;
    if (!control) {
      clearTimeout(this.retry);
      this.retry = null;
      this.connection?.destroy();
      this.connection = null;
    } else if (this.connection && !this.connection.connecting) {
      this.connection.write(control);
    } else if (!this.retry) {
      this.connect();
    }
  }

  connect() {
    if (this.connection || !this.control) return;
    const socket = createConnection({host: '127.0.0.1', port: VIDEO_PORT});
    this.connection = socket;
    let buffer = Buffer.alloc(0);
    socket.setNoDelay(true);
    socket.on('connect', () => socket.write(this.control));
    socket.on('data', chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 4) {
        const headerLength = buffer.readUInt32LE(0);
        if (!headerLength || headerLength > MAX_HEADER_BYTES) return socket.destroy();
        const imageStart = 8 + headerLength;
        if (buffer.length < imageStart) return;
        const imageLength = buffer.readUInt32LE(4 + headerLength);
        if (imageLength < 4 || imageLength > MAX_JPEG_BYTES) return socket.destroy();
        const end = imageStart + imageLength;
        if (buffer.length < end) return;
        let header;
        try { header = JSON.parse(buffer.toString('utf8', 4, 4 + headerLength)); }
        catch { return socket.destroy(); }
        const jpeg = Buffer.from(buffer.subarray(imageStart, end));
        buffer = buffer.subarray(end);
        if (header?.source !== 'forest' || typeof header.drone !== 'string' || !Number.isSafeInteger(header.t) ||
            jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
          return socket.destroy();
        }
        this.onFrame(header.drone, jpeg, header.t);
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (this.connection !== socket) return;
      this.connection = null;
      if (!this.control) return;
      this.retry = setTimeout(() => {
        this.retry = null;
        this.connect();
      }, 1000);
      this.retry.unref();
    });
  }
};
