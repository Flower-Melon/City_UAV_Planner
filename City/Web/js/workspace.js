'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const compact = matchMedia('(max-width: 760px)');
  const stage = $('workspace-stage');
  const input = $('llm-instruction');
  const fullscreen = $('workspace-fullscreen');
  let awaitingStartupMission = true, startAtSchool = false, mapUsed = false;

  // 右栏标签页：机队 / 演示场景 / 地图对象，始终展开。
  class WorkspaceRail {
    constructor() {
      this.content = document.querySelector('.workspace-rail');
      this.tabs = [...document.querySelectorAll('.workspace-tabs [role="tab"]')];
      this.active = this.tabs.find(tab => tab.getAttribute('aria-selected') === 'true');
      for (const [index, tab] of this.tabs.entries()) {
        tab.addEventListener('click', () => this.show(tab));
        tab.addEventListener('keydown', event => {
          const size = this.tabs.length;
          const next = {ArrowLeft: (index + size - 1) % size, ArrowRight: (index + 1) % size,
            Home: 0, End: size - 1}[event.key];
          if (next === undefined) return;
          event.preventDefault();
          this.show(this.tabs[next]);
          this.tabs[next].focus();
        });
      }
    }

    show(tab) {
      const changed = tab !== this.active;
      this.active = tab;
      for (const item of this.tabs) {
        const active = item === tab;
        item.setAttribute('aria-selected', String(active));
        item.tabIndex = active ? 0 : -1;
        $(item.getAttribute('aria-controls')).hidden = !active;
      }
      if (compact.matches) this.content.scrollIntoView({block: 'nearest'});
      if (changed) window.dispatchEvent(new CustomEvent('sidebar:change', {
        detail: {panel: tab.getAttribute('aria-controls')}
      }));
    }
  }

  const dock = new WorkspaceRail();

  // 地图右上角的图层浮层。
  const layerButton = $('stage-layers'), layerPopover = $('layer-popover');
  function setLayersOpen(open) {
    layerPopover.hidden = !open;
    layerButton.setAttribute('aria-expanded', String(open));
  }
  layerButton.addEventListener('click', () => setLayersOpen(layerPopover.hidden));
  document.addEventListener('pointerdown', event => {
    if (!layerPopover.hidden && !layerPopover.contains(event.target) && !layerButton.contains(event.target))
      setLayersOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !layerPopover.hidden) { setLayersOpen(false); layerButton.focus(); }
  });

  // 顶栏任务状态：同步巡查助手里的执行状态文字。
  const missionStatus = $('llm-status'), missionPill = $('workspace-mission');
  function syncMissionPill() {
    missionPill.dataset.state = missionStatus.dataset.state || 'idle';
    $('workspace-mission-text').textContent = missionStatus.textContent.trim() || '等待任务';
  }
  new MutationObserver(syncMissionPill).observe(missionStatus,
    {attributes: true, attributeFilter: ['data-state'], childList: true, characterData: true, subtree: true});
  syncMissionPill();

  function openSchoolOverview() {
    if (!startAtSchool || mapUsed || !window.liveMap.isReady()) return;
    startAtSchool = false;
    window.liveMap.showSchoolOverview();
  }
  const markMapUsed = () => { mapUsed = true; };
  stage.addEventListener('pointerdown', markMapUsed, {once: true});
  stage.addEventListener('wheel', markMapUsed, {once: true, passive: true});
  window.addEventListener('map:ready', openSchoolOverview);

  function fillTask(instruction, zoneId) {
    if (input.disabled) return;
    if (zoneId) window.liveMap.selectZone(zoneId, true);
    input.value = instruction;
    input.focus();
  }

  document.querySelectorAll('[data-show-task]').forEach(button => {
    button.addEventListener('click', () => {
      $('llm-panel').querySelector('.mission-body').scrollTop = 0;
      $('llm-panel').scrollIntoView({block: 'start'});
      const target = button.hasAttribute('data-focus-instruction') && !input.disabled ? input : $('mission-title');
      target.focus({preventScroll: true});
    });
  });

  document.querySelectorAll('[data-workspace-tab]').forEach(button => {
    button.addEventListener('click', () => {
      const tab = $(button.dataset.workspaceTab);
      dock.show(tab);
      tab.focus();
    });
  });
  $('task-presets').querySelectorAll('[data-instruction]').forEach(button => {
    button.addEventListener('click', () => fillTask(button.dataset.instruction, button.dataset.zone));
  });
  $('task-use-selection').addEventListener('click', () => {
    const zone = window.liveMap.selectedZone();
    if (zone) fillTask(`巡查${zone.properties.name}所在区域。`);
  });

  window.addEventListener('map:selection', ({detail: {feature}}) => {
    markMapUsed();
    const selection = $('stage-selection');
    selection.hidden = !feature;
    selection.textContent = feature?.properties.name ?? '';
    const zone = window.liveMap.selectedZone();
    $('task-use-selection').hidden = !zone;
    $('task-selection-name').textContent = zone?.properties.name ?? '';
  });
  $('stage-follow').addEventListener('click', () => window.liveMap.followPursuit());
  window.addEventListener('workspace:show-map', () => {
    if (compact.matches) stage.scrollIntoView({block: 'center'});
  });

  window.addEventListener('workspace:mission', ({detail}) => {
    window.liveMap.setMissionZones(detail?.tasks.map(task => task.target.zone_id) ?? []);
    if (!awaitingStartupMission) return;
    awaitingStartupMission = false;
    const pursuit = detail?.traffic?.pursuit;
    const running = detail && (!['completed', 'failed'].includes(detail.status) ||
      detail.traffic?.active || detail.person_actions_active ||
      pursuit && !['complete', 'failed', 'stopped'].includes(pursuit.status));
    if (running) {
      stage.closest('main').removeAttribute('data-map-home');
      return;
    }
    startAtSchool = true;
    openSchoolOverview();
  });
  window.addEventListener('workspace:pursuit', ({detail}) => {
    const pursuit = detail?.pursuit;
    $('stage-follow').hidden = !pursuit || ['complete', 'failed', 'stopped'].includes(pursuit.status);
  });

  function updateFullscreen() {
    const native = !!document.fullscreenElement;
    const immersive = document.body.classList.contains('workspace-immersive');
    fullscreen.setAttribute('aria-pressed', String(native || immersive));
    const label = native ? '退出全屏' : immersive ? '退出沉浸'
      : document.fullscreenEnabled ? '全屏工作台' : '沉浸模式';
    fullscreen.setAttribute('aria-label', label);
    fullscreen.title = label;
  }

  fullscreen.addEventListener('click', async () => {
    if (document.body.classList.contains('workspace-immersive')) {
      document.body.classList.remove('workspace-immersive');
      updateFullscreen();
      return;
    }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.fullscreenEnabled) await document.documentElement.requestFullscreen();
      else document.body.classList.add('workspace-immersive');
    } catch {
      document.body.classList.add('workspace-immersive');
    }
    updateFullscreen();
  });
  document.addEventListener('fullscreenchange', updateFullscreen);
  updateFullscreen();

  // 宽屏左栏 / 右栏宽度：拖动分隔线或方向键调整，双击（Enter / Home）恢复默认；主视图至少留 520 px，宽度存本机（/shared/js/splitters.js）。
  UavSplitters.columns({
    workspace: document.querySelector('.workspace'),
    wide: matchMedia('(min-width: 1200px)'),
    columns: [
      {splitter: $('mission-splitter'), name: '--mission-w', key: 'city-layout-mission-w', min: 260, max: 560, sign: 1,
        element: $('llm-panel')},
      {splitter: $('rail-splitter'), name: '--rail-w', key: 'city-layout-rail-w', min: 280, max: 640, sign: -1,
        element: document.querySelector('.workspace-rail')},
    ],
  });
})();
