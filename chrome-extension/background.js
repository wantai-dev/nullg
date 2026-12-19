import { BRIDGE_CONFIG } from './generated_config.js';
import { domBatchInjected, domInteractInjected, domSnapshotInjected } from './dom_injected.js';
import {
  BOOT_STORAGE_TIMEOUT_MS,
  PENDING_RELOAD_KEYS_INDEX,
  RELOAD_EXEC_PERSIST_TIMEOUT_MS,
  RELOAD_SCHED_PERSIST_TIMEOUT_MS,
  createReloadStorage,
  monoNow,
  pendingReloadKey,
  raceWithTimeout,
  setStorageWithTimeout,
} from './reload_storage.js';
import { aggregateSnapshotFrames, cancelBatchInTab } from './snapshot_frames.js';
import {
  compareBase64VisualFrames,
  createDebuggerEventState,
  createDebuggerLeaseManager,
  findTaggedCdpNode,
  renderScreenshotWithGridOrZoom,
  tagFileInputInjected,
} from './diagnostics_helpers.js';

let ws = null;
let socketWelcomed = false;
let connecting = false;
let reconnectTimer = null;
let pingTimer = null;
let cachedBrowserId = null;
let pendingGeneratedBrowserId = null;
const debuggerLeases = createDebuggerLeaseManager({
  attach: (target) => chrome.debugger.attach(target, '1.3'),
  detach: (target) => chrome.debugger.detach(target),
});
// Per-tab chrome_eval concurrency guard, kept strictly independent from dialog/diagnostics debugger holds.
const activeEvalByTab = new Map();
const WORKER_INSTANCE_ID = (
  typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `sw-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
let reloadScheduled = false;
let activeCommandCount = 0;
let pendingReloadFailure = null; // { error: string, reloadNonce: string | null }
let agentPaused = true; // Fail-closed until persisted agyAgentPaused is hydrated from chrome.storage.local
let pauseStateHydrated = false;
let pauseHydratePromise = null;
let pauseStateEpoch = 0; // Monotonic version so older boot hydration can never overwrite newer user Pause/Stop/Resume
let activeTransport = 'disconnected';
let runtimeBridgeCreds = null; // { port, token, transport }
let connectPromise = null;
let consecutiveReconnectFailures = 0;
const STORE_BUILD = Boolean(BRIDGE_CONFIG?.storeBuild);
const ALLOW_ARBITRARY_EVAL = !STORE_BUILD && BRIDGE_CONFIG?.allowArbitraryEval !== false;
const ALLOW_RAW_CDP = !STORE_BUILD && BRIDGE_CONFIG?.allowRawCdp !== false;
const NATIVE_HOST_NAME = typeof BRIDGE_CONFIG?.nativeHostName === 'string' && BRIDGE_CONFIG.nativeHostName
  ? BRIDGE_CONFIG.nativeHostName
  : 'com.nullg.chrome_bridge';

const reloadStorage = createReloadStorage(WORKER_INSTANCE_ID);
const debuggerState = createDebuggerEventState({
  onAutoHandleDialog: async (tabId, dialogInfo, rule) => {
    const accept = rule.action === 'accept';
    const payload = { accept };
    if (accept && typeof rule.promptText === 'string') {
      payload.promptText = rule.promptText;
    }
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', payload);
      debuggerState.pendingDialogs.delete(tabId);
      debuggerState.handledDialogs.set(tabId, {
        ...dialogInfo,
        autoHandled: true,
        action: rule.action,
        handledAt: Date.now(),
      });
      if (rule.unwatchAfter) {
        await debuggerLeases.releaseHold(tabId, 'dialog').catch(() => {});
      }
    } catch (err) {
      debuggerState.handledDialogs.set(tabId, {
        ...dialogInfo,
        autoHandled: false,
        action: rule.action,
        error: err instanceof Error ? err.message : String(err),
        handledAt: Date.now(),
      });
    }
  },
});
const isolatedWindowIds = new Set();
const activeBatches = new Map(); // batchId -> { tabId, frameId }

async function hydratePauseState() {
  if (pauseStateHydrated) return agentPaused;
  if (pauseHydratePromise) return await pauseHydratePromise;
  const startEpoch = pauseStateEpoch;
  pauseHydratePromise = (async () => {
    if (typeof chrome.storage?.local?.get !== 'function') {
      // Fail-closed when storage API is unavailable
      if (pauseStateEpoch === startEpoch) {
        agentPaused = true;
        pauseStateHydrated = false;
      }
      refreshBadge();
      return agentPaused;
    }
    const readRes = await raceWithTimeout(
      Promise.resolve().then(() => chrome.storage.local.get(['agyAgentPaused'])),
      Math.min(BOOT_STORAGE_TIMEOUT_MS, 1500)
    );
    if (pauseStateEpoch !== startEpoch) {
      // A newer user action (Pause/Resume/Stop) already updated state; discard stale hydration read.
      return agentPaused;
    }
    if (readRes.status === 'fulfilled') {
      agentPaused = Boolean(readRes.value?.agyAgentPaused);
      pauseStateHydrated = true;
    } else {
      // Fail-closed if storage is temporarily unavailable; keep agentPaused = true
      agentPaused = true;
      pauseStateHydrated = false;
    }
    refreshBadge();
    return agentPaused;
  })().finally(() => {
    pauseHydratePromise = null;
  });
  return await pauseHydratePromise;
}

function refreshBadge() {
  if (agentPaused) {
    chrome.action?.setBadgeText?.({ text: 'II' }).catch?.(() => {});
    chrome.action?.setBadgeBackgroundColor?.({ color: '#D97706' }).catch?.(() => {});
    return;
  }
  const connected = Boolean(ws && ws.readyState === WebSocket.OPEN);
  chrome.action?.setBadgeText?.({ text: connected ? 'ON' : 'OFF' }).catch?.(() => {});
  chrome.action?.setBadgeBackgroundColor?.({ color: connected ? '#10A37F' : '#6B7280' }).catch?.(() => {});
}

async function resolveBridgeCredentials({ forceRefresh = false } = {}) {
  if (BRIDGE_CONFIG?.token && BRIDGE_CONFIG?.port) {
    return { port: Number(BRIDGE_CONFIG.port), token: String(BRIDGE_CONFIG.token), transport: 'loopback_dev' };
  }
  if (!forceRefresh && runtimeBridgeCreds?.token && runtimeBridgeCreds?.port) {
    return runtimeBridgeCreds;
  }
  if (forceRefresh) {
    runtimeBridgeCreds = null;
  }
  if (typeof chrome.runtime?.sendNativeMessage === 'function') {
    const nativeRes = await raceWithTimeout(
      new Promise((resolve) => {
        try {
          chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { type: 'handshake' }, (res) => {
            if (chrome.runtime.lastError || !res?.ok) resolve(null);
            else resolve(res);
          });
        } catch {
          resolve(null);
        }
      }),
      5000
    );
    const reply = nativeRes.status === 'fulfilled' ? nativeRes.value : null;
    if (reply?.hubReady !== false && reply?.token && Number(reply?.port) > 0) {
      runtimeBridgeCreds = {
        port: Number(reply.port),
        token: String(reply.token),
        transport: 'native_messaging',
      };
      return runtimeBridgeCreds;
    }
  }
  return null;
}

function buildPopupStatus(extra = {}) {
  return {
    ok: true,
    connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
    paused: agentPaused,
    transport: ws && ws.readyState === WebSocket.OPEN ? activeTransport : 'disconnected',
    storeBuild: STORE_BUILD,
    allowArbitraryEval: ALLOW_ARBITRARY_EVAL,
    allowRawCdp: ALLOW_RAW_CDP,
    attachedDebuggers: debuggerLeases.listAttachedTabIds().length,
    activeCommands: activeCommandCount,
    activeBatches: activeBatches.size,
    ...extra,
  };
}

function flushPendingReloadFailure(targetSocket = ws) {
  if (!pendingReloadFailure) return false;
  if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN || !socketWelcomed) return false;
  const payload = {
    type: 'reload_failed',
    error: pendingReloadFailure.error,
    ...(pendingReloadFailure.reloadNonce ? { reloadNonce: pendingReloadFailure.reloadNonce } : {}),
  };
  try {
    targetSocket.send(JSON.stringify(payload));
    pendingReloadFailure = null;
    return true;
  } catch {
    return false;
  }
}

function emitOrQueueReloadFailure(error, reloadNonce = null) {
  pendingReloadFailure = {
    error: typeof error === 'string' && error ? error : 'extension_reload_threw',
    reloadNonce: typeof reloadNonce === 'string' && reloadNonce ? reloadNonce : null,
  };
  flushPendingReloadFailure(ws);
}

function setBadge(connected) {
  if (agentPaused) {
    refreshBadge();
    return;
  }
  chrome.action?.setBadgeText?.({ text: connected ? 'ON' : 'OFF' }).catch?.(() => {});
  chrome.action?.setBadgeBackgroundColor?.({
    color: connected ? '#10A37F' : '#6B7280',
  }).catch?.(() => {});
}

async function ensureOffscreenKeepalive() {
  try {
    if (!chrome.offscreen) return;
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    if (existing && existing.length > 0) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Maintain persistent loopback WebSocket bridge to local Antigravity MCP hub',
    });
  } catch {
    // Ignore duplicate creation race
  }
}

async function getOrCreateBrowserId() {
  if (cachedBrowserId) return cachedBrowserId;
  const readRes = await raceWithTimeout(
    Promise.resolve().then(() => chrome.storage.local.get(['agyBrowserId'])),
    BOOT_STORAGE_TIMEOUT_MS
  );
  if (readRes.status === 'timeout') {
    throw new Error('browser_id_read_timeout');
  }
  if (readRes.status === 'rejected') {
    throw readRes.error;
  }
  const stored = readRes.value;
  if (stored && typeof stored.agyBrowserId === 'string' && stored.agyBrowserId.trim().startsWith('prof-')) {
    // Preserve exact legacy agyBrowserId verbatim (including any leading or trailing whitespace) so profiles remain distinct.
    cachedBrowserId = stored.agyBrowserId;
    pendingGeneratedBrowserId = null;
    return cachedBrowserId;
  }
  if (!pendingGeneratedBrowserId) {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    pendingGeneratedBrowserId = `prof-${hex}`;
  }
  const candidateId = pendingGeneratedBrowserId;
  const writeRes = await raceWithTimeout(
    Promise.resolve().then(() => chrome.storage.local.set({ agyBrowserId: candidateId })),
    BOOT_STORAGE_TIMEOUT_MS
  );
  if (writeRes.status === 'timeout') {
    throw new Error('browser_id_write_timeout');
  }
  if (writeRes.status === 'rejected') {
    throw writeRes.error;
  }
  cachedBrowserId = candidateId;
  pendingGeneratedBrowserId = null;
  return cachedBrowserId;
}

async function detectProfileEmail() {
  if (STORE_BUILD) return '';
  try {
    if (!chrome.identity || !chrome.identity.getProfileUserInfo) return '';
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    return info?.email || '';
  } catch {
    return '';
  }
}

async function collectTabsSnapshot() {
  const [windows, tabs] = await Promise.all([
    chrome.windows.getAll({ populate: false }),
    chrome.tabs.query({}),
  ]);
  const focusedMap = new Map(windows.map((w) => [w.id, Boolean(w.focused)]));
  return tabs.map((t) => ({
    id: t.id,
    windowId: t.windowId,
    index: t.index,
    active: Boolean(t.active),
    pinned: Boolean(t.pinned),
    windowFocused: Boolean(focusedMap.get(t.windowId)),
    status: t.status || 'complete',
    title: t.title || '',
    url: t.url || t.pendingUrl || '',
  }));
}

function scheduleReconnect(delayMs = null) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const backoff = delayMs !== null
    ? delayMs
    : Math.min(30000, Math.round(1500 * Math.pow(1.7, Math.min(consecutiveReconnectFailures, 6))));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, backoff);
}

async function connectBridge({ forceRefreshCreds = false } = {}) {
  if (connectPromise) return await connectPromise;
  if (connecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) {
    return;
  }
  connectPromise = (async () => {
    const creds = await resolveBridgeCredentials({ forceRefresh: forceRefreshCreds });
    if (!creds?.token || !creds?.port) {
      consecutiveReconnectFailures += 1;
      activeTransport = 'disconnected';
      setBadge(false);
      scheduleReconnect();
      return;
    }

    connecting = true;
    try {
      const [browserId, profileEmail, tabs, completedReloadNonce] = await Promise.all([
        getOrCreateBrowserId(),
        detectProfileEmail(),
        collectTabsSnapshot(),
        reloadStorage.getBootCompletedReloadNonce(),
        hydratePauseState().catch(() => {}),
      ]);

      const socket = new WebSocket(`ws://127.0.0.1:${creds.port}/extension`);
      ws = socket;
      socketWelcomed = false;
      activeTransport = creds.transport;

      socket.onopen = () => {
        connecting = false;
        socket.send(JSON.stringify({
          type: 'hello',
          token: creds.token,
          browserId,
          extensionVersion: chrome.runtime?.getManifest?.().version || null,
          workerInstanceId: WORKER_INSTANCE_ID,
          storeBuild: STORE_BUILD,
          transport: creds.transport,
          ...(completedReloadNonce ? { completedReloadNonce } : {}),
          capabilities: [
            'cancel_batch_ack',
            'reload_extension',
            'reload_worker_proof',
            'reload_exec_confirm',
            'narrow_chrome_tools',
            'v21_observe_ocr_dialog',
            ...(STORE_BUILD ? ['cws_store_compliant'] : []),
          ],
          profileEmail,
          userAgent: navigator.userAgent,
          tabs,
        }));
        setBadge(true);
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(async () => {
          if (socket.readyState === WebSocket.OPEN) {
            const latestTabs = await collectTabsSnapshot().catch(() => undefined);
            socket.send(JSON.stringify({ type: 'ping', ts: Date.now(), tabs: latestTabs }));
          }
        }, 20000);
      };

      socket.onmessage = async (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data || ''));
        } catch {
          return;
        }
        if (msg.type === 'welcome') {
          if (ws === socket) {
            socketWelcomed = true;
            consecutiveReconnectFailures = 0;
          }
          reloadStorage.clearPendingCompletedReloadNonce();
          flushPendingReloadFailure(socket);
          return;
        }
        if (msg.type === 'command' && msg.reqId) {
          await hydratePauseState();
          // While paused, allow ONLY read-only get_tabs and cancel_batch (never remote reload_extension).
          if (agentPaused && !['get_tabs', 'cancel_batch'].includes(msg.action)) {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({
                type: 'response',
                reqId: msg.reqId,
                ok: false,
                error: 'AGENT_PAUSED_BY_USER: automation is paused in the NullG — Chrome Bridge extension popup. Click Resume to continue.',
              }));
            }
            return;
          }
          if (reloadScheduled && msg.action !== 'cancel_batch') {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({
                type: 'response',
                reqId: msg.reqId,
                ok: false,
                error: 'EXTENSION_RELOADING: command rejected while extension reload is pending.',
              }));
            }
            return;
          }
          activeCommandCount += 1;
          try {
            const result = await executeCommand(msg.action, msg.params || {});
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'response', reqId: msg.reqId, ok: true, result }));
            }
          } catch (err) {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({
                type: 'response',
                reqId: msg.reqId,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }));
            }
          } finally {
            activeCommandCount = Math.max(0, activeCommandCount - 1);
          }
        }
      };

      socket.onclose = () => {
        connecting = false;
        if (ws === socket) {
          socketWelcomed = false;
        }
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (ws === socket) {
          ws = null;
          setBadge(false);
          consecutiveReconnectFailures += 1;
          // Always clear cached Native Messaging credentials on disconnect so reconnect re-handshakes fresh port/token
          runtimeBridgeCreds = null;
          scheduleReconnect();
        }
      };

      socket.onerror = () => {
        connecting = false;
      };
    } catch {
      connecting = false;
      consecutiveReconnectFailures += 1;
      if (consecutiveReconnectFailures >= 2) {
        runtimeBridgeCreds = null;
      }
      setBadge(false);
      scheduleReconnect();
    }
  })().finally(() => {
    connectPromise = null;
  });
  return await connectPromise;
}

