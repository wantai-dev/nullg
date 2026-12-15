const pill = document.getElementById('status-pill');
const transportEl = document.getElementById('transport');
const buildModeEl = document.getElementById('build-mode');
const attachedEl = document.getElementById('attached-count');
const activeCmdsEl = document.getElementById('active-cmds');
const btnPause = document.getElementById('btn-pause');
const btnReconnect = document.getElementById('btn-reconnect');
const btnStop = document.getElementById('btn-stop');
const msgEl = document.getElementById('msg');

let currentPaused = false;

function render(st) {
  if (!st || !st.ok) {
    pill.textContent = 'OFF';
    pill.className = 'pill off';
    return;
  }
  currentPaused = Boolean(st.paused);
  if (currentPaused) {
    pill.textContent = 'PAUSED';
    pill.className = 'pill paused';
    btnPause.textContent = 'Resume Agent';
  } else if (st.connected) {
    pill.textContent = 'ON';
    pill.className = 'pill on';
    btnPause.textContent = 'Pause Agent';
  } else {
    pill.textContent = 'OFF';
    pill.className = 'pill off';
    btnPause.textContent = 'Pause Agent';
  }
  transportEl.textContent = st.transport || 'disconnected';
  buildModeEl.textContent = st.storeBuild ? 'CWS Store' : 'Local Dev';
  attachedEl.textContent = String(st.attachedDebuggers ?? 0);
  activeCmdsEl.textContent = String(st.activeCommands ?? 0);
}

function send(type, extra = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...extra }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(res || { ok: false });
      }
    });
  });
}

async function refresh() {
  const st = await send('popup_get_status');
  render(st);
}

btnPause.addEventListener('click', async () => {
  const res = await send('popup_set_paused', { paused: !currentPaused });
  if (!res || !res.ok) {
    msgEl.textContent = `Error: ${res?.error || 'Failed to update pause state.'}`;
    return;
  }
  render(res);
  msgEl.textContent = res.paused
    ? 'Agent paused. Automation commands are blocked until resumed.'
    : 'Agent resumed.';
});

btnReconnect.addEventListener('click', async () => {
  msgEl.textContent = 'Reconnecting local bridge...';
  const res = await send('popup_reconnect');
  if (!res || !res.ok) {
    msgEl.textContent = `Error: ${res?.error || 'Reconnect failed.'}`;
    return;
  }
  render(res);
  setTimeout(refresh, 600);
});

btnStop.addEventListener('click', async () => {
  const res = await send('popup_stop_all');
  if (!res || !res.ok) {
    msgEl.textContent = `Warning: ${res?.error || 'Stop command returned an error.'}`;
    return;
  }
  render(res);
  const cancelled = Number(res.cancelledBatches || 0);
  msgEl.textContent = `Stopped (${cancelled} batch cancelled, ${res.detachedCount ?? 0} debugger detached). Agent paused.`;
});

refresh();
