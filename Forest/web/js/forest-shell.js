'use strict';
// 12-19 新布局：顶栏任务状态、左栏任务卡摘要与上次任务、右栏灭火弹余量和火情页。
window.forestShell = function (ctx) {
  const { $, api, state, ui, kinds, status, setText, active, dirty, hasArea } = ctx;

  // ---- 12-19 新布局：顶栏任务状态、任务卡摘要、上次任务、灭火弹余量、火情页 ----
  let fleetProfiles = {},
    fleetDrones = [],
    lastHistoryItem = null;
  api('/api/fleet/profiles')
    .then((d) => {
      fleetProfiles = d.profiles || {};
      renderShellSummary();
    })
    .catch(() => {});
  window.addEventListener('forest:fleet', ({ detail }) => {
    fleetDrones = detail?.connected ? detail.drones || [] : [];
    renderShellSummary();
  });

  function renderMissionPill() {
    let mode = 'idle',
      text;
    if (ctx.resetting) [mode, text] = ['busy', '正在复位机队…'];
    else if (state.mode === 'history') text = '实验回放';
    else if (active()) {
      const phase = $('mission-phase-bar');
      mode = ctx.mission.status === 'paused' ? 'question' : 'busy';
      text = (status[ctx.mission.status] || ctx.mission.status) + (!phase.hidden && phase.textContent ? ' · ' + phase.textContent : '');
    } else if (ctx.planning) [mode, text] = ['busy', '正在规划任务…'];
    else if (!ctx.online) [mode, text] = ['error', '仿真未连接'];
    else if (!hasArea()) text = '等待划定任务区域（右栏「场景编辑」）';
    else if (!state.sceneLocked || dirty()) [mode, text] = ['question', '场景未应用：应用后才能启动任务'];
    else [mode, text] = ['ready', '场景已就绪，可以启动任务'];
    const pill = $('workspace-mission');
    if (pill.dataset.state !== mode) pill.dataset.state = mode;
    setText($('workspace-mission-text'), text);
  }

  function ammoTotals() {
    if (active() && ctx.mission?.fleet) {
      let left = 0,
        max = 0;
      for (const d of Object.values(ctx.mission.fleet)) {
        max += d.max_payload || 0;
        left += Math.max(0, d.remaining_payload ?? d.max_payload ?? 0);
      }
      return [left, max];
    }
    const max = fleetDrones.reduce((sum, d) => sum + (fleetProfiles[d.name]?.max_payload || 0), 0);
    return [max, max];
  }

  function renderShellSummary() {
    renderMissionPill();
    const fire = state.marks.filter((m) => m.kind !== 'smoke').length;
    setText($('cmd-marks-text'), state.marks.length ? `明火 ${fire} · 烟雾 ${state.marks.length - fire}` : '暂无标记');
    const known = fleetDrones.filter((d) => fleetProfiles[d.name]);
    const scouts = known.filter((d) => fleetProfiles[d.name].role_type === 'scout').length;
    const [left, max] = ammoTotals();
    setText(
      $('cmd-fleet-text'),
      !fleetDrones.length
        ? '等待仿真连接'
        : known.length
          ? `侦察 ${scouts} · 灭火 ${known.length - scouts}（灭火弹 ${max} 枚）`
          : `${fleetDrones.length} 架`,
    );
    setText($('fleet-ammo'), max ? `${left}/${max}` : '—');
    const last = lastHistoryItem;
    $('last-mission').hidden = !last || active();
    if (last) {
      const when = new Date(last.time);
      setText($('last-mission-time'), `${when.getMonth() + 1}-${when.getDate()} ${when.toTimeString().slice(0, 5)}`);
      setText(
        $('last-mission-text'),
        `#${last.id} · ${status[last.status] || last.status} · ${last.name}` +
          (last.count ? ` · 航拍 ${last.completed}/${last.count}` : ''),
      );
      $('last-mission').dataset.state = last.status;
    }
    renderFirePanel();
  }

  // 火情页：任务里的火情事件；没有任务数据时列出场景里标注的明火和烟雾。
  function renderFirePanel() {
    const m = state.mode === 'history' ? state.view : ctx.mission;
    const incidents = m?.incidents?.length && (state.mode === 'history' || active() || m.incidents.length) ? m.incidents : null;
    const resolved = (i) => ['复查通过', '已扑灭'].includes(i.status);
    let items;
    if (incidents) {
      items = incidents.map((i) => ({
        kind: i.kind,
        title: `${i.id} · ${kinds[i.kind] || i.kind}`,
        meta: `${i.hits} 次观测`,
        state: i.status,
        done: resolved(i),
        position: i.position,
      }));
    } else {
      items = state.marks.map((mk, n) => ({
        kind: mk.kind,
        title: `${kinds[mk.kind] || mk.kind} ${n + 1}`,
        meta: mk.position ? `X ${mk.position[0].toFixed(0)} · Y ${mk.position[1].toFixed(0)} m` : '',
        state: '场景标记',
        draft: true,
        position: mk.position,
      }));
    }
    const open = incidents ? incidents.filter((i) => !resolved(i)).length : 0;
    $('fire-tab-count').textContent = String(open);
    $('fire-tab-count').hidden = !open;
    setText(
      $('fire-summary'),
      incidents ? (open ? `${open} 处未处置 · 共 ${incidents.length} 处` : `共 ${incidents.length} 处，已全部处置`) : state.marks.length ? `场景标记 ${state.marks.length} 处` : '暂无火情',
    );
    $('fire-empty').hidden = items.length > 0;
    const key = JSON.stringify(items);
    if ($('fire-list').dataset.key === key) return;
    $('fire-list').dataset.key = key;
    $('fire-list').replaceChildren(
      ...items.map((it) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fire-item';
        b.dataset.kind = it.kind;
        b.toggleAttribute('data-done', !!it.done);
        b.toggleAttribute('data-draft', !!it.draft);
        const icon = document.createElement('i');
        icon.className = 'fire-kind';
        const title = document.createElement('strong');
        title.textContent = it.title;
        const st = document.createElement('span');
        st.className = 'fire-state';
        st.textContent = it.state;
        const meta = document.createElement('span');
        meta.className = 'fire-meta';
        meta.textContent = it.meta;
        b.append(icon, title, st, meta);
        b.title = '在地图上定位';
        if (Array.isArray(it.position)) b.onclick = () => ui.focus(it.position);
        else b.disabled = true;
        return b;
      }),
    );
  }

  return { renderShellSummary, renderFirePanel, setLastHistory(item) { lastHistoryItem = item; } };
};
