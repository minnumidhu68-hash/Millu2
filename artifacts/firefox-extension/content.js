// Wingo Bot Auto-Detect — Content Script (Firefox Nightly / Firefox / Chrome)
// Routes fetch through background script to bypass cross-origin restrictions.
// v1.1 — responds to PING from background so it can detect if script is alive.

(function () {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;

  let config = { webhookSecret: null, webhookUrl: null, enabled: true };
  let lastSentPeriod = null;
  let lastSentNumber = null;
  let lastSentTime = 0;
  let observer = null;
  let pollInterval = null;
  let lastHref = location.href;

  const LOG  = (...a) => console.log('[WingoBot]', ...a);
  const WARN = (...a) => console.warn('[WingoBot]', ...a);

  // ── Respond to PING from background script ─────────────────────────────────

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'PING') {
      sendResponse({ alive: true });
    }
  });

  // ── Config ────────────────────────────────────────────────────────────────

  function loadConfig(cb) {
    api.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'])
      .then((data) => {
        config = {
          webhookSecret: data.webhookSecret || null,
          webhookUrl:    data.webhookUrl    || null,
          enabled:       data.enabled !== false,
        };
        cb();
      })
      .catch(() => cb());
  }

  api.storage.onChanged.addListener((changes) => {
    if (changes.webhookSecret) config.webhookSecret = changes.webhookSecret.newValue;
    if (changes.webhookUrl)    config.webhookUrl    = changes.webhookUrl.newValue;
    if (changes.enabled !== undefined) config.enabled = changes.enabled.newValue;
    LOG('Config updated:', config.webhookUrl);
  });

  // ── Number extraction ─────────────────────────────────────────────────────
  // 91club displays results as coloured number images, not plain text.

  function extractNumberFromElement(el) {
    if (!el) return null;

    // 1. Images whose src encodes the digit, e.g. "num_4.png", "/4.png", "-4.webp"
    const imgs = el.querySelectorAll('img');
    for (const img of imgs) {
      const src = img.getAttribute('src') || img.src || '';
      const m = src.match(/[/_\-]([0-9])(?:[.?_]|$)/);
      if (m) { LOG('img-src:', m[1], src); return parseInt(m[1], 10); }
      const alt = (img.alt || '').trim();
      if (/^[0-9]$/.test(alt)) { LOG('img-alt:', alt); return parseInt(alt, 10); }
    }

    // 2. Class names containing the digit, e.g. "num-4", "ball4", "no_4"
    const allEls = el.querySelectorAll('*');
    for (const e of allEls) {
      const cls = (e.className || '').toString();
      const m = cls.match(/(?:num|no|number|color|ball|lv)[_\-]?([0-9])\b/i);
      if (m) { LOG('class:', m[1], cls); return parseInt(m[1], 10); }
    }

    // 3. Leaf-node text content (span / div / td) that is exactly one digit
    for (const e of el.querySelectorAll('span, td, p, b, strong')) {
      if (e.children.length > 0) continue;
      const text = (e.textContent || '').trim();
      if (/^[0-9]$/.test(text)) { LOG('text:', text); return parseInt(text, 10); }
    }

    return null;
  }

  // Row selectors — ordered from most-specific 91club to generic fallback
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

    // Full-page fallback: find any single-digit inside a record/history container
    const containers = document.querySelectorAll(
      '[class*="record" i], [class*="history" i], [class*="result" i]'
    );
    for (const container of containers) {
      // Images
      for (const img of container.querySelectorAll('img')) {
        const src = img.getAttribute('src') || '';
        const m = src.match(/[/_\-]([0-9])(?:[.?_]|$)/);
        if (m) { LOG('fallback img-src:', m[1]); return { number: parseInt(m[1], 10), sel: 'fallback-img' }; }
      }
      // Text
      for (const el of container.querySelectorAll('span, td, div')) {
        if (el.children.length > 0) continue;
        const text = (el.textContent || '').trim();
        if (/^[0-9]$/.test(text)) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            LOG('fallback text:', text);
            return { number: parseInt(text, 10), sel: 'fallback-text' };
          }
        }
      }
    }

    return null;
  }

  // ── Period extraction ─────────────────────────────────────────────────────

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
    // Fallback: scan visible text for a long digit string that looks like a period
    const m = (document.body.innerText || '').match(/\b(20\d{10,16})\b/);
    if (m) return m[1];
    return null;
  }

  // ── Send result (via background script to avoid CORS/permission issues) ───

  async function sendResult(number, period) {
    if (!config.webhookSecret || !config.webhookUrl) {
      WARN('Not configured — open popup.');
      return;
    }
    if (!config.enabled) { LOG('Disabled.'); return; }

    const now = Date.now();

    // Skip if same period already sent
    if (period && period === lastSentPeriod) {
      LOG(`Period ${period} already sent.`);
      return;
    }
    // Without period: skip same number within 50 s
    if (!period && number === lastSentNumber && (now - lastSentTime) < 50000) {
      LOG(`Same number ${number} within 50s — skip.`);
      return;
    }

    LOG(`→ Sending number=${number} period=${period}`);

    // Mark as sent immediately to prevent duplicate sends while we wait
    lastSentPeriod = period;
    lastSentNumber = number;
    lastSentTime   = now;

    try {
      // Ask background script to make the fetch (bypasses content-script CORS limits)
      // Background script has retry logic built-in, so even if the server is slow
      // the result will eventually get through.
      const response = await new Promise((resolve, reject) => {
        api.runtime.sendMessage(
          {
            type: 'SEND_RESULT',
            webhookUrl:    config.webhookUrl,
            webhookSecret: config.webhookSecret,
            number,
            period,
          },
          (resp) => {
            if (api.runtime.lastError) {
              reject(new Error(api.runtime.lastError.message));
            } else {
              resolve(resp);
            }
          }
        );
      });

      if (response && response.ok) {
        LOG(`✅ OK — won: ${response.won}`);
      } else {
        WARN('Response not ok (background will retry):', response);
      }
    } catch (err) {
      // Background script died — try direct fetch as fallback
      WARN('sendMessage error (background may have restarted):', err.message);
      WARN('Attempting direct fetch as fallback...');
      try {
        const res = await fetch(`${config.webhookUrl}/api/webhook/result`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret: config.webhookSecret, number, period }),
        });
        const data = await res.json();
        LOG('Direct fetch result:', data);
      } catch (fetchErr) {
        WARN('Direct fetch also failed:', fetchErr.message);
      }
    }
  }

  // ── Check loop ────────────────────────────────────────────────────────────

  let lastCheckTime = 0;

  function checkForNewResult() {
    const now = Date.now();
    if (now - lastCheckTime < 1500) return;
    lastCheckTime = now;

    const result = extractLatestResult();
    if (!result) { LOG('No result in DOM yet.'); return; }

    const period = extractPeriod();
    LOG(`Check: number=${result.number} period=${period} via "${result.sel}"`);

    const isNew = period
      ? period !== lastSentPeriod
      : result.number !== lastSentNumber || (now - lastSentTime) >= 50000;

    if (isNew) sendResult(result.number, period);
  }

  // ── Start / restart watching ──────────────────────────────────────────────

  function startWatching() {
    if (observer) observer.disconnect();
    if (pollInterval) clearInterval(pollInterval);

    LOG('Watching on', location.pathname);

    observer = new MutationObserver(() => checkForNewResult());
    observer.observe(document.body, {
      childList:     true,
      subtree:       true,
      characterData: true,
      attributes:    true,
      attributeFilter: ['src', 'class', 'data-result', 'data-period'],
    });

    // Poll every 2 s
    pollInterval = setInterval(checkForNewResult, 2000);

    // Staggered initial checks to catch different load times
    setTimeout(checkForNewResult, 1500);
    setTimeout(checkForNewResult, 4000);
    setTimeout(checkForNewResult, 8000);
  }

  // ── SPA route detection ───────────────────────────────────────────────────

  function onRouteChange() {
    if (location.href !== lastHref) {
      LOG('Route:', lastHref, '->', location.href);
      lastHref = location.href;
      lastSentPeriod = null;
      lastSentNumber = null;
      setTimeout(startWatching, 800);
    }
  }

  const _push    = history.pushState.bind(history);
  const _replace = history.replaceState.bind(history);
  history.pushState    = (...a) => { _push(...a);    onRouteChange(); };
  history.replaceState = (...a) => { _replace(...a); onRouteChange(); };
  window.addEventListener('popstate',   onRouteChange);
  window.addEventListener('hashchange', onRouteChange);
  setInterval(onRouteChange, 1000);

  // ── Init ──────────────────────────────────────────────────────────────────

  loadConfig(() => {
    if (!config.webhookSecret || !config.webhookUrl) {
      WARN('Not configured — click the extension icon to set up.');
    } else {
      LOG('Ready. Server:', config.webhookUrl);
    }
    startWatching();
  });

  LOG('Loaded on', location.hostname);
})();
