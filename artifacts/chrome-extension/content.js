// Wingo Bot Auto-Detect — Content Script
// Runs on Wingo game pages and detects new results automatically

(function () {
  'use strict';

  let config = { webhookSecret: null, webhookUrl: null, enabled: true };
  let lastSentPeriod = null;
  let observer = null;

  // ── Load config ───────────────────────────────────────────────────────────

  function loadConfig(cb) {
    chrome.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'], (data) => {
      config = {
        webhookSecret: data.webhookSecret || null,
        webhookUrl: data.webhookUrl || null,
        enabled: data.enabled !== false,
      };
      cb();
    });
  }

  // ── DOM Selectors (covers 91club, Daman, TC Lottery, etc.) ────────────────
  // These selectors target the result number shown after each round.
  // We try multiple selectors since different platforms have different DOM structures.

  const RESULT_SELECTORS = [
    // 91club / similar platforms
    '.van-list .issueColor .iconNo',
    '.van-list .first-record .issueNo',
    '.record-list .record-item:first-child .number',
    '.history-list .history-item:first-child .num',
    // Daman Games
    '.WinGo_record__list .WinGo_record__item:first-child .WinGo_record__num',
    '.record_list .record_item:first-child .num_box span',
    // TC Lottery / generic
    '.lottery-history .lottery-item:first-child .lottery-num',
    '[class*="historyList"] [class*="historyItem"]:first-child [class*="num"]',
    '[class*="recordList"] [class*="recordItem"]:first-child [class*="number"]',
    '[class*="record_list"] [class*="record_item"]:first-child span',
    // Generic fallback — any element with data-result
    '[data-result]',
  ];

  const PERIOD_SELECTORS = [
    '.van-list .first-record .issueNo',
    '.record-list .record-item:first-child .period',
    '[class*="historyItem"]:first-child [class*="issue"]',
    '[class*="recordItem"]:first-child [class*="period"]',
    '[data-period]',
  ];

  // ── Extract result from DOM ───────────────────────────────────────────────

  function extractLatestResult() {
    // Try each selector
    for (const sel of RESULT_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (!el) continue;

        const text = (el.getAttribute('data-result') || el.textContent || '').trim();
        const num = parseInt(text, 10);
        if (!isNaN(num) && num >= 0 && num <= 9) {
          return { number: num, element: el };
        }

        // Some platforms put the number as a background image index or class
        const classMatch = el.className.match(/(?:num|number|n)[-_]?([0-9])\b/i);
        if (classMatch) {
          return { number: parseInt(classMatch[1], 10), element: el };
        }
      } catch (e) {
        // Continue to next selector
      }
    }

    // Fallback: scan all visible small text elements for a single digit
    const allEls = document.querySelectorAll('span, td, div');
    for (const el of allEls) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue; // Hidden
      const text = el.textContent.trim();
      if (/^[0-9]$/.test(text)) {
        const parent = el.closest('[class*="record"], [class*="history"], [class*="result"]');
        if (parent) {
          return { number: parseInt(text, 10), element: el };
        }
      }
    }

    return null;
  }

  function extractPeriod() {
    for (const sel of PERIOD_SELECTORS) {
      try {
        const el = document.querySelector(sel);
        if (!el) continue;
        const text = (el.getAttribute('data-period') || el.textContent || '').trim();
        if (text && text.length >= 6) return text.replace(/\s/g, '');
      } catch (e) {}
    }
    return null;
  }

  // ── Send result to bot ────────────────────────────────────────────────────

  async function sendResult(number, period) {
    if (!config.webhookSecret || !config.webhookUrl) {
      console.warn('[WingoBot] Not configured. Open extension popup to set up.');
      return;
    }

    if (!config.enabled) {
      console.log('[WingoBot] Auto-detect is disabled.');
      return;
    }

    // Avoid sending the same period twice
    if (period && period === lastSentPeriod) {
      console.log('[WingoBot] Already sent result for period', period);
      return;
    }

    console.log(`[WingoBot] Sending result: ${number} (period: ${period})`);

    try {
      const res = await fetch(`${config.webhookUrl}/webhook/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: config.webhookSecret,
          number,
          period,
        }),
      });

      const data = await res.json();

      if (data.ok) {
        lastSentPeriod = period;
        console.log(`[WingoBot] ✅ Sent! Result: ${number}, Won: ${data.won}`);

        // Notify background script to show Chrome notification
        chrome.runtime.sendMessage({
          type: 'RESULT_SENT',
          number,
          period,
          won: data.won,
        });
      } else {
        console.error('[WingoBot] API error:', data.error);
      }
    } catch (err) {
      console.error('[WingoBot] Network error:', err.message);
    }
  }

  // ── Watch for DOM changes (new results) ───────────────────────────────────

  let lastResultNumber = null;
  let lastCheckTime = 0;
  const DEBOUNCE_MS = 2000; // Minimum 2s between sends

  function checkForNewResult() {
    const now = Date.now();
    if (now - lastCheckTime < DEBOUNCE_MS) return;
    lastCheckTime = now;

    const result = extractLatestResult();
    if (!result) return;

    const period = extractPeriod();

    // Send if: different period, OR same number but new period, OR first result
    const isNew = period
      ? period !== lastSentPeriod
      : result.number !== lastResultNumber;

    if (isNew) {
      lastResultNumber = result.number;
      sendResult(result.number, period);
    }
  }

  function startObserver() {
    if (observer) observer.disconnect();

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.addedNodes.length > 0 || mutation.type === 'characterData') {
          checkForNewResult();
          break;
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    console.log('[WingoBot] 👁️ Watching for Wingo results...');

    // Also poll every 5 seconds as a fallback
    setInterval(checkForNewResult, 5000);
  }

  // ── Listen for config changes from popup ──────────────────────────────────

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.webhookSecret) config.webhookSecret = changes.webhookSecret.newValue;
    if (changes.webhookUrl) config.webhookUrl = changes.webhookUrl.newValue;
    if (changes.enabled !== undefined) config.enabled = changes.enabled.newValue;
    console.log('[WingoBot] Config updated:', config);
  });

  // ── Init ──────────────────────────────────────────────────────────────────

  loadConfig(() => {
    if (!config.webhookSecret) {
      console.warn('[WingoBot] No secret set. Click the extension icon to configure.');
    }
    startObserver();
    // Initial check after page load
    setTimeout(checkForNewResult, 3000);
  });

  console.log('[WingoBot] Content script loaded on', window.location.hostname);
})();
