// Modular ring-buffer state & helpers for chrome_dialog, chrome_diagnostics, and chrome_upload_files (v1.8.0)

const MAX_DIAG_ENTRIES = 200;
const SENSITIVE_HDR = new Set([
  'authorization', 'x-authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'x-goog-api-key', 'api-key', 'x-auth-token', 'x-access-token',
  'x-csrf-token', 'x-xsrf-token', 'x-session-token', 'x-secret',
]);
const SAFE_DIAG_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'access-control-allow-origin',
  'cache-control', 'content-encoding', 'content-length', 'content-type',
  'date', 'etag', 'host', 'last-modified', 'origin', 'pragma', 'server',
  'status', 'user-agent', 'vary', 'x-correlation-id', 'x-request-id', 'x-trace-id',
]);
const SENSITIVE_QS = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'api_key', 'apikey',
  'key', 'secret', 'client_secret', 'password', 'passwd', 'pwd', 'auth',
  'session', 'session_id', 'sid', 'sig', 'signature', 'jwt', 'code',
  'x-amz-security-token', 'x-amz-signature', 'x-amz-credential',
]);
const SENSITIVE_KV_RE = /((?:^|[?&#])(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|client_secret|password|passwd|pwd|auth|session|session_id|sid|sig|signature|jwt|code|x-amz-security-token|x-amz-signature|x-amz-credential)=)[^&#]*/gi;
const SENSITIVE_JSON_KEY_RE = /^(?:token|auth|jwt|key|apikey|api_?key|sig|signature|password|passwd|pwd|secret|client_?secret|access_?token|refresh_?token|id_?token|authorization|cookie|set-cookie|session_?id|private_?key|x-amz-security-token|x-amz-signature|x-amz-credential)$/i;
const SENSITIVE_JSON_KV_RE = /(["']?(?:token|auth|jwt|key|apikey|api_?key|sig|signature|password|passwd|pwd|secret|client_secret|access_?token|refresh_?token|id_?token|authorization|cookie|session_?id|private_?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"',\s}]+)/gi;

function redactPlainTextPatterns(raw) {
  let out = raw;
  for (const [re, rep] of SENSITIVE_TEXT_RE) {
    out = out.replace(re, rep);
  }
  out = out.replace(SENSITIVE_KV_RE, '$1[REDACTED]');
  out = out.replace(SENSITIVE_JSON_KV_RE, '$1"[REDACTED]"');
  return out;
}

function redactParsedJsonRecursive(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactPlainTextPatterns(val);
  if (typeof val !== 'object') return val;
  if (depth >= 8) return '[REDACTED_DEPTH_LIMIT]';
  if (Array.isArray(val)) return val.map((item) => redactParsedJsonRecursive(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (SENSITIVE_JSON_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactParsedJsonRecursive(v, depth + 1);
    }
  }
  return out;
}

export function redactUrl(raw, maxLen = 512) {
  if (typeof raw !== 'string' || !raw) return '';
  let out = raw;
  try {
    const u = new URL(raw);
    if (u.username) u.username = 'REDACTED';
    if (u.password) u.password = 'REDACTED';
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QS.has(k.toLowerCase())) {
        u.searchParams.set(k, '[REDACTED]');
      }
    }
    // Strip URL fragments completely to prevent implicit OAuth / SPA fragment secret leaks
    if (u.hash) {
      u.hash = '';
    }
    out = u.toString();
  } catch {
    out = raw
      .replace(/#.*$/, '')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1REDACTED@')
      .replace(SENSITIVE_KV_RE, '$1[REDACTED]');
  }
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

const SENSITIVE_TEXT_RE = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]'],
  [/\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]'],
];

export function redactSensitiveText(raw, maxLen = 1024) {
  if (typeof raw !== 'string' || !raw) return '';
  const trimmed = raw.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const sanitizedJson = JSON.stringify(redactParsedJsonRecursive(JSON.parse(trimmed)));
      return sanitizedJson.length > maxLen ? `${sanitizedJson.slice(0, maxLen)}…` : sanitizedJson;
    } catch {
      // Fall through to plain-text redaction
    }
  }
  const out = redactPlainTextPatterns(raw);
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

export function computeGrayGridDiffPct(gridA, gridB, pixelThreshold = 8, thresholdPct = 0.05) {
  if (!gridA || !gridB || gridA.length !== gridB.length || gridA.length === 0) return null;
  let changedCount = 0;
  let sumAbs = 0;
  for (let i = 0; i < gridA.length; i += 1) {
    const d = Math.abs(gridA[i] - gridB[i]);
    sumAbs += d;
    if (d >= pixelThreshold) changedCount += 1;
  }
  const changedPct = Math.round((changedCount / gridA.length) * 10000) / 100;
  const meanAbsDelta = Math.round((sumAbs / gridA.length) * 100) / 100;
  const dim = Math.round(Math.sqrt(gridA.length));
  return {
    changed: changedPct >= thresholdPct,
    changedPct,
    meanAbsDelta,
    thresholdPct,
    sampleSize: `${dim}x${dim}`,
  };
}

export async function compareBase64VisualFrames(beforeB64, afterB64, mimeType = 'image/jpeg') {
  if (typeof beforeB64 !== 'string' || typeof afterB64 !== 'string' || !beforeB64 || !afterB64) {
    return null;
  }
  if (beforeB64 === afterB64) {
    return { changed: false, changedPct: 0, meanAbsDelta: 0, thresholdPct: 0.05, sampleSize: '64x64' };
  }
  if (typeof globalThis.createImageBitmap === 'function' && typeof globalThis.OffscreenCanvas === 'function' && typeof globalThis.atob === 'function') {
    try {
      const decodeGrid = async (b64) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: mimeType });
        const dim = 64;
        const bmp = await createImageBitmap(blob, {
          resizeWidth: dim,
          resizeHeight: dim,
          resizeQuality: 'low',
        }).catch(() => createImageBitmap(blob));
        try {
          const canvas = new OffscreenCanvas(dim, dim);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bmp, 0, 0, dim, dim);
          const rgba = ctx.getImageData(0, 0, dim, dim).data;
          const gray = new Uint8Array(dim * dim);
          for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
            gray[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
          }
          return gray;
        } finally {
          bmp.close?.();
        }
      };
      const [gA, gB] = await Promise.all([decodeGrid(beforeB64), decodeGrid(afterB64)]);
      return computeGrayGridDiffPct(gA, gB);
    } catch {
      // Fall through to lightweight fallback
    }
  }
  return { changed: true, changedPct: 100, meanAbsDelta: 255, thresholdPct: 0.05, sampleSize: 'byte_fallback' };
}

