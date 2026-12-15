setInterval(() => {
  chrome.runtime.sendMessage({ type: 'offscreen_heartbeat', ts: Date.now() }).catch(() => {});
}, 20000);
