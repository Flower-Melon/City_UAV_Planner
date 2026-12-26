'use strict';
// 城市 / 森林共用分隔线（12-19 从城市 workspace.js、airsim.js 抽出，逻辑未改）。
// 拖动或方向键调整，双击（Enter / Home）恢复默认，结果存本机 localStorage。
window.UavSplitters = (() => {
  // 按下分隔线后跟随指针移动；松开时回调 end。
  function drag(splitter, area, event, move, end) {
    if (event.button !== 0) return;
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
    splitter.dataset.dragging = ''; area.dataset.resizing = '';
    const finish = () => {
      splitter.removeEventListener('pointermove', move);
      splitter.removeEventListener('pointerup', finish); splitter.removeEventListener('pointercancel', finish);
      delete splitter.dataset.dragging; delete area.dataset.resizing;
      end();
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', finish); splitter.addEventListener('pointercancel', finish);
  }

  // 宽屏左栏 / 右栏宽度。columns: [{splitter, element, name: CSS 变量, key, min, max, sign}]；
  // 主视图至少留 stageMin px；只在 wide 媒体查询成立时写入宽度。
  function columns({workspace, columns, wide, stageMin = 520}) {
    function setColumn(column, width, save) {
      if (Number.isFinite(width)) {
        const others = columns.filter(item => item !== column).reduce((sum, item) => sum + item.element.getBoundingClientRect().width, 0);
        const room = workspace.clientWidth - others - stageMin;
        width = Math.round(Math.max(column.min, Math.min(width, column.max, room)));
      }
      column.width = Number.isFinite(width) ? width : null;
      if (column.width === null || !wide.matches) workspace.style.removeProperty(column.name);
      else workspace.style.setProperty(column.name, column.width + 'px');
      column.splitter.setAttribute('aria-valuenow', String(Math.round(column.element.getBoundingClientRect().width)));
      if (save) {
        try {
          if (column.width === null) localStorage.removeItem(column.key);
          else localStorage.setItem(column.key, String(column.width));
        } catch {}
      }
    }
    for (const column of columns) {
      const {splitter} = column;
      splitter.addEventListener('pointerdown', event => {
        const startX = event.clientX, startWidth = column.element.getBoundingClientRect().width;
        drag(splitter, workspace, event,
          moved => setColumn(column, startWidth + column.sign * (moved.clientX - startX), false),
          () => setColumn(column, column.width ?? NaN, true));
      });
      splitter.addEventListener('dblclick', () => setColumn(column, NaN, true));
      splitter.addEventListener('keydown', event => {
        const step = (event.shiftKey ? 64 : 16) * column.sign, current = column.element.getBoundingClientRect().width;
        if (event.key === 'ArrowLeft') setColumn(column, current - step, true);
        else if (event.key === 'ArrowRight') setColumn(column, current + step, true);
        else if (event.key === 'Home' || event.key === 'Enter') setColumn(column, NaN, true);
        else return;
        event.preventDefault();
      });
    }
    const restore = () => {
      for (const column of columns) {
        let saved = NaN;
        try { saved = Number(localStorage.getItem(column.key) || NaN); } catch {}
        setColumn(column, saved, false);
      }
    };
    wide.addEventListener('change', restore);
    window.addEventListener('resize', restore);
    restore();
  }

  // 主视图放大机载画面后，地图占比（写 content 的 --stage-map-share）。默认地图 1/3，地图至少 mapMin px、画面至少 restMin px。
  function share({splitter, content, key, fallback = 1 / 3, mapMin = 240, restMin = 360}) {
    let value = null;
    function set(next, save) {
      const width = content.clientWidth;
      if (Number.isFinite(next) && width > 0) next = Math.min(Math.max(next, mapMin / width), Math.max(mapMin / width, 1 - restMin / width));
      value = Number.isFinite(next) ? next : null;
      if (value === null) content.style.removeProperty('--stage-map-share');
      else content.style.setProperty('--stage-map-share', `${(value * 100).toFixed(2)}%`);
      splitter.setAttribute('aria-valuenow', String(Math.round((value ?? fallback) * 100)));
      if (!save) return;
      try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value.toFixed(4));
      } catch {}
    }
    splitter.addEventListener('pointerdown', event => {
      const rect = content.getBoundingClientRect();
      drag(splitter, content, event,
        moved => set((moved.clientX - rect.left) / rect.width, false),
        () => set(value ?? NaN, true));
    });
    splitter.addEventListener('dblclick', () => set(NaN, true));
    splitter.addEventListener('keydown', event => {
      const step = event.shiftKey ? 0.1 : 0.02, current = value ?? fallback;
      if (event.key === 'ArrowLeft') set(current - step, true);
      else if (event.key === 'ArrowRight') set(current + step, true);
      else if (event.key === 'Home' || event.key === 'Enter') set(NaN, true);
      else return;
      event.preventDefault();
    });
    try { const saved = Number(localStorage.getItem(key)); if (saved > 0 && saved < 1) set(saved, false); } catch {}
    return {set};
  }

  return {columns, share};
})();