/**
 * Pure OffscreenCanvas post-processor for Chrome screenshots:
 * - Optional CSS-viewport `zoom: { x1, y1, x2, y2 }` (+padding, width capped at zoomMaxWidth)
 * - Optional CSS-viewport coordinate `grid: true` ruler overlay (labels match click_point coordSpace:"css")
 * Zero external deps, 100% MV3 CWS compliant.
 */
export async function renderScreenshotWithGridOrZoom(
  base64Data,
  {
    mimeType = 'image/jpeg',
    viewportWidth = 0,
    viewportHeight = 0,
    dpr = 1,
    grid = false,
    gridStep = 0,
    zoom = null,
    zoomPadding = 0.2,
    zoomMaxWidth = 800,
  } = {}
) {
  if ((!grid && !zoom) || typeof base64Data !== 'string' || !base64Data) {
    return { base64: base64Data, mimeType, gridApplied: false, gridStep: null, cropBoxCss: null };
  }
  if (typeof globalThis.createImageBitmap !== 'function'
      || typeof globalThis.OffscreenCanvas !== 'function'
      || typeof globalThis.atob !== 'function'
      || typeof globalThis.btoa !== 'function') {
    return { base64: base64Data, mimeType, gridApplied: false, gridStep: null, cropBoxCss: null };
  }
  const bin = atob(base64Data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mimeType });
  const bmp = await createImageBitmap(blob);
  try {
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const cssW = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : Math.round(bmp.width / safeDpr);
    const cssH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : Math.round(bmp.height / safeDpr);
    const pxPerCssX = bmp.width / Math.max(1, cssW);
    const pxPerCssY = bmp.height / Math.max(1, cssH);

    let cropX1 = 0;
    let cropY1 = 0;
    let cropX2 = cssW;
    let cropY2 = cssH;
    let cropBoxCss = null;
    if (zoom && typeof zoom === 'object') {
      const rx1 = Number(zoom.x1);
      const ry1 = Number(zoom.y1);
      const rx2 = Number(zoom.x2);
      const ry2 = Number(zoom.y2);
      if ([rx1, ry1, rx2, ry2].every(Number.isFinite) && rx2 > rx1 && ry2 > ry1) {
        const pad = Math.min(1, Math.max(0, Number.isFinite(Number(zoomPadding)) ? Number(zoomPadding) : 0.2));
        const bw = rx2 - rx1;
        const bh = ry2 - ry1;
        cropX1 = Math.max(0, Math.floor(rx1 - bw * pad));
        cropY1 = Math.max(0, Math.floor(ry1 - bh * pad));
        cropX2 = Math.min(cssW, Math.ceil(rx2 + bw * pad));
        cropY2 = Math.min(cssH, Math.ceil(ry2 + bh * pad));
        if (cropX2 > cropX1 && cropY2 > cropY1) {
          cropBoxCss = { x1: cropX1, y1: cropY1, x2: cropX2, y2: cropY2 };
        } else {
          cropX1 = 0; cropY1 = 0; cropX2 = cssW; cropY2 = cssH;
        }
      }
    }

    const srcX = Math.max(0, Math.round(cropX1 * pxPerCssX));
    const srcY = Math.max(0, Math.round(cropY1 * pxPerCssY));
    const srcW = Math.max(1, Math.min(bmp.width - srcX, Math.round((cropX2 - cropX1) * pxPerCssX)));
    const srcH = Math.max(1, Math.min(bmp.height - srcY, Math.round((cropY2 - cropY1) * pxPerCssY)));

    const maxOutW = cropBoxCss
      ? Math.min(1600, Math.max(64, Number.isFinite(Number(zoomMaxWidth)) ? Math.round(Number(zoomMaxWidth)) : 800))
      : Math.min(1600, bmp.width);
    const outScale = srcW > maxOutW ? (maxOutW / srcW) : 1;
    const outW = Math.max(1, Math.round(srcW * outScale));
    const outH = Math.max(1, Math.round(srcH * outScale));

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

    let appliedGridStep = null;
    if (grid) {
      const spanCssW = cropX2 - cropX1;
      const spanCssH = cropY2 - cropY1;
      const autoStep = spanCssW <= 700 ? 100 : (spanCssW <= 1300 ? 150 : 200);
      const step = Number.isInteger(gridStep) && gridStep >= 25 && gridStep <= 400 ? gridStep : autoStep;
      appliedGridStep = step;
      const outPerCssX = outW / Math.max(1, spanCssW);
      const outPerCssY = outH / Math.max(1, spanCssH);

      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(14, 165, 233, 0.42)';
      ctx.font = 'bold 11px -apple-system, BlinkMacSystemFont, monospace';
      ctx.textBaseline = 'top';

      const drawTag = (text, px, py) => {
        const w = Math.ceil(ctx.measureText(text).width) + 6;
        const h = 14;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
        ctx.fillRect(px, py, w, h);
        ctx.fillStyle = '#38bdf8';
        ctx.fillText(text, px + 3, py + 2);
      };

      const startX = Math.ceil(cropX1 / step) * step;
      for (let gx = startX; gx < cropX2; gx += step) {
        const px = Math.round((gx - cropX1) * outPerCssX) + 0.5;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, outH);
        ctx.stroke();
        if (px + 28 < outW) drawTag(String(gx), px + 2, 2);
      }

      const startY = Math.ceil(cropY1 / step) * step;
      for (let gy = startY; gy < cropY2; gy += step) {
        const py = Math.round((gy - cropY1) * outPerCssY) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, py);
        ctx.lineTo(outW, py);
        ctx.stroke();
        if (py + 16 < outH) drawTag(String(gy), 2, py + 2);
      }
      ctx.restore();
    }

    const outMime = mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    const outBlob = await canvas.convertToBlob({
      type: outMime,
      ...(outMime === 'image/jpeg' ? { quality: 0.82 } : {}),
    });
    const outBuf = new Uint8Array(await outBlob.arrayBuffer());
    let outStr = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < outBuf.length; i += chunkSize) {
      outStr += String.fromCharCode(...outBuf.subarray(i, i + chunkSize));
    }
    return {
      base64: btoa(outStr),
      mimeType: outMime,
      gridApplied: Boolean(grid),
      gridStep: appliedGridStep,
      cropBoxCss,
      outputWidthPx: outW,
      outputHeightPx: outH,
    };
  } finally {
    bmp.close?.();
  }
}

