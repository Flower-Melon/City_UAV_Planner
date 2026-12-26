'use strict';
// 右栏页签（机队 / 场景编辑 / 火情）、顶栏跳转按钮、全屏工作台（原 workspace.js，12-19 拆出，逻辑未改）。
// 进入 / 离开场景编辑会切换地图工具，所以页签类要用到工作台里的场景函数，由 ctx 传入。
window.forestDock = function (ctx) {
  const { $, all, state, ui, compact, active, hasArea, message, sceneTools, tool, setMode, renderMarks, stopSceneStream, commandIdleMessage, enable } = ctx;

  class WorkspaceDock {
    constructor() {
      this.content = $('workspace-dock-content');
      this.toggle = $('workspace-dock-toggle'); // 12-19 新布局右栏常开，已无此按钮
      this.tabs = [...document.querySelectorAll('.workspace-tabs [role="tab"]')];
      this.active = this.tabs.find((t) => t.getAttribute('aria-selected') === 'true') || this.tabs[0];
      this.interacted = false;
      this.toggle?.addEventListener('click', () => {
        this.interacted = true;
        this.setOpen(this.content.hidden);
      });
      for (const [index, tab] of this.tabs.entries()) {
        tab.addEventListener('click', () => this.show(tab));
        tab.addEventListener('keydown', (event) => {
          const size = this.tabs.length;
          const next = {
            ArrowLeft: (index + size - 1) % size,
            ArrowRight: (index + 1) % size,
            Home: 0,
            End: size - 1,
          }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          this.show(this.tabs[next]);
          this.tabs[next].focus();
        });
      }
      window.addEventListener('workspace:sync-dock', () => this.syncPanels());
      this.syncHeaderTabs();
    }

    syncHeaderTabs() {
      const open = !this.content.hidden;
      for (const button of all('.stage-actions [data-workspace-tab]')) {
        button.setAttribute('aria-pressed', String(open && this.active?.id === button.dataset.workspaceTab));
      }
    }

    syncPanels() {
      const open = !this.content.hidden;
      for (const item of this.tabs) {
        const isCurrent = item === this.active;
        const panel = $(item.getAttribute('aria-controls'));
        if (panel && !$('camera-dialog').contains(panel)) panel.hidden = !open || !isCurrent;
      }
    }

    show(tab) {
      if (!tab || tab.disabled) return;
      this.interacted = true;
      this.setOpen(true, tab);
      if (compact.matches) this.content.scrollIntoView({ block: 'nearest' });
    }

    setOpen(open, tab = this.active) {
      // 新布局右栏常开：原来"收起面板"的地方改为切回机队页（机载画面在机队页顶部）。
      if (!open && !this.toggle) {
        open = true;
        tab = $('fleet-tab');
      }
      if (open && tab?.id === 'scene-tab' && (ctx.saving || ctx.resetting)) return;
      const changed = this.content.hidden !== !open || tab !== this.active;
      this.active = tab;
      this.content.hidden = !open;
      this.toggle?.setAttribute('aria-expanded', String(open));
      if (this.toggle) this.toggle.querySelector('span').textContent = open ? '收起工具面板' : '展开工具面板';
      for (const item of this.tabs) {
        const isCurrent = item === tab;
        item.setAttribute('aria-selected', String(isCurrent));
        item.tabIndex = isCurrent ? 0 : -1;
      }
      this.syncPanels();
      this.syncHeaderTabs();
      const wantsScene = open && tab?.id === 'scene-tab';
      if (wantsScene && state.mode !== 'command') setMode('command');
      const wasScene = state.sceneEditing;
      state.sceneEditing = wantsScene && state.mode === 'command';
      if (state.sceneEditing && !wasScene) {
        if (active()) {
          if (state.tool !== 'pan') tool('pan');
        } else if (!state.sceneLocked && hasArea() && ctx.online && !sceneTools.includes(state.tool) && state.tool === 'pan')
          tool('fire');
        else if ((state.sceneLocked || !hasArea() || !ctx.online) && sceneTools.includes(state.tool)) tool('pan');
        renderMarks();
        message(
          active()
            ? '任务执行中：可查看火点与烟雾的实时仿真视角，任务期间无法修改场景。'
            : state.sceneLocked
              ? '当前场景已应用并锁定：可查看标记与实时仿真视角，无法再做变更。'
              : !hasArea()
                ? '已进入场景编辑：请先选择或绘制区域，再添加明火或烟雾。'
                : ctx.online
                  ? '已进入场景编辑：点击已划定区域内地图添加火点或烟雾，完成后点击「应用场景」。'
                  : '仿真未连接，请启动仿真后再添加火点或烟雾。',
        );
      } else if (!state.sceneEditing && wasScene) {
        if (state.tool !== 'pan') tool('pan');
        state.selected.clear();
        stopSceneStream();
        if (state.mode === 'command') {
          state.view = ctx.preview || (active() ? ctx.mission : null);
          message(commandIdleMessage());
        }
      }
      $('legend').dataset.legendMode = state.sceneEditing && !active() ? 'scene' : 'mission';
      enable();
      ui.redraw();
      if (changed) {
        window.dispatchEvent(
          new CustomEvent('sidebar:change', {
            detail: { panel: open ? tab.getAttribute('aria-controls') : null },
          }),
        );
      }
    }
  }

  const dock = new WorkspaceDock();

  for (const button of all('[data-workspace-tab]')) {
    button.addEventListener('click', () => {
      const target = $(button.dataset.workspaceTab);
      if (!target || target.disabled) return;
      dock.show(target);
      target.focus();
    });
  }

  for (const button of all('[data-show-task]')) {
    button.addEventListener('click', () => {
      const panel = $('llm-panel');
      panel.querySelector('.mission-body').scrollTop = 0;
      panel.scrollIntoView({ block: 'start' });
      $('mission-title').focus({ preventScroll: true });
    });
  }

  const fullscreen = $('workspace-fullscreen');
  function updateFullscreen() {
    const native = !!document.fullscreenElement;
    const immersive = document.body.classList.contains('workspace-immersive');
    fullscreen.setAttribute('aria-pressed', String(native || immersive));
    const label = native
      ? '退出全屏'
      : immersive
        ? '退出沉浸'
        : document.fullscreenEnabled
          ? '全屏工作台'
          : '沉浸模式';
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

  // 宽屏左栏 / 右栏宽度：拖动分隔线或方向键调整，双击恢复默认；主视图至少留 520 px，宽度存本机（/shared/js/splitters.js，与城市同一套）。
  UavSplitters.columns({
    workspace: document.querySelector('.workspace'),
    wide: matchMedia('(min-width: 1200px)'),
    columns: [
      { splitter: $('mission-splitter'), name: '--mission-w', key: 'forest-layout-mission-w', min: 260, max: 560, sign: 1, element: $('llm-panel') },
      { splitter: $('rail-splitter'), name: '--rail-w', key: 'forest-layout-rail-w', min: 280, max: 640, sign: -1, element: document.querySelector('.workspace-rail') },
    ],
  });

  return dock;
};
