'use strict';
(() => {
  const isCity = location.port === '8765';
  const currentScene = isCity ? 'City' : 'Forest';

  // Keep scene tab links on the same host (127.0.0.1 or localhost) inside the app window.
  document.querySelectorAll('a.scene-tab').forEach(link => {
    if (link.getAttribute('aria-current') === 'page') return;
    const targetPort = isCity ? '8775' : '8765';
    const targetPath = isCity ? '/index.html' : '/web/index.html';
    link.href = `http://${location.hostname}:${targetPort}${targetPath}`;
  });

  // Inject styles matching Shared/css/tokens.css
  const style = document.createElement('style');
  style.textContent = `
    .desktop-bar { display: inline-flex; align-items: center; gap: 8px; flex: none; }
    .desktop-btn {
      display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px;
      border: 1px solid var(--line, #2a3b48); border-radius: var(--radius-ctrl, 8px);
      background: var(--bg-3, #172430); color: var(--text-1, #e6eef3);
      font: 500 12px/1 var(--font-ui, "Microsoft YaHei UI", sans-serif);
      cursor: pointer; white-space: nowrap; transition: background .15s, border-color .15s, color .15s;
    }
    .desktop-btn:hover:not(:disabled) { background: var(--bg-4, #1f2f3c); border-color: var(--text-3, #7f93a1); }
    .desktop-btn:disabled { opacity: .65; cursor: wait; }
    .desktop-btn-sim { border-color: #5edbc066; background: var(--accent-soft, #163a36); color: var(--accent, #5edbc0); }
    .desktop-btn-sim:hover:not(:disabled) { background: #1d4c46; border-color: var(--accent, #5edbc0); }
    .desktop-btn-sim[data-running="true"] { border-color: var(--accent, #5edbc0); }
    .desktop-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--text-3, #7f93a1); flex: none; }
    .desktop-dot[data-state="ok"] { background: var(--accent, #5edbc0); }
    .desktop-dot[data-state="warn"] { background: var(--warn, #f2b45a); }
    .desktop-dot[data-state="busy"] { background: var(--info, #6cb6ff); }

    dialog.desktop-modal {
      width: min(500px, calc(100vw - 32px)); padding: 0; border: 1px solid var(--line, #2a3b48);
      border-radius: 12px; background: var(--bg-1, #0e171e); color: var(--text-1, #e6eef3);
      box-shadow: 0 20px 48px #000000aa; font-family: var(--font-ui, "Microsoft YaHei UI", sans-serif);
    }
    dialog.desktop-modal::backdrop { background: #050a0ecc; backdrop-filter: blur(2px); }
    .dm-head { display: flex; align-items: center; justify-content: space-between; padding: 14px 18px; border-bottom: 1px solid var(--line-soft, #22323e); background: var(--bg-2, #111b23); }
    .dm-head h3 { margin: 0; font-size: 15px; font-weight: 600; color: var(--text-1, #e6eef3); }
    .dm-close { width: 28px; height: 28px; border: 0; border-radius: 6px; background: transparent; color: var(--text-2, #a3b4c0); font-size: 18px; cursor: pointer; line-height: 1; }
    .dm-close:hover { background: var(--bg-4, #1f2f3c); color: var(--text-1, #e6eef3); }
    .dm-body { display: grid; gap: 12px; padding: 18px; }
    .dm-field { display: grid; gap: 6px; }
    .dm-field label { font-size: 12px; color: var(--text-2, #a3b4c0); }
    .dm-field input {
      height: 36px; padding: 0 11px; border: 1px solid var(--line, #2a3b48); border-radius: 8px;
      background: var(--bg-3, #172430); color: var(--text-1, #e6eef3); font-size: 13px; outline: none;
    }
    .dm-field input:focus { border-color: var(--accent, #5edbc0); }
    .dm-hint { margin: 0; font-size: 12px; color: var(--text-3, #7f93a1); line-height: 1.5; }
    .dm-msg { margin: 0; min-height: 18px; font-size: 12px; color: var(--accent, #5edbc0); }
    .dm-msg[data-error="true"] { color: var(--danger, #ff9c8a); }
    .dm-foot { display: flex; justify-content: flex-end; gap: 10px; padding: 12px 18px 16px; border-top: 1px solid var(--line-soft, #22323e); }
    .dm-primary {
      height: 34px; padding: 0 16px; border: 0; border-radius: 8px;
      background: var(--accent, #5edbc0); color: var(--accent-ink, #06241e);
      font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .dm-primary:hover:not(:disabled) { background: var(--accent-hover, #8bebd6); }
    .dm-cancel {
      height: 34px; padding: 0 14px; border: 1px solid var(--line, #2a3b48); border-radius: 8px;
      background: var(--bg-3, #172430); color: var(--text-2, #a3b4c0); font-size: 13px; cursor: pointer;
    }
    .dm-cancel:hover { background: var(--bg-4, #1f2f3c); color: var(--text-1, #e6eef3); }
  `;
  document.head.appendChild(style);

  // Build top-bar desktop controls
  const nav = document.querySelector('.scene-switch');
  const header = document.querySelector('.app-header');
  if (!header) return;

  const bar = document.createElement('div');
  bar.className = 'desktop-bar';

  const simBtn = document.createElement('button');
  simBtn.type = 'button';
  simBtn.className = 'desktop-btn desktop-btn-sim';
  const simDot = document.createElement('span');
  simDot.className = 'desktop-dot';
  const simLabel = document.createElement('span');
  simLabel.textContent = '打开仿真场景';
  simBtn.append(simDot, simLabel);

  const cfgBtn = document.createElement('button');
  cfgBtn.type = 'button';
  cfgBtn.className = 'desktop-btn';
  const cfgDot = document.createElement('span');
  cfgDot.className = 'desktop-dot';
  const cfgLabel = document.createElement('span');
  cfgLabel.textContent = '模型设置';
  cfgBtn.append(cfgDot, cfgLabel);

  bar.append(simBtn, cfgBtn);
  if (nav && nav.parentNode === header) {
    nav.insertAdjacentElement('afterend', bar);
  } else {
    header.appendChild(bar);
  }

  // Build Global Model Settings Modal
  const dialog = document.createElement('dialog');
  dialog.className = 'desktop-modal';
  dialog.innerHTML = `
    <div class="dm-head">
      <h3>全局模型设置</h3>
      <button type="button" class="dm-close" aria-label="关闭">&times;</button>
    </div>
    <form class="dm-body" method="dialog">
      <div class="dm-field">
        <label for="dm-key">API Key</label>
        <label><input type="checkbox" id="dm-clear" style="width:auto;height:auto"> 清除已保存的密钥</label>
        <input id="dm-key" type="password" autocomplete="off" placeholder="填写在线模型 API Key" />
      </div>
      <div class="dm-field">
        <label for="dm-url">接口地址</label>
        <input id="dm-url" type="url" required placeholder="https://maas.qianwenaiapi.com/compatible-mode/v1" />
      </div>
      <div class="dm-field">
        <label for="dm-model">规划模型</label>
        <input id="dm-model" type="text" required placeholder="qwen3.8-flash" />
      </div>
      <div class="dm-field">
        <label for="dm-vision">视觉模型（可空）</label>
        <input id="dm-vision" type="text" placeholder="留空时沿用规划模型" />
      </div>
      <p class="dm-hint">此配置对城市巡查和森林救火全局生效，保存后立即应用并加密存储在当前 Windows 账户中。</p>
      <p class="dm-msg" id="dm-msg" role="status"></p>
      <div class="dm-foot">
        <button type="button" class="dm-cancel">取消</button>
        <button type="submit" class="dm-primary">保存设置</button>
      </div>
    </form>
  `;
  document.body.appendChild(dialog);

  const keyInput = dialog.querySelector('#dm-key');
  const clearKey = dialog.querySelector('#dm-clear');
  clearKey.onchange = () => {
    keyInput.disabled = clearKey.checked;
    if (clearKey.checked) keyInput.value = '';
  };
  const urlInput = dialog.querySelector('#dm-url');
  const modelInput = dialog.querySelector('#dm-model');
  const visionInput = dialog.querySelector('#dm-vision');
  const msgEl = dialog.querySelector('#dm-msg');
  const form = dialog.querySelector('form');
  const saveBtn = dialog.querySelector('.dm-primary');
  dialog.querySelector('.dm-close').addEventListener('click', () => dialog.close());
  dialog.querySelector('.dm-cancel').addEventListener('click', () => dialog.close());

  let lastStatus = null;
  const resetButton = document.getElementById(isCity ? 'llm-new-task' : 'reset-all');
  resetButton?.addEventListener('click', event => {
    if (!lastStatus || lastStatus.simBusy || lastStatus.simActive !== currentScene) {
      event.stopImmediatePropagation();
      event.preventDefault();
      alert('请先启动本页仿真并等待机队就绪。');
      void refreshStatus();
    }
  }, true);

  function renderStatus(data) {
    lastStatus = data;
    const runningHere = data.simActive === currentScene;
    const busy = Boolean(data.simBusy);
    simBtn.disabled = busy;
    if (resetButton) {
      resetButton.inert = busy || !runningHere;
      resetButton.style.opacity = resetButton.inert ? '0.5' : '';
      resetButton.title = resetButton.inert ? '请先启动本页仿真并等待机队就绪' : '';
    }
    simBtn.dataset.running = String(runningHere);
    if (busy) {
      simDot.dataset.state = 'busy';
      simLabel.textContent = '正在启动仿真…';
    } else if (runningHere && !data.fleetReady) {
      simDot.dataset.state = 'warn';
      simLabel.textContent = '重试机队连接';
    } else if (runningHere) {
      simDot.dataset.state = 'ok';
      simLabel.textContent = '仿真场景已打开';
    } else {
      simDot.dataset.state = '';
      simLabel.textContent = '打开仿真场景';
    }
    const ok = Boolean(data.config && data.config.hasApiKey);
    cfgDot.dataset.state = ok ? 'ok' : 'warn';
    cfgBtn.title = ok ? `当前规划模型：${data.config.model}` : '尚未配置 API Key，点击设置';
  }

  async function refreshStatus() {
    try {
      const r = await fetch('/desktop/status', {cache: 'no-store'});
      if (r.ok) renderStatus(await r.json());
    } catch {}
  }

  simBtn.addEventListener('click', async () => {
    if (lastStatus && lastStatus.simActive && lastStatus.simActive !== currentScene) {
      const otherName = lastStatus.simActive === 'City' ? '城市' : '森林';
      if (!confirm(`当前正在运行${otherName}仿真，打开当前场景仿真将先关闭${otherName}仿真，是否继续？`)) return;
    }
    simBtn.disabled = true;
    simDot.dataset.state = 'busy';
    simLabel.textContent = '正在启动仿真…';
    try {
      const r = await fetch('/desktop/sim/launch', {
        method: 'POST',
        headers: {'X-UAV-Desktop': '1'}
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw Error(data.error || '启动仿真失败');
      await refreshStatus();
    } catch (e) {
      alert('打开仿真场景失败：' + e.message);
      await refreshStatus();
    }
  });

  cfgBtn.addEventListener('click', async () => {
    msgEl.textContent = '';
    msgEl.dataset.error = 'false';
    await refreshStatus();
    const cfg = (lastStatus && lastStatus.config) || {};
    keyInput.value = '';
    clearKey.checked = keyInput.disabled = false;
    keyInput.placeholder = cfg.hasApiKey ? `已配置（${cfg.apiKeyMasked}），同一服务可留空，换服务须重新填写` : '填写在线模型 API Key';
    urlInput.value = cfg.baseUrl || 'https://maas.qianwenaiapi.com/compatible-mode/v1';
    modelInput.value = cfg.model || 'qwen3.8-flash';
    visionInput.value = cfg.visionModel || '';
    dialog.showModal();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    msgEl.textContent = '';
    msgEl.dataset.error = 'false';
    saveBtn.disabled = true;
    try {
      const r = await fetch('/desktop/config', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-UAV-Desktop': '1'},
        body: JSON.stringify({
          clearKey: clearKey.checked,
          apiKey: keyInput.value.trim(),
          baseUrl: urlInput.value.trim(),
          model: modelInput.value.trim(),
          visionModel: visionInput.value.trim()
        })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw Error(data.error || '保存失败');
      await refreshStatus();
      // On Forest page, refresh displayed model badge immediately if present.
      const modelBadge = document.getElementById('model');
      if (modelBadge && data.config && data.config.model) {
        modelBadge.textContent = data.config.hasApiKey ? data.config.model : '未配置密钥';
      }
      msgEl.textContent = '已保存并全局生效';
      setTimeout(() => { if (dialog.open) dialog.close(); }, 450);
    } catch (e) {
      msgEl.dataset.error = 'true';
      msgEl.textContent = e.message;
    } finally {
      saveBtn.disabled = false;
    }
  });

  refreshStatus();
  setInterval(refreshStatus, 3000);
})();