export function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(headers)) {
    if (n >= 40) break;
    const kl = String(k).toLowerCase();
    if (SENSITIVE_HDR.has(kl) || kl.includes('secret') || kl.includes('token') || kl.includes('cookie') || kl.includes('auth')) {
      out[k] = '[REDACTED]';
    } else if (kl === 'referer' || kl === 'referrer' || kl === 'location') {
      out[k] = redactUrl(String(v ?? ''), 256);
    } else if (SAFE_DIAG_HEADERS.has(kl)) {
      const s = redactSensitiveText(String(v ?? ''), 256);
      out[k] = s;
    } else {
      // Unknown custom headers are redacted by default (strict allowlist)
      out[k] = '[REDACTED]';
    }
    n += 1;
  }
  return out;
}

function pushBounded(arr, item) {
  arr.push(item);
  if (arr.length > MAX_DIAG_ENTRIES) {
    arr.splice(0, arr.length - MAX_DIAG_ENTRIES);
  }
}

export function createDebuggerLeaseManager({ attach, detach }) {
  const leases = new Map(); // tabId -> { activeOps, holds: Set<string>, attached: boolean, attachPromise: Promise<void> | null }
  let stopEpoch = 0; // Incremented on detachAll() to abort in-flight attaches started before Stop

  function getOrCreate(tabId) {
    let l = leases.get(tabId);
    if (!l) {
      l = { activeOps: 0, holds: new Set(), attached: false, attachPromise: null, detachPromise: null };
      leases.set(tabId, l);
    }
    return l;
  }

  async function tryDetachLease(tabId, lease) {
    if (lease.detachPromise) return await lease.detachPromise;
    if (!lease.attached) return { detached: false, error: null };
    lease.detachPromise = (async () => {
      try {
        await Promise.resolve(detach({ tabId }));
        lease.attached = false;
        return { detached: true, error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/not attached|no tab|cannot find/i.test(msg)) {
          lease.attached = false;
          return { detached: true, error: null };
        }
        // Preserve lease.attached = true on real detach failure so subsequent Stop/detachAll retries and reports it.
        return { detached: false, error: msg };
      } finally {
        lease.detachPromise = null;
      }
    })();
    return await lease.detachPromise;
  }

  async function maybeDetach(tabId, lease) {
    if (lease.activeOps === 0 && lease.holds.size === 0) {
      if (lease.attached) {
        await tryDetachLease(tabId, lease);
      }
      if (lease.activeOps === 0 && lease.holds.size === 0 && !lease.attached && !lease.attachPromise) {
        leases.delete(tabId);
      }
    }
  }

  async function ensureAttached(tabId, lease) {
    // Wait for any in-flight detach to settle before checking lease.attached so we never
    // reuse a dying debugger session right as chrome.debugger.detach completes.
    if (lease.detachPromise) {
      await lease.detachPromise;
    }
    if (lease.attached) return;
    if (!lease.attachPromise) {
      lease.attachPromise = (async () => {
        try {
          await attach({ tabId });
          lease.attached = true;
        } catch (err) {
          const msg = String(err?.message || err);
          if (msg.includes('Already attached')) {
            lease.attached = true;
          } else {
            throw err;
          }
        } finally {
          lease.attachPromise = null;
        }
      })();
    }
    await lease.attachPromise;
  }

  async function run(tabId, opts, fn) {
    const { holdKey = null, releaseKeys = [] } = (opts && typeof opts === 'object') ? opts : {};
    const lease = getOrCreate(tabId);
    const runEpoch = stopEpoch;
    lease.activeOps += 1;
    let attachedHere = false;
    try {
      await ensureAttached(tabId, lease);
      attachedHere = true;
      if (stopEpoch !== runEpoch) {
        throw new Error('AGENT_STOPPED_DURING_ATTACH: Stop & Detach All occurred while debugger attach was in flight.');
      }
      const result = await fn({ tabId });
      // Grant persistent hold ONLY after fn succeeds and Stop did not fire during execution.
      if (holdKey && stopEpoch === runEpoch) {
        lease.holds.add(String(holdKey));
      }
      return result;
    } finally {
      for (const rk of releaseKeys) {
        lease.holds.delete(String(rk));
      }
      lease.activeOps = Math.max(0, lease.activeOps - 1);
      if (attachedHere) {
        await maybeDetach(tabId, lease);
      } else if (lease.activeOps === 0 && lease.holds.size === 0 && !lease.attached && !lease.attachPromise) {
        leases.delete(tabId);
      }
    }
  }

  async function releaseHold(tabId, holdKey) {
    const lease = leases.get(tabId);
    if (!lease) return { detached: false, remainingHolds: [] };
    lease.holds.delete(String(holdKey));
    const hadAttached = lease.attached;
    await maybeDetach(tabId, lease);
    return {
      detached: hadAttached && !lease.attached,
      remainingHolds: [...lease.holds],
    };
  }

  function isAttached(tabId) {
    const lease = leases.get(tabId);
    return Boolean(lease && (lease.attached || lease.holds.size > 0 || lease.attachPromise));
  }

  function hasHold(tabId, holdKey) {
    return Boolean(leases.get(tabId)?.holds.has(String(holdKey)));
  }

  function clearTab(tabId) {
    const lease = leases.get(tabId);
    if (lease) {
      lease.holds.clear();
      lease.attached = false;
      if (lease.activeOps === 0 && !lease.attachPromise) {
        leases.delete(tabId);
      }
    }
  }

  function listAttachedTabIds() {
    const out = [];
    for (const [tid, lease] of leases.entries()) {
      if (lease.attached || lease.holds.size > 0 || lease.attachPromise) out.push(tid);
    }
    return out;
  }

  async function detachAll() {
    stopEpoch += 1;
    const entries = [...leases.entries()];
    let detachedCount = 0;
    const failedTabIds = [];
    const errors = [];
    for (const [tid, lease] of entries) {
      lease.holds.clear();
      if (lease.attachPromise) {
        await lease.attachPromise.catch(() => {});
      }
      if (lease.attached) {
        const res = await tryDetachLease(tid, lease);
        if (res.detached) {
          detachedCount += 1;
        } else if (res.error) {
          failedTabIds.push(tid);
          errors.push({ tabId: tid, error: res.error });
        }
      }
      if (!lease.attached && lease.activeOps === 0 && !lease.attachPromise) {
        leases.delete(tid);
      }
    }
    return {
      ok: failedTabIds.length === 0,
      detachedCount,
      failedTabIds,
      errors,
    };
  }

  return { run, releaseHold, isAttached, hasHold, clearTab, listAttachedTabIds, detachAll };
}

