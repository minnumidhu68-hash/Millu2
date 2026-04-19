// Background script v1.3 — persistent, handles notifications + retries pending results
// Content script now sends directly; background handles:
//   1. Showing win/loss notifications
//   2. Retrying results that failed while Firefox was in background

const api = (typeof browser !== 'undefined' && browser.storage) ? browser : chrome;

// ── Retry any pending results saved by content script ────────────────────────

function retryPending() {
  try {
    api.storage.local.get(['pendingResults'], function (data) {
      const list = data.pendingResults || [];
      if (list.length === 0) return;

      console.log('[WingoBot BG] Retrying', list.length, 'pending result(s)...');

      const remaining = [];

      list.forEach(function (item) {
        // Drop anything older than 10 minutes — too stale to be useful
        if (Date.now() - item.savedAt > 600000) {
          console.log('[WingoBot BG] Dropped stale result:', item.number);
          return;
        }

        fetch(item.webhookUrl + '/api/webhook/result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            secret: item.webhookSecret,
            number: item.number,
            period: item.period,
          }),
        })
          .then(function (res) { return res.json(); })
          .then(function (d) {
            console.log('[WingoBot BG] Pending result sent OK:', d);
            showNotification(
              d.won === true  ? 'WIN! (retry) Result sent'
              : d.won === false ? 'LOSS (retry) Result sent'
              : 'Result sent (retry)',
              'Number: ' + item.number
            );
          })
          .catch(function (err) {
            console.warn('[WingoBot BG] Retry failed, keeping:', err.message);
            remaining.push(item);
          });
      });

      // After giving fetches time to complete, save only the ones still failing
      setTimeout(function () {
        api.storage.local.set({ pendingResults: remaining });
      }, 10000);
    });
  } catch (e) {}
}

// ── Set up alarm to retry pending results every minute ────────────────────────

try {
  api.alarms.create('retryPending', { periodInMinutes: 1 });
  api.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name === 'retryPending') retryPending();
  });
} catch (e) {}

// Also retry immediately on startup / install
try {
  api.runtime.onInstalled.addListener(function () {
    console.log('[WingoBot] Installed/updated v1.3');
    retryPending();
  });
  api.runtime.onStartup.addListener(function () {
    console.log('[WingoBot] Browser started — checking pending results');
    retryPending();
  });
} catch (e) {}

// ── Show notification helper ─────────────────────────────────────────────────

function showNotification(title, message) {
  try {
    api.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: title,
      message: message,
      priority: 2,
    });
  } catch (e) {}
}

// ── Message handler ──────────────────────────────────────────────────────────

api.runtime.onMessage.addListener(function (msg, sender, sendResponse) {

  // Content script reports a successful send — show notification
  if (msg.type === 'RESULT_SENT') {
    var won = msg.won;
    showNotification(
      won === true  ? 'WIN! Wingo Bot notified'
      : won === false ? 'LOSS — Wingo Bot notified'
      : 'Result sent to Wingo Bot',
      'Number: ' + msg.number + ' | Period: ' + (msg.period || '—')
    );
    return false;
  }

  if (msg.type === 'PING') {
    sendResponse({ alive: true });
    return false;
  }

  if (msg.type === 'GET_CONFIG') {
    try {
      api.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'], function (data) {
        sendResponse(data);
      });
    } catch (e) { sendResponse({}); }
    return true;
  }
});

console.log('[WingoBot BG] Background script v1.3 loaded');
