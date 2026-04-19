// Background script (Firefox MV2) — PERSISTENT with retry queue
// persistent:true keeps this script alive even when the 91club tab is closed or
// you switch to another app. Results are queued and retried if the server is
// temporarily unreachable.

const api = typeof browser !== 'undefined' ? browser : chrome;

api.runtime.onInstalled.addListener(() => {
  console.log('[WingoBot] Extension installed/updated');
});

// ── Result retry queue ───────────────────────────────────────────────────────
// If the server can't be reached, results are stored here and retried.

const retryQueue = new Map(); // periodKey -> { webhookUrl, webhookSecret, number, period, attempts, timer }

async function sendToWebhook(webhookUrl, webhookSecret, number, period, attemptCount) {
  attemptCount = attemptCount || 0;
  const periodKey = period ? `p_${period}` : `n_${number}_${Date.now()}`;

  // Note: URL must include /api prefix since Replit routes API under /api
  const url = `${webhookUrl}/api/webhook/result`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: webhookSecret, number, period }),
    });

    const data = await res.json();
    console.log('[WingoBot BG] Result sent OK:', data);

    // Clear any retry entry on success
    if (retryQueue.has(periodKey)) {
      clearTimeout(retryQueue.get(periodKey).timer);
      retryQueue.delete(periodKey);
    }

    const won = data.won;
    showNotification(
      won === true  ? '🏆 WIN! Wingo Bot notified'
      : won === false ? '❌ LOSS — Wingo Bot notified'
      : '🎯 Result sent to Wingo Bot',
      `Number: ${number} | Period: ${period ?? '—'}`
    );

    api.storage.local.get(['sessionStats']).then((d) => {
      const stats = d.sessionStats || { sent: 0, wins: 0, losses: 0 };
      stats.sent++;
      if (won === true) stats.wins++;
      else if (won === false) stats.losses++;
      api.storage.local.set({ sessionStats: stats });
    }).catch(() => {});

    return { ok: true, won: data.won, error: null };

  } catch (err) {
    console.error('[WingoBot BG] Fetch error:', err.message, `(attempt ${attemptCount + 1})`);

    // Retry up to 8 times with exponential backoff (5s, 10s, 20s, 40s, 60s, 60s, 60s, 60s)
    if (attemptCount < 8) {
      const delay = Math.min(5000 * Math.pow(2, attemptCount), 60000);
      console.log(`[WingoBot BG] Retrying in ${delay / 1000}s...`);

      if (attemptCount === 0) {
        showNotification(
          '⚠️ Wingo Bot — Connection Error',
          `Retrying in ${delay / 1000}s... (result ${number} saved)`
        );
      }

      const timer = setTimeout(() => {
        sendToWebhook(webhookUrl, webhookSecret, number, period, attemptCount + 1);
      }, delay);

      retryQueue.set(periodKey, { webhookUrl, webhookSecret, number, period, attempts: attemptCount + 1, timer });
    } else {
      retryQueue.delete(periodKey);
      showNotification(
        '❌ Wingo Bot — Send Failed',
        `Result ${number} could not reach the server. Enter it manually in the bot.`
      );
    }

    return { ok: false, won: null, error: err.message };
  }
}

function showNotification(title, message) {
  try {
    api.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title,
      message,
      priority: 2,
    });
  } catch (e) {
    console.warn('[WingoBot] Notification error:', e);
  }
}

// ── Message handler ──────────────────────────────────────────────────────────

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {

  if (msg.type === 'SEND_RESULT') {
    const { webhookUrl, webhookSecret, number, period } = msg;

    sendToWebhook(webhookUrl, webhookSecret, number, period, 0)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, won: null, error: err.message }));

    return true; // Keep channel open for async sendResponse
  }

  if (msg.type === 'RESULT_SENT') {
    const won = msg.won;
    showNotification(
      won === true  ? '🏆 WIN! Wingo Bot notified'
      : won === false ? '❌ LOSS — Wingo Bot notified'
      : '🎯 Result sent to Wingo Bot',
      `Number: ${msg.number} | Period: ${msg.period ?? '—'}`
    );
    return false;
  }

  if (msg.type === 'GET_CONFIG') {
    api.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'])
      .then((data) => sendResponse(data))
      .catch(() => sendResponse({}));
    return true;
  }

  if (msg.type === 'PING') {
    sendResponse({ alive: true });
    return false;
  }
});
