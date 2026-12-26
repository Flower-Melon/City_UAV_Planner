'use strict';
// 任务执行面板：态势研判、大模型决策、风险分区、机队分工与载荷、火情事件、事件时间线（原 workspace.js，12-19 拆出，逻辑未改）。
window.forestMissionReport = function (ctx) {
  const { $, all, api, state, ui, kinds, status, photo, renderShellSummary } = ctx;
  let eventFilter = 'all',
    eventOrder = 'desc',
    lastEventsKey = '',
    lastAllocsKey = '',
    lastBriefingKey = '';

  function makeAllocationCard(item, { payloadText, sectorText, reasonText, roleTag, roleKey }) {
    const card = document.createElement('div');
    card.className = 'alloc-uav-card';
    const head = document.createElement('div');
    head.className = 'alloc-uav-head';

    const name = document.createElement('span');
    name.className = 'alloc-uav-name';
    const dot = document.createElement('i');
    dot.className = 'alloc-uav-dot';
    dot.style.background = window.uavColorFor?.(item.vehicle || item.id) || '#80e8c7';
    const title = document.createElement('span');
    title.textContent = item.vehicle || item.id;
    name.append(dot, title);

    const badges = document.createElement('span');
    badges.className = 'alloc-uav-badges';
    if (roleTag) {
      const rb = document.createElement('span');
      rb.className = 'alloc-role-badge';
      if (roleKey) rb.dataset.role = roleKey;
      rb.textContent = roleTag;
      badges.append(rb);
    }
    if (payloadText) {
      const pb = document.createElement('span');
      pb.className = 'alloc-payload-badge';
      if (/(^|\D)0\//.test(payloadText)) pb.dataset.empty = 'true';
      pb.textContent = payloadText;
      // 余弹小格（12-20）：实心 = 余弹，空心 = 已用
      if (item.max_payload > 0) {
        const cells = document.createElement('span');
        cells.className = 'alloc-payload-cells';
        const left = Math.max(0, item.remaining_payload ?? item.max_payload);
        for (let k = 0; k < item.max_payload; k++) {
          const c = document.createElement('i');
          if (k < left) c.dataset.full = 'true';
          cells.append(c);
        }
        pb.prepend(cells);
      }
      badges.append(pb);
    }
    head.append(name, badges);
    card.append(head);

    if (sectorText) {
      const sec = document.createElement('div');
      sec.className = 'alloc-uav-sectors';
      sec.textContent = sectorText;
      card.append(sec);
    }
    if (reasonText) {
      const reason = document.createElement('div');
      reason.className = 'alloc-uav-reason';
      reason.textContent = reasonText;
      card.append(reason);
    }
    return card;
  }
  function classifyEvent(e) {
    if (e?.kind === 'briefing') {
      return { category: 'briefing', filterGroup: 'briefing', label: '大模型研判' };
    }
    const msg = String(e?.message || '');
    if (/失败|碰撞|暂停|停止|中断|错误/.test(msg)) {
      return { category: 'alert', filterGroup: 'flight', label: '告警' };
    }
    if (/已扑灭|灭火投放|投放灭火弹|火焰熄灭/.test(msg)) {
      return { category: 'extinguished', filterGroup: 'fire', label: '灭火' };
    }
    if (e?.allocation || /任务分配|动态调度|转交|补弹|补给|召回/.test(msg)) {
      return { category: 'dispatch', filterGroup: 'dispatch', label: '调度' };
    }
    if (e?.incident || /火情|明火|烟雾|复查通过|保持观测|仿真处置/.test(msg)) {
      return { category: 'fire', filterGroup: 'fire', label: '火情' };
    }
    if (e?.sector || /低空复查|高空|俯瞰|风险分区|分区|搜索|巡查/.test(msg)) {
      return { category: 'recon', filterGroup: 'recon', label: '复查' };
    }
    return { category: 'flight', filterGroup: 'flight', label: '航务' };
  }

  function jumpToEvent(eventId) {
    if (!eventId || !state.view) return;
    if (eventFilter !== 'all') {
      eventFilter = 'all';
      for (const b of all('#events-filters [data-event-filter]')) {
        b.setAttribute('aria-pressed', String(b.dataset.eventFilter === 'all'));
      }
      renderEvents(state.view, { force: true });
    }
    const target = $('event-card-' + eventId);
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    target.classList.remove('event-highlight');
    void target.offsetWidth;
    target.classList.add('event-highlight');
    setTimeout(() => target.classList.remove('event-highlight'), 1600);
  }

  function renderBriefing(m) {
    const block = $('briefing-block');
    const b = m?.briefing || null;
    if (!b) {
      lastBriefingKey = '';
      block.hidden = true;
      return;
    }
    const key = `${m?.id || ''}|${b.id || ''}|${b.status || ''}|${b.summary || ''}|${b.next_focus || ''}|${b.error || ''}|${(b.evidence || []).map((x) => x.id).join(',')}`;
    if (key === lastBriefingKey) return;
    lastBriefingKey = key;

    block.hidden = false;
    const badge = $('briefing-badge');
    if (b.status === 'generating') {
      badge.hidden = false;
      badge.dataset.state = 'calling';
      badge.textContent = `${b.model || 'LLM'} 总结中…`;
    } else if (b.status === 'error') {
      badge.hidden = false;
      badge.dataset.state = 'fallback';
      badge.textContent = '研判异常';
    } else if (b.summary) {
      badge.hidden = false;
      badge.dataset.state = 'llm';
      const secText = b.latency_ms != null ? ` · ${(b.latency_ms / 1000).toFixed(1)}s` : '';
      badge.textContent = `${b.model || 'LLM'}${secText}`;
    } else {
      badge.hidden = true;
    }

    $('briefing-summary').textContent =
      b.summary || (b.status === 'generating' ? '正在结合最新巡查与处置事件生成态势研判…' : '暂无态势研判');

    const advice = $('briefing-advice');
    advice.hidden = !b.next_focus;
    if (b.next_focus) $('briefing-focus').textContent = b.next_focus;

    const sources = $('briefing-sources');
    const evList = Array.isArray(b.evidence) ? b.evidence : [];
    sources.hidden = !evList.length;
    sources.replaceChildren(
      ...evList.map((ev) => {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'briefing-source-pill';
        pill.textContent = `#${ev.id} ${ev.message}`;
        pill.title = ev.message;
        pill.onclick = () => jumpToEvent(ev.id);
        return pill;
      }),
    );

    const stateEl = $('briefing-state');
    const stateText =
      b.status === 'generating'
        ? '正在更新态势总结…'
        : b.status === 'error'
          ? `研判更新失败：${b.error || '模型暂不可用'}`
          : '';
    stateEl.hidden = !stateText;
    stateEl.textContent = stateText;
    stateEl.classList.toggle('error', b.status === 'error');
  }

  function renderEvents(m, { force = false } = {}) {
    const container = $('events');
    const countEl = $('events-count');
    const allEvents = m?.events || [];
    const last = allEvents.at(-1);
    const eventsKey = `${m?.id || ''}|${allEvents.length}|${last?.time || ''}|${last?.message || ''}|${eventFilter}|${eventOrder}`;
    if (!force && eventsKey === lastEventsKey) return;

    const prevScrollTop = container.scrollTop;
    const prevScrollHeight = container.scrollHeight;
    const wasAtBottom = prevScrollHeight - container.clientHeight - prevScrollTop < 12;
    lastEventsKey = eventsKey;

    const items = [];
    for (const e of allEvents) {
      const info = classifyEvent(e);
      if (eventFilter === 'all' || info.filterGroup === eventFilter) {
        items.push({ event: e, info });
      }
    }
    if (eventOrder === 'desc') items.reverse();

    if (countEl) {
      countEl.textContent =
        eventFilter === 'all' ? `共 ${allEvents.length} 条` : `${items.length} / ${allEvents.length} 条`;
    }

    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'events-empty';
      empty.textContent = allEvents.length ? '当前筛选分类下暂无事件记录' : '暂无事件记录';
      container.replaceChildren(empty);
      return;
    }

    container.replaceChildren(
      ...items.map(({ event: e, info }) => {
        const el = document.createElement(e.frame ? 'button' : 'div');
        if (e.frame) el.type = 'button';
        if (e.id) el.id = 'event-card-' + e.id;
        el.className = 'event-card';
        el.dataset.category = info.category;
        const top = document.createElement('div');
        top.className = 'event-card-top';
        const meta = document.createElement('div');
        meta.className = 'event-card-meta';
        const badge = document.createElement('span');
        badge.className = 'event-category-tag';
        badge.textContent = info.label;
        const time = document.createElement('time');
        time.textContent = new Date(e.time).toLocaleTimeString('zh-CN');
        meta.append(badge, time);
        top.append(meta);
        if (e.frame) {
          const tag = document.createElement('span');
          tag.className = 'event-photo-tag';
          tag.textContent = '查看航拍';
          top.append(tag);
          el.onclick = () => {
            const url =
              e.image_url ||
              (m?.id
                ? `/api/recon/image/${encodeURIComponent(m.id)}/${encodeURIComponent(e.frame)}/visualized`
                : `/api/recon/image/${encodeURIComponent(e.frame)}/visualized`);
            photo(url, e.message);
          };
        } else if (e.kind === 'briefing') {
          const tag = document.createElement('span');
          tag.className = 'event-photo-tag';
          tag.textContent = e.latency_ms != null ? `LLM · ${(e.latency_ms / 1000).toFixed(1)}s` : 'LLM';
          top.append(tag);
        }
        const msg = document.createElement('div');
        msg.className = 'event-card-msg';
        msg.textContent = e.message;
        el.append(top, msg);
        if (e.kind === 'briefing' && e.next_focus) {
          const focus = document.createElement('div');
          focus.className = 'event-card-focus';
          focus.textContent = `关注重点：${e.next_focus}`;
          el.append(focus);
        }
        return el;
      }),
    );

    if (eventOrder === 'desc') {
      if (prevScrollTop > 0) {
        container.scrollTop = prevScrollTop + Math.max(0, container.scrollHeight - prevScrollHeight);
      }
    } else if (wasAtBottom) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTop = prevScrollTop;
    }
  }

  function bindEventControls() {
  for (const btn of all('#events-filters [data-event-filter]')) {
    btn.addEventListener('click', () => {
      eventFilter = btn.dataset.eventFilter || 'all';
      for (const b of all('#events-filters [data-event-filter]')) {
        b.setAttribute('aria-pressed', String(b === btn));
      }
      if (state.view) renderEvents(state.view, { force: true });
    });
  }
  $('events-order')?.addEventListener('click', () => {
    eventOrder = eventOrder === 'desc' ? 'asc' : 'desc';
    $('events-order').textContent = eventOrder === 'desc' ? '最新在前' : '最早在前';
    if (state.view) renderEvents(state.view, { force: true });
  });
  }
  bindEventControls();

  function progress(m) {
    if (!m) {
      lastEventsKey = '';
      lastAllocsKey = '';
      lastBriefingKey = '';
      $('progress').hidden = true;
      return;
    }
    $('progress').hidden = false;
    $('state').textContent = status[m.status] || m.status;
    $('counter').textContent = '航拍采样 ' + m.completed + ' / ' + m.count;
    $('bar').max = Math.max(1, m.count);
    $('bar').value = m.completed;

    const phaseNames = {
      recon: '阶段 1/3 · 高空俯瞰侦察中',
      zoning: '阶段 1/3 · 动态规划风险分区中…',
      allocating: '阶段 2/3 · 大模型分配灭火与复查分工…',
      executing: '阶段 3/3 · 并行灭火与低空防漏检复查',
      returning: '全部完成 · 机队正在返航',
    };
    const phaseBar = $('mission-phase-bar');
    phaseBar.hidden = !m.phase;
    if (m.phase) {
      phaseBar.textContent =
        m.phase === 'recon' && (m.overview?.total || 1) > 1
          ? `阶段 1/3 · 高空多机俯瞰拼接 (${m.overview.completed || 0}/${m.overview.total})`
          : phaseNames[m.phase] || m.phase;
    }

    const kindNames = {
      overview: '高空俯瞰',
      review_zone: '低空复查',
      search: '搜索',
      review: '复查',
      respond: '仿真处置',
      resupply: '返航补弹',
      home: '返航',
    };
    $('running').replaceChildren(
      ...m.tasks
        .filter((t) => t.status === 'running')
        .map((t) => {
          const row = document.createElement('div');
          row.className = 'running-task-chip';
          const v = document.createElement('strong');
          v.textContent = t.vehicle;
          const id = document.createElement('span');
          id.textContent = t.sector ? `${t.id} · ${t.sector}` : t.id;
          const badge = document.createElement('em');
          badge.textContent = kindNames[t.kind] || t.kind;
          row.append(v, id, badge);
          return row;
        }),
    );

    const r = m.evaluation;
    $('metrics').textContent = [
      '估算航拍覆盖 ' + (m.coverage ?? 0) + '% · 未计林冠遮挡',
      m.error,
      r
        ? '范围内真值 ' +
          r.fires +
          ' · 匹配 ' +
          r.found +
          ' · 漏检 ' +
          r.missed +
          ' · 未匹配 ' +
          r.unmatched +
          (r.meanError == null ? '' : '\n平均误差 ' + r.meanError + ' m') +
          ' · 重调度 ' +
          m.replans +
          ' 次'
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    renderBriefing(m);

    const hasOverview = Boolean(m.overview?.image_url || m.zones?.length);
    $('overview-block').hidden = !hasOverview;
    if (hasOverview) {
      const img = $('overview-image');
      const openBtn = $('overview-open');
      if (m.overview?.image_url) {
        openBtn.hidden = false;
        if (img.getAttribute('src') !== m.overview.image_url) img.src = m.overview.image_url;
        openBtn.onclick = () => photo(m.overview.image_url, '高空风险分区分析图');
      } else {
        openBtn.hidden = true;
      }
      $('overview-zones').replaceChildren(
        ...(m.zones || []).map((z) => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'risk-chip';
          chip.dataset.risk = z.risk_level || 'Monitor';
          const fCount = z.fire_ids?.length || 0;
          chip.textContent = `${z.id} · ${z.risk_level}${fCount ? ` · ${fCount}火` : ' · 防漏复查'}`;
          chip.title = z.reason || '';
          chip.onclick = () => z.center && ui.focus(z.center, 2.4);
          return chip;
        }),
      );
    }

    const fleetEntries = Object.values(m.fleet || {});
    $('fleet-alloc-block').hidden = !fleetEntries.length;
    $('fleet-alloc-list').replaceChildren(
      ...fleetEntries.map((entry) => {
        const runningTask = m.tasks.find((t) => t.vehicle === entry.id && t.status === 'running');
        const queuedTasks = m.tasks.filter((t) => t.vehicle === entry.id && t.status === 'queued');
        const recalled = (m.recalled || []).includes(entry.id);
        const queuedSectors = [...new Set(queuedTasks.map((t) => t.sector).filter(Boolean))];
        const stageText =
          runningTask?.stage === 'drop'
            ? '投放中'
            : runningTask?.stage === 'resupply' && runningTask.load
              ? `补给中 ${runningTask.load.before + runningTask.load.loaded}/${runningTask.load.total}`
              : '';
        const stateText = recalled
          ? '已召回返航'
          : runningTask
            ? `正在执行 · ${stageText || kindNames[runningTask.kind] || runningTask.kind}${runningTask.sector ? `（${runningTask.sector}）` : ''}`
            : queuedTasks.length
              ? `待执行 ${queuedTasks.length} 项${queuedSectors.length ? `（${queuedSectors.join('、')}）` : ''}`
              : entry.initial_role === 'reserve'
                ? '灭火支援待命'
                : '本机任务已清空';
        const scopeSummary = [
          entry.extinguish_incidents?.length ? `灭火：${entry.extinguish_incidents.join('、')}` : '',
          entry.sectors?.length ? `复查：${entry.sectors.join('、')}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return makeAllocationCard(entry, {
          roleTag: entry.label,
          roleKey: entry.initial_role === 'reserve' ? 'reserve' : 'search',
          payloadText:
            entry.max_payload > 0
              ? `余弹 ${entry.remaining_payload ?? entry.max_payload}/${entry.max_payload}`
              : '无载荷',
          sectorText: stateText,
          reasonText: scopeSummary || entry.reason,
        });
      }),
    );

    const allocs = m.allocations || [];
    const llmInfo = m.llm || null;
    const llmCalling = llmInfo?.status === 'calling';
    const allocBlock = $('allocations-block');
    allocBlock.hidden = !allocs.length && !llmCalling;

    const statsBadge = $('llm-stats-badge');
    if (statsBadge) {
      if (llmCalling) {
        statsBadge.hidden = false;
        statsBadge.textContent = `${llmInfo.model || 'LLM'} 推理中…`;
        statsBadge.dataset.state = 'calling';
      } else if (llmInfo?.llm_hits > 0) {
        statsBadge.hidden = false;
        const secText = llmInfo.last_latency_ms != null ? ` (${(llmInfo.last_latency_ms / 1000).toFixed(1)}s)` : '';
        statsBadge.textContent = `${llmInfo.model || 'LLM'} · 决策 ${llmInfo.llm_hits} 次${secText}`;
        statsBadge.dataset.state = 'llm';
      } else if (llmInfo?.fallbacks > 0) {
        statsBadge.hidden = false;
        statsBadge.textContent = `${llmInfo.model || 'LLM'} · 回退 ${llmInfo.fallbacks} 次`;
        statsBadge.dataset.state = 'fallback';
      } else if (allocs.some((a) => a.source === 'llm')) {
        statsBadge.hidden = false;
        statsBadge.textContent = 'LLM 已参与';
        statsBadge.dataset.state = 'llm';
      } else {
        statsBadge.hidden = true;
      }
    }

    const liveBanner = $('llm-live-banner');
    if (liveBanner) {
      liveBanner.hidden = !llmCalling;
      if (llmCalling) {
        liveBanner.textContent = `正在调用 ${llmInfo.model || '大模型'} 执行「${llmInfo.active_stage || '任务决策'}」…`;
      }
    }

    const allocsKey = `${m.id || ''}|${allocs.length}|${allocs.at(-1)?.id || ''}|${allocs.at(-1)?.source || ''}|${llmInfo?.status || ''}`;
    if (allocsKey !== lastAllocsKey) {
      lastAllocsKey = allocsKey;
      $('allocations').replaceChildren(
        ...[...allocs].reverse().map((a, idx) => {
          const card = document.createElement('div');
          card.className = 'allocation-log-card';
          card.dataset.kind = a.kind || 'initial';
          card.dataset.source = a.source || 'rule';
          const head = document.createElement('div');
          head.className = 'allocation-log-head';
          const title = document.createElement('strong');
          title.textContent = `${a.id} · ${a.trigger}`;
          const tag = document.createElement('span');
          tag.className = 'allocation-log-tag';
          tag.dataset.source = a.source || 'rule';
          const secSuffix = a.latency_ms != null ? ` · ${(a.latency_ms / 1000).toFixed(1)}s` : '';
          tag.textContent =
            a.source === 'llm'
              ? `LLM 决策${secSuffix}`
              : a.source === 'rule_fallback'
                ? `规则回退${secSuffix}`
                : '规则调度';
          head.append(title, tag);
          card.append(head);

          if (a.input_summary) {
            const inp = document.createElement('div');
            inp.className = 'allocation-log-input';
            inp.textContent = `输入：${a.input_summary}`;
            card.append(inp);
          }
          if (a.error) {
            const err = document.createElement('div');
            err.className = 'allocation-log-error';
            err.textContent = `模型回退原因：${a.error}`;
            card.append(err);
          }
          if (a.note) {
            const note = document.createElement('div');
            note.className = 'allocation-log-input';
            note.textContent = `余弹校正：${a.note}`;
            card.append(note);
          }

          const msg = document.createElement('div');
          msg.className = 'allocation-log-msg';
          msg.textContent = a.summary || '';
          card.append(msg);

          const detailItems = [];
          for (const asg of a.assignments || []) {
            const tasksText = [
              asg.extinguish_incidents?.length ? `灭火 ${asg.extinguish_incidents.join('、')}` : '',
              asg.review_zones?.length ? `复查 ${asg.review_zones.join('、')}` : '',
              asg.sectors?.length && !asg.review_zones?.length ? `搜索 ${asg.sectors.join('、')}` : '',
            ]
              .filter(Boolean)
              .join(' · ');
            detailItems.push({
              head: `${asg.vehicle}${tasksText ? ` → ${tasksText}` : asg.role === 'reserve' ? ' → 灭火待命' : ''}`,
              reason: asg.reason || '',
            });
          }
          for (const act of a.actions || []) {
            const actText =
              act.action === 'respond'
                ? `${act.vehicle} → 灭火 (${act.incident_id})`
                : act.action === 'reassign_search'
                  ? `${act.from_vehicle} → ${act.to_vehicle} 转交搜索`
                  : act.action === 'resupply'
                    ? `${act.vehicle} → 返航补弹`
                    : `${act.incident_id} 保持观测`;
            detailItems.push({ head: actText, reason: act.reason || '' });
          }
          if (detailItems.length) {
            const details = document.createElement('details');
            details.className = 'allocation-log-details';
            details.open = idx === 0;
            const summaryEl = document.createElement('summary');
            summaryEl.textContent = `分工明细（${detailItems.length} 项）`;
            const list = document.createElement('div');
            list.className = 'allocation-detail-list';
            for (const item of detailItems) {
              const row = document.createElement('div');
              row.className = 'allocation-detail-item';
              const h = document.createElement('strong');
              h.textContent = item.head;
              row.append(h);
              if (item.reason) {
                const rs = document.createElement('span');
                rs.textContent = item.reason;
                row.append(rs);
              }
              list.append(row);
            }
            details.append(summaryEl, list);
            card.append(details);
          }

          return card;
        }),
      );
    }

    $('incidents-block').hidden = !m.incidents.length;
    $('incidents').replaceChildren(
      ...m.incidents.map((i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'incident-card';
        b.dataset.kind = i.kind;
        b.dataset.resolved = String(['复查通过', '已扑灭'].includes(i.status));
        const top = document.createElement('div');
        top.className = 'incident-card-top';
        const title = document.createElement('strong');
        title.textContent = `${i.id} · ${kinds[i.kind] || i.kind}`;
        const meta = document.createElement('small');
        meta.textContent = `${i.extinguishing ? '熄灭中' : i.status} · ${i.hits} 次观测`;
        top.append(title, meta);
        b.append(top);
        b.onclick = () => ui.focus(i.position);
        return b;
      }),
    );

    renderEvents(m);
    renderShellSummary();
  }

  function resetKeys() {
    lastEventsKey = '';
    lastAllocsKey = '';
    lastBriefingKey = '';
  }
  return { progress, renderEvents, renderBriefing, jumpToEvent, resetKeys };
};
