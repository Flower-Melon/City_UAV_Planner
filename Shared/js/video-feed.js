'use strict';
// 城市 / 森林共用的无人机画面流（12-19 从两边 airsim.js 抽出，逻辑未改）：
// 读服务端的合并 multipart 流，每帧按 X-Drone 区分是哪架；把解码后的帧画到画布上。
window.UavVideoFeed = (() => {
  const HEADER_END = new Uint8Array([13, 10, 13, 10]);
  function concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  }
  function indexOf(buffer, pattern) {
    outer: for (let i = 0; i + pattern.length <= buffer.length; i++) {
      for (let j = 0; j < pattern.length; j++) if (buffer[i + j] !== pattern[j]) continue outer;
      return i;
    }
    return -1;
  }

  // 读到流结束为止；每帧回调 onFrame({bytes, captured, drone, source})。
  // drone 是帧头 X-Drone（旧版服务不带，为 null）；captured 是 X-Frame-Time（毫秒，没有为 0）。
  // 连接失败或中途出错会抛出，取消时抛 AbortError。
  async function read(url, signal, onFrame) {
    const response = await fetch(url, {cache: 'no-store', signal});
    if (!response.ok || !response.body) throw new Error('视频流不可用');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = new Uint8Array(0);
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer = concat(buffer, value);
      for (;;) {
        const end = indexOf(buffer, HEADER_END);
        if (end < 0) break;
        const head = decoder.decode(buffer.subarray(0, end));
        const length = Number(/Content-Length:\s*(\d+)/i.exec(head)?.[1]);
        const start = end + HEADER_END.length;
        if (!Number.isFinite(length)) { buffer = buffer.subarray(start); continue; }
        if (buffer.length < start + length) break;
        const bytes = buffer.slice(start, start + length);
        buffer = buffer.subarray(start + length);
        let drone = null;
        const tagged = /X-Drone:\s*([^\r\n]+)/i.exec(head)?.[1];
        if (tagged) try { drone = decodeURIComponent(tagged.trim()); } catch {}
        onFrame({
          bytes,
          captured: Number(/X-Frame-Time:\s*(\d+)/i.exec(head)?.[1]) || 0,
          drone,
          source: /X-Video-Source:\s*(\w+)/i.exec(head)?.[1],
        });
      }
    }
  }

  // view: {canvas, context, placeholder}；画布尺寸跟随帧尺寸。
  function paint(view, bitmap) {
    if (view.canvas.width !== bitmap.width || view.canvas.height !== bitmap.height) {
      view.canvas.width = bitmap.width;
      view.canvas.height = bitmap.height;
    }
    view.context.drawImage(bitmap, 0, 0);
    view.canvas.hidden = false;
    view.placeholder.hidden = true;
  }

  return {read, paint};
})();
