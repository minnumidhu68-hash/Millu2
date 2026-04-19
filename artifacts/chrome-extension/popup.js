// Popup script

let sessionStats = { sent: 0, wins: 0, losses: 0 };
let isEnabled = true;

// ── Helpers ──────────────────────────────────────────────────────────────────

function showMsg(elId, text, type) {
  const el = document.getElementById(elId);
  el.textContent = text;
  el.className = 'msg ' + type;
}

function updateStatus(secret, url, enabled) {
  const dot = document.getElementById('statusDot');
  const text = document.getElementById('statusText');
  const btn = document.getElementById('toggleBtn');

  if (!secret || !url) {
    dot.className = 'status-dot warn';
    text.textContent = 'Not configured — paste your secret below';
    btn.textContent = '—';
    btn.className = 'toggle-btn';
    return;
  }

  isEnabled = enabled !== false;
  btn.textContent = isEnabled ? 'ON' : 'OFF';
  btn.className = 'toggle-btn' + (isEnabled ? ' active' : '');

  if (isEnabled) {
    dot.className = 'status-dot ok';
    text.textContent = 'Active — watching for results';
  } else {
    dot.className = 'status-dot error';
    text.textContent = 'Disabled — click ON to resume';
  }
}

function updateStats() {
  document.getElementById('statSent').textContent = sessionStats.sent;
  document.getElementById('statWins').textContent = sessionStats.wins;
  document.getElementById('statLosses').textContent = sessionStats.losses;
}

// ── Load saved config ────────────────────────────────────────────────────────

chrome.storage.local.get(
  ['webhookSecret', 'webhookUrl', 'enabled', 'sessionStats'],
  (data) => {
    if (data.webhookSecret) {
      document.getElementById('webhookSecret').value = data.webhookSecret;
    }
    if (data.webhookUrl) {
      document.getElementById('webhookUrl').value = data.webhookUrl;
    }
    if (data.sessionStats) {
      sessionStats = data.sessionStats;
      updateStats();
    }
    updateStatus(data.webhookSecret, data.webhookUrl, data.enabled);
  }
);

// ── Save config ───────────────────────────────────────────────────────────────

document.getElementById('saveBtn').addEventListener('click', async () => {
  const secret = document.getElementById('webhookSecret').value.trim();
  const url = document.getElementById('webhookUrl').value.trim().replace(/\/$/, '');

  if (!secret || secret.length < 8) {
    return showMsg('saveMsg', '❌ Secret key is too short', 'error');
  }
  if (!url.startsWith('http')) {
    return showMsg('saveMsg', '❌ URL must start with https://', 'error');
  }

  showMsg('saveMsg', '🔄 Testing connection...', 'info');

  try {
    const res = await fetch(`${url}/webhook/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, number: 0, period: 'test' }),
    });
    const data = await res.json();

    if (res.ok || data.ok !== undefined) {
      chrome.storage.local.set({ webhookSecret: secret, webhookUrl: url, enabled: true }, () => {
        showMsg('saveMsg', '✅ Connected! Extension is now active.', 'ok');
        updateStatus(secret, url, true);
      });
    } else {
      showMsg('saveMsg', '❌ Connection failed: ' + (data.error || 'Unknown error'), 'error');
    }
  } catch (err) {
    showMsg('saveMsg', '❌ Cannot reach server: ' + err.message, 'error');
  }
});

// ── Toggle enable/disable ─────────────────────────────────────────────────────

document.getElementById('toggleBtn').addEventListener('click', () => {
  chrome.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'], (data) => {
    if (!data.webhookSecret || !data.webhookUrl) return;
    const newEnabled = !isEnabled;
    chrome.storage.local.set({ enabled: newEnabled }, () => {
      updateStatus(data.webhookSecret, data.webhookUrl, newEnabled);
    });
  });
});

// ── Manual number buttons ─────────────────────────────────────────────────────

const manualContainer = document.getElementById('manualBtns');
for (let i = 0; i <= 9; i++) {
  const btn = document.createElement('button');
  btn.textContent = i;
  btn.style.cssText = `
    width:36px; height:36px; border-radius:8px; border:none;
    background:#334155; color:#e2e8f0; font-size:14px; font-weight:700;
    cursor:pointer; transition:background 0.15s;
  `;
  btn.addEventListener('mouseenter', () => btn.style.background = '#3b82f6');
  btn.addEventListener('mouseleave', () => btn.style.background = '#334155');
  btn.addEventListener('click', () => sendManual(i));
  manualContainer.appendChild(btn);
}

async function sendManual(number) {
  chrome.storage.local.get(['webhookSecret', 'webhookUrl'], async (data) => {
    if (!data.webhookSecret || !data.webhookUrl) {
      document.getElementById('manualMsg').textContent = '⚠️ Save your config first';
      document.getElementById('manualMsg').style.display = 'block';
      return;
    }

    try {
      const res = await fetch(`${data.webhookUrl}/webhook/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: data.webhookSecret, number, period: null }),
      });
      const result = await res.json();

      sessionStats.sent++;
      if (result.won === true) sessionStats.wins++;
      else if (result.won === false) sessionStats.losses++;
      chrome.storage.local.set({ sessionStats });
      updateStats();

      const msgEl = document.getElementById('manualMsg');
      msgEl.style.display = 'block';
      if (result.won === true) {
        msgEl.className = 'msg ok';
        msgEl.textContent = `🏆 WIN! Result ${number} sent to bot`;
      } else if (result.won === false) {
        msgEl.className = 'msg error';
        msgEl.textContent = `❌ LOSS — Result ${number} sent to bot`;
      } else {
        msgEl.className = 'msg info';
        msgEl.textContent = `✅ Result ${number} sent to bot`;
      }
    } catch (err) {
      const msgEl = document.getElementById('manualMsg');
      msgEl.className = 'msg error';
      msgEl.textContent = '❌ Error: ' + err.message;
      msgEl.style.display = 'block';
    }
  });
}

// ── Update stats from storage changes ────────────────────────────────────────

chrome.storage.onChanged.addListener((changes) => {
  if (changes.sessionStats) {
    sessionStats = changes.sessionStats.newValue;
    updateStats();
  }
});
