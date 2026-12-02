'use strict';

(() => {
  const phases = {planning: '正在规划', dispatching: '正在派发', clarification: '等待补充', preview: '待确认范围',
    planning_failed: '启动失败', running: '巡查中', completed: '巡查结束', failed: '部分任务未完成',
    uncertain: '执行状态待确认', observation: '场景观测', cancelled: '已取消',
    resetting: '正在复位', reset_failed: '复位待确认'};
  const clock = new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
  const dateTime = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'medium', timeStyle: 'medium', hour12: false});
  const $ = id => document.getElementById(id);
  const items = new Map();
  const recent = $('briefing-events'), earlier = $('briefing-earlier'), archive = $('briefing-archive');
  const reviewQueue = $('briefing-review-queue'), reviewItems = $('briefing-review-items');
  const stageReview = $('stage-review');
  const historyDialog = $('briefing-history-dialog'), historySelect = $('briefing-history-session');
  const historyReports = $('briefing-history-reports'), historyStatus = $('briefing-history-status');
  const historyCards = new Map();
  let historyRequest = 0, shownHistory, outputVersion;
  let session, historySession;
  let reportRevision;
  let cases = [];
  let aliases = {};

  function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function action(label, handler, className = '') {
    const button = element('button', className, label);
    button.type = 'button';
    button.onclick = handler;
    return button;
  }

  function updateReview(view, item) {
    const sessionId = session;
    const key = item.review ? `${sessionId}:${item.id}:${item.event_id}` : null;
    if (view.reviewKey === key) return;
    view.reviewKey = key;
    view.openManualReview = null;
    view.review.replaceChildren();
    if (!key) return;
    const manual = item.review_mode === 'manual';
    const submit = async (status, ...buttons) => {
      for (const button of buttons) button.disabled = true;
      status.textContent = '正在提交。';
      status.classList.remove('briefing-warning');
      try {
        const response = await fetch('/api/llm/briefing/action', {
          method: 'POST', headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(45000),
          body: JSON.stringify({session_id: sessionId, case_id: item.id, event_id: item.event_id,
            ...(manual && {confirmation: 'manual'})})
        });
        const result = await response.json();
        if (!response.ok) throw Error(result.error || '暂时无法提交，请查看通报。');
        status.textContent = '已确认派机，进展将在本卡片更新。';
        if (result.pursuit) window.pursuitView?.open(result.pursuit);
        window.dispatchEvent(new Event('mission:action'));
        return true;
      } catch (error) {
        status.textContent = error.name === 'TimeoutError' ? '提交状态待确认，请查看本卡片的最新进展。' : error.message;
        status.classList.add('briefing-warning');
        for (const button of buttons) button.disabled = false;
        return false;
      }
    };
    if (manual) {
      view.openManualReview = () => {
        view.manual = true;
        const footer = element('div', 'briefing-actions briefing-review briefing-image-review');
        const status = element('p', '', '请核对原图中的目标和处置方式。');
        status.setAttribute('role', 'status');
        const confirm = action('人工确认' + item.review, async () => {
          if (await submit(status, confirm) && footer.isConnected && dialog.open) dialog.close();
        }, 'briefing-confirm');
        confirm.disabled = true;
        footer.append(status, confirm);
        const {dialog, image} = showPersonPhoto(item, footer);
        void image.decode().then(() => {
          image.parentElement.style.setProperty('--review-image-ratio', image.naturalWidth / image.naturalHeight);
          confirm.disabled = false;
        }, () => {
          status.textContent = '原图加载失败，请重新打开照片。';
          status.classList.add('briefing-warning');
        });
      };
      return;
    }
    if (item.kind === 'vehicle') {
      const status = element('p', 'briefing-meta');
      status.setAttribute('role', 'status');
      const start = action('开始追踪', () => void submit(status, start), 'briefing-confirm');
      view.review.append(start, status);
      return;
    }
    const open = action('审阅建议', () => {
      view.manual = true;
      const status = element('p', 'briefing-meta', '核对卡片中的证据和位置后确认派机。');
      status.setAttribute('role', 'status');
      const cancel = action('稍后决定', () => { view.review.replaceChildren(open); open.focus(); });
      const confirm = action('确认' + item.review, () => void submit(status, confirm, cancel), 'briefing-confirm');
      const buttons = element('div', 'briefing-actions');
      buttons.append(confirm, cancel);
      view.review.replaceChildren(status, buttons);
      confirm.focus();
    });
    view.review.append(open);
  }

  function showItem(key) {
    const view = items.get(aliases[key] || key);
    if (!view) return false;
    const item = view.card;
    view.manual = true;
    if (earlier.contains(item)) archive.open = true;
    if (view.expandable) item.open = true;
    view.heading.focus({preventScroll: true});
    item.scrollIntoView({block: 'nearest'});
    return true;
  }

  function photo(entry, lazy = false) {
    const frame = element('div', 'llm-anomaly-image');
    const image = element('img');
    image.alt = entry.description || entry.title;
    if (lazy) image.loading = 'lazy';
    image.src = entry.image.url;
    frame.append(image);
    if (entry.image.bbox) {
      const [left, top, right, bottom] = entry.image.bbox;
      const box = element('div', 'llm-anomaly-box');
      box.classList.toggle('llm-anomaly-area', entry.image.bbox_source === 'frame_projection');
      Object.assign(box.style, {left: left / 10 + '%', top: top / 10 + '%',
        width: (right - left) / 10 + '%', height: (bottom - top) / 10 + '%'});
      frame.append(box);
    }
    return frame;
  }

  function showPersonPhoto(entry, footer = null) {
    const dialog = $('llm-image-dialog');
    const frame = photo(entry);
    dialog.querySelector('h2').textContent = entry.title;
    $('llm-image-detail').replaceChildren(frame, element('p', '', personDescription(entry)), ...(footer ? [footer] : []));
    dialog.showModal();
    return {dialog, image: frame.querySelector('img')};
  }

  function personDescription(entry) {
    const modelReviewed = entry.visual_status === 'confirmed' || entry.review_mode === 'manual' || entry.action?.confirmation === 'manual';
    return modelReviewed ? '视觉判断 · ' + entry.description : entry.description;
  }

  function personEvidence(entry, view) {
    const body = element('div', 'briefing-person');
    if (entry.image?.url) {
      const label = entry.review_mode === 'manual' ? '查看原图并复核' : '查看原图';
      const preview = action(label, () => {
        if (view.openManualReview) view.openManualReview();
        else showPersonPhoto(entry);
      });
      preview.className = 'briefing-photo';
      preview.setAttribute('aria-label', label);
      preview.replaceChildren(photo(entry, true), element('span', '', label));
      body.append(preview);
    }
    const source = [entry.image?.drone, entry.image?.at && '发现于 ' + clock.format(entry.image.at)].filter(Boolean).join(' · ');
    if (source) body.append(element('p', 'briefing-meta', source));
    if (entry.description) body.append(element('p', '', personDescription(entry)));
    if (entry.location_error) body.append(element('p', 'briefing-warning', entry.location_error));
    if (entry.action?.drone) body.append(element('p', 'briefing-meta', `执行无人机 ${entry.action.drone}`));
    if (entry.action?.error) body.append(element('p', 'briefing-warning', entry.action.error));
    const actions = element('div', 'briefing-actions');
    if (entry.position)
      actions.append(action('地图定位', () => window.liveMap.centerEvidence(entry.position, entry.id)));
    else if (entry.zone)
      actions.append(action('查看巡查区域', () => {
        window.liveMap.selectZone(entry.zone, true);
        window.dispatchEvent(new Event('workspace:show-map'));
      }));
    body.append(actions);
    return body;
  }

  function makeItem(item) {
    const expandable = !!(item.isCase || item.detail || item.zone);
    const card = element(expandable ? 'details' : 'article', 'briefing-item');
    const heading = element(expandable ? 'summary' : 'div', 'briefing-item-heading');
    if (!expandable) heading.tabIndex = -1;
    const name = element('span', 'briefing-item-title');
    const meta = element('span', 'briefing-item-meta');
    const time = element('time');
    const subject = element('span', 'briefing-item-subject');
    subject.append(name, meta);
    heading.append(subject, time);
    const body = element('div', 'briefing-item-body');
    const evidence = element('div', 'briefing-item-evidence');
    const note = element('p', 'briefing-case-note');
    const review = element('div', 'briefing-actions briefing-review');
    body.append(evidence, note, review);
    card.append(heading);
    if (expandable) card.append(body);
    card.dataset.kind = item.kind;
    const view = {card, heading, expandable, name, meta, time, evidence, note, review, manual: false};
    if (expandable) heading.addEventListener('click', () => { view.manual = true; });
    return view;
  }

  function updateItem(view, item) {
    view.name.textContent = item.title;
    view.time.dateTime = new Date(item.at).toISOString();
    view.time.textContent = clock.format(item.at);
    view.meta.textContent = item.isCase ? [item.where, item.action?.confirmation === 'manual' && '人工确认',
      item.action?.label, item.pursuit?.title || item.status]
      .filter(Boolean).join(' · ') : item.meta || '';
    view.meta.hidden = !view.meta.textContent;
    const evidence = view.evidence;
    if (!item.isCase) {
      evidence.replaceChildren(...(item.detail ? [element('p', '', item.detail)] : []));
      if (item.zone) {
        const actions = element('div', 'briefing-actions');
        actions.append(action('地图定位', () => {
          window.liveMap.selectZone(item.zone, true);
          window.dispatchEvent(new Event('workspace:show-map'));
        }));
        evidence.append(actions);
      }
      return;
    }
    if (item.kind === 'person') {
      evidence.replaceChildren(personEvidence(item, view));
    } else {
      const contents = [];
      if (item.record) {
        if (!view.traffic || view.trafficId !== item.target_id) {
          view.traffic = window.createTrafficEvidence();
          view.trafficId = item.target_id;
        }
        view.traffic.update(item);
        contents.push(view.traffic.element);
      }
      const actions = element('div', 'briefing-actions');
      if (item.pursuit) {
        contents.push(element('p', item.pursuit.error ? 'briefing-warning' : 'briefing-pursuit',
          [item.pursuit.title, item.pursuit.error].filter(Boolean).join(' · ')));
        if (item.pursuit.latest) {
          const camera = action('查看追踪镜头', null);
          camera.dataset.openPursuit = '';
          actions.append(camera);
        }
      } else if (item.escaped_at && item.record) {
        contents.push(element('p', 'briefing-pursuit', '已启动逃逸演示'));
      }
      if (!item.record && item.position)
        actions.append(action('地图定位', () => window.liveMap.centerEvidence(item.position, item.id)));
      if (!item.record && item.target_id)
        actions.append(action('查看场景目标', () => window.dispatchEvent(
          new CustomEvent('abnormal:select', {detail: {id: item.target_id}}))));
      if (actions.children.length) contents.push(actions);
      evidence.replaceChildren(...contents);
    }
    if (item.history.length > 1) {
      const history = element('details', 'briefing-case-history');
      history.append(element('summary', '', '状态记录'));
      const list = element('ol');
      for (const event of item.history) {
        const row = element('li');
        row.append(element('time', '', clock.format(event.at)), element('span', '', event.title));
        list.append(row);
      }
      history.append(list);
      evidence.append(history);
    }
  }

  function place(container, rows) {
    const wanted = new Set(rows);
    for (const child of [...container.children]) if (!wanted.has(child)) child.remove();
    rows.forEach((row, index) => {
      if (container.children[index] !== row) container.insertBefore(row, container.children[index] || null);
    });
  }

  function awaitingReview(item) {
    return !!item.review || !item.action && ['pending', 'unconfirmed'].includes(item.visual_status);
  }

  function renderTimeline(feed) {
    cases = feed.cases || [];
    aliases = feed.aliases || {};
    for (const [original, canonical] of Object.entries(aliases)) {
      if (items.has(original) && !items.has(canonical)) {
        items.set(canonical, items.get(original));
        items.delete(original);
      }
    }
    const flow = (feed.events || []).filter(event => !event.subject)
      .map(event => ({...event, key: 'event:' + event.id, sequence: event.id}));
    const active = item => item.pursuit?.latest && item.pursuit.active ? 1 : 0;
    const priority = item => active(item) ? 2 : awaitingReview(item) ? 1 : 0;
    const records = [...cases.map(entry => ({...entry, key: entry.id, sequence: entry.event_id, isCase: true})), ...flow]
      .sort((a, b) => priority(b) - priority(a) || b.sequence - a.sequence);
    const keys = new Set(records.map(item => item.key));
    for (const [key, view] of items) {
      if (!keys.has(key)) { view.card.remove(); items.delete(key); }
    }
    const latestCase = records.find(item => item.isCase && !active(item));
    const pending = [], rows = [];
    let firstReview;
    for (const item of records) {
      let view = items.get(item.key);
      if (!view) {
        view = makeItem(item);
        items.set(item.key, view);
      }
      if (view.sequence !== item.sequence || view.latestPursuit !== item.pursuit?.latest || view.captureUrl !== item.alert?.image_url) {
        view.sequence = item.sequence;
        view.latestPursuit = item.pursuit?.latest;
        view.captureUrl = item.alert?.image_url;
        updateItem(view, item);
      }
      const expanded = item === latestCase || !!active(item);
      if (view.expandable && !view.manual && view.card.open !== expanded) view.card.open = expanded;
      const note = item.note || '';
      if (view.note.textContent !== note) view.note.textContent = note;
      view.note.hidden = !note;
      updateReview(view, item);
      if (awaitingReview(item)) {
        firstReview ??= item.key;
        pending.push(view.card);
      } else rows.push(view.card);
    }
    place(reviewItems, pending);
    reviewQueue.hidden = !pending.length;
    stageReview.hidden = reviewQueue.hidden;
    setText('stage-review', pending.length ? `待核验 ${pending.length}` : '');
    stageReview.onclick = firstReview ? () => showItem(firstReview) : null;
    place(recent, rows.slice(0, 6));
    place(earlier, rows.slice(6));
    archive.hidden = rows.length <= 6;
    $('briefing-feed').hidden = !rows.length;
  }

  function setText(id, message) {
    const node = $(id);
    if (node.textContent !== message) node.textContent = message;
  }

  function historyCard(report) {
    const card = element('details', 'briefing-item');
    const heading = element('summary', 'briefing-item-heading');
    const stamp = element('time', '', dateTime.format(report.at));
    stamp.dateTime = new Date(report.at).toISOString();
    const title = report.kind === 'clarification' ? '补充问题' : '巡查研判';
    heading.append(element('span', 'briefing-item-subject briefing-item-title', title), stamp);
    const body = element('div', 'briefing-item-body');
    body.append(element('p', 'briefing-history-copy', report.summary));
    if (report.next_focus) body.append(element('h3', '', '建议'), element('p', 'briefing-history-copy', report.next_focus));
    if (report.evidence?.length) {
      const list = element('ul');
      for (const event of report.evidence) {
        const details = [event.title, event.meta, event.detail].filter(Boolean).join(' · ');
        list.append(element('li', '', details));
      }
      body.append(element('h3', '', '引用依据'), list);
    }
    const notes = Object.values(report.case_notes || {});
    if (notes.length) {
      const list = element('ul');
      list.append(...notes.map(note => element('li', '', note)));
      body.append(element('h3', '', '补充判断'), list);
    }
    card.append(heading, body);
    return card;
  }

  function renderHistory(id, reports) {
    if (shownHistory !== id) {
      shownHistory = id;
      historyCards.clear();
    }
    const rows = [...reports].reverse().map((report, index) => {
      let card = historyCards.get(report.sequence);
      if (!card) {
        card = historyCard(report);
        card.open = index === 0;
        historyCards.set(report.sequence, card);
      }
      return card;
    });
    place(historyReports, rows);
    historyStatus.textContent = rows.length ? '' : '暂无助手输出。';
    historyStatus.hidden = !!rows.length;
  }

  async function fetchHistory(id) {
    const query = id ? '?' + new URLSearchParams({session_id: id}) : '';
    const response = await fetch('/api/llm/briefing/history' + query, {cache: 'no-store', signal: AbortSignal.timeout(6000)});
    if (!response.ok) throw Error('暂时无法读取助手输出历史。');
    return response.json();
  }

  async function loadHistory(id) {
    const request = ++historyRequest;
    if (!id || id !== shownHistory) {
      historyReports.hidden = true;
      historyStatus.textContent = '正在读取历史输出…';
      historyStatus.hidden = false;
    }
    try {
      if (!id) {
        const {sessions} = await fetchHistory();
        if (request !== historyRequest) return;
        const chosen = sessions.find(entry => entry.id === historySelect.value) ||
          sessions.find(entry => entry.id === historySession) || sessions[0];
        historySelect.replaceChildren(...sessions.map(entry => {
          const instruction = entry.instruction?.trim().replace(/\s+/g, ' ').slice(0, 72) || '场景观测';
          const number = /^[0-9]{6,}$/.test(entry.id) ? `任务 ${entry.id} · ` : '';
          return new Option(`${number}${dateTime.format(entry.at)} · ${instruction}`, entry.id);
        }));
        historySelect.disabled = !chosen;
        id = chosen?.id;
        if (id) historySelect.value = id;
      }
      const {reports} = id ? await fetchHistory(id) : {reports: []};
      if (request !== historyRequest) return;
      renderHistory(id, reports);
      historyReports.hidden = false;
    } catch (error) {
      if (request !== historyRequest) return;
      historyStatus.textContent = error.message;
      historyStatus.hidden = false;
    }
  }

  $('briefing-history-open').onclick = () => { historyDialog.showModal(); void loadHistory(); };
  $('briefing-history-close').onclick = () => historyDialog.close();
  historySelect.onchange = () => { void loadHistory(historySelect.value); };
  historyDialog.addEventListener('close', () => { historyRequest++; });

  function render(feed) {
    const previousHistorySession = historySession;
    historySession = feed.mission_id || feed.session_id;
    if (session !== feed.session_id) {
      session = feed.session_id;
      items.clear();
      reviewItems.replaceChildren();
      recent.replaceChildren();
      earlier.replaceChildren();
      archive.open = false;
      reportRevision = undefined;
    }
    renderTimeline(feed);
    const version = `${historySession || ''}:${feed.report_count || 0}`;
    if (version !== outputVersion) {
      outputVersion = version;
      if (historyDialog.open && (!historySelect.value || historySelect.value === historySession ||
          historySelect.value === previousHistorySession))
        void loadHistory(historySelect.value === historySession ? historySession : undefined);
    }
    const current = $('briefing-current');
    current.hidden = feed.phase === 'idle';
    if (current.hidden) return;
    const report = feed.report;
    const latest = feed.events?.at(-1);
    const phase = phases[feed.phase] || '巡查助手';
    const number = /^[0-9]{6,}$/.test(feed.mission_id) ? `任务 ${feed.mission_id} · ` : '';
    setText('briefing-phase', number + phase);
    setText('briefing-summary', report?.summary || latest?.title || phase);
    $('briefing-advice').hidden = !report?.next_focus;
    setText('briefing-focus', report?.next_focus || '');
    const status = $('briefing-state');
    const statusText = feed.history_error ? '部分助手输出尚未写入文件。' :
      {generating: '正在研判最新变化…', unavailable: '助手暂未生成建议，证据可直接查看。',
        data_error: '最新执行状态暂不可读。'}[feed.status] || '';
    setText('briefing-state', statusText);
    status.hidden = !statusText;
    status.classList.toggle('briefing-warning', !!feed.history_error || !!statusText && feed.status !== 'generating');
    const sources = $('briefing-sources');
    sources.hidden = !report?.evidence.length;
    if (reportRevision !== (report?.revision ?? null)) {
      reportRevision = report?.revision ?? null;
      sources.replaceChildren(...(report?.evidence || []).map(event =>
        action(event.title, () => showItem(event.subject || 'event:' + event.id))));
    }
  }

  const patrolPanel = $('search-coverage');
  const patrolSummary = $('search-coverage-summary');
  const patrolProgress = $('search-coverage-progress');
  const patrolRegions = $('search-coverage-regions');
  const patrolToggle = $('search-coverage-toggle');
  const patrolPreviewLimit = 4;
  const patrolRows = new Map();
  let patrolMissionId, patrolEdges = [], patrolAreas = new Map(), patrolSelectedZone, patrolExpanded = false;
  let patrolRevision;

  function areaStatus(roads) {
    if (roads.length && roads.every(road => road.status === 'covered')) return ['已巡查', 'complete'];
    if (roads.some(road => road.status === 'uncertain')) return ['待确认', 'attention'];
    if (roads.some(road => road.status === 'in_progress')) return ['巡查中', 'active'];
    if (roads.some(road => road.status === 'needs_retry')) return ['待补查', 'attention'];
    if (roads.some(road => road.status === 'assigned')) return ['即将巡查', 'waiting'];
    return ['待巡查', 'waiting'];
  }

  function readAreas(tasks, roads) {
    const result = new Map(tasks.map(task => [task.target.zone_id, {roads: [], photos: []}]));
    for (const road of roads) {
      for (const zone of road.zone_ids) {
        const area = result.get(zone);
        if (!area) continue;
        area.roads.push(road);
        if (road.image_url) area.photos.push(road.image_url);
      }
    }
    for (const area of result.values()) [area.label, area.state] = areaStatus(area.roads);
    return result;
  }

  function setNames() {
    const names = new Map();
    for (const [zone, area] of patrolAreas) {
      area.name = window.liveMap?.getZone(zone)?.properties.name || zone;
      area.shortName = area.name.replace(/\s+\d+_\d+·[\w-]+$/u, '');
      names.set(area.shortName, (names.get(area.shortName) || 0) + 1);
    }
    for (const area of patrolAreas.values())
      if (names.get(area.shortName) > 1) area.shortName = area.name;
  }

  function showPhotos(zone) {
    const area = patrolAreas.get(zone);
    if (!area?.photos.length) return;
    const dialog = $('llm-image-dialog');
    const frame = element('div', 'llm-anomaly-image');
    const image = element('img');
    const actions = element('div', 'briefing-actions patrol-photo-actions');
    let index = 0;
    const previous = action('上一张', () => show(index - 1));
    const next = action('下一张', () => show(index + 1));
    function show(position) {
      index = position;
      image.src = area.photos[index];
      image.alt = area.shortName + '巡查照片';
      previous.disabled = index === 0;
      next.disabled = index === area.photos.length - 1;
    }
    show(0);
    frame.append(image);
    if (area.photos.length > 1) actions.append(previous, next);
    dialog.querySelector('h2').textContent = area.shortName + ' · 巡查照片';
    $('llm-image-detail').replaceChildren(frame, actions);
    dialog.showModal();
  }

  function zoneDetails(container, zoneId) {
    const area = patrolAreas.get(zoneId);
    container.hidden = !area;
    if (!area) {
      container.replaceChildren();
      return;
    }
    const status = element('span', 'patrol-status', '巡查状态 · ' + area.label);
    status.dataset.state = area.state;
    container.replaceChildren(status);
    if (area.photos.length)
      container.append(action('查看巡查照片', () => showPhotos(zoneId), 'briefing-patrol-link'));
  }

  function updateSelection() {
    for (const [zone, row] of patrolRows) {
      const selected = patrolSelectedZone === zone;
      if (selected) row.location.setAttribute('aria-current', 'location');
      else row.location.removeAttribute('aria-current');
      row.photos.hidden = !selected || !patrolAreas.get(zone)?.photos.length;
    }
  }

  function updateVisibility() {
    for (const [index, row] of [...patrolRows.values()].entries())
      row.item.hidden = !patrolExpanded && index >= patrolPreviewLimit;
    patrolToggle.hidden = patrolRows.size <= patrolPreviewLimit;
    patrolToggle.setAttribute('aria-expanded', String(patrolExpanded));
    patrolToggle.textContent = patrolExpanded ? '收起区域' : '查看全部区域';
  }

  function renderPatrolProgress() {
    setNames();
    const selected = document.querySelector('#object-detail .zone-search-coverage');
    if (selected) zoneDetails(selected, selected.dataset.zone);
    patrolPanel.hidden = !patrolAreas.size;
    if (!patrolAreas.size) return;

    const complete = [...patrolAreas.values()].filter(area => area.state === 'complete').length;
    patrolSummary.textContent = complete === patrolAreas.size ? '全部区域已巡查' :
      complete ? '已巡查 ' + complete + ' 个，剩 ' + (patrolAreas.size - complete) + ' 个' : '共 ' + patrolAreas.size + ' 个区域';
    const total = patrolEdges.reduce((sum, edge) => sum + edge.length_m, 0);
    const covered = patrolEdges.reduce((sum, edge) => sum + (edge.status === 'covered' ? edge.length_m : 0), 0);
    patrolProgress.value = total ? covered / total : 0;

    for (const [zone, area] of patrolAreas) {
      let row = patrolRows.get(zone);
      if (!row) {
        const item = element('li');
        const name = element('span', 'briefing-patrol-name');
        const status = element('span', 'patrol-status');
        const location = action('', () => {
          window.liveMap.selectZone(zone, true);
          window.dispatchEvent(new Event('workspace:show-map'));
        }, 'briefing-patrol-row');
        const photos = action('查看巡查照片', () => showPhotos(zone), 'briefing-patrol-link');
        location.append(name, status);
        item.append(location, photos);
        patrolRegions.append(item);
        row = {item, location, name, status, photos};
        patrolRows.set(zone, row);
      }
      row.name.textContent = area.shortName;
      row.location.title = '在地图上定位' + area.name;
      row.status.textContent = area.label;
      row.status.dataset.state = area.state;
    }
    updateVisibility();
    updateSelection();
  }

  patrolToggle.addEventListener('click', () => {
    patrolExpanded = !patrolExpanded;
    updateVisibility();
  });

  window.addEventListener('map:selection', ({detail}) => {
    patrolSelectedZone = detail?.feature?.id;
    const active = patrolRows.get(patrolSelectedZone);
    if (active?.item.hidden) {
      patrolExpanded = true;
      updateVisibility();
    }
    updateSelection();
  });

  window.addEventListener('workspace:mission', ({detail}) => {
    const current = detail?.coverage?.edges || [];
    const key = JSON.stringify(current.map(edge => [edge.id, edge.status, edge.image_url]));
    if (patrolMissionId !== detail?.mission_id || patrolRevision !== key) {
      if (patrolMissionId !== detail?.mission_id) {
        patrolRegions.replaceChildren();
        patrolRows.clear();
        patrolExpanded = false;
      }
      patrolMissionId = detail?.mission_id;
      patrolRevision = key;
      patrolEdges = current;
      patrolAreas = readAreas(current.length ? detail.tasks : [], patrolEdges);
      renderPatrolProgress();
    }
    window.liveMap?.setSearchCoverage(patrolEdges);
  });

  window.addEventListener('map:ready', renderPatrolProgress);

  window.missionBriefingView = {
    focusCase: showItem,
    appendZoneDetails(container, zoneId) {
      const detail = element('div', 'zone-search-coverage');
      detail.dataset.zone = zoneId;
      zoneDetails(detail, zoneId);
      container.append(detail);
    },
    focusTarget(id, forReview = false) {
      if (!id) return false;
      const matches = cases.filter(item => item.target_id === id || item.person_id === id);
      const entry = matches.find(item => item.target_id || item.action || item.pursuit) ||
        matches.find(item => !forReview || awaitingReview(item) || item.visual_status === 'confirmed');
      return !!entry && showItem(entry.id);
    }
  };

  let requestGeneration = 0;
  let pollTimer;
  async function poll() {
    const generation = requestGeneration;
    let interval = 1800;
    try {
      const response = await fetch('/api/llm/briefing', {cache: 'no-store', signal: AbortSignal.timeout(6000)});
      if (!response.ok) throw Error('无法读取巡查通报');
      const feed = await response.json();
      if (generation !== requestGeneration) return;
      render(feed);
      if (!document.hidden && feed.phase !== 'idle') interval = feed.phase === 'running' ? 300 : 800;
    } catch {
      if (generation !== requestGeneration) return;
      const status = $('briefing-state');
      status.textContent = '暂时无法获取新的巡查通报。';
      status.classList.add('briefing-warning');
      status.hidden = false;
    } finally {
      if (generation === requestGeneration) pollTimer = setTimeout(poll, interval);
    }
  }

  window.addEventListener('mission:reset', () => {
    requestGeneration++;
    clearTimeout(pollTimer);
    render({phase: 'idle'});
    if (location.protocol !== 'file:') void poll();
  });
  if (location.protocol !== 'file:') void poll();
})();
