'use strict';
// 实验回放：读取历史任务记录、拖动 / 播放时间轴（原 workspace.js，12-19 拆出，逻辑未改）。
window.forestHistory = function (ctx) {
  const { $, api, state, ui, status, message, report, progress } = ctx;
  let historyItem, playTimer;

  function stopPlay() {
    clearInterval(playTimer);
    playTimer = null;
    $('play').textContent = '播放';
  }
  async function loadRecord() {
    stopPlay();
    $('playback').hidden = true;
    if (!$('records').value) return message('尚无实验记录');
    try {
      const id = $('records').value,
        m = await api('/api/mission/history?id=' + encodeURIComponent(id));
      if (id !== $('records').value || state.mode !== 'history') return;
      historyItem = m;
      const evLen = m.events?.length || 0;
      $('cursor').max = Math.max(0, evLen - 1);
      $('cursor').value = Math.max(0, evLen - 1);
      $('playback').hidden = !evLen;
      message(m.summary || m.allocations?.[0]?.summary || m.instruction || '历史任务回放');
      replay();
    } catch (e) {
      report(e);
    }
  }
  function replay() {
    const m = historyItem;
    if (!m) return;
    const allEvents = m.events || [];
    if (!allEvents.length) {
      state.view = m;
      $('moment').textContent = '0 / 0';
      $('aoi').textContent = m.name;
      $('aoi').dataset.ready = 'true';
      progress(state.view);
      ui.redraw();
      return;
    }
    const n = $('cursor').valueAsNumber;
    const events = allEvents.slice(0, n + 1);
    const time = events.at(-1).time;
    const end = n === allEvents.length - 1;
    const allocTime = m.allocations?.[0]?.time;
    const beforeAlloc = Boolean(allocTime && time < allocTime);
    const frameSet = new Set(events.map((e) => e.frame).filter(Boolean));
    const tasks = [];
    for (const t of m.tasks || []) {
      const isDone = Boolean((t.end && t.end <= time) || (t.frame && frameSet.has(t.frame)));
      const isStarted = Boolean(t.start && t.start <= time);
      if (isDone) tasks.push({ ...t, status: 'done' });
      else if (isStarted) tasks.push({ ...t, status: 'running' });
      else if (!beforeAlloc && t.kind !== 'overview') tasks.push({ ...t, status: 'queued' });
    }
    const allocations = (m.allocations || []).filter((a) => !a.time || a.time <= time);
    const briefingEntry = (m.briefings || []).filter((b) => !b.at || b.at <= time).at(-1) || null;
    let fleet = m.fleet || {};
    if (!end && m.fleet) {
      fleet = {};
      if (!beforeAlloc) {
        const payloadTasks = tasks
          .filter((t) => t.status === 'done' && (t.kind === 'respond' || t.kind === 'resupply'))
          .sort((a, b) => String(a.end || '').localeCompare(String(b.end || '')));
        for (const [vid, entry] of Object.entries(m.fleet)) {
          let rem = entry.max_payload ?? 0;
          for (const t of payloadTasks) {
            if (t.vehicle !== vid) continue;
            if (t.kind === 'respond') rem = Math.max(0, rem - 1);
            else if (t.kind === 'resupply') rem = entry.max_payload ?? 0;
          }
          fleet[vid] = { ...entry, remaining_payload: rem };
        }
      }
    }
    state.view = end
      ? m
      : {
          ...m,
          phase: beforeAlloc ? 'recon' : 'executing',
          tasks,
          events,
          allocations,
          briefing: beforeAlloc ? null : briefingEntry ? { ...briefingEntry, status: 'ready', error: null } : null,
          llm: beforeAlloc
            ? null
            : m.llm
              ? { ...m.llm, status: m.llm.status === 'calling' ? 'idle' : m.llm.status, active_stage: null }
              : null,
          fleet,
          recalled: [],
          zones: beforeAlloc ? [] : m.zones,
          overview: beforeAlloc ? null : m.overview,
          areas: [m.area, ...events.filter((e) => e.area).map((e) => e.area)],
          count: events.findLast((e) => e.count)?.count ?? m.count ?? m.routes.reduce((sum, r) => sum + r.points.length, 0),
          coverage: events.findLast((e) => e.coverage != null)?.coverage ?? 0,
          status: '回放',
          completed: tasks.filter((t) => ['search', 'review_zone'].includes(t.kind) && t.status === 'done').length,
          evaluation: null,
          error: null,
          incidents: events
            .flatMap((e) => (e.snapshot ? [e.snapshot] : []))
            .reverse()
            .filter((p, i, a) => a.findIndex((q) => q.id === p.id) === i),
        };
    $('moment').textContent = n + 1 + ' / ' + allEvents.length + ' · ' + new Date(time).toLocaleTimeString();
    $('aoi').textContent = m.name;
    $('aoi').dataset.ready = 'true';
    progress(state.view);
    ui.redraw();
  }
  $('records').onchange = loadRecord;
  $('cursor').oninput = replay;
  $('play').onclick = () => {
    if (playTimer) return stopPlay();
    const c = $('cursor');
    if (c.value === c.max) c.value = 0;
    replay();
    $('play').textContent = '暂停';
    playTimer = setInterval(() => {
      if (c.value === c.max) return stopPlay();
      c.stepUp();
      replay();
    }, 650);
  };

  return { stopPlay, loadRecord, replay };
};
