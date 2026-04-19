// Background service worker
// Handles notifications and keeps the extension alive

chrome.runtime.onInstalled.addListener(() => {
  console.log('[WingoBot] Extension installed');
});

// Listen for messages from content script
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'RESULT_SENT') {
    // Show a notification when a result is auto-detected
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title: msg.won === true
        ? '🏆 WIN! Wingo Bot notified'
        : msg.won === false
          ? '❌ LOSS — Wingo Bot notified'
          : '🎯 Result sent to Wingo Bot',
      message: `Result: ${msg.number} | Period: ${msg.period ?? '—'}`,
      priority: 2
    });
    sendResponse({ ok: true });
  }

  if (msg.type === 'GET_CONFIG') {
    chrome.storage.local.get(['webhookSecret', 'webhookUrl', 'enabled'], (data) => {
      sendResponse(data);
    });
    return true; // Keep channel open for async response
  }
});