export function createDebuggerEventState({ onAutoHandleDialog } = {}) {
  const pendingDialogs = new Map(); // tabId -> dialogInfo
  const armedDialogs = new Map(); // tabId -> { action: 'accept'|'dismiss', promptText, once, unwatchAfter, armedAt }
  const handledDialogs = new Map(); // tabId -> last auto-handled dialog summary
  const diagTabs = new Map(); // tabId -> { capturing, console: [], network: [], inflight: Map<reqId, obj> }

  function ensureDiag(tabId) {
    let st = diagTabs.get(tabId);
    if (!st) {
      st = { capturing: false, console: [], network: [], inflight: new Map() };
      diagTabs.set(tabId, st);
    }
    return st;
  }

  function armDialogAutoHandle(tabId, rule) {
    if (!rule || typeof rule !== 'object') {
      armedDialogs.delete(tabId);
      return null;
    }
    const action = String(rule.action || '').toLowerCase();
    if (action !== 'accept' && action !== 'dismiss') {
      throw new Error(`INVALID_PARAMS: autoHandle.action must be "accept" or "dismiss", got ${JSON.stringify(rule.action)}.`);
    }
    const normalized = {
      action,
      promptText: typeof rule.promptText === 'string' ? rule.promptText : undefined,
      once: rule.once !== false,
      unwatchAfter: Boolean(rule.unwatchAfter),
      armedAt: Date.now(),
    };
    armedDialogs.set(tabId, normalized);
    return normalized;
  }

  function handleEvent(source, method, params = {}) {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;

    if (method === 'Page.javascriptDialogOpening') {
      const info = {
        type: String(params.type || 'alert'),
        message: String(params.message || '').slice(0, 2000),
        defaultPrompt: params.defaultPrompt !== undefined ? String(params.defaultPrompt).slice(0, 500) : '',
        url: redactUrl(String(params.url || '')),
        hasBrowserHandler: Boolean(params.hasBrowserHandler),
        openedAt: Date.now(),
      };
      pendingDialogs.set(tabId, info);
      const rule = armedDialogs.get(tabId);
      if (rule && typeof onAutoHandleDialog === 'function') {
        if (rule.once !== false) armedDialogs.delete(tabId);
        void Promise.resolve(onAutoHandleDialog(tabId, info, rule)).catch(() => {});
      }
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      pendingDialogs.delete(tabId);
      return;
    }

    const st = diagTabs.get(tabId);
    if (!st || !st.capturing) return;

    if (method === 'Runtime.consoleAPICalled') {
      const level = String(params.type || 'log');
      const text = (Array.isArray(params.args) ? params.args : [])
        .map((a) => {
          if (a?.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
          return String(a?.description || a?.type || '');
        })
        .join(' ')
        .slice(0, 1024);
      const topFrame = params.stackTrace?.callFrames?.[0];
      pushBounded(st.console, {
        source: 'console',
        level,
        text: redactSensitiveText(text, 1024),
        ...(topFrame?.url ? { url: redactUrl(topFrame.url), line: topFrame.lineNumber } : {}),
        ts: Date.now(),
      });
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      const ex = params.exceptionDetails || {};
      const desc = ex.exception?.description || ex.text || 'Uncaught exception';
      pushBounded(st.console, {
        source: 'exception',
        level: 'error',
        text: redactSensitiveText(String(desc), 1024),
        ...(ex.url ? { url: redactUrl(ex.url), line: ex.lineNumber } : {}),
        ts: Date.now(),
      });
      return;
    }
    if (method === 'Log.entryAdded') {
      const e = params.entry || {};
      pushBounded(st.console, {
        source: String(e.source || 'browser'),
        level: String(e.level || 'info'),
        text: redactSensitiveText(String(e.text || ''), 1024),
        ...(e.url ? { url: redactUrl(e.url), line: e.lineNumber } : {}),
        ts: Date.now(),
      });
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const rid = String(params.requestId || '');
      if (!rid) return;
      if (st.inflight.size > 400) {
        const firstKey = st.inflight.keys().next().value;
        st.inflight.delete(firstKey);
      }
      st.inflight.set(rid, {
        requestId: rid,
        method: String(params.request?.method || 'GET'),
        url: redactUrl(String(params.request?.url || '')),
        type: String(params.type || ''),
        requestHeaders: redactHeaders(params.request?.headers),
        ts: Date.now(),
      });
      return;
    }
    if (method === 'Network.responseReceived') {
      const rid = String(params.requestId || '');
      const base = st.inflight.get(rid) || { requestId: rid, method: '', ts: Date.now() };
      st.inflight.delete(rid);
      const status = Number(params.response?.status || 0);
      pushBounded(st.network, {
        ...base,
        url: redactUrl(String(params.response?.url || base.url || '')),
        status,
        statusText: String(params.response?.statusText || '').slice(0, 80),
        mimeType: String(params.response?.mimeType || '').slice(0, 80),
        failed: status >= 400 || status === 0,
        responseHeaders: redactHeaders(params.response?.headers),
        durationMs: Math.max(0, Date.now() - (base.ts || Date.now())),
      });
      return;
    }
    if (method === 'Network.loadingFailed') {
      const rid = String(params.requestId || '');
      const base = st.inflight.get(rid) || { requestId: rid, method: '', url: '', ts: Date.now() };
      st.inflight.delete(rid);
      pushBounded(st.network, {
        ...base,
        status: 0,
        failed: true,
        errorText: String(params.errorText || 'net::ERR_FAILED').slice(0, 200),
        canceled: Boolean(params.canceled),
        durationMs: Math.max(0, Date.now() - (base.ts || Date.now())),
      });
    }
  }

  function clearTab(tabId) {
    pendingDialogs.delete(tabId);
    armedDialogs.delete(tabId);
    const st = diagTabs.get(tabId);
    if (st) {
      st.capturing = false;
      st.inflight.clear();
    }
  }

  function deleteTab(tabId) {
    pendingDialogs.delete(tabId);
    armedDialogs.delete(tabId);
    handledDialogs.delete(tabId);
    diagTabs.delete(tabId);
  }

  return {
    pendingDialogs,
    armedDialogs,
    handledDialogs,
    diagTabs,
    ensureDiag,
    armDialogAutoHandle,
    handleEvent,
    clearTab,
    deleteTab,
  };
}

/**
 * Self-contained ISOLATED-world function to validate and temporarily mark a target <input type="file">.
 */
export function tagFileInputInjected({ ref, selector, documentId, token, fileCount, removeOnly }) {
  if (removeOnly) {
    const cleanRoot = (root) => {
      if (!root?.querySelectorAll) return;
      for (const el of root.querySelectorAll(`[data-agy-upload-tmp="${token}"]`)) {
        el.removeAttribute('data-agy-upload-tmp');
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) cleanRoot(el.shadowRoot);
      }
    };
    cleanRoot(document);
    return { ok: true };
  }

  function findSel(root, sel) {
    let direct = null;
    try {
      direct = root.querySelector?.(sel) || null;
    } catch (err) {
      throw new Error(`INVALID_SELECTOR: malformed CSS selector "${sel}" (${err?.message || err}).`);
    }
    if (direct) return direct;
    if (!root.querySelectorAll) return null;
    for (const child of root.querySelectorAll('*')) {
      if (child.shadowRoot) {
        const hit = findSel(child.shadowRoot, sel);
        if (hit) return hit;
      }
    }
    return null;
  }

  let el = null;
  if (ref) {
    const st = window.__agySnapState;
    const m = /^@([^:]+):(?:f\d+:)?(e\d+)$/.exec(String(ref).trim());
    if (!m) return { error: `INVALID_REF: malformed ref "${ref}".` };
    const currentSnap = st?.activeSnapId || '';
    if (!st || currentSnap !== m[1]) {
      return { error: `STALE_REF: ref "${ref}" belongs to snapshot "${m[1]}" (current: "${currentSnap || 'none'}"). Call chrome_snapshot again.` };
    }
    if (documentId && st.docId && st.docId !== documentId) {
      return { error: `STALE_REF: document changed since snapshot "${m[1]}".` };
    }
    const rec = st.refs?.get(m[2]);
    if (!rec || !rec.el || !rec.el.isConnected) {
      return { error: `STALE_REF: element "${ref}" detached or missing.` };
    }
    el = rec.el;
  } else if (selector) {
    const st = window.__agySnapState;
    if (documentId && st?.docId && st.docId !== documentId) {
      return { error: `STALE_REF: document changed (expected documentId "${documentId}", current "${st.docId}").` };
    }
    try {
      el = findSel(document, String(selector));
    } catch (selErr) {
      return { error: String(selErr?.message || selErr) };
    }
    if (!el) return { error: `Element not found for selector "${selector}".` };
  } else {
    return { error: 'INVALID_PARAMS: provide either ref or selector for chrome_upload_files.' };
  }

  if (el.tagName !== 'INPUT' || String(el.type || '').toLowerCase() !== 'file') {
    return { error: `INVALID_TARGET: element <${String(el.tagName || '').toLowerCase()}> is not an <input type="file">.` };
  }
  if (el.disabled) {
    return { error: 'INVALID_TARGET: target <input type="file"> is disabled.' };
  }
  if (fileCount > 1 && !el.multiple) {
    return { error: `INVALID_TARGET: target <input type="file"> does not have the "multiple" attribute (got ${fileCount} files).` };
  }
  el.setAttribute('data-agy-upload-tmp', token);
  return { ok: true, accept: String(el.accept || ''), multiple: Boolean(el.multiple) };
}

