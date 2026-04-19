// Popup script — Firefox Android compatible
// Wrapped fully in DOMContentLoaded + try/catch to prevent silent crashes

(function () {
  'use strict';

  // Firefox natively supports browser.* — no polyfill needed in popup
  // Fallback to chrome for Chromium-based browsers
  const api = (typeof browser !== 'undefined' && browser.storage) ? browser : chrome;

  let sessionStats = { sent: 0, wins: 0, losses: 0 };
  let isEnabled = true;

  // ── Safe DOM helper — never crashes if element missing ────────────────────

  function el(id) { return document.getElementById(id); }

  function showMsg(elId, text, type) {
    try {
      const node = el(elId);
      if (!node) return;
      node.textContent = text;
      node.className = 'msg ' + type;
      node.style.display = 'block';
    } catch (e) {}
  }

  function updateStatus(secret, url, enabled) {
    try {
      const dot  = el('statusDot');
      const text = el('statusText');
      const btn  = el('toggleBtn');
      if (!dot || !text || !btn) return;

      if (!secret || !url) {
        dot.className = 'status-dot warn';
        text.textContent = 'Not configured — paste your secret below';
        btn.textContent = '—';
        btn.className = 'toggle-btn';
        return;
      }

      isEnabled = (enabled !== false);
      btn.textContent = isEnabled ? 'ON' : 'OFF';
      btn.className = 'toggle-btn' + (isEnabled ? ' active' : '');
      dot.className = isEnabled ? 'status-dot ok' : 'status-dot error';
      text.textContent = isEnabled
        ? 'Active — watching for results'
        : 'Disabled — tap ON to resume';
    } catch (e) {}
  }

  function updateStats() {
    try {
      el('statSent').textContent    = sessionStats.sent;
      el('statWins').textContent    = sessionStats.wins;
      el('statLosses').textContent  = sessionStats.losses;
    } catch (e) {}
  }

  // ── Load saved config ──────────────────────────────────────────────────────

  function loadConfig() {
    try {
      api.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled', 'sessionStats'],
        function (data) {
          try {
            if (data.webhookSecret) el('webhookSecret').value = data.webhookSecret;
            if (data.webhookUrl)    el('webhookUrl').value    = data.webhookUrl;
            if (data.sessionStats)  { sessionStats = data.sessionStats; updateStats(); }
            updateStatus(data.webhookSecret, data.webhookUrl, data.enabled);
          } catch (e) {}
        }
      );
    } catch (e) {}
  }

  // ── Save & Connect ─────────────────────────────────────────────────────────

  function setupSaveBtn() {
    const btn = el('saveBtn');
    if (!btn) return;

    btn.addEventListener('click', function () {
      try {
        const secret = (el('webhookSecret').value || '').trim();
        const url    = (el('webhookUrl').value || '').trim().replace(/\/$/, '');

        if (!secret || secret.length < 8) {
          showMsg('saveMsg', 'Secret key is too short', 'error');
          return;
        }
        if (!url.startsWith('http')) {
          showMsg('saveMsg', 'URL must start with https://', 'error');
          return;
        }

        showMsg('saveMsg', 'Testing connection...', 'info');

        fetch(url + '/api/webhook/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret: secret, number: 0, period: 'test' }),
        })
          .then(function (res) { return res.json(); })
          .then(function (data) {
            api.storage.local.set(
              { webhookSecret: secret, webhookUrl: url, enabled: true },
              function () {
                showMsg('saveMsg', 'Connected! Extension is now active.', 'ok');
                updateStatus(secret, url, true);
              }
            );
          })
          .catch(function (err) {
            showMsg('saveMsg', 'Cannot reach server: ' + err.message, 'error');
          });
      } catch (e) {
        showMsg('saveMsg', 'Error: ' + e.message, 'error');
      }
    });
  }

  // ── Toggle ON/OFF ──────────────────────────────────────────────────────────

  function setupToggleBtn() {
    const btn = el('toggleBtn');
    if (!btn) return;

    btn.addEventListener('click', function () {
      try {
        api.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'], function (data) {
          if (!data.webhookSecret || !data.webhookUrl) return;
          const newEnabled = !isEnabled;
          api.storage.local.set({ enabled: newEnabled }, function () {
            updateStatus(data.webhookSecret, data.webhookUrl, newEnabled);
          });
        });
      } catch (e) {}
    });
  }

  // ── Manual number buttons ──────────────────────────────────────────────────

  function setupManualBtns() {
    const container = el('manualBtns');
    if (!container) return;

    for (let i = 0; i <= 9; i++) {
      (function (num) {
        const btn = document.createElement('button');
        btn.textContent = num;
        btn.className = 'num-btn';
        btn.addEventListener('click', function () {
          sendManual(num);
        });
        container.appendChild(btn);
      })(i);
    }
  }

  function sendManual(number) {
    try {
      api.storage.local.get(['webhookSecret', 'webhookUrl'], function (data) {
        if (!data.webhookSecret || !data.webhookUrl) {
          showMsg('manualMsg', 'Save your config first', 'info');
          return;
        }

        fetch(data.webhookUrl + '/api/webhook/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret: data.webhookSecret, number: number, period: null }),
        })
          .then(function (res) { return res.json(); })
          .then(function (result) {
            sessionStats.sent++;
            if (result.won === true)  sessionStats.wins++;
            if (result.won === false) sessionStats.losses++;
            api.storage.local.set({ sessionStats: sessionStats });
            updateStats();

            if (result.won === true)       showMsg('manualMsg', 'WIN! Result ' + number + ' sent to bot', 'ok');
            else if (result.won === false) showMsg('manualMsg', 'LOSS — Result ' + number + ' sent to bot', 'error');
            else                           showMsg('manualMsg', 'Result ' + number + ' sent to bot', 'info');
          })
          .catch(function (err) {
            showMsg('manualMsg', 'Error: ' + err.message, 'error');
          });
      });
    } catch (e) {}
  }

  // ── Listen for stats changes from background ───────────────────────────────

  function setupStorageListener() {
    try {
      api.storage.onChanged.addListener(function (changes) {
        if (changes.sessionStats) {
          sessionStats = changes.sessionStats.newValue;
          updateStats();
        }
      });
    } catch (e) {}
  }

  // ── Init ───────────────────────────────────────────────────────────────────

  document.addEventListener('DOMContentLoaded', function () {
    try {
      loadConfig();
      setupSaveBtn();
      setupToggleBtn();
      setupManualBtns();
      setupStorageListener();
    } catch (e) {
      // Last-resort: show error in body so user knows something went wrong
      document.body.innerHTML = '<div style="padding:20px;color:red;font-family:monospace;">Popup error: ' + e.message + '</div>';
    }
  });

})();