async function notifyTabsChanged() {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connectBridge();
    return;
  }
  try {
    const tabs = await collectTabsSnapshot();
    ws.send(JSON.stringify({ type: 'tabs_updated', tabs }));
  } catch {
    // Ignore transient tab query errors
  }
}

async function waitForTabComplete(tabId, timeoutMs = 25000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === 'complete') return current;

  return new Promise((resolve) => {
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      const finalTab = await chrome.tabs.get(tabId).catch(() => current);
      resolve(finalTab);
    };
    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

const normalizePositiveNumber = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

async function readViewportStateIsolated(tabId, timeoutMs = 500) {
  if (typeof chrome.scripting?.executeScript !== 'function') return null;
  const res = await raceWithTimeout(
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: () => {
        if (!window.__agyOcrDocToken) {
          window.__agyOcrDocToken = `od_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
        }
        return {
          dpr: window.devicePixelRatio,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          width: Math.round(window.innerWidth),
          height: Math.round(window.innerHeight),
          url: String(location.href || ''),
          docId: (window.__agySnapState && window.__agySnapState.docId)
            ? String(window.__agySnapState.docId)
            : String(window.__agyOcrDocToken),
        };
      },
    }),
    timeoutMs
  );
  if (res.status !== 'fulfilled') return null;
  const v = res.value?.[0]?.result;
  if (!v || typeof v !== 'object') return null;
  const dpr = normalizePositiveNumber(v.dpr);
  return {
    dpr,
    scrollX: typeof v.scrollX === 'number' && Number.isFinite(v.scrollX) && v.scrollX >= 0 ? v.scrollX : null,
    scrollY: typeof v.scrollY === 'number' && Number.isFinite(v.scrollY) && v.scrollY >= 0 ? v.scrollY : null,
    width: typeof v.width === 'number' && Number.isFinite(v.width) && v.width > 0 ? v.width : null,
    height: typeof v.height === 'number' && Number.isFinite(v.height) && v.height > 0 ? v.height : null,
    url: typeof v.url === 'string' ? v.url : '',
    docId: typeof v.docId === 'string' ? v.docId : '',
  };
}

function assertExpectedClickStateOrThrow(expectedState, vpState) {
  if (!expectedState || typeof expectedState !== 'object') return;
  if (Number.isFinite(expectedState.deadlineEpochMs) && Date.now() > expectedState.deadlineEpochMs) {
    throw new Error('OCR_CLICK_DEADLINE_EXCEEDED: unified OCR click deadline expired before dispatch (zero clicks sent).');
  }
  if (!vpState || typeof vpState !== 'object') {
    throw new Error('OCR_TARGET_CHANGED: unable to verify live page viewport/document state before click (zero clicks sent).');
  }
  if (expectedState.docId && vpState.docId && expectedState.docId !== vpState.docId) {
    throw new Error('OCR_TARGET_CHANGED: page document reloaded or navigated between OCR capture and click (zero clicks sent).');
  }
  if (expectedState.url && vpState.url && expectedState.url !== vpState.url) {
    throw new Error('OCR_TARGET_CHANGED: page URL changed between OCR capture and click (zero clicks sent).');
  }
  if (expectedState.scrollX !== null && expectedState.scrollX !== undefined && vpState.scrollX !== null
      && Math.abs(vpState.scrollX - expectedState.scrollX) > 4) {
    throw new Error(`OCR_TARGET_CHANGED: horizontal scroll drifted from ${expectedState.scrollX} to ${vpState.scrollX} (zero clicks sent).`);
  }
  if (expectedState.scrollY !== null && expectedState.scrollY !== undefined && vpState.scrollY !== null
      && Math.abs(vpState.scrollY - expectedState.scrollY) > 4) {
    throw new Error(`OCR_TARGET_CHANGED: vertical scroll drifted from ${expectedState.scrollY} to ${vpState.scrollY} (zero clicks sent).`);
  }
  if (expectedState.width && vpState.width && Math.abs(vpState.width - expectedState.width) > 4) {
    throw new Error(`OCR_TARGET_CHANGED: viewport width changed from ${expectedState.width} to ${vpState.width} (zero clicks sent).`);
  }
  // Allow Chrome's ~63px debugging infobar height delta, but reject genuine window resizes (> 100px).
  if (expectedState.height && vpState.height && Math.abs(vpState.height - expectedState.height) > 100) {
    throw new Error(`OCR_TARGET_CHANGED: viewport height changed from ${expectedState.height} to ${vpState.height} (zero clicks sent).`);
  }
  if (expectedState.dpr && vpState.dpr && Math.abs(vpState.dpr - expectedState.dpr) > 0.05) {
    throw new Error(`OCR_TARGET_CHANGED: page zoom/DPR changed from ${expectedState.dpr} to ${vpState.dpr} (zero clicks sent).`);
  }
}

async function readIsolatedDprViaDebugger(target, timeoutMs = 500) {
  if (typeof target?.tabId === 'number') {
    const vp = await readViewportStateIsolated(target.tabId, timeoutMs);
    if (vp?.dpr !== null && vp?.dpr !== undefined) return vp.dpr;
  }
  if (STORE_BUILD) {
    // Store build never invokes Runtime.evaluate; derive zoom/DPR from Page.getLayoutMetrics if available
    try {
      const m = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics');
      const cssW = normalizePositiveNumber(m?.cssVisualViewport?.clientWidth);
      const devW = normalizePositiveNumber(m?.visualViewport?.clientWidth);
      if (cssW && devW) return normalizePositiveNumber(devW / cssW) || 1;
    } catch {
      // Ignore
    }
    return null;
  }
  const probe = raceWithTimeout((async () => {
    try {
      const tree = await chrome.debugger.sendCommand(target, 'Page.getFrameTree');
      const mainFrameId = tree?.frameTree?.frame?.id;
      if (mainFrameId) {
        const world = await chrome.debugger.sendCommand(target, 'Page.createIsolatedWorld', {
          frameId: mainFrameId,
          worldName: 'agy_dpr_probe',
          grantUniveralAccess: false,
        });
        if (typeof world?.executionContextId === 'number') {
          const ev = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
            expression: 'window.devicePixelRatio',
            contextId: world.executionContextId,
            returnByValue: true,
          });
          const d = normalizePositiveNumber(ev?.result?.value);
          if (d !== null) return d;
        }
      }
    } catch {
      // Fallback to default world when isolated world creation is unsupported
    }
    const ev = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression: 'window.devicePixelRatio',
      returnByValue: true,
    });
    return normalizePositiveNumber(ev?.result?.value);
  })(), timeoutMs);
  const res = await probe;
  return res.status === 'fulfilled' ? normalizePositiveNumber(res.value) : null;
}

function isOtherExtensionDebuggerBlockError(err) {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /Cannot access a chrome-extension:\/\/ URL of different extension/i.test(msg);
}

function wrapOtherExtensionDebuggerBlockError(err, actionName = 'debugger') {
  const raw = err instanceof Error ? err.message : String(err || '');
  if (raw.includes('DEBUGGER_BLOCKED_BY_OTHER_EXTENSION:')) {
    return err instanceof Error ? err : new Error(raw);
  }
  return new Error(
    `DEBUGGER_BLOCKED_BY_OTHER_EXTENSION: Chrome refused debugger attach during "${actionName}" because another installed Chrome extension injected a chrome-extension:// iframe into this tab (${raw}). Workarounds: for DOM reads use chrome_snapshot({ selector, includeText: true, allFrames: true }) or chrome_batch action="extract" (no debugger needed); for UI actions use chrome_interact / chrome_batch; for screenshots focus the tab to use captureVisibleTab; or open a clean tab with isolated:true, incognito:true.`
  );
}

async function getWindowCaptureState(windowId) {
  if (windowId === undefined || windowId === null) {
    return { focused: false, minimized: false };
  }
  if (typeof chrome.windows?.get !== 'function') {
    return { focused: true, minimized: false };
  }
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (!win) return { focused: false, minimized: false };
  const minimized = win.state === 'minimized';
  return { focused: Boolean(win.focused) && !minimized, minimized };
}

async function captureVisibleTabBounded(windowId, options, timeoutMs = 1500) {
  let timer = null;
  try {
    return await Promise.race([
      chrome.tabs.captureVisibleTab(windowId, options),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('CAPTURE_VISIBLE_TAB_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function dispatchPointClickDomFallback({ x, y, button, clickCount }) {
  function deepElementFromPoint(px, py) {
    let el = document.elementFromPoint(px, py);
    let depth = 0;
    while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function' && depth < 16) {
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
      depth += 1;
    }
    return el;
  }
  const el = deepElementFromPoint(x, y);
  if (!el) {
    return { error: `NO_ELEMENT_AT_POINT: no DOM element found at (${Math.round(x)},${Math.round(y)}).` };
  }
  const btnNum = button === 'right' ? 2 : (button === 'middle' ? 1 : 0);
  const btnMask = button === 'right' ? 2 : (button === 'middle' ? 4 : 1);
  const baseInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: btnNum,
  };
  const firePtr = (type, extra = {}) => {
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent(type, { ...baseInit, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra }));
    }
  };
  const fireMouse = (type, extra = {}) => {
    el.dispatchEvent(new MouseEvent(type, { ...baseInit, ...extra }));
  };
  firePtr('pointerover', { buttons: 0 });
  firePtr('pointerenter', { bubbles: false, buttons: 0 });
  fireMouse('mouseover', { buttons: 0 });
  fireMouse('mouseenter', { bubbles: false, buttons: 0 });
  firePtr('pointermove', { buttons: 0 });
  fireMouse('mousemove', { buttons: 0 });
  const total = clickCount === 2 ? 2 : 1;
  for (let c = 1; c <= total; c += 1) {
    firePtr('pointerdown', { buttons: btnMask, detail: c });
    fireMouse('mousedown', { buttons: btnMask, detail: c });
    if (c === 1 && typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    firePtr('pointerup', { buttons: 0, detail: c });
    fireMouse('mouseup', { buttons: 0, detail: c });
    if (btnNum === 0) {
      fireMouse('click', { buttons: 0, detail: c });
    } else if (btnNum === 1) {
      fireMouse('auxclick', { buttons: 0, detail: c });
    } else if (btnNum === 2) {
      fireMouse('contextmenu', { buttons: 0, detail: c });
    }
  }
  if (total === 2 && btnNum === 0) {
    fireMouse('dblclick', { buttons: 0, detail: 2 });
  }
  return { ok: true, tag: String(el.tagName || '').toLowerCase() };
}

async function withDebugger(tabId, keepAttachedOrOpts, fn) {
  const opts = typeof keepAttachedOrOpts === 'boolean'
    ? (keepAttachedOrOpts ? { holdKey: 'cdp' } : {})
    : (keepAttachedOrOpts || {});
  return await debuggerLeases.run(tabId, opts, fn);
}

async function executeCommand(action, params) {
  try {
  switch (action) {
    case 'get_tabs': {
      const tabs = await collectTabsSnapshot();
      return { tabs };
    }

    case 'open_tab': {
      const url = String(params.url || '');
      if (!url) throw new Error('url is required');
      const isolated = Boolean(params.isolated) || Boolean(params.incognito);
      const wantIncognito = Boolean(params.incognito);
      const reuseExisting = isolated ? false : (params.reuseExisting !== false);
      const active = params.active !== false;

      if (isolated) {
        if (wantIncognito && typeof chrome.extension?.isAllowedIncognitoAccess === 'function') {
          const allowed = await chrome.extension.isAllowedIncognitoAccess().catch(() => false);
          if (!allowed) {
            throw new Error('INCOGNITO_NOT_ALLOWED: enable "Allow in incognito" for NullG — Chrome Bridge in chrome://extensions, or use isolated:true without incognito.');
          }
        }
        // Reuse an existing managed isolated window of matching incognito mode when requested (default true)
        const reuseIsolatedWin = params.reuseIsolatedWindow !== false;
        let targetIsolatedWin = null;
        if (reuseIsolatedWin && isolatedWindowIds.size > 0) {
          const allWins = await chrome.windows.getAll({ populate: false }).catch(() => []);
          const liveIds = new Set(allWins.map((w) => w.id));
          for (const wid of [...isolatedWindowIds]) {
            if (!liveIds.has(wid)) {
              isolatedWindowIds.delete(wid);
              continue;
            }
            const win = allWins.find((w) => w.id === wid);
            if (win && Boolean(win.incognito) === wantIncognito) {
              targetIsolatedWin = win;
              break;
            }
          }
        }
        if (targetIsolatedWin && targetIsolatedWin.id !== undefined) {
          const created = await chrome.tabs.create({ windowId: targetIsolatedWin.id, url, active });
          if (params.focusWindow) {
            await chrome.windows.update(targetIsolatedWin.id, { focused: true });
          }
          const completed = created.id !== undefined ? await waitForTabComplete(created.id, 15000) : created;
          const latestTabs = await collectTabsSnapshot();
          return {
            reused: false,
            isolated: true,
            incognito: Boolean(targetIsolatedWin.incognito),
            tabId: completed.id,
            windowId: completed.windowId,
            title: completed.title || '',
            url: completed.url || url,
            tabs: latestTabs,
          };
        }
        const newWin = await chrome.windows.create({
          url,
          focused: Boolean(params.focusWindow),
          incognito: wantIncognito,
          type: 'normal',
        });
        if (newWin?.id !== undefined) {
          isolatedWindowIds.add(newWin.id);
        }
        const firstTab = newWin?.tabs?.[0];
        const completed = firstTab?.id !== undefined ? await waitForTabComplete(firstTab.id, 15000) : (firstTab || {});
        const latestTabs = await collectTabsSnapshot();
        return {
          reused: false,
          isolated: true,
          incognito: Boolean(newWin?.incognito),
          tabId: completed.id,
          windowId: newWin?.id ?? completed.windowId,
          title: completed.title || '',
          url: completed.url || url,
          tabs: latestTabs,
        };
      }

      if (reuseExisting) {
        const tabs = await chrome.tabs.query({});
        const match = tabs.find((t) => {
          const u = t.url || t.pendingUrl || '';
          return u === url || u.startsWith(url);
        });
        if (match && match.id !== undefined) {
          if (active) {
            await chrome.tabs.update(match.id, { active: true });
          }
          if (params.focusWindow && match.windowId !== undefined) {
            await chrome.windows.update(match.windowId, { focused: true });
          }
          const latestTabs = await collectTabsSnapshot();
          return {
            reused: true,
            tabId: match.id,
            windowId: match.windowId,
            title: match.title || '',
            url: match.url || url,
            tabs: latestTabs,
          };
        }
      }

      const created = await chrome.tabs.create({ url, active });
      if (params.focusWindow && created.windowId !== undefined) {
        await chrome.windows.update(created.windowId, { focused: true });
      }
      const completed = created.id !== undefined
        ? await waitForTabComplete(created.id, 15000)
        : created;
      const latestTabs = await collectTabsSnapshot();
      return {
        reused: false,
        tabId: completed.id,
        windowId: completed.windowId,
        title: completed.title || '',
        url: completed.url || url,
        tabs: latestTabs,
      };
    }

    case 'activate_tab': {
      const tabId = Number(params.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      const focusedWindow = params.focusWindow === true;
      if (focusedWindow && tab?.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return {
        tabId,
        windowId: tab?.windowId,
        focusedWindow,
        title: tab?.title || '',
        url: tab?.url || '',
        ...(focusedWindow
          ? {
            foregroundWarning:
              'focusWindow:true pulled Chrome to the macOS foreground. Omit focusWindow (defaults to false) unless handing off to the user for manual login/2FA/CAPTCHA; chrome_interact, chrome_snapshot, chrome_batch, and chrome_eval all run in the background.',
          }
          : {}),
      };
    }

    case 'close_tab': {
      const tabId = Number(params.tabId);
      activeEvalByTab.delete(tabId);
      debuggerLeases.clearTab(tabId);
      await chrome.tabs.remove(tabId);
      return { closedTabId: tabId };
    }

    case 'navigate': {
      const tabId = Number(params.tabId);
      const url = String(params.url || '');
      await chrome.tabs.update(tabId, { url });
      const tab = await waitForTabComplete(tabId, Number(params.timeoutMs) || 25000);
      return {
        tabId,
        title: tab?.title || '',
        url: tab?.url || url,
        status: tab?.status || 'complete',
      };
    }

    case 'snapshot': {
      const tabId = Number(params.tabId);
      const hasExplicitFrame = params.frameId !== undefined && params.frameId !== null;
      const explicitFrameId = hasExplicitFrame ? Number(params.frameId) : null;
      const allFrames = !hasExplicitFrame && params.allFrames === true;
      const sharedSnapId = (allFrames || (explicitFrameId !== null && explicitFrameId > 0))
        ? `cs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
        : '';

      const rawMaxChars = Number(params.maxChars);
      const safeMaxChars = Number.isInteger(rawMaxChars) && rawMaxChars > 0
        ? Math.min(rawMaxChars, 100000)
        : 12000;
      const rawAllFramesTimeout = Number(params.allFramesTimeoutMs);
      const allFramesTimeoutMs = Number.isInteger(rawAllFramesTimeout) && rawAllFramesTimeout >= 500 && rawAllFramesTimeout <= 30000
        ? rawAllFramesTimeout
        : 12000;
      const snapshotSeq = Number(params.snapshotSeq) || 0;
      const hubSessionId = typeof params.hubSessionId === 'string' ? params.hubSessionId : '';
      const hubSessionEpoch = Number.isFinite(Number(params.hubSessionEpoch)) && Number(params.hubSessionEpoch) > 0
        ? Number(params.hubSessionEpoch)
        : 0;
      const baseSnapArg = {
        selector: typeof params.selector === 'string' ? params.selector : '',
        includeText: params.includeText !== false,
        maxChars: safeMaxChars,
        snapshotSeq,
        hubSessionId,
        hubSessionEpoch,
      };

      if (!allFrames) {
        const target = hasExplicitFrame ? { tabId, frameIds: [explicitFrameId] } : { tabId };
        const injections = await chrome.scripting.executeScript({
          target,
          func: domSnapshotInjected,
          args: [{
            ...baseSnapArg,
            attemptSeq: 0,
            forcedSnapshotId: sharedSnapId,
          }],
        });

        if (!(explicitFrameId !== null && explicitFrameId > 0)) {
          const mainRes = injections?.[0]?.result || {};
          const frameDocs = mainRes.documentId && !mainRes.staleOutOfOrder
            ? { '0': { documentId: mainRes.documentId } }
            : undefined;
          return { tabId, ...(frameDocs ? { frameDocs } : {}), ...mainRes };
        }

        return aggregateSnapshotFrames(injections, {
          tabId,
          sharedSnapId,
          allFrames: false,
          hasExplicitFrame,
          explicitFrameId,
          maxChars: safeMaxChars,
          includeText: params.includeText !== false,
        });
      }

      // Bounded allFrames execution: if a stalled cross-origin iframe blocks executeScript({ allFrames: true }),
      // degrade monotonically to main frame (attemptSeq: 1, brand-new snapshotId) so late allFrames results can
      // never hijack active ISOLATED refs and callers receive explicit partialFrames metadata.
      const allFramesPromise = chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: domSnapshotInjected,
        args: [{
          ...baseSnapArg,
          attemptSeq: 0,
          forcedSnapshotId: sharedSnapId,
        }],
      });
      const racedAll = await raceWithTimeout(allFramesPromise, allFramesTimeoutMs);
      if (racedAll.status === 'fulfilled') {
        return aggregateSnapshotFrames(racedAll.value, {
          tabId,
          sharedSnapId,
          allFrames: true,
          hasExplicitFrame: false,
          explicitFrameId: null,
          maxChars: safeMaxChars,
          includeText: params.includeText !== false,
        });
      }
      if (racedAll.status === 'rejected') {
        throw racedAll.reason;
      }
      // Timed out waiting for allFrames: detach rejection handler on abandoned promise so late errors stay silent.
      allFramesPromise.catch(() => {});

      const fallbackSnapId = `cs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const fallbackPromise = chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: domSnapshotInjected,
        args: [{
          ...baseSnapArg,
          attemptSeq: 1,
          forcedSnapshotId: fallbackSnapId,
        }],
      });
      const racedMain = await raceWithTimeout(fallbackPromise, 8000);
      if (racedMain.status === 'timeout') {
        fallbackPromise.catch(() => {});
        throw new Error(
          `SNAPSHOT_TIMEOUT: allFrames snapshot timed out after ${allFramesTimeoutMs}ms and main-frame fallback also timed out after 8000ms on tab ${tabId}.`
        );
      }
      if (racedMain.status === 'rejected') {
        throw racedMain.reason;
      }
      const mainRes = racedMain.value?.[0]?.result || {};
      const frameDocs = mainRes.documentId && !mainRes.staleOutOfOrder
        ? { '0': { documentId: mainRes.documentId } }
        : undefined;
      const framesList = mainRes.documentId && !mainRes.staleOutOfOrder
        ? [{
          frameId: 0,
          documentId: mainRes.documentId,
          url: mainRes.url || '',
          title: mainRes.title || '',
          elementCount: Array.isArray(mainRes.elements) ? mainRes.elements.length : 0,
          isTopFrame: true,
        }]
        : [];
      return {
        tabId,
        ...mainRes,
        snapshotId: mainRes.snapshotId || fallbackSnapId,
        allFrames: false,
        requestedAllFrames: true,
        effectiveAllFrames: false,
        partialFrames: true,
        framesFallbackReason: `allFrames_timeout_${allFramesTimeoutMs}ms`,
        frameCount: framesList.length,
        frames: framesList,
        ...(frameDocs ? { frameDocs } : {}),
      };
    }

    case 'interact': {
      const tabId = Number(params.tabId);
      if (String(params.action || '') === 'click_point') {
        const rawX = Number(params.x);
        const rawY = Number(params.y);
        if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || rawX < 0 || rawY < 0) {
          throw new Error('INVALID_PARAMS: click_point requires finite non-negative numeric x and y.');
        }
        const coordSpace = params.coordSpace === 'screenshot' ? 'screenshot' : 'css';
        const coordOrigin = params.coordOrigin === 'document' ? 'document' : 'viewport';
        const button = ['left', 'right', 'middle'].includes(String(params.button || 'left'))
          ? String(params.button || 'left')
          : 'left';
        const clickCount = params.clickCount === 2 ? 2 : 1;
        const verifyVisualChange = Boolean(params.verifyVisualChange);
        const allowDomFallback = params.allowDomFallback !== false;

        try {
          return await withDebugger(tabId, false, async (target) => {
            let vpState = null;
            [, vpState] = await Promise.all([
              chrome.debugger.sendCommand(target, 'Page.enable'),
              readViewportStateIsolated(tabId, 500),
            ]);
            assertExpectedClickStateOrThrow(params.expectedState, vpState);
            let dpr = vpState?.dpr ?? null;
            let cssX = rawX;
            let cssY = rawY;
            if (coordSpace === 'screenshot') {
              if (dpr === null) {
                dpr = await readIsolatedDprViaDebugger(target, 500);
              }
              if (dpr === null) {
                throw new Error('DPR_UNAVAILABLE: could not read window.devicePixelRatio for screenshot coordinate conversion.');
              }
              cssX = rawX / dpr;
              cssY = rawY / dpr;
            }
            // When coordinates originate from a fullPage document screenshot, require verified viewport state,
            // scroll target into viewport if needed, and re-read fresh scroll metrics before dispatching mouse events.
            let vpX = cssX;
            let vpY = cssY;
            if (coordOrigin === 'document') {
              if (!vpState || !vpState.height || !vpState.width
                  || vpState.scrollX === null || vpState.scrollY === null) {
                throw new Error('VIEWPORT_UNAVAILABLE: click_point with coordOrigin="document" requires readable viewport and scroll state.');
              }
              const outOfView = (
                cssX < vpState.scrollX || cssX >= vpState.scrollX + vpState.width
                || cssY < vpState.scrollY || cssY >= vpState.scrollY + vpState.height
              );
              if (outOfView) {
                if (typeof chrome.scripting?.executeScript !== 'function') {
                  throw new Error('VIEWPORT_UNAVAILABLE: cannot scroll target into viewport for coordOrigin="document".');
                }
                await chrome.scripting.executeScript({
                  target: { tabId },
                  world: 'ISOLATED',
                  func: (tx, ty) => {
                    window.scrollTo({
                      left: Math.max(0, Math.round(tx - window.innerWidth / 2)),
                      top: Math.max(0, Math.round(ty - window.innerHeight / 2)),
                      behavior: 'instant',
                    });
                  },
                  args: [cssX, cssY],
                });
                const postVp = await readViewportStateIsolated(tabId, 500);
                if (!postVp || !postVp.width || !postVp.height
                    || postVp.scrollX === null || postVp.scrollY === null) {
                  throw new Error('VIEWPORT_UNAVAILABLE: failed to read fresh viewport scroll state after scrolling.');
                }
                vpState = postVp;
              }
              vpX = cssX - vpState.scrollX;
              vpY = cssY - vpState.scrollY;
            }
            if (vpState && vpState.width && vpState.height) {
              if (vpX < 0 || vpY < 0 || vpX >= vpState.width || vpY >= vpState.height) {
                throw new Error(
                  `OUT_OF_VIEWPORT: resolved click_point (${Math.round(vpX)},${Math.round(vpY)}) is outside viewport ${vpState.width}x${vpState.height} (scroll=${vpState.scrollX},${vpState.scrollY}). Pass coordOrigin:"document" for fullPage screenshot coordinates.`
                );
              }
            }
            // Temporarily emulate Blink logical focus without stealing OS window focus so Chromium's
            // occluded/background tab compositor does not stall Input.dispatchMouseEvent(mouseMoved) for ~5s.
            let focusEmulated = false;
            try {
              await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
              focusEmulated = true;
            } catch {
              // Best-effort: older Chromium builds or minimal mocks may not implement Emulation domain
            }
            try {
              const shotParams = {
                format: 'jpeg',
                quality: 50,
                fromSurface: true,
                optimizeForSpeed: true,
              };
              let beforeB64 = null;
              if (verifyVisualChange) {
                const bShot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', shotParams).catch(() => null);
                beforeB64 = bShot?.data || null;
              }
              await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: vpX,
                y: vpY,
              });
              for (let c = 1; c <= clickCount; c += 1) {
                await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                  type: 'mousePressed',
                  x: vpX,
                  y: vpY,
                  button,
                  clickCount: c,
                });
                await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                  type: 'mouseReleased',
                  x: vpX,
                  y: vpY,
                  button,
                  clickCount: c,
                });
              }
              let visualDiff = null;
              if (verifyVisualChange && beforeB64) {
                await new Promise((r) => setTimeout(r, 90));
                const aShot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', shotParams).catch(() => null);
                if (aShot?.data) {
                  visualDiff = await compareBase64VisualFrames(beforeB64, aShot.data, 'image/jpeg');
                }
              }
              return {
                ok: true,
                tabId,
                action: 'click_point',
                coordSpace,
                coordOrigin,
                ...(dpr !== null ? { devicePixelRatio: dpr } : {}),
                inputCoords: { x: rawX, y: rawY },
                cssCoords: { x: Math.round(vpX * 10) / 10, y: Math.round(vpY * 10) / 10 },
                ...(vpState ? { scroll: { x: vpState.scrollX, y: vpState.scrollY }, viewport: { width: vpState.width, height: vpState.height } } : {}),
                button,
                clickCount,
                ...(visualDiff ? { visualDiff } : {}),
              };
            } finally {
              if (focusEmulated) {
                await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
              }
            }
          });
        } catch (err) {
          if (!allowDomFallback || !isOtherExtensionDebuggerBlockError(err) || typeof chrome.scripting?.executeScript !== 'function') {
            throw err;
          }
          // Honest DOM synthetic fallback when another extension (e.g. iCloud Passwords / 1Password)
          // injected a chrome-extension:// iframe that causes Chromium to refuse chrome.debugger.attach.
          let vpState = await readViewportStateIsolated(tabId, 500);
          assertExpectedClickStateOrThrow(params.expectedState, vpState);
          const dpr = vpState?.dpr ?? null;
          let cssX = rawX;
          let cssY = rawY;
          if (coordSpace === 'screenshot') {
            if (dpr === null) {
              throw new Error('DPR_UNAVAILABLE: could not read window.devicePixelRatio for screenshot coordinate conversion.');
            }
            cssX = rawX / dpr;
            cssY = rawY / dpr;
          }
          let vpX = cssX;
          let vpY = cssY;
          if (coordOrigin === 'document') {
            if (!vpState || !vpState.height || !vpState.width
                || vpState.scrollX === null || vpState.scrollY === null) {
              throw new Error('VIEWPORT_UNAVAILABLE: click_point with coordOrigin="document" requires readable viewport and scroll state.');
            }
            const outOfView = (
              cssX < vpState.scrollX || cssX >= vpState.scrollX + vpState.width
              || cssY < vpState.scrollY || cssY >= vpState.scrollY + vpState.height
            );
            if (outOfView) {
              await chrome.scripting.executeScript({
                target: { tabId },
                world: 'ISOLATED',
                func: (tx, ty) => {
                  window.scrollTo({
                    left: Math.max(0, Math.round(tx - window.innerWidth / 2)),
                    top: Math.max(0, Math.round(ty - window.innerHeight / 2)),
                    behavior: 'instant',
                  });
                },
                args: [cssX, cssY],
              });
              const postVp = await readViewportStateIsolated(tabId, 500);
              if (!postVp || !postVp.width || !postVp.height
                  || postVp.scrollX === null || postVp.scrollY === null) {
                throw new Error('VIEWPORT_UNAVAILABLE: failed to read fresh viewport scroll state after scrolling.');
              }
              vpState = postVp;
            }
            vpX = cssX - vpState.scrollX;
            vpY = cssY - vpState.scrollY;
          }
          if (vpState && vpState.width && vpState.height) {
            if (vpX < 0 || vpY < 0 || vpX >= vpState.width || vpY >= vpState.height) {
              throw new Error(
                `OUT_OF_VIEWPORT: resolved click_point (${Math.round(vpX)},${Math.round(vpY)}) is outside viewport ${vpState.width}x${vpState.height} (scroll=${vpState.scrollX},${vpState.scrollY}). Pass coordOrigin:"document" for fullPage screenshot coordinates.`
              );
            }
          }
          let beforeB64 = null;
          let canVisibleCapture = false;
          let fallbackTab = null;
          if (verifyVisualChange && typeof chrome.tabs?.captureVisibleTab === 'function') {
            fallbackTab = await chrome.tabs.get(tabId).catch(() => null);
            if (fallbackTab?.active && fallbackTab.windowId !== undefined) {
              const ws = await getWindowCaptureState(fallbackTab.windowId);
              canVisibleCapture = ws.focused;
              if (canVisibleCapture) {
                const rawBefore = await captureVisibleTabBounded(fallbackTab.windowId, { format: 'jpeg', quality: 50 }, 1200).catch(() => null);
                const comma = typeof rawBefore === 'string' ? rawBefore.indexOf(',') : -1;
                if (comma > 0) beforeB64 = rawBefore.slice(comma + 1);
              }
            }
          }
          const domResArr = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'ISOLATED',
            func: dispatchPointClickDomFallback,
            args: [{ x: vpX, y: vpY, button, clickCount }],
          });
          const domRes = domResArr?.[0]?.result;
          if (!domRes || domRes.error) {
            throw new Error(domRes?.error || 'DOM_FALLBACK_CLICK_FAILED: failed to dispatch fallback point click.');
          }
          let visualDiff = null;
          if (verifyVisualChange && beforeB64 && canVisibleCapture && fallbackTab?.windowId !== undefined) {
            await new Promise((r) => setTimeout(r, 90));
            const rawAfter = await captureVisibleTabBounded(fallbackTab.windowId, { format: 'jpeg', quality: 50 }, 1200).catch(() => null);
            const comma = typeof rawAfter === 'string' ? rawAfter.indexOf(',') : -1;
            if (comma > 0) {
              visualDiff = await compareBase64VisualFrames(beforeB64, rawAfter.slice(comma + 1), 'image/jpeg');
            }
          }
          return {
            ok: true,
            tabId,
            action: 'click_point',
            dispatchMode: 'dom_fallback_debugger_blocked',
            isTrusted: false,
            debuggerBlockedReason: 'third_party_extension_iframe',
            targetTag: domRes.tag,
            coordSpace,
            coordOrigin,
            ...(dpr !== null ? { devicePixelRatio: dpr } : {}),
            inputCoords: { x: rawX, y: rawY },
            cssCoords: { x: Math.round(vpX * 10) / 10, y: Math.round(vpY * 10) / 10 },
            ...(vpState ? { scroll: { x: vpState.scrollX, y: vpState.scrollY }, viewport: { width: vpState.width, height: vpState.height } } : {}),
            button,
            clickCount,
            ...(visualDiff ? { visualDiff } : {}),
          };
        }
      }
      const hasFrame = Number.isInteger(params.frameId) && params.frameId >= 0;
      const target = hasFrame ? { tabId, frameIds: [params.frameId] } : { tabId };
      let injections;
      try {
        injections = await chrome.scripting.executeScript({
          target,
          func: domInteractInjected,
          args: [params],
        });
      } catch (err) {
        if (hasFrame && params.frameId > 0) {
          throw new Error(`STALE_REF: target frameId=${params.frameId} is no longer accessible (${err?.message || err}). Call chrome_snapshot again.`);
        }
        throw err;
      }
      const injection = injections?.[0];
      if (!injection || !injection.result) {
        throw new Error(`STALE_REF: no execution result from frameId=${hasFrame ? params.frameId : 0}. Call chrome_snapshot again.`);
      }
      if (injection.result.error) {
        throw new Error(injection.result.error);
      }
      return { tabId, ...(hasFrame ? { frameId: params.frameId } : {}), ...injection.result };
    }

    case 'batch': {
      const tabId = Number(params.tabId);
      const hasFrame = Number.isInteger(params.frameId) && params.frameId >= 0;
      const target = hasFrame ? { tabId, frameIds: [params.frameId] } : { tabId };
      const trackedBatchId = typeof params.batchId === 'string' && params.batchId.trim()
        ? params.batchId.trim()
        : `local-batch-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const batchParams = params.batchId ? params : { ...params, batchId: trackedBatchId };
      activeBatches.set(trackedBatchId, { tabId, frameId: hasFrame ? params.frameId : null });
      let injections;
      try {
        injections = await chrome.scripting.executeScript({
          target,
          func: domBatchInjected,
          args: [batchParams],
        });
      } catch (err) {
        if (hasFrame && params.frameId > 0) {
          throw new Error(`STALE_REF: target frameId=${params.frameId} is no longer accessible (${err?.message || err}). Call chrome_snapshot again.`);
        }
        throw err;
      } finally {
        activeBatches.delete(trackedBatchId);
      }
      const injection = injections?.[0];
      if (!injection || !injection.result) {
        throw new Error(`STALE_REF: no execution result from frameId=${hasFrame ? params.frameId : 0}. Call chrome_snapshot again.`);
      }
      if (injection.result.error && !Array.isArray(injection.result.results)) {
        throw new Error(injection.result.error);
      }
      return { tabId, ...(hasFrame ? { frameId: params.frameId } : {}), ...injection.result };
    }

    case 'cancel_batch': {
      return await cancelBatchInTab(params);
    }

    case 'eval': {
      if (STORE_BUILD || !ALLOW_ARBITRARY_EVAL) {
        throw new Error('EVAL_DISABLED_IN_STORE_BUILD: arbitrary JS evaluation is disabled in the Chrome Web Store build. Use chrome_snapshot, chrome_interact, chrome_batch, or chrome_diagnostics instead.');
      }
      const tabId = Number(params.tabId);
      const expression = String(params.expression || '');
      const rawTimeout = params.timeoutMs === undefined ? 20000 : Number(params.timeoutMs);
      if (!Number.isInteger(rawTimeout) || rawTimeout < 500 || rawTimeout > 120000) {
        throw new Error(`INVALID_PARAMS: eval timeoutMs must be an integer between 500 and 120000, got ${JSON.stringify(params.timeoutMs)}.`);
      }
      const evalTimeoutMs = rawTimeout;
      const existingEval = activeEvalByTab.get(tabId);
      if (existingEval) {
        throw new Error(
          `EVAL_BUSY: another chrome_eval is already in flight on tab ${tabId} (started ${Date.now() - existingEval.startedAt}ms ago). Wait for it to settle or reload the tab before retrying.`
        );
      }
      const evalToken = Symbol('eval');
      activeEvalByTab.set(tabId, { token: evalToken, startedAt: Date.now() });
      let evalDispatched = false;
      try {
        // Use internal V8 Runtime.evaluate via chrome.debugger so strict page CSP (no unsafe-eval) never blocks evaluation.
        // Never force-detach debugger leases or call unconditional Runtime.terminateExecution on timeout so shared dialog/diagnostics holds remain intact.
        return await withDebugger(tabId, false, async (target) => {
          evalDispatched = true;
          const evalPromise = Promise.resolve(chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
            timeout: evalTimeoutMs,
          }));
          const trackedEval = evalPromise.finally(() => {
            if (activeEvalByTab.get(tabId)?.token === evalToken) {
              activeEvalByTab.delete(tabId);
            }
          });
          // Ensure abandoned late rejections after watchdog timeout never trigger unhandledRejection.
          trackedEval.catch(() => {});

          const raced = await raceWithTimeout(trackedEval, evalTimeoutMs + 250);
          if (raced.status === 'timeout') {
            throw new Error(
              `EVAL_TIMEOUT: chrome_eval timed out after ${evalTimeoutMs}ms on tab ${tabId} (executionState="unknown", retrySafe=false). Active debugger leases were preserved; avoid automatically retrying mutating scripts.`
            );
          }
          if (raced.status === 'rejected') {
            throw raced.reason;
          }
          const evalRes = raced.value;
          if (evalRes?.exceptionDetails) {
            const detail = evalRes.exceptionDetails.exception?.description
              || evalRes.exceptionDetails.text
              || 'Evaluation threw an exception';
            if (/execution\s+was\s+terminated/i.test(String(detail))) {
              throw new Error(
                `EVAL_TIMEOUT: chrome_eval exceeded ${evalTimeoutMs}ms V8 timeout on tab ${tabId} (executionState="unknown", retrySafe=false; detail: ${detail}).`
              );
            }
            throw new Error(detail);
          }
          return {
            tabId,
            value: evalRes?.result?.value !== undefined ? evalRes.result.value : (evalRes?.result?.description ?? null),
            type: evalRes?.result?.type || 'undefined',
          };
        });
      } catch (err) {
        if (!evalDispatched
            && !STORE_BUILD
            && ALLOW_ARBITRARY_EVAL
            && isOtherExtensionDebuggerBlockError(err)
            && typeof BRIDGE_CONFIG.localEvalMainWorldFn === 'function'
            && typeof chrome.scripting?.executeScript === 'function') {
          evalDispatched = true;
          const fallbackPromise = Promise.resolve(chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            world: 'MAIN',
            func: BRIDGE_CONFIG.localEvalMainWorldFn,
            args: [expression, evalTimeoutMs],
          }));
          const trackedFallback = fallbackPromise.finally(() => {
            if (activeEvalByTab.get(tabId)?.token === evalToken) {
              activeEvalByTab.delete(tabId);
            }
          });
          trackedFallback.catch(() => {});

          const raced = await raceWithTimeout(trackedFallback, evalTimeoutMs + 500);
          if (raced.status === 'timeout') {
            throw new Error(
              `EVAL_TIMEOUT: chrome_eval scripting fallback timed out after ${evalTimeoutMs}ms on tab ${tabId} (executionState="unknown", retrySafe=false).`
            );
          }
          if (raced.status === 'rejected') {
            throw raced.reason;
          }
          const fbRes = raced.value?.[0]?.result;
          if (!fbRes || typeof fbRes !== 'object') {
            throw wrapOtherExtensionDebuggerBlockError(err, 'eval');
          }
          if (fbRes.cspBlocked) {
            const wrapped = wrapOtherExtensionDebuggerBlockError(err, 'eval');
            throw new Error(
              `${wrapped.message} (MAIN-world chrome.scripting fallback was also blocked by page CSP: ${fbRes.error || 'unsafe-eval blocked'})`
            );
          }
          if (fbRes.timedOut) {
            throw new Error(
              `EVAL_TIMEOUT: chrome_eval scripting fallback exceeded ${evalTimeoutMs}ms on tab ${tabId} (executionState="unknown", retrySafe=false).`
            );
          }
          if (!fbRes.ok) {
            throw new Error(fbRes.error || 'Evaluation threw an exception');
          }
          return {
            tabId,
            value: fbRes.value !== undefined ? fbRes.value : null,
            type: fbRes.type || 'undefined',
            executionBackend: 'scripting_main_fallback',
            warning: 'chrome.debugger attach was blocked by another extension iframe; evaluated in MAIN world via chrome.scripting fallback.',
          };
        }
        if (!evalDispatched && activeEvalByTab.get(tabId)?.token === evalToken) {
          activeEvalByTab.delete(tabId);
        }
        throw err;
      }
    }

    case 'screenshot': {
      const tabId = Number(params.tabId);
      const format = params.format === 'png' ? 'png' : 'jpeg';
      const wantGrid = Boolean(params.grid);
      const gridStep = Number.isInteger(params.gridStep) ? params.gridStep : 0;
      const zoom = params.zoom && typeof params.zoom === 'object' ? params.zoom : null;
      const zoomPadding = params.zoomPadding;
      const zoomMaxWidth = params.zoomMaxWidth;
      const tab = await chrome.tabs.get(tabId);
      const normalizeDpr = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

      const maybePostProcess = async (rawDataUrl, viewport, dpr) => {
        if (!wantGrid && !zoom) {
          return { dataUrl: rawDataUrl, gridApplied: false, gridStep: null, cropBoxCss: null };
        }
        const m = String(rawDataUrl || '').match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
        if (!m) {
          return { dataUrl: rawDataUrl, gridApplied: false, gridStep: null, cropBoxCss: null };
        }
        const proc = await renderScreenshotWithGridOrZoom(m[2], {
          mimeType: m[1],
          viewportWidth: viewport?.width || 0,
          viewportHeight: viewport?.height || 0,
          dpr: dpr || 1,
          grid: wantGrid,
          gridStep,
          zoom,
          zoomPadding,
          zoomMaxWidth,
        });
        return {
          dataUrl: `data:${proc.mimeType};base64,${proc.base64}`,
          gridApplied: proc.gridApplied,
          gridStep: proc.gridStep,
          cropBoxCss: proc.cropBoxCss,
        };
      };

      const winState = (tab.active && tab.windowId !== undefined)
        ? await getWindowCaptureState(tab.windowId)
        : { focused: false, minimized: false };

      const tryVisibleTabScreenshot = async (timeoutMs) => {
        const [rawDataUrl, vpState] = await Promise.all([
          captureVisibleTabBounded(tab.windowId, {
            format,
            quality: format === 'jpeg' ? 85 : undefined,
          }, timeoutMs),
          readViewportStateIsolated(tabId, 500),
        ]);
        const devicePixelRatio = normalizeDpr(vpState?.dpr);
        const viewport = {
          width: vpState?.width || tab.width || null,
          height: vpState?.height || tab.height || null,
        };
        const post = await maybePostProcess(rawDataUrl, viewport, devicePixelRatio);
        return {
          tabId,
          dataUrl: post.dataUrl,
          coordOrigin: 'viewport',
          scroll: vpState ? { x: vpState.scrollX, y: vpState.scrollY } : null,
          viewport,
          devicePixelRatio,
          ...(post.gridApplied ? { gridApplied: true, gridStep: post.gridStep } : {}),
          ...(post.cropBoxCss ? { cropBoxCss: post.cropBoxCss } : {}),
        };
      };

      // Zero-banner fast path ONLY when the Chrome window is actually focused (not occluded):
      // calling captureVisibleTab on an unfocused/occluded macOS window queues an uncancellable
      // CopyOutputRequest in Chromium that stalls subsequent Page.captureScreenshot calls for 20-40s.
      if (tab.active && !params.fullPage && tab.windowId !== undefined && winState.focused) {
        try {
          return await tryVisibleTabScreenshot(1500);
        } catch {
          // Fall through to debugger Page.captureScreenshot
        }
      }

      try {
        return await withDebugger(tabId, false, async (target) => {
          await chrome.debugger.sendCommand(target, 'Page.enable');
          let focusEmulated = false;
          try {
            try {
              await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
              focusEmulated = true;
            } catch {
              // Optional on targets/browsers where focus emulation is unsupported.
            }
            const [metrics, vpState] = await Promise.all([
              chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics').catch(() => null),
              readViewportStateIsolated(tabId, 500),
            ]);
            const devicePixelRatio = vpState?.dpr ?? await readIsolatedDprViaDebugger(target, 500);
            let clip;
            if (params.fullPage) {
              const contentSize = metrics?.cssContentSize || metrics?.contentSize;
              if (contentSize && contentSize.width && contentSize.height) {
                clip = {
                  x: 0,
                  y: 0,
                  width: Math.min(contentSize.width, 4096),
                  height: Math.min(contentSize.height, 12000),
                  scale: 1,
                };
              }
            }
            const shot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
              format,
              quality: format === 'jpeg' ? 85 : undefined,
              fromSurface: true,
              optimizeForSpeed: !params.fullPage,
              captureBeyondViewport: Boolean(params.fullPage),
              clip,
            });
            const cssVv = metrics?.cssVisualViewport || metrics?.visualViewport || null;
            const scroll = vpState
              ? { x: vpState.scrollX, y: vpState.scrollY }
              : (cssVv ? { x: Math.round(cssVv.pageX || 0), y: Math.round(cssVv.pageY || 0) } : null);
            const viewport = clip
              ? { width: clip.width, height: clip.height }
              : (vpState ? { width: vpState.width, height: vpState.height } : null);
            const rawDataUrl = `data:image/${format};base64,${shot.data}`;
            const post = await maybePostProcess(rawDataUrl, viewport, devicePixelRatio);
            return {
              tabId,
              dataUrl: post.dataUrl,
              coordOrigin: params.fullPage ? 'document' : 'viewport',
              scroll,
              viewport,
              devicePixelRatio,
              ...(post.gridApplied ? { gridApplied: true, gridStep: post.gridStep } : {}),
              ...(post.cropBoxCss ? { cropBoxCss: post.cropBoxCss } : {}),
            };
          } finally {
            if (focusEmulated) {
              await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
            }
          }
        });
      } catch (err) {
        if (isOtherExtensionDebuggerBlockError(err) && tab.active && !params.fullPage && tab.windowId !== undefined && !winState.minimized) {
          try {
            return await tryVisibleTabScreenshot(1500);
          } catch {
            // Surface clear debugger-blocked error below
          }
        }
        throw err;
      }
    }

    case 'ocr_capture': {
      const tabId = Number(params.tabId);
      const ref = typeof params.ref === 'string' && params.ref.trim() ? params.ref.trim() : '';
      const selector = typeof params.selector === 'string' && params.selector.trim() ? params.selector.trim() : '';
      const documentId = typeof params.documentId === 'string' ? params.documentId : '';
      let targetRect = null;
      let vpState = null;

      if (ref || selector) {
        const resArr = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          func: ({ refStr, selStr, docId }) => {
            function findSel(root, sel) {
              let direct = null;
              try { direct = root.querySelector?.(sel) || null; } catch (err) {
                return { error: `INVALID_SELECTOR: malformed CSS selector "${sel}" (${err?.message || err}).` };
              }
              if (direct) return { el: direct };
              if (!root.querySelectorAll) return { el: null };
              for (const ch of root.querySelectorAll('*')) {
                if (ch.shadowRoot) {
                  const sub = findSel(ch.shadowRoot, sel);
                  if (sub.error || sub.el) return sub;
                }
              }
              return { el: null };
            }
            let el = null;
            if (refStr) {
              const st = window.__agySnapState;
              const m = /^@([^:]+):(?:f\d+:)?(e\d+)$/.exec(refStr);
              if (!m) return { error: `INVALID_REF: malformed ref "${refStr}".` };
              if (!st || st.activeSnapId !== m[1]) {
                return { error: `STALE_REF: ref "${refStr}" is stale. Call chrome_snapshot again.` };
              }
              if (docId && st.docId && st.docId !== docId) {
                return { error: `STALE_REF: document changed since snapshot "${m[1]}".` };
              }
              const rawEntry = st.refs?.get(m[2]) || null;
              el = (rawEntry && typeof rawEntry === 'object' && 'el' in rawEntry) ? rawEntry.el : rawEntry;
              if (!el || !el.isConnected) return { error: `STALE_REF: element for "${refStr}" is no longer connected.` };
            } else {
              const found = findSel(document, selStr);
              if (found.error) return found;
              el = found.el;
              if (!el) return { error: `ELEMENT_NOT_FOUND: no element matching selector "${selStr}".` };
            }
            let r = el.getBoundingClientRect();
            const vw = Math.round(window.innerWidth);
            const vh = Math.round(window.innerHeight);
            if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              r = el.getBoundingClientRect();
            }
            const x1 = Math.max(0, Math.floor(r.left));
            const y1 = Math.max(0, Math.floor(r.top));
            const x2 = Math.min(vw, Math.ceil(r.right));
            const y2 = Math.min(vh, Math.ceil(r.bottom));
            if (x2 - x1 < 4 || y2 - y1 < 4) {
              return { error: 'ELEMENT_NOT_VISIBLE: target element has zero visible viewport area.' };
            }
            if (!window.__agyOcrDocToken) {
              window.__agyOcrDocToken = `od_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
            }
            return {
              rect: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
              vp: {
                dpr: window.devicePixelRatio,
                scrollX: Math.round(window.scrollX),
                scrollY: Math.round(window.scrollY),
                width: vw,
                height: vh,
                url: String(location.href || ''),
                docId: (window.__agySnapState && window.__agySnapState.docId)
                  ? String(window.__agySnapState.docId)
                  : String(window.__agyOcrDocToken),
              },
            };
          },
          args: [{ refStr: ref, selStr: selector, docId: documentId }],
        });
        const out = resArr?.[0]?.result;
        if (!out || out.error) {
          throw new Error(out?.error || 'Failed to resolve target element for ocr_capture.');
        }
        targetRect = out.rect;
        vpState = out.vp;
      }

      // Capture full viewport PNG first:
      // 1) If window is actually focused, use zero-banner captureVisibleTab (~60ms).
      // 2) If unfocused/occluded or inactive tab, skip captureVisibleTab (which queues an uncancellable
      //    CopyOutputRequest that stalls occluded macOS windows for 20-40s) and go straight to debugger.
      // 3) If debugger is blocked by a third-party extension iframe, try bounded captureVisibleTab as fallback.
      let fullViewportPngBase64 = '';
      let fallbackDpr = null;
      const tab = await chrome.tabs.get(tabId);
      const winState = (tab.active && tab.windowId !== undefined)
        ? await getWindowCaptureState(tab.windowId)
        : { focused: false, minimized: false };

      const tryVisibleTabPng = async (timeoutMs) => {
        const [rawDataUrl, freshVp] = await Promise.all([
          captureVisibleTabBounded(tab.windowId, { format: 'png' }, timeoutMs),
          vpState ? Promise.resolve(vpState) : readViewportStateIsolated(tabId, 500),
        ]);
        if (!vpState && freshVp) vpState = freshVp;
        const comma = typeof rawDataUrl === 'string' ? rawDataUrl.indexOf(',') : -1;
        if (comma > 0) {
          fullViewportPngBase64 = rawDataUrl.slice(comma + 1);
        }
      };

      if (tab.active && tab.windowId !== undefined && winState.focused) {
        try {
          await tryVisibleTabPng(1500);
        } catch {
          // Fall through to debugger Page.captureScreenshot
        }
      }

      if (!fullViewportPngBase64) {
        try {
          await withDebugger(tabId, false, async (target) => {
            let focusEmulated = false;
            try {
              await chrome.debugger.sendCommand(target, 'Page.enable');
              try {
                await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
                focusEmulated = true;
              } catch {
                // Optional on targets/browsers where focus emulation is unsupported.
              }
              const shot = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
                format: 'png',
                fromSurface: true,
                optimizeForSpeed: true,
              });
              fullViewportPngBase64 = shot?.data || '';
              // Always refresh viewport dimensions AFTER attach/capture because Chrome's debugging
              // infobar can shrink viewport.height (~63px) relative to pre-attach measurements.
              const postAttachVp = await readViewportStateIsolated(tabId, 500);
              if (postAttachVp) {
                vpState = postAttachVp;
              } else {
                fallbackDpr = await readIsolatedDprViaDebugger(target, 500);
              }
            } finally {
              if (focusEmulated) {
                await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
              }
            }
          });
        } catch (err) {
          if (isOtherExtensionDebuggerBlockError(err) && tab.active && tab.windowId !== undefined && !winState.minimized) {
            try {
              await tryVisibleTabPng(1500);
            } catch {
              // Surface clear debugger-blocked error below
            }
          }
          if (!fullViewportPngBase64) {
            throw err;
          }
        }
      }

      const dpr = normalizePositiveNumber(vpState?.dpr) ?? normalizePositiveNumber(fallbackDpr) ?? 1;
      const vw = vpState?.width || tab.width || 1280;
      const vh = vpState?.height || tab.height || 800;
      let outBase64 = fullViewportPngBase64;
      let clipRect = { x: 0, y: 0, width: vw, height: vh };
      let cropped = false;

      if (targetRect && fullViewportPngBase64) {
        try {
          const post = await renderScreenshotWithGridOrZoom(fullViewportPngBase64, {
            mimeType: 'image/png',
            viewportWidth: vw,
            viewportHeight: vh,
            dpr,
            grid: false,
            zoom: {
              x1: targetRect.x,
              y1: targetRect.y,
              x2: targetRect.x + targetRect.width,
              y2: targetRect.y + targetRect.height,
            },
            zoomPadding: 0,
            zoomMaxWidth: 1400,
          });
          if (post && post.base64 && post.cropBoxCss) {
            outBase64 = post.base64;
            clipRect = {
              x: post.cropBoxCss.x1,
              y: post.cropBoxCss.y1,
              width: post.cropBoxCss.x2 - post.cropBoxCss.x1,
              height: post.cropBoxCss.y2 - post.cropBoxCss.y1,
            };
            cropped = true;
          }
        } catch {
          // Fall back to full viewport image with origin (0, 0) so coordinates stay exact.
        }
      }

      return {
        tabId,
        dataBase64: outBase64,
        format: 'png',
        clipOriginCss: { x: clipRect.x, y: clipRect.y },
        clipWidthCss: clipRect.width,
        clipHeightCss: clipRect.height,
        cropped,
        devicePixelRatio: dpr,
        viewport: { width: vw, height: vh },
        captureState: {
          url: vpState?.url || tab.url || '',
          docId: vpState?.docId || '',
          scrollX: vpState?.scrollX ?? null,
          scrollY: vpState?.scrollY ?? null,
          width: vw,
          height: vh,
          dpr,
          capturedAtMs: Date.now(),
        },
      };
    }

    case 'cdp': {
      if (STORE_BUILD || !ALLOW_RAW_CDP) {
        throw new Error('RAW_CDP_DISABLED_IN_STORE_BUILD: raw chrome_cdp_command is disabled in the Chrome Web Store build. Use narrow tools (chrome_interact, chrome_batch, chrome_upload_files, chrome_dialog, chrome_diagnostics) instead.');
      }
      const tabId = Number(params.tabId);
      const method = String(params.method || '');
      const commandParams = params.commandParams || {};
      const keepAttached = Boolean(params.keepAttached);
      return await withDebugger(tabId, keepAttached, async (target) => {
        const cdpResult = await chrome.debugger.sendCommand(target, method, commandParams);
        return { tabId, method, keepAttached, result: cdpResult ?? {} };
      });
    }

    case 'upload_files': {
      const tabId = Number(params.tabId);
      const files = Array.isArray(params.files) ? params.files.map(String) : [];
      if (files.length === 0) throw new Error('INVALID_PARAMS: files must be non-empty.');
      const frameId = Number.isInteger(params.frameId) && params.frameId >= 0 ? params.frameId : 0;
      const token = (typeof globalThis.crypto?.randomUUID === 'function')
        ? globalThis.crypto.randomUUID()
        : `up-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const scriptTarget = { tabId, frameIds: [frameId] };
      const tagResArr = await chrome.scripting.executeScript({
        target: scriptTarget,
        world: 'ISOLATED',
        func: tagFileInputInjected,
        args: [{
          ref: params.ref || '',
          selector: params.selector || '',
          documentId: params.documentId || '',
          token,
          fileCount: files.length,
          removeOnly: false,
        }],
      });
      const tagOut = tagResArr?.[0]?.result;
      if (!tagOut || tagOut.error) {
        throw new Error(tagOut?.error || 'Failed to resolve target <input type="file">.');
      }
      try {
        const trySetFilesOnTarget = async (target) => {
          await chrome.debugger.sendCommand(target, 'DOM.enable');
          const doc = await chrome.debugger.sendCommand(target, 'DOM.getDocument', { depth: -1, pierce: true });
          const hit = findTaggedCdpNode(doc?.root, token);
          if (!hit || (!hit.nodeId && !hit.backendNodeId)) return false;
          const cmd = hit.nodeId > 0
            ? { nodeId: hit.nodeId, files }
            : { backendNodeId: hit.backendNodeId, files };
          await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', cmd);
          return true;
        };

        let uploaded = await withDebugger(tabId, false, trySetFilesOnTarget);
        // Cross-origin OOPIF fallback: when targeting a subframe (frameId > 0) under Site Isolation,
        // inspect separate iframe debugger targets belonging to this tab.
        if (!uploaded && frameId > 0 && typeof chrome.debugger.getTargets === 'function') {
          const allTargets = await chrome.debugger.getTargets().catch(() => []);
          const subTargets = allTargets.filter((t) => (
            t && t.id && !t.attached && (
              (t.tabId === tabId && t.type !== 'page')
              || t.type === 'iframe'
            )
          ));
          for (const st of subTargets) {
            const subDbg = { targetId: st.id };
            let attachedSub = false;
            try {
              await chrome.debugger.attach(subDbg, '1.3');
              attachedSub = true;
              if (await trySetFilesOnTarget(subDbg)) {
                uploaded = true;
                break;
              }
            } catch (subErr) {
              if (String(subErr?.message || subErr).includes('AMBIGUOUS_UPLOAD_TARGET')) {
                throw subErr;
              }
            } finally {
              if (attachedSub) {
                await chrome.debugger.detach(subDbg).catch(() => {});
              }
            }
          }
        }
        if (!uploaded) {
          throw new Error('UPLOAD_NODE_NOT_FOUND: tagged <input type="file"> was not located in CDP DOM tree.');
        }
        return {
          ok: true,
          tabId,
          frameId,
          uploadedCount: files.length,
          accept: tagOut.accept || '',
          multiple: Boolean(tagOut.multiple),
        };
      } finally {
        await chrome.scripting.executeScript({
          target: scriptTarget,
          world: 'ISOLATED',
          func: tagFileInputInjected,
          args: [{ token, removeOnly: true }],
        }).catch(() => {});
      }
    }

    case 'dialog': {
      const tabId = Number(params.tabId);
      const action = String(params.action || 'inspect').toLowerCase();
      const summarizeArmed = (r) => (r ? { action: r.action, once: r.once, unwatchAfter: r.unwatchAfter } : null);
      if (action === 'watch') {
        let armedRule = null;
        if (params.autoHandle !== undefined && params.autoHandle !== null) {
          armedRule = debuggerState.armDialogAutoHandle(tabId, params.autoHandle);
        }
        await withDebugger(tabId, { holdKey: 'dialog' }, async (target) => {
          await chrome.debugger.sendCommand(target, 'Page.enable');
        });
        // If a dialog is already pending while autoHandle was armed, resolve it immediately.
        const existingPending = debuggerState.pendingDialogs.get(tabId) || null;
        if (armedRule && existingPending) {
          const accept = armedRule.action === 'accept';
          const payload = { accept };
          if (accept && typeof armedRule.promptText === 'string') {
            payload.promptText = armedRule.promptText;
          }
          if (armedRule.once !== false) debuggerState.armedDialogs.delete(tabId);
          await chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', payload);
          debuggerState.pendingDialogs.delete(tabId);
          debuggerState.handledDialogs.set(tabId, {
            ...existingPending,
            autoHandled: true,
            action: armedRule.action,
            handledAt: Date.now(),
          });
          if (armedRule.unwatchAfter) {
            await debuggerLeases.releaseHold(tabId, 'dialog').catch(() => {});
          }
        }
        return {
          ok: true,
          tabId,
          watching: debuggerLeases.hasHold(tabId, 'dialog'),
          armed: summarizeArmed(debuggerState.armedDialogs.get(tabId) || null),
          pending: debuggerState.pendingDialogs.get(tabId) || null,
          lastHandled: debuggerState.handledDialogs.get(tabId) || null,
        };
      }
      if (action === 'unwatch') {
        debuggerState.pendingDialogs.delete(tabId);
        debuggerState.armedDialogs.delete(tabId);
        const rel = await debuggerLeases.releaseHold(tabId, 'dialog');
        return {
          ok: true,
          tabId,
          watching: false,
          armed: null,
          detached: rel.detached,
          attached: debuggerLeases.isAttached(tabId),
          lastHandled: debuggerState.handledDialogs.get(tabId) || null,
        };
      }
      if (action === 'inspect') {
        return {
          ok: true,
          tabId,
          attached: debuggerLeases.isAttached(tabId),
          watching: debuggerLeases.hasHold(tabId, 'dialog'),
          armed: summarizeArmed(debuggerState.armedDialogs.get(tabId) || null),
          pending: debuggerState.pendingDialogs.get(tabId) || null,
          lastHandled: debuggerState.handledDialogs.get(tabId) || null,
        };
      }
      if (action === 'accept' || action === 'dismiss') {
        const accept = action === 'accept';
        const keepAttached = Boolean(params.keepAttached);
        const prev = debuggerState.pendingDialogs.get(tabId) || null;
        await withDebugger(
          tabId,
          keepAttached ? { holdKey: 'dialog' } : { releaseKeys: ['dialog'] },
          async (target) => {
            const payload = { accept };
            if (accept && typeof params.promptText === 'string') {
              payload.promptText = params.promptText;
            }
            await chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', payload);
          }
        );
        debuggerState.pendingDialogs.delete(tabId);
        return {
          ok: true,
          tabId,
          action,
          attached: debuggerLeases.isAttached(tabId),
          handledDialog: prev,
        };
      }
      throw new Error(`INVALID_PARAMS: unknown dialog action "${action}". Allowed: inspect, watch, unwatch, accept, dismiss.`);
    }

    case 'diagnostics': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) {
        throw new Error(`INVALID_PARAMS: diagnostics requires a valid tabId (got ${JSON.stringify(params.tabId)}).`);
      }
      const action = String(params.action || 'read').toLowerCase();
      if (!['start', 'read', 'clear', 'stop'].includes(action)) {
        throw new Error(`INVALID_PARAMS: unknown diagnostics action "${action}". Allowed: start, read, clear, stop.`);
      }
      if (action === 'start') {
        const st = debuggerState.ensureDiag(tabId);
        st.capturing = true;
        try {
          await withDebugger(tabId, { holdKey: 'diagnostics' }, async (target) => {
            await chrome.debugger.sendCommand(target, 'Runtime.enable');
            await chrome.debugger.sendCommand(target, 'Log.enable');
            await chrome.debugger.sendCommand(target, 'Network.enable');
          });
        } catch (err) {
          st.capturing = false;
          throw err;
        }
        return {
          ok: true,
          tabId,
          capturing: true,
          consoleBuffered: st.console.length,
          networkBuffered: st.network.length,
        };
      }
      if (action === 'clear') {
        const st = debuggerState.ensureDiag(tabId);
        st.console.length = 0;
        st.network.length = 0;
        st.inflight.clear();
        return { ok: true, tabId, capturing: st.capturing, cleared: true };
      }
      if (action === 'stop') {
        const st = debuggerState.ensureDiag(tabId);
        st.capturing = false;
        st.inflight.clear();
        const rel = await debuggerLeases.releaseHold(tabId, 'diagnostics');
        return {
          ok: true,
          tabId,
          capturing: false,
          detached: rel.detached,
          attached: debuggerLeases.isAttached(tabId),
          consoleBuffered: st.console.length,
          networkBuffered: st.network.length,
        };
      }
      const kind = String(params.kind || 'all').toLowerCase();
      if (!['all', 'console', 'network'].includes(kind)) {
        throw new Error(`INVALID_PARAMS: diagnostics kind must be "all", "console", or "network" (got "${kind}").`);
      }
      const st = debuggerState.ensureDiag(tabId);
      const onlyErrors = Boolean(params.onlyErrors);
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(params.limit) || 50)));
      const clearAfter = Boolean(params.clearAfter);
      let consoleItems = kind === 'network' ? [] : st.console.slice();
      let networkItems = kind === 'console' ? [] : st.network.slice();
      if (onlyErrors) {
        consoleItems = consoleItems.filter((c) => c.level === 'error' || c.level === 'warning' || c.level === 'warn' || c.source === 'exception');
        networkItems = networkItems.filter((n) => n.failed);
      }
      const totalConsole = consoleItems.length;
      const totalNetwork = networkItems.length;
      consoleItems = consoleItems.slice(-limit);
      networkItems = networkItems.slice(-limit);
      if (clearAfter) {
        if (kind !== 'network') st.console.length = 0;
        if (kind !== 'console') st.network.length = 0;
      }
      return {
        ok: true,
        tabId,
        capturing: st.capturing,
        consoleCount: consoleItems.length,
        consoleTotalMatched: totalConsole,
        networkCount: networkItems.length,
        networkTotalMatched: totalNetwork,
        console: consoleItems,
        network: networkItems,
        ...(!st.capturing && totalConsole === 0 && totalNetwork === 0
          ? { note: 'Diagnostics capture is not active on this tab yet. Call chrome_diagnostics with action="start" first, then reproduce and call action="read".' }
          : {}),
      };
    }

    case 'reload_extension': {
      const currentVersion = chrome.runtime?.getManifest?.().version || null;
      if (reloadScheduled) {
        return { ok: false, reloading: false, currentVersion, error: 'reload_already_scheduled' };
      }
      if (activeCommandCount > 1) {
        return { ok: false, reloading: false, currentVersion, error: 'extension_busy_in_flight_command' };
      }
      if (typeof chrome?.runtime?.reload !== 'function') {
        return { ok: false, reloading: false, currentVersion, error: 'runtime_reload_unavailable' };
      }
      let delayMs = 60;
      if (params.delayMs !== undefined) {
        if (typeof params.delayMs !== 'number' || !Number.isInteger(params.delayMs) || params.delayMs < 20 || params.delayMs > 1000) {
          return { ok: false, reloading: false, currentVersion, error: 'INVALID_PARAMS: delayMs must be an integer between 20 and 1000.' };
        }
        delayMs = params.delayMs;
      }
      if (typeof params.reloadNonce !== 'string' || !params.reloadNonce.trim() || params.reloadNonce.length > 128) {
        return { ok: false, reloading: false, currentVersion, error: 'INVALID_PARAMS: reloadNonce must be a non-empty string (<= 128 chars).' };
      }
      const reloadNonce = params.reloadNonce.trim();
      let deadlineEpochMs = null;
      if (params.deadlineEpochMs !== undefined) {
        if (typeof params.deadlineEpochMs !== 'number' || !Number.isFinite(params.deadlineEpochMs) || params.deadlineEpochMs <= 0) {
          return { ok: false, reloading: false, currentVersion, error: 'INVALID_PARAMS: deadlineEpochMs must be a positive finite number.' };
        }
        deadlineEpochMs = params.deadlineEpochMs;
      }
      if (typeof chrome?.storage?.local?.set !== 'function') {
        return { ok: false, reloading: false, currentVersion, error: 'reload_nonce_storage_unavailable' };
      }
      const cmdStartMono = monoNow();
      const maxScheduleMonoMs = RELOAD_SCHED_PERSIST_TIMEOUT_MS + 500;
      const maxExecMonoMs = RELOAD_SCHED_PERSIST_TIMEOUT_MS + delayMs + RELOAD_EXEC_PERSIST_TIMEOUT_MS + 500;
      const isPastDeadline = (reserveMs = 0) => (
        deadlineEpochMs !== null && Date.now() + reserveMs > deadlineEpochMs
      );
      if (isPastDeadline(delayMs)) {
        return { ok: false, reloading: false, currentVersion, error: 'reload_schedule_deadline_exceeded' };
      }

      reloadScheduled = true;
      const myKey = pendingReloadKey(reloadNonce);
      const mySeq = reloadStorage.nextReloadSeq();
      const myCreatedAtMs = Date.now();
      await reloadStorage.hydrateReloadStorageState(
        Math.max(1, Math.min(RELOAD_SCHED_PERSIST_TIMEOUT_MS, maxScheduleMonoMs - (monoNow() - cmdStartMono)))
      );
      if (monoNow() - cmdStartMono > maxScheduleMonoMs || isPastDeadline(delayMs)) {
        reloadScheduled = false;
        reloadStorage.invalidatePendingReloadStorage(reloadNonce);
        return { ok: false, reloading: false, currentVersion, error: 'reload_schedule_deadline_exceeded' };
      }
      try {
        await setStorageWithTimeout({
          [myKey]: {
            nonce: reloadNonce,
            prevWorkerInstanceId: WORKER_INSTANCE_ID,
            phase: 'scheduled',
            seq: mySeq,
            createdAtMs: myCreatedAtMs,
          },
        }, RELOAD_SCHED_PERSIST_TIMEOUT_MS, () => reloadStorage.invalidatePendingReloadStorage(reloadNonce));
      } catch (err) {
        reloadScheduled = false;
        reloadStorage.invalidatePendingReloadStorage(reloadNonce);
        const errMsg = err && typeof err.message === 'string' && err.message ? err.message : String(err);
        return { ok: false, reloading: false, currentVersion, error: `reload_nonce_persist_failed: ${errMsg}` };
      }
      if (monoNow() - cmdStartMono > maxScheduleMonoMs || isPastDeadline(delayMs)) {
        reloadScheduled = false;
        reloadStorage.invalidatePendingReloadStorage(reloadNonce);
        return { ok: false, reloading: false, currentVersion, error: 'reload_schedule_deadline_exceeded' };
      }
      reloadStorage.recordPendingReloadKey(myKey);
      try {
        Promise.resolve(chrome.storage.local.set({
          [PENDING_RELOAD_KEYS_INDEX]: reloadStorage.knownPendingReloadKeys.slice(),
        })).catch(() => {});
      } catch {
        // Real Chrome uses get(null); index write is fallback support only.
      }

      setTimeout(async () => {
        if (monoNow() - cmdStartMono > maxExecMonoMs || isPastDeadline(0)) {
          reloadScheduled = false;
          reloadStorage.invalidatePendingReloadStorage(reloadNonce);
          emitOrQueueReloadFailure('reload_execution_deadline_exceeded', reloadNonce);
          return;
        }
        try {
          await setStorageWithTimeout({
            [myKey]: {
              nonce: reloadNonce,
              prevWorkerInstanceId: WORKER_INSTANCE_ID,
              phase: 'executing',
              seq: mySeq,
              createdAtMs: myCreatedAtMs,
            },
          }, RELOAD_EXEC_PERSIST_TIMEOUT_MS, () => reloadStorage.invalidatePendingReloadStorage(reloadNonce));
        } catch (err) {
          reloadScheduled = false;
          reloadStorage.invalidatePendingReloadStorage(reloadNonce);
          const errMsg = err && typeof err.message === 'string' && err.message ? err.message : String(err);
          console.error('[agy-chrome-bridge] failed to persist executing reload marker:', errMsg);
          emitOrQueueReloadFailure(`reload_executing_marker_failed: ${errMsg}`, reloadNonce);
          return;
        }
        if (monoNow() - cmdStartMono > maxExecMonoMs || isPastDeadline(0)) {
          reloadScheduled = false;
          reloadStorage.invalidatePendingReloadStorage(reloadNonce);
          emitOrQueueReloadFailure('reload_execution_deadline_exceeded', reloadNonce);
          return;
        }
        try {
          chrome.runtime.reload();
        } catch (err) {
          reloadScheduled = false;
          reloadStorage.invalidatePendingReloadStorage(reloadNonce);
          const errMsg = err && typeof err.message === 'string' && err.message ? err.message : String(err);
          console.error('[agy-chrome-bridge] chrome.runtime.reload() failed:', errMsg);
          emitOrQueueReloadFailure(errMsg, reloadNonce);
          return;
        }
        // Positive execution confirmation is emitted strictly AFTER chrome.runtime.reload() returns without throwing.
        if (ws && ws.readyState === WebSocket.OPEN && socketWelcomed) {
          try {
            ws.send(JSON.stringify({ type: 'reload_invoking', reloadNonce }));
          } catch {
            // If sending fails, Hub will honestly keep executionConfirmed=false (unverified).
          }
        }
      }, delayMs);
      return { ok: true, reloading: true, currentVersion, delayMs, workerInstanceId: WORKER_INSTANCE_ID, noncePersisted: true };
    }

    default:
      throw new Error(`Unsupported extension action: ${action}`);
  }
  } catch (err) {
    if (isOtherExtensionDebuggerBlockError(err)) {
      throw wrapOtherExtensionDebuggerBlockError(err, action);
    }
    throw err;
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('agy_bridge_watchdog', { periodInMinutes: 0.5 });
  ensureOffscreenKeepalive();
  connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('agy_bridge_watchdog', { periodInMinutes: 0.5 });
  ensureOffscreenKeepalive();
  connectBridge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'agy_bridge_watchdog') {
    ensureOffscreenKeepalive();
    connectBridge();
  }
});

function isTrustedExtensionSender(sender, expectedPathPrefix = '') {
  if (!sender || typeof sender !== 'object') return false;
  const ownId = chrome.runtime?.id;
  if (ownId && sender.id !== ownId) return false;
  if (expectedPathPrefix && typeof chrome.runtime?.getURL === 'function') {
    const expectedUrl = chrome.runtime.getURL(expectedPathPrefix);
    if (typeof sender.url !== 'string' || !sender.url.startsWith(expectedUrl)) return false;
  }
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'offscreen_heartbeat') {
    if (!isTrustedExtensionSender(sender, 'offscreen.html')) {
      sendResponse({ ok: false, error: 'UNAUTHORIZED_SENDER' });
      return false;
    }
    connectBridge();
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.type === 'popup_get_status'
      || msg?.type === 'popup_set_paused'
      || msg?.type === 'popup_stop_all'
      || msg?.type === 'popup_reconnect') {
    if (!isTrustedExtensionSender(sender, 'popup.html')) {
      sendResponse({ ok: false, error: 'UNAUTHORIZED_POPUP_SENDER' });
      return false;
    }
  }
  if (msg?.type === 'popup_get_status') {
    void hydratePauseState()
      .then(() => sendResponse(buildPopupStatus()))
      .catch(() => sendResponse(buildPopupStatus()));
    return true;
  }
  if (msg?.type === 'popup_set_paused') {
    const nextPaused = Boolean(msg.paused);
    const reqEpoch = ++pauseStateEpoch;
    void (async () => {
      try {
        if (typeof chrome.storage?.local?.set !== 'function') {
          throw new Error('chrome.storage.local.set unavailable');
        }
        await setStorageWithTimeout({ agyAgentPaused: nextPaused }, 2000);
        if (pauseStateEpoch === reqEpoch) {
          agentPaused = nextPaused;
          pauseStateHydrated = true;
          refreshBadge();
        }
        sendResponse(buildPopupStatus());
      } catch (err) {
        sendResponse({
          ok: false,
          paused: agentPaused,
          error: `PAUSE_PERSIST_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
    return true;
  }
  if (msg?.type === 'popup_stop_all') {
    // Synchronously engage pause & advance epoch BEFORE launching parallel cancel + detach + persist.
    pauseStateEpoch += 1;
    agentPaused = true;
    pauseStateHydrated = true;
    refreshBadge();
    void (async () => {
      const persistPromise = (async () => {
        if (typeof chrome.storage?.local?.set !== 'function') {
          return 'chrome.storage.local.set unavailable';
        }
        try {
          await setStorageWithTimeout({ agyAgentPaused: true }, 2000);
          return '';
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      })();

      const cancelPromise = (async () => {
        let cancelledBatches = 0;
        const failedBatches = [];
        const entries = [...activeBatches.entries()];
        await Promise.all(entries.map(async ([bid, info]) => {
          try {
            const ack = await cancelBatchInTab({
              batchId: bid,
              tabId: info.tabId,
              ...(info.frameId !== null ? { frameId: info.frameId } : {}),
              expiresAtEpochMs: Date.now() + 15000,
            });
            if (ack && ack.ok === true && ack.acked === true) {
              cancelledBatches += 1;
            } else {
              failedBatches.push({ batchId: bid, error: ack?.error || 'cancel_not_acked' });
            }
          } catch (err) {
            failedBatches.push({ batchId: bid, error: err instanceof Error ? err.message : String(err) });
          }
        }));
        return { cancelledBatches, failedBatches };
      })();

      const detachPromise = debuggerLeases.detachAll();

      const [persistError, cancelRes, detachRes] = await Promise.all([
        persistPromise,
        cancelPromise,
        detachPromise,
      ]);

      const failures = [];
      if (persistError) failures.push(`persist:${persistError}`);
      if (cancelRes.failedBatches.length > 0) failures.push(`cancel_failed:${cancelRes.failedBatches.length}`);
      if (detachRes.failedTabIds.length > 0) failures.push(`detach_failed:${detachRes.failedTabIds.length}`);

      if (failures.length > 0) {
        sendResponse({
          ...buildPopupStatus({
            detachedCount: detachRes.detachedCount,
            cancelledBatches: cancelRes.cancelledBatches,
            failedBatches: cancelRes.failedBatches,
            failedDetachTabIds: detachRes.failedTabIds,
          }),
          ok: false,
          error: `STOP_INCOMPLETE: ${failures.join('; ')}`,
        });
      } else {
        sendResponse(buildPopupStatus({
          detachedCount: detachRes.detachedCount,
          cancelledBatches: cancelRes.cancelledBatches,
          failedBatches: [],
          failedDetachTabIds: [],
        }));
      }
    })();
    return true;
  }
  if (msg?.type === 'popup_reconnect') {
    runtimeBridgeCreds = null;
    consecutiveReconnectFailures = 0;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
    void connectBridge({ forceRefreshCreds: true }).then(() => sendResponse(buildPopupStatus()));
    return true;
  }
  return false;
});

chrome.action?.onClicked?.addListener(() => {
  if (reloadScheduled) {
    return;
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // Ignore
    }
    ws = null;
  }
  connectBridge();
});

chrome.tabs.onCreated.addListener(() => notifyTabsChanged());
chrome.tabs.onRemoved.addListener((tabId) => {
  activeEvalByTab.delete(tabId);
  debuggerLeases.clearTab(tabId);
  debuggerState.deleteTab(tabId);
  notifyTabsChanged();
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
    notifyTabsChanged();
  }
});
chrome.windows.onFocusChanged.addListener(() => notifyTabsChanged());
chrome.windows.onRemoved?.addListener((windowId) => {
  isolatedWindowIds.delete(windowId);
  notifyTabsChanged();
});

chrome.debugger.onEvent?.addListener((source, method, params) => {
  debuggerState.handleEvent(source, method, params);
});

chrome.debugger.onDetach.addListener((source) => {
  if (source?.tabId !== undefined) {
    activeEvalByTab.delete(source.tabId);
    debuggerLeases.clearTab(source.tabId);
    debuggerState.clearTab(source.tabId);
  }
});

// Immediate boot on Service Worker evaluation
ensureOffscreenKeepalive();
connectBridge();