export function findTaggedCdpNode(rootNode, token) {
  if (!rootNode || typeof rootNode !== 'object') return null;
  const stack = [rootNode];
  const hits = [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node.attributes)) {
      let hasToken = false;
      let inputType = '';
      for (let i = 0; i + 1 < node.attributes.length; i += 2) {
        const attrName = String(node.attributes[i] || '').toLowerCase();
        if (attrName === 'data-agy-upload-tmp' && node.attributes[i + 1] === token) {
          hasToken = true;
        } else if (attrName === 'type') {
          inputType = String(node.attributes[i + 1] || '').toLowerCase();
        }
      }
      if (hasToken) {
        const tagUpper = String(node.nodeName || node.localName || '').toUpperCase();
        if (tagUpper === 'INPUT' && inputType === 'file') {
          hits.push({ nodeId: node.nodeId || 0, backendNodeId: node.backendNodeId || 0 });
        }
      }
    }
    if (node.contentDocument) stack.push(node.contentDocument);
    if (Array.isArray(node.shadowRoots)) {
      for (let i = node.shadowRoots.length - 1; i >= 0; i -= 1) stack.push(node.shadowRoots[i]);
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push(node.children[i]);
    }
  }
  if (hits.length > 1) {
    throw new Error(`AMBIGUOUS_UPLOAD_TARGET: expected 1 tagged <input type="file">, found ${hits.length} (possible page DOM tampering).`);
  }
  return hits.length === 1 ? hits[0] : null;
}
