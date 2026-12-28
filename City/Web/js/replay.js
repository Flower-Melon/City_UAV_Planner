'use strict';

window.cityReplay = function ({renderHistory, phases, clock, element}) {
  const get = name => document.getElementById('replay-' + name);
  const panel = document.getElementById('replay');
  const cursor = get('cursor'), play = get('play'), map = get('map');
  const photo = get('photo'), image = photo.querySelector('img');
  let timer, mission, timeline, frames, reports, zones, snapshots;

  function stop() {
    clearInterval(timer);
    timer = null;
    play.textContent = '播放';
  }

  function clear() {
    stop();
    panel.hidden = true;
    timeline = null;
    image.removeAttribute('src');
    photo.removeAttribute('href');
  }

  function load(id, data) {
    mission = id;
    frames = (data.frames || []).sort((a, b) => a.at - b.at);
    reports = data.reports;
    snapshots = (data.snapshots || []).map(row => ({...row, at: row.events[0].at}));
    zones = new Set(snapshots.flatMap(row => (row.current?.zones || []).map(z => z.zone)));
    for (const frame of frames) zones.add(frame.zone_id);
    // 同一批事件共享一次现场快照，时间轴上只占一步。
    timeline = [...new Set([...frames, ...reports, ...snapshots].map(item => item.at).filter(Number.isFinite))]
      .sort((a, b) => a - b);
    if (!timeline.length) return false;
    panel.hidden = false;
    cursor.max = timeline.length - 1;
    cursor.value = cursor.max;
    panel.querySelector('.replay-log').scrollTop = 0;
    play.disabled = timeline.length < 2;
    render();
    return true;
  }

  function drawMap() {
    if (!timeline?.length || !map.clientWidth) return;
    const at = timeline[cursor.valueAsNumber];
    const {groups, background} = window.liveMap.replayGeometry();
    const parts = [...zones].flatMap(id => groups.get(id) || []);
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    function include(x, y) {
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    for (const {bounds: [x, y, x2, y2]} of parts) { include(x, y); include(x2, y2); }
    const tracks = new Map();
    for (const frame of frames) {
      const p = frame.position_m;
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      include(p[0], p[1]);
      if (frame.at > at) continue;
      if (!tracks.has(frame.drone_id)) tracks.set(frame.drone_id, []);
      tracks.get(frame.drone_id).push(p);
    }
    const width = map.clientWidth, height = map.clientHeight, ratio = window.devicePixelRatio || 1;
    map.width = width * ratio; map.height = height * ratio;
    const ctx = map.getContext('2d');
    if (!Number.isFinite(left)) { include(-1000, -3000); include(3000, 1000); }
    const scale = .82 * Math.min(width / Math.max(40, right - left), height / Math.max(40, bottom - top));
    ctx.scale(ratio, ratio);
    ctx.translate(width / 2, height / 2);
    ctx.scale(scale, scale);
    ctx.translate(-(left + right) / 2, -(top + bottom) / 2);
    if (background.naturalWidth) {
      ctx.globalAlpha = .48;
      ctx.drawImage(background, -1000, -3000, 4000, 4000);
      ctx.globalAlpha = 1;
    }
    const current = snapshots.findLast(row => row.at <= at)?.current;
    ctx.lineWidth = 1.5 / scale;
    for (const z of current?.zones || []) {
      for (const part of groups.get(z.zone) || []) {
        ctx.strokeStyle = '#b6cdd8'; ctx.fillStyle = '#72e1cf28';
        ctx.fill(part.path, 'evenodd'); ctx.stroke(part.path);
      }
    }
    const palette = ['#69ffe4', '#ffca6b', '#9ac6ff', '#ff9eb6', '#d4aaff'];
    let i = 0;
    ctx.font = 'bold ' + 11 / scale + 'px system-ui';
    for (const [name, points] of tracks) {
      ctx.strokeStyle = ctx.fillStyle = palette[i++ % palette.length];
      ctx.lineWidth = 2 / scale;
      ctx.beginPath();
      for (const [x, y] of points) ctx.lineTo(x, y);
      ctx.stroke();
      const [x, y] = points.at(-1);
      ctx.beginPath(); ctx.arc(x, y, 4 / scale, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#10202b'; ctx.lineWidth = 3 / scale;
      ctx.strokeText(name, x + 5 / scale, y - 5 / scale);
      ctx.fillText(name, x + 5 / scale, y - 5 / scale);
    }
    for (const item of current?.cases || []) {
      if (!item.position_xy_m) continue;
      const [x, y] = item.position_xy_m;
      ctx.fillStyle = '#ff7668';
      ctx.beginPath(); ctx.arc(x, y, 5 / scale, 0, Math.PI * 2); ctx.fill();
    }
  }

  function render() {
    const index = cursor.valueAsNumber, at = timeline[index];
    const history = snapshots.filter(row => row.at <= at);
    const current = history.at(-1)?.current;
    const shots = frames.filter(frame => frame.at <= at);
    const latest = shots.at(-1);
    get('prev').disabled = !index;
    get('next').disabled = index === timeline.length - 1;
    get('time').textContent = clock.format(at) + ' · ' + (index + 1) + ' / ' + timeline.length;
    get('phase').textContent = (phases[current?.phase] || (current?.phase === 'archived' ? '已归档' : '任务记录')) +
      ' · 拍摄 ' + shots.length + ' / ' + frames.length;
    get('zones').replaceChildren(...(current?.zones || []).map(zone => {
      const row = element('div');
      row.append(element('span', '', zone.name || zone.zone),
        element('span', '', [zone.search_drone, zone.search, zone.monitor].filter(Boolean).join(' · ')));
      return row;
    }));
    photo.hidden = !latest;
    get('caption').textContent = latest ?
      [latest.drone_id, clock.format(latest.at), latest.image, '拍摄点连线'].join(' · ') :
      frames.length ? '等待首次拍摄' : '本轮无巡查照片';
    if (latest) {
      const url = '/api/llm/image?' + new URLSearchParams({mission_id: mission, zone: latest.zone_id, frame: latest.image});
      if (photo.getAttribute('href') !== url) {
        photo.href = url;
        image.alt = latest.drone_id + ' · 照片暂不可用';
        image.src = url;
      }
    }
    const events = history.flatMap(row => row.events).reverse();
    get('events').replaceChildren(...events.map(event => {
      const row = element('button', '', clock.format(event.at) + '  ' + event.title);
      if (event.meta || event.detail) row.append(element('span', '', [event.meta, event.detail].filter(Boolean).join(' · ')));
      row.onclick = () => {
        stop();
        const shot = shots.find(frame => event.subject?.startsWith('person:' + frame.task_id + ':' + frame.image + ':'));
        cursor.value = timeline.indexOf(shot?.at ?? event.at);
        render();
      };
      return row;
    }));
    if (!events.length) get('events').textContent = '暂无现场通报';
    renderHistory(reports.filter(report => report.at <= at));
    drawMap();
    if (index === timeline.length - 1) stop();
  }

  function start() {
    play.textContent = '暂停';
    timer = setInterval(() => { cursor.stepUp(); render(); }, 650 / Number(get('speed').value));
  }
  play.onclick = () => {
    if (timer) return stop();
    if (cursor.value === cursor.max) cursor.value = 0;
    render();
    start();
  };
  get('speed').onchange = () => { if (timer) { stop(); start(); } };
  cursor.oninput = () => { stop(); render(); };
  get('prev').onclick = () => { stop(); cursor.stepDown(); render(); };
  get('next').onclick = () => { stop(); cursor.stepUp(); render(); };
  new ResizeObserver(drawMap).observe(map);
  window.addEventListener('map:ready', drawMap);
  return {load, clear};
};
