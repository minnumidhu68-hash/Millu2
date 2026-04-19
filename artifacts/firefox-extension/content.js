// Wingo Bot Auto-Detect — Content Script v1.3
// Sends results DIRECTLY from content script (no background dependency).
// Saves unsent results to storage so background can retry after app-switch.

(function () {
  'use strict';

  const api = (typeof browser !== 'undefined' && browser.storage) ? browser : chrome;

  let config = { webhookSecret: null, webhookUrl: null, enabled: true };
  let lastSentPeriod = null;
  let lastSentNumber = null;
  let lastSentTime   = 0;
  let observer       = null;
  let pollInterval   = null;
  let lastHref       = location.href;

  const LOG  = (...a) => console.log('[WingoBot]', ...a);
  const WARN = (...a) => console.warn('[WingoBot]', ...a);

  // ── Load config from storage ────────────────────────────────────────────────

  function loadConfig(cb) {
    try {
      api.storage.local.get(
        ['webhookSecret', 'webhookUrl', 'enabled'],
        function (data) {
          config = {
            webhookSecret: data.webhookSecret || null,
            webhookUrl:    data.webhookUrl    || null,
            enabled:       data.enabled !== false,
          };
          if (cb) cb();
        }
      );
    } catch (e) { if (cb) cb(); }
  }

  // Update config live if user changes settings in popup while page is open
  try {
    api.storage.onChanged.addListener(function (changes) {
      if (changes.webhookSecret) config.webhookSecret = changes.webhookSecret.newValue;
      if (changes.webhookUrl)    config.webhookUrl    = changes.webhookUrl.newValue;
      if (changes.enabled)       config.enabled       = changes.enabled.newValue !== false;
      LOG('Config updated via storage change');
    });
  } catch (e) {}

  // ── Number extraction ───────────────────────────────────────────────────────

  function extractNumberFromElement(el) {
    if (!el) return null;

    const imgs = el.querySelectorAll('img');
    for (const img of imgs) {
      const src = img.getAttribute('src') || img.src || '';
      const m = src.match(/[/_\-]([0-9])(?:[.?_]|$)/);
      if (m) return parseInt(m[1], 10);
      const alt = (img.alt || '').trim();
      if (/^[0-9]$/.test(alt)) return parseInt(alt, 10);
    }

    const allEls = el.querySelectorAll('*');
    for (const e of allEls) {
      const cls = (e.className || '').toString();
      const m = cls.match(/(?:num|no|number|color|ball|lv)[_\-]?([0-9])\b/i);
      if (m) return parseInt(m[1], 10);
    }

    for (const e of el.querySelectorAll('span, td, p, b, strong')) {
      if (e.children.length > 0) continue;
      const text = (e.textContent || '').trim();
      if (/^[0-9]$/.test(text)) return parseInt(text, 10);
    }

    return null;
  }

  const ROW_SELECTORS = [
    '.van-list .van-cell:first-child',
    '.van-list .van-row:first-child',
    '.van-list > div:first-child',
    '.WinGo_record__list .WinGo_record__item:first-child',
    '.WinGo__record__list .WinGo__record__item:first-child',
    '.game-record__list .game-record__item:first-child',
    '.record-list .record-item:first-child',
    '.list-body .list-body-row:first-child',
    '.history-list .history-item:first-child',
    '.lottery-history .lottery-item:first-child',
    '[class*="recordList" i] [class*="recordItem" i]:first-child',
    '[class*="historyList" i] [class*="historyItem" i]:first-child',
    '[class*="GameRecord"] > div:first-child',
    '[class*="gameRecord"] > div:first-child',
    '[class*="record" i] [class*="item" i]:first-child',
  ];

  function extractLatestResult() {
    for (const sel of ROW_SELECTORS) {
      try {
        const row = document.querySelector(sel);
        if (!row) continue;
        const num = extractNumberFromElement(row);
        if (num !== null) return { number: num, sel };
      } catch (e) {}
    }

    const containers = document.querySelectorAll(
      '[class*="record" i], [class*="history" i], [class*="result" i]'
    );
    for (const container of containers) {
      for (const img of container.querySelectorAll('img')) {
        const src = img.getAttribute('src') || '';
        const m = src.match(/[/_\-]([0-9])(?:[.?_]|$)/);
        if (m) return { number: parseInt(m[1], 10), sel: 'fallback-img' };
      }
      for (const el of container.querySelectorAll('span, td, div')) {
        if (el.children.length > 0) continue;
        const text = (el.textContent || '').trim();
        if (/^[0-9]$/.test(text)) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { number: parseInt(text, 10), sel: 'fallback-text' };
        }
      }
    }

    return null;
  }

  const PERIOD_SELECTORS = [
    '.van-list .van-cell:first-child [class*="issue"]',
    '.van-list .van-cell:first-child [class*="period"]',
    '.WinGo_record__item:first-child [class*="issue"]',
    '.WinGo_record__item:first-child [class*="period"]',
    '.record-item:first-child [class*="period"]',
    '.record-item:first-child [class*="issue"]',
    '[class*="record" i] [class*="item" i]:first-child [class*="issue" i]',
    '[class*="record" i] [class*="item" i]:first-child [class*="period" i]',
    '[data-period]',
  ];

  function extractPeriod() {
    for (const sel of PERIOD_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (!el) continue;
        const text = (el.getAttribute('data-period') || el.textContent || '').trim().replace(/\s/g, '');
        if (text && text.length >= 6 && /^\d+$/.test(text)) return text;
      } catch (e) {}
    }
    const m = (document.body.innerText || '').match(/\b(20\d{10,16})\b/);
    if (m) return m[1];
    return null;
  }

  // ── Save pending result to storage (background will retry) ──────────────────

  function savePending(number, period) {
    try {
      api.storage.local.get(['pendingResults'], function (data) {
        const list = data.pendingResults || [];
        list.push({
          number,
          period,
          webhookUrl:    config.webhookUrl,
          webhookSecret: config.webhookSecret,
          savedAt:       Date.now(),
        });
        // Keep only last 20 to avoid unbounded growth
        const trimmed = list.slice(-20);
        api.storage.local.set({ pendingResults: trimmed });
        LOG('Saved to pending queue, will retry when connection restores');
      });
    } catch (e) {}
  }

  // ── Send result DIRECTLY to server (no background needed) ───────────────────

  function sendResult(number, period) {
    if (!config.webhookSecret || !config.webhookUrl) {
      WARN('Not configured — open extension popup and save settings.');
      return;
    }
    if (!config.enabled) { LOG('Disabled.'); return; }

    const now = Date.now();

    if (period && period === lastSentPeriod) {
      LOG('Period already sent:', period);
      return;
    }
    if (!period && number === lastSentNumber && (now - lastSentTime) < 50000) {
      LOG('Same number within 50s — skipping');
      return;
    }

    // Mark as sent immediately to prevent duplicate sends
    lastSentPeriod = period;
    lastSentNumber = number;
    lastSentTime   = now;

    LOG('Sending number=' + number + ' period=' + period);

    var url    = config.webhookUrl + '/api/webhook/result';
    var secret = config.webhookSecret;

    fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ secret: secret, number: number, period: period }),
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        LOG('Sent OK — won:', data.won);
        // Notify background to show notification (best-effort, ignore if bg is dead)
        try {
          api.runtime.sendMessage({
            type: 'RESULT_SENT',
            won: data.won,
            number: number,
            period: period,
          });
        } catch (e) {}
        // Update session stats in storage
        try {
          api.storage.local.get(['sessionStats'], function (d) {
            var stats = (d && d.sessionStats) ? d.sessionStats : { sent: 0, wins: 0, losses: 0 };
            stats.sent++;
            if (data.won === true)  stats.wins++;
            if (data.won === false) stats.losses++;
            api.storage.local.set({ sessionStats: stats });
          });
        } catch (e) {}
      })
      .catch(function (err) {
        WARN('Fetch failed:', err.message, '— saving to pending queue');
        // Reset so this period can be retried
        if (period === lastSentPeriod) lastSentPeriod = null;
        // Save for background retry
        savePending(number, period);
      });
  }

  // ── DOM check loop ──────────────────────────────────────────────────────────

  var lastCheckTime = 0;

  function checkForNewResult() {
    var now = Date.now();
    if (now - lastCheckTime < 1500) return;
    lastCheckTime = now;

    var result = extractLatestResult();
    if (!result) return;

    var period = extractPeriod();
    LOG('Check: number=' + result.number + ' period=' + period + ' via "' + result.sel + '"');

    var isNew = period
      ? period !== lastSentPeriod
      : result.number !== lastSentNumber || (now - lastSentTime) >= 50000;

    if (isNew) sendResult(result.number, period);
  }

  // ── Watchers ────────────────────────────────────────────────────────────────

  function startWatching() {
    if (observer)      { try { observer.disconnect(); } catch (e) {} }
    if (pollInterval)  { clearInterval(pollInterval); }

    LOG('Watching', location.pathname);

    try {
      observer = new MutationObserver(function () { checkForNewResult(); });
      observer.observe(document.body, {
        childList: true, subtree: true,
        characterData: true, attributes: true,
        attributeFilter: ['src', 'class', 'data-result', 'data-period'],
      });
    } catch (e) {}

    pollInterval = setInterval(checkForNewResult, 2000);

    setTimeout(checkForNewResult, 1500);
    setTimeout(checkForNewResult, 4000);
    setTimeout(checkForNewResult, 8000);
  }

  // ── SPA route detection ─────────────────────────────────────────────────────

  function onRouteChange() {
    if (location.href !== lastHref) {
      LOG('Route change: ' + lastHref + ' → ' + location.href);
      lastHref = location.href;
      lastSentPeriod = null;
      lastSentNumber = null;
      setTimeout(startWatching, 800);
    }
  }

  try {
    var _push    = history.pushState.bind(history);
    var _replace = history.replaceState.bind(history);
    history.pushState    = function () { _push.apply(history, arguments);    onRouteChange(); };
    history.replaceState = function () { _replace.apply(history, arguments); onRouteChange(); };
    window.addEventListener('popstate',   onRouteChange);
    window.addEventListener('hashchange', onRouteChange);
  } catch (e) {}

  setInterval(onRouteChange, 1000);

  // ── Init ────────────────────────────────────────────────────────────────────

  loadConfig(function () {
    if (!config.webhookSecret || !config.webhookUrl) {
      WARN('Not configured — tap the extension icon and enter your URL and Secret Key.');
    } else {
      LOG('Ready. Server:', config.webhookUrl);
    }
    startWatching();
  });

  LOG('Loaded on', location.hostname);
})();
