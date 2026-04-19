// Minimal browser/chrome API polyfill
// Makes chrome.* calls work in Firefox and browser.* calls work in Chrome

(function () {
  'use strict';

  if (typeof globalThis === 'undefined') {
    // Very old environment — skip
    return;
  }

  // In Firefox, 'browser' is the native namespace
  // In Chrome, 'chrome' is the native namespace
  // We expose 'browser' in Chrome environments so code can use browser.* uniformly

  if (typeof browser === 'undefined' && typeof chrome !== 'undefined') {
    // Chrome: create a 'browser' alias that wraps chrome.* with Promise support
    globalThis.browser = {
      storage: {
        local: {
          get: (keys) => new Promise((res, rej) =>
            chrome.storage.local.get(keys, (data) =>
              chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res(data)
            )
          ),
          set: (items) => new Promise((res, rej) =>
            chrome.storage.local.set(items, () =>
              chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res()
            )
          ),
          onChanged: chrome.storage.onChanged,
        },
      },
      runtime: {
        sendMessage: (...args) => new Promise((res, rej) =>
          chrome.runtime.sendMessage(...args, (r) =>
            chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res(r)
          )
        ),
        onMessage: chrome.runtime.onMessage,
        onInstalled: chrome.runtime.onInstalled,
        lastError: chrome.runtime.lastError,
      },
      notifications: chrome.notifications,
    };
  }

  // In Firefox, also expose chrome as alias to browser for backward compat
  if (typeof chrome === 'undefined' && typeof browser !== 'undefined') {
    globalThis.chrome = browser;
  }
})();
