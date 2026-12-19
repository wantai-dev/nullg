#!/usr/bin/env node
import crypto from 'node:crypto';
import http from 'node:http';
import {
  getOwnProfileAlias,
  isWindowFocusBlocked,
  loadKnownBrowserIds,
  loadOrCreateSecret,
  loadProfileAliases,
  readCompatEnv,
  recordKnownBrowserId,
  saveProfileAlias,
  saveScreenshotWithRetention,
  timingSafeTokenEqual,
  toRawBrowserId,
} from './config.mjs';
import { createProfileRouter, enrichBrowserSummary } from './profile_router.mjs';
import { ExtensionCallError, createReloadManager } from './reload_manager.mjs';
import {
  applySnapshotDiff,
  buildBaselineSummary,
  buildSnapshotScope,
  parseOptionalSince,
  stripInternalSnapshotFields,
} from './snapshot_diff.mjs';
import {
  CDP_NAVIGATION_METHODS,
  createSnapshotRegistry,
  hasStaleFrameDoc,
  parseOptionalFrameId,
} from './snapshot_registry.mjs';
import path from 'node:path';
import {
  readLocalClipboardForPaste,
  sanitizeDiagnosticsPayload,
  sanitizeUrl,
  stageStrictUploadFiles,
  validateUploadFiles,
} from './narrow_tools.mjs';
import { createLocalOcrClient } from './ocr_client.mjs';
import { upgradeToWebSocket } from './ws_server.mjs';

const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const HUB_VERSION = '1.0.5';
const HUB_CAPABILITIES = Object.freeze([
  'cancel_batch',
  'reload_extension',
  'snapshot_diff',
  'narrow_chrome_tools',
  'v21_observe_ocr_dialog',
]);
const MAX_BATCH_DURATION_MS = 120_000; // matches domBatchInjected hard ceiling
const CANCEL_TTL_MS = 130_000; // strictly exceeds MAX_BATCH_DURATION_MS so active/queued cancelled batches expire before cancel TTL

export function createBridgeHub(options = {}) {
  const secret = options.secret || loadOrCreateSecret();
  const port = options.port ?? secret.port;
  const host = '127.0.0.1';
  const hubSessionId = crypto.randomUUID();
  const hubSessionEpoch = Date.now();

  /** @type {Map<string, any>} */
  const browsers = new Map();
  const seenBrowserIds = new Set(loadKnownBrowserIds());
  const ocrClient = createLocalOcrClient();
  let hubStopped = false;
  let nextConnSeq = 1;

  /** @type {Map<string, number>} */
  const cancelledBatchIds = new Map(); // batchId -> expiresAtMs
  /** @type {Map<string, { browserId: string, tabId: number, frameId: number | null, deadlineEpochMs: number }>} */
  const activeBatchTargets = new Map();

  function hasActiveBatchForBrowser(browserId) {
    for (const active of activeBatchTargets.values()) {
      if (active.browserId === browserId) return true;
    }
    return false;
  }

  function markBatchCancelled(batchId, minExpiresAt = 0) {
    const now = Date.now();
    const floorExp = Number.isFinite(minExpiresAt) && minExpiresAt > 0 ? minExpiresAt : 0;
    if (typeof batchId !== 'string' || !batchId) return Math.max(now + CANCEL_TTL_MS, floorExp);
    for (const [oldId, exp] of cancelledBatchIds.entries()) {
      if (exp <= now && !activeBatchTargets.has(oldId)) {
        cancelledBatchIds.delete(oldId);
      }
    }
    const prevExp = cancelledBatchIds.get(batchId) || 0;
    const expiresAt = Math.max(prevExp, now + CANCEL_TTL_MS, floorExp);
    cancelledBatchIds.set(batchId, expiresAt);
    return expiresAt;
  }

  function isBatchPreCancelled(batchId) {
    if (!batchId) return false;
    const exp = cancelledBatchIds.get(batchId);
    if (exp === undefined) return false;
    if (exp <= Date.now() && !activeBatchTargets.has(batchId)) {
      cancelledBatchIds.delete(batchId);
      return false;
    }
    return true;
  }

  const reloadMgr = createReloadManager({
    browsers,
    isHubStopped: () => hubStopped,
    hasActiveBatchForBrowser,
  });
  const { reloadingBrowsers, assertBrowserNotReloading } = reloadMgr;

  const { resolveTargetBrowser } = createProfileRouter({
    browsers,
    reloadingBrowsers,
    seenBrowserIds,
  });

  const snapshots = createSnapshotRegistry();

  function callExtension(entry, action, params = {}, timeoutMs = 30000, callOpts = undefined) {
    const signal = callOpts?.signal || null;
    const onDispatched = typeof callOpts?.onDispatched === 'function' ? callOpts.onDispatched : null;
    return new Promise((resolve, reject) => {
      if (hubStopped) {
        reject(new ExtensionCallError('HUB_STOPPING', 'Hub is shutting down.', { dispatched: false }));
        return;
      }
      if (signal?.aborted) {
        reject(new ExtensionCallError('ABORTED', `Client aborted command "${action}" before dispatch.`, { dispatched: false }));
        return;
      }
      if (!entry || entry.ws.closed) {
        reject(new ExtensionCallError('NOT_CONNECTED', `Chrome profile ${entry?.browserId || 'unknown'} disconnected.`, { dispatched: false }));
        return;
      }
      if (action !== 'cancel_batch' && action !== 'reload_extension' && reloadingBrowsers.has(entry.browserId)) {
        reject(new ExtensionCallError(
          'RELOADING',
          `EXTENSION_RELOADING: Chrome profile ${entry.browserId} is currently reloading.`,
          { browserId: entry.browserId, dispatched: false }
        ));
        return;
      }
      const reqId = crypto.randomUUID();
      let settled = false;
      let dispatched = false;
      let timer = null;

      const onAbort = () => {
        if (settled) return;
        cleanup();
        reject(new ExtensionCallError(
          'ABORTED',
          `Client aborted while awaiting "${action}" response on ${entry.browserId}.`,
          { browserId: entry.browserId, dispatched }
        ));
      };

      function cleanup() {
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        entry.pending.delete(reqId);
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      }

      timer = setTimeout(() => {
        if (settled) return;
        cleanup();
        reject(new ExtensionCallError(
          'TIMEOUT',
          `Extension action "${action}" timed out after ${timeoutMs}ms on ${entry.browserId}.`,
          { browserId: entry.browserId, dispatched }
        ));
      }, timeoutMs);
      timer.unref?.();

      entry.pending.set(reqId, {
        resolve(val) {
          if (settled) return;
          cleanup();
          resolve(val);
        },
        reject(err) {
          if (settled) return;
          cleanup();
          reject(err);
        },
        cleanup,
      });

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      let sent = false;
      try {
        sent = Boolean(entry.ws.sendJson({
          type: 'command',
          reqId,
          action,
          params,
        }));
      } catch {
        sent = false;
      }
      if (!sent) {
        if (!settled) {
          cleanup();
          reject(new ExtensionCallError(
            'SEND_FAILED',
            `Failed to send command "${action}" to Chrome profile ${entry.browserId}.`,
            { browserId: entry.browserId, dispatched: false }
          ));
        }
        return;
      }
      dispatched = true;
      if (onDispatched) {
        onDispatched(reqId);
      }
    });
  }

  function sleepCancellable(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(new ExtensionCallError('ABORTED', 'Client aborted during wait.', { dispatched: false }));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(new ExtensionCallError('ABORTED', 'Client aborted during wait.', { dispatched: false }));
      };
      const timer = setTimeout(() => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
      timer.unref?.();
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async function captureTabScreenshotPayload(entry, tabId, opts = {}, _aliases = null) {
    const extParams = {
      tabId,
      format: opts.format === 'png' ? 'png' : 'jpeg',
      fullPage: Boolean(opts.fullPage),
      ...(opts.grid ? { grid: true } : {}),
      ...(Number.isInteger(opts.gridStep) ? { gridStep: opts.gridStep } : {}),
      ...(opts.zoom && typeof opts.zoom === 'object' ? { zoom: opts.zoom } : {}),
      ...(opts.zoomPadding !== undefined ? { zoomPadding: opts.zoomPadding } : {}),
      ...(opts.zoomMaxWidth !== undefined ? { zoomMaxWidth: opts.zoomMaxWidth } : {}),
    };
    const shotTimeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(25000, Math.round(opts.timeoutMs))
      : 25000;
    const res = await callExtension(entry, 'screenshot', extParams, shotTimeoutMs, { signal: opts.signal || null });
    if (!res || typeof res.dataUrl !== 'string') {
      throw new Error('Extension did not return screenshot image data.');
    }
    const match = res.dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!match) {
      throw new Error('Malformed dataUrl from extension screenshot.');
    }
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const buf = Buffer.from(match[2], 'base64');
    const savedPath = saveScreenshotWithRetention(buf, ext, opts.outputPath || '');
    const devicePixelRatio = (
      typeof res.devicePixelRatio === 'number'
      && Number.isFinite(res.devicePixelRatio)
      && res.devicePixelRatio > 0
    ) ? res.devicePixelRatio : null;
    return {
      tabId: res.tabId ?? tabId,
      filePath: savedPath,
      byteLength: buf.length,
      mimeType: `image/${match[1]}`,
      coordOrigin: res.coordOrigin || (opts.fullPage ? 'document' : 'viewport'),
      scroll: res.scroll || null,
      viewport: res.viewport || null,
      devicePixelRatio,
      ...(res.gridApplied ? { gridApplied: true, gridStep: res.gridStep } : {}),
      ...(res.cropBoxCss ? { cropBoxCss: res.cropBoxCss } : {}),
      ...(opts.includeInline ? { _inlineImage: { data: match[2], mimeType: `image/${match[1]}` } } : {}),
    };
  }

  async function attachOptionalObservation(outObj, {
    entry,
    targetTabId,
    observeOpt,
    defaultQuietMs = 120,
    signal = null,
    deadlineEpochMs = null,
  }) {
    if (signal?.aborted) {
      outObj.observationError = 'OBSERVATION_ABORTED: client cancelled before observation started.';
      return;
    }
    const cfg = observeOpt && typeof observeOpt === 'object' && !Array.isArray(observeOpt) ? observeOpt : {};
    const rawQuiet = cfg.waitForQuietMs !== undefined ? Number(cfg.waitForQuietMs) : defaultQuietMs;
    let quietMs = Number.isFinite(rawQuiet) ? Math.max(0, Math.min(3000, Math.round(rawQuiet))) : defaultQuietMs;
    if (Number.isFinite(deadlineEpochMs)) {
      const rem = deadlineEpochMs - Date.now();
      if (rem < 1500) {
        outObj.observationError = `OBSERVATION_BUDGET_EXHAUSTED: action completed, but only ${Math.max(0, rem)}ms remained in unified RPC budget for observe.`;
        outObj.remainingBudgetMs = Math.max(0, rem);
        return;
      }
      quietMs = Math.min(quietMs, Math.max(0, rem - 1500));
    }
    try {
      if (quietMs > 0) {
        await sleepCancellable(quietMs, signal);
      }
      if (signal?.aborted) {
        outObj.observationError = 'OBSERVATION_ABORTED: client cancelled during observe quiet wait.';
        return;
      }
      if (Number.isFinite(deadlineEpochMs) && (deadlineEpochMs - Date.now()) < 1200) {
        outObj.observationError = `OBSERVATION_BUDGET_EXHAUSTED: action completed, but remaining budget (${Math.max(0, deadlineEpochMs - Date.now())}ms) was insufficient for snapshot.`;
        outObj.remainingBudgetMs = Math.max(0, deadlineEpochMs - Date.now());
        return;
      }
      const snapParams = {
        browser: entry.browserId,
        tabId: targetTabId,
        ...(cfg.selector !== undefined ? { selector: cfg.selector } : {}),
        ...(cfg.includeText !== undefined ? { includeText: cfg.includeText } : {}),
        ...(cfg.maxChars !== undefined ? { maxChars: cfg.maxChars } : {}),
        ...(cfg.allFrames !== undefined ? { allFrames: cfg.allFrames } : {}),
        ...(cfg.frameId !== undefined ? { frameId: cfg.frameId } : {}),
        ...(cfg.since !== undefined ? { since: cfg.since } : {}),
        ...(cfg.includeScreenshot === true ? {
          includeScreenshot: true,
          screenshotFormat: cfg.screenshotFormat,
          grid: cfg.grid,
          gridStep: cfg.gridStep,
          zoom: cfg.zoom,
          zoomPadding: cfg.zoomPadding,
          zoomMaxWidth: cfg.zoomMaxWidth,
        } : {}),
      };
      const obs = await handleRpc('snapshot', snapParams, { signal, deadlineEpochMs });
      if (obs && typeof obs === 'object') {
        const cleanObs = { ...obs };
        if ('_inlineImage' in cleanObs) {
          outObj._inlineImage = cleanObs._inlineImage;
          delete cleanObs._inlineImage;
        }
        if ('_hubContentSecurityScan' in cleanObs) {
          outObj._hubContentSecurityScan = cleanObs._hubContentSecurityScan;
          delete cleanObs._hubContentSecurityScan;
        }
        outObj.observation = cleanObs;
      }
    } catch (obsErr) {
      outObj.observationError = obsErr instanceof Error ? obsErr.message : String(obsErr);
    }
  }

  async function handleRpc(method, params = {}, rpcContext = {}) {
    const aliases = loadProfileAliases();
    const rpcSignal = rpcContext?.signal || null;
    const rpcDeadlineEpochMs = Number.isFinite(rpcContext?.deadlineEpochMs) ? rpcContext.deadlineEpochMs : null;

    switch (method) {
      case 'list_browsers': {
        const list = [];
        for (const entry of browsers.values()) {
          try {
            const fresh = await callExtension(entry, 'get_tabs', {}, 4000);
            if (Array.isArray(fresh?.tabs)) {
              entry.tabs = fresh.tabs;
            }
          } catch {
            // Keep cached tabs if busy
          }
          list.push(enrichBrowserSummary(entry, aliases));
        }
        return { browsers: list };
      }

      case 'name_profile': {
        if (params.alias !== undefined && params.alias !== null && typeof params.alias !== 'string') {
          throw new Error('INVALID_PARAMS: alias must be a string.');
        }
        const aliasStr = typeof params.alias === 'string' ? params.alias : '';
        const isClearingAlias = !aliasStr.trim();
        const target = resolveTargetBrowser({
          browser: params.browser,
          allowAutoSelect: false,
          allowTrimmedAliasClear: isClearingAlias,
        });
        const knownIds = new Set([...browsers.keys(), ...reloadingBrowsers.keys(), ...seenBrowserIds]);
        const updated = saveProfileAlias(target.browserId, aliasStr, knownIds);
        return {
          browserId: target.browserId,
          alias: getOwnProfileAlias(updated, target.browserId) || null,
        };
      }

      case 'list_tabs': {
        if (!params.browser && reloadingBrowsers.size > 0) {
          const firstReloading = reloadingBrowsers.keys().next().value;
          assertBrowserNotReloading(firstReloading);
        }
        const targets = params.browser
          ? [resolveTargetBrowser({ browser: params.browser })]
          : Array.from(browsers.values());

        if (targets.length === 0) {
          resolveTargetBrowser({}); // Throws actionable guidance
        }

        const query = (params.query || '').trim().toLowerCase();
        const result = [];
        for (const entry of targets) {
          assertBrowserNotReloading(entry.browserId);
          const res = await callExtension(entry, 'get_tabs', {}, 8000);
          const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
          entry.tabs = tabs;
          const filtered = query
            ? tabs.filter(
              (t) => (t.title || '').toLowerCase().includes(query)
                  || (t.url || '').toLowerCase().includes(query)
            )
            : tabs;
          result.push({
            browserId: entry.browserId,
            alias: getOwnProfileAlias(aliases, entry.browserId) || null,
            profileEmail: entry.profileEmail || null,
            tabs: filtered,
          });
        }
        return { profiles: result };
      }

      case 'open_tab': {
        const openStartMs = Date.now();
        const openDeadlineEpochMs = rpcDeadlineEpochMs || (openStartMs + 50000);
        const entry = resolveTargetBrowser({
          browser: params.browser,
          allowAutoSelect: browsers.size === 1,
        });
        assertBrowserNotReloading(entry.browserId);
        const { observe: observeOpt, ...rawOpenParams } = params;
        const blockWindowFocus = isWindowFocusBlocked();
        const openFocusSuppressed = blockWindowFocus && Boolean(rawOpenParams.focusWindow);
        const extOpenParams = openFocusSuppressed
          ? { ...rawOpenParams, focusWindow: false }
          : rawOpenParams;
        const res = await callExtension(entry, 'open_tab', extOpenParams, 20000, { signal: rpcSignal });
        if (Array.isArray(res?.tabs)) entry.tabs = res.tabs;
        const openedTabId = Number.isInteger(res?.tabId) ? res.tabId : res?.tab?.id;
        const out = {
          browserId: entry.browserId,
          alias: getOwnProfileAlias(aliases, entry.browserId) || null,
          ...res,
          ...(openFocusSuppressed ? { focusWindowSuppressed: true } : {}),
        };
        if (observeOpt && Number.isInteger(openedTabId)) {
          await attachOptionalObservation(out, {
            entry,
            targetTabId: openedTabId,
            aliases,
            observeOpt,
            defaultQuietMs: 0,
            signal: rpcSignal,
            deadlineEpochMs: openDeadlineEpochMs,
          });
        }
        return out;
      }

      case 'activate_tab':
      case 'close_tab':
      case 'navigate':
      case 'snapshot':
      case 'interact':
      case 'batch':
      case 'eval':
      case 'cdp':
      case 'upload_files':
      case 'dialog':
      case 'diagnostics': {
        const entry = resolveTargetBrowser({
          browser: params.browser,
          tabId: params.tabId,
        });
        assertBrowserNotReloading(entry.browserId);
        // Defense-in-depth for CWS Store build: block arbitrary JS eval and raw CDP at Hub level too.
        if (entry.storeBuild) {
          if (method === 'eval') {
            throw new Error('EVAL_DISABLED_IN_STORE_BUILD: arbitrary JS evaluation is disabled for Chrome Web Store extension sessions.');
          }
          if (method === 'cdp') {
            throw new Error('RAW_CDP_DISABLED_IN_STORE_BUILD: raw chrome_cdp_command is disabled for Chrome Web Store extension sessions.');
          }
        }
        const rpcStartMs = Date.now();
        const targetTabId = Number(params.tabId);
        let forwardParams = params;
        let snapSeq = 0;

        const rawTimeout = Number(params.timeoutMs);
        let timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
          ? Math.min(rawTimeout + 5000, 600_000)
          : 35000;
        let activateFocusSuppressed = false;
        if (method === 'activate_tab') {
          const blockWindowFocus = isWindowFocusBlocked();
          if (blockWindowFocus && Boolean(params.focusWindow)) {
            activateFocusSuppressed = true;
            forwardParams = { ...params, focusWindow: false };
          }
        }
        if (method === 'eval') {
          let evalTimeoutMs = 20000;
          if (params.timeoutMs !== undefined) {
            if (typeof params.timeoutMs !== 'number' || !Number.isInteger(params.timeoutMs) || params.timeoutMs < 500 || params.timeoutMs > 120000) {
              throw new Error(`INVALID_PARAMS: eval timeoutMs must be an integer between 500 and 120000, got ${JSON.stringify(params.timeoutMs)}.`);
            }
            evalTimeoutMs = params.timeoutMs;
          }
          timeoutMs = Math.min(evalTimeoutMs + 5000, 125_000);
          forwardParams = { ...params, timeoutMs: evalTimeoutMs };
        }

        let activeBatchId = '';
        let activeBatchFrameId = null;
        let activeBatchDeadlineEpochMs = 0;
        let requestedSince = null;
        let snapshotScope = null;
        let uploadFileSummaries = null;
        let uploadRealPaths = null;
        let strictUploadStage = null;
        if (method === 'upload_files') {
          const validated = validateUploadFiles(params.files);
          uploadFileSummaries = validated.summaries;
          uploadRealPaths = validated.realPaths;
          let filesToPass = validated.realPaths;
          if (readCompatEnv('NULLG_UPLOAD_STRICT_SESSION', 'AGY_UPLOAD_STRICT_SESSION') === '1') {
            strictUploadStage = stageStrictUploadFiles(validated.realPaths, {
              expectedIdentities: validated.identities,
            });
            filesToPass = strictUploadStage.stagedPaths;
          }
          const explicitFrameId = parseOptionalFrameId(params.frameId);
          if (params.documentId !== undefined && (typeof params.documentId !== 'string' || params.documentId.trim() === '')) {
            strictUploadStage?.cleanup();
            throw new Error(`INVALID_PARAMS: documentId must be a non-empty string, got ${JSON.stringify(params.documentId)}.`);
          }
          if (params.ref !== undefined) {
            if (typeof params.ref !== 'string' || params.ref.trim() === '') {
              strictUploadStage?.cleanup();
              throw new Error(`INVALID_REF: ref must be a non-empty snapshot-bound string, got ${JSON.stringify(params.ref)}.`);
            }
            let meta;
            try {
              meta = snapshots.validateBoundRefOrThrow(params.ref, entry.browserId, targetTabId, explicitFrameId);
            } catch (e) {
              strictUploadStage?.cleanup();
              throw e;
            }
            if (params.documentId !== undefined && meta.documentId && params.documentId !== meta.documentId) {
              strictUploadStage?.cleanup();
              throw new Error(
                `TARGET_MISMATCH: provided documentId "${params.documentId}" does not match ref "${params.ref}" documentId "${meta.documentId}".`
              );
            }
            forwardParams = {
              tabId: targetTabId,
              ref: params.ref,
              frameId: meta.frameId,
              ...(meta.documentId ? { documentId: meta.documentId } : {}),
              files: filesToPass,
            };
          } else if (typeof params.selector === 'string' && params.selector.trim()) {
            forwardParams = {
              tabId: targetTabId,
              selector: params.selector.trim(),
              ...(explicitFrameId !== null ? { frameId: explicitFrameId } : {}),
              ...(typeof params.documentId === 'string' ? { documentId: params.documentId.trim() } : {}),
              files: filesToPass,
            };
          } else {
            strictUploadStage?.cleanup();
            throw new Error('INVALID_PARAMS: chrome_upload_files requires either ref or selector.');
          }
        } else if (method === 'snapshot') {
          if (params.allFrames !== undefined && typeof params.allFrames !== 'boolean') {
            throw new Error(`INVALID_PARAMS: allFrames must be a boolean, got ${JSON.stringify(params.allFrames)}.`);
          }
          let allFramesTimeoutMs;
          if (params.allFramesTimeoutMs !== undefined) {
            if (typeof params.allFramesTimeoutMs !== 'number' || !Number.isInteger(params.allFramesTimeoutMs)
                || params.allFramesTimeoutMs < 500 || params.allFramesTimeoutMs > 30000) {
              throw new Error(`INVALID_PARAMS: allFramesTimeoutMs must be an integer between 500 and 30000, got ${JSON.stringify(params.allFramesTimeoutMs)}.`);
            }
            allFramesTimeoutMs = params.allFramesTimeoutMs;
          }
          const explicitFrameId = parseOptionalFrameId(params.frameId);
          if (params.allFrames === true && explicitFrameId !== null) {
            throw new Error('INVALID_PARAMS: allFrames:true and frameId are mutually exclusive.');
          }
          requestedSince = parseOptionalSince(params.since);
          snapshotScope = buildSnapshotScope(params, explicitFrameId);
          const { since: _omitSince, ...restSnapshotParams } = params;
          snapSeq = snapshots.allocateSnapshotSeq(entry.browserId, targetTabId);
          forwardParams = {
            ...restSnapshotParams,
            selector: snapshotScope.selector,
            includeText: snapshotScope.includeText,
            maxChars: snapshotScope.maxChars,
            allFrames: snapshotScope.allFrames,
            ...(allFramesTimeoutMs !== undefined ? { allFramesTimeoutMs } : {}),
            ...(explicitFrameId !== null ? { frameId: explicitFrameId } : {}),
            snapshotSeq: snapSeq,
            hubSessionId,
            hubSessionEpoch,
          };
          if (Number.isFinite(rpcDeadlineEpochMs)) {
            const rem = rpcDeadlineEpochMs - Date.now();
            if (rem < 500) {
              throw new Error(`SNAPSHOT_BUDGET_EXHAUSTED: remaining RPC budget (${Math.max(0, rem)}ms) is insufficient for snapshot.`);
            }
            timeoutMs = Math.min(timeoutMs, rem);
          }
        } else if (method === 'interact') {
          const interactAction = String(params.action || '');
          if (interactAction === 'wait_for') {
            const waitTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
              ? Math.min(Math.round(rawTimeout), 120_000)
              : 15000;
            timeoutMs = Math.min(waitTimeoutMs + 10_000, 130_000);
          }
          if (interactAction === 'ocr_click') {
            const ocrStartMs = Date.now();
            const rawOcrBudget = Number(params.timeoutMs);
            const ocrTotalBudgetMs = Number.isFinite(rawOcrBudget) && rawOcrBudget >= 2000
              ? Math.min(Math.round(rawOcrBudget), 48000)
              : 45000;
            const ocrDeadlineEpochMs = Number.isFinite(rpcDeadlineEpochMs)
              ? Math.min(rpcDeadlineEpochMs, ocrStartMs + ocrTotalBudgetMs)
              : (ocrStartMs + ocrTotalBudgetMs);
            const query = typeof params.query === 'string' ? params.query.trim() : '';
            if (!query) {
              throw new Error('INVALID_PARAMS: ocr_click requires a non-empty string query.');
            }
            const occurrence = params.occurrence === undefined ? 0 : Number(params.occurrence);
            if (!Number.isInteger(occurrence) || occurrence < 0) {
              throw new Error('INVALID_PARAMS: ocr_click occurrence must be a non-negative integer.');
            }
            const minConfidence = params.minConfidence === undefined ? 0.5 : Number(params.minConfidence);
            if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) {
              throw new Error('INVALID_PARAMS: ocr_click minConfidence must be between 0 and 1.');
            }
            const explicitFrameId = parseOptionalFrameId(params.frameId);
            let ocrRefDocId = typeof params.documentId === 'string' ? params.documentId : '';
            if (params.ref !== undefined) {
              if (typeof params.ref !== 'string' || params.ref.trim() === '') {
                throw new Error(`INVALID_REF: ref must be a non-empty snapshot-bound string, got ${JSON.stringify(params.ref)}.`);
              }
              const meta = snapshots.validateBoundRefOrThrow(params.ref, entry.browserId, targetTabId, explicitFrameId);
              if (ocrRefDocId && meta.documentId && ocrRefDocId !== meta.documentId) {
                throw new Error(`TARGET_MISMATCH: provided documentId "${ocrRefDocId}" does not match ref "${params.ref}" documentId "${meta.documentId}".`);
              }
              if (meta.documentId) ocrRefDocId = meta.documentId;
            }
            if (rpcSignal?.aborted) {
              throw new Error('CANCELLED: ocr_click aborted before capture (zero clicks sent).');
            }
            const captureBudgetMs = Math.min(18000, Math.max(1000, ocrDeadlineEpochMs - Date.now()));
            const capT0 = Date.now();
            const cap = await callExtension(entry, 'ocr_capture', {
              tabId: targetTabId,
              ...(params.ref ? { ref: params.ref } : {}),
              ...(params.selector ? { selector: params.selector } : {}),
              ...(ocrRefDocId ? { documentId: ocrRefDocId } : {}),
            }, captureBudgetMs, { signal: rpcSignal });
            const captureMs = Date.now() - capT0;
            if (!cap || typeof cap.dataBase64 !== 'string' || !cap.dataBase64) {
              throw new Error('OCR_CAPTURE_FAILED: extension did not return image data for ocr_click.');
            }
            if (rpcSignal?.aborted) {
              throw new Error('CANCELLED: ocr_click aborted after capture (zero clicks sent).');
            }
            const remainBeforeOcr = ocrDeadlineEpochMs - Date.now();
            if (remainBeforeOcr < 2500) {
              throw new Error(`OCR_DEADLINE_EXCEEDED: insufficient budget (${Math.max(0, remainBeforeOcr)}ms) remaining after capture (stage="ocr", zero clicks sent).`);
            }
            const pngBuf = Buffer.from(cap.dataBase64, 'base64');
            const ocrRes = await ocrClient.runOcrOnBuffer(pngBuf, {
              logicalW: cap.clipWidthCss,
              logicalH: cap.clipHeightCss,
              query,
              level: params.level === 'fast' ? 'fast' : 'accurate',
              languages: Array.isArray(params.languages) ? params.languages : null,
              maxDimension: cap.cropped ? 1400 : 1600,
              signal: rpcSignal,
              deadlineEpochMs: ocrDeadlineEpochMs - 1500,
            });
            const hits = (ocrRes.items || []).filter((it) => Number(it.confidence ?? 0) >= minConfidence);
            if (hits.length <= occurrence) {
              throw new Error(
                `OCR_TEXT_NOT_FOUND: no OCR match for "${query}" at occurrence=${occurrence} (minConfidence=${minConfidence}, matched=${hits.length}).`
              );
            }
            if (rpcSignal?.aborted) {
              throw new Error('CANCELLED: ocr_click aborted after OCR completed (zero clicks sent).');
            }
            const clickRemainMs = ocrDeadlineEpochMs - Date.now();
            if (clickRemainMs < 800) {
              throw new Error(
                `OCR_CLICK_DEADLINE_EXCEEDED: unified ocr_click budget exhausted before click dispatch (${Math.max(0, clickRemainMs)}ms left, stage="pre_click", zero clicks sent).`
              );
            }
            const hit = hits[occurrence];
            const originX = Number(cap.clipOriginCss?.x || 0);
            const originY = Number(cap.clipOriginCss?.y || 0);
            const cssX = Math.round((originX + Number(hit.centerX)) * 10) / 10;
            const cssY = Math.round((originY + Number(hit.centerY)) * 10) / 10;
            const expectedState = cap.captureState && typeof cap.captureState === 'object'
              ? { ...cap.captureState, deadlineEpochMs: ocrDeadlineEpochMs }
              : { deadlineEpochMs: ocrDeadlineEpochMs };
            const clickT0 = Date.now();
            let clickRes;
            try {
              clickRes = await callExtension(entry, 'interact', {
                tabId: targetTabId,
                action: 'click_point',
                x: cssX,
                y: cssY,
                coordSpace: 'css',
                coordOrigin: 'viewport',
                button: params.button,
                clickCount: params.clickCount,
                verifyVisualChange: Boolean(params.verifyVisualChange),
                expectedState,
                ...(typeof params.allowDomFallback === 'boolean' ? { allowDomFallback: params.allowDomFallback } : {}),
              }, Math.min(15000, clickRemainMs), { signal: rpcSignal });
            } catch (clickErr) {
              if (clickErr?.dispatched === true && (clickErr?.code === 'TIMEOUT' || clickErr?.code === 'ABORTED')) {
                throw new Error(
                  `OCR_CLICK_OUTCOME_UNKNOWN: ${clickErr.message} (executionState="unknown", retrySafe=false; do not blindly retry mutating click).`
                );
              }
              throw clickErr;
            }
            const clickMs = Date.now() - clickT0;
            const out = {
              browserId: entry.browserId,
              alias: getOwnProfileAlias(aliases, entry.browserId) || null,
              ...clickRes,
              action: 'ocr_click',
              query,
              matchedText: hit.text,
              confidence: hit.confidence,
              ocrMs: ocrRes.ocrMs,
              ocrRevision: ocrRes.revision,
              ocrCropped: Boolean(cap.cropped),
              workerPid: ocrRes.workerPid,
              workerReused: Boolean(ocrRes.workerReused),
              timingMs: {
                capture: captureMs,
                ocr: ocrRes.ocrMs,
                click: clickMs,
                total: Date.now() - ocrStartMs,
              },
            };
            if (params.observe) {
              await attachOptionalObservation(out, {
                entry,
                targetTabId,
                aliases,
                observeOpt: params.observe,
                defaultQuietMs: 120,
                signal: rpcSignal,
                deadlineEpochMs: ocrDeadlineEpochMs,
              });
            }
            return out;
          }
          if (interactAction === 'click_point') {
            if (typeof params.x !== 'number' || !Number.isFinite(params.x) || params.x < 0
                || typeof params.y !== 'number' || !Number.isFinite(params.y) || params.y < 0) {
              throw new Error('INVALID_PARAMS: click_point requires finite non-negative numeric x and y.');
            }
          }
          let clipboardPayload = null;
          if (interactAction === 'paste_clipboard') {
            const prefer = params.prefer === undefined ? 'auto' : String(params.prefer);
            clipboardPayload = readLocalClipboardForPaste({ prefer });
          }
          const explicitFrameId = parseOptionalFrameId(params.frameId);
          if (params.documentId !== undefined && (typeof params.documentId !== 'string' || params.documentId.trim() === '')) {
            throw new Error(`INVALID_PARAMS: documentId must be a non-empty string, got ${JSON.stringify(params.documentId)}.`);
          }
          const {
            observe: _stripInteractObserve,
            _clipboardPayload: _stripInjectedClip,
            ...cleanInteractParams
          } = params;
          if (params.ref !== undefined) {
            if (typeof params.ref !== 'string' || params.ref.trim() === '') {
              throw new Error(`INVALID_REF: ref must be a non-empty snapshot-bound string, got ${JSON.stringify(params.ref)}.`);
            }
            const meta = snapshots.validateBoundRefOrThrow(params.ref, entry.browserId, targetTabId, explicitFrameId);
            if (params.documentId !== undefined && meta.documentId && params.documentId !== meta.documentId) {
              throw new Error(
                `TARGET_MISMATCH: provided documentId "${params.documentId}" does not match ref "${params.ref}" documentId "${meta.documentId}".`
              );
            }
            forwardParams = {
              ...cleanInteractParams,
              frameId: meta.frameId,
              ...(meta.documentId ? { documentId: meta.documentId } : {}),
              ...(clipboardPayload ? { _clipboardPayload: clipboardPayload } : {}),
            };
          } else if (explicitFrameId !== null) {
            forwardParams = {
              ...cleanInteractParams,
              frameId: explicitFrameId,
              ...(clipboardPayload ? { _clipboardPayload: clipboardPayload } : {}),
            };
          } else {
            forwardParams = clipboardPayload
              ? { ...cleanInteractParams, _clipboardPayload: clipboardPayload }
              : cleanInteractParams;
          }
        } else if (method === 'batch') {
          const batchId = typeof params.batchId === 'string' && params.batchId.trim() ? params.batchId.trim() : '';
          if (batchId && activeBatchTargets.has(batchId)) {
            throw new Error(`INVALID_PARAMS: duplicate in-flight batchId "${batchId}".`);
          }
          if (batchId && isBatchPreCancelled(batchId)) {
            throw new Error('CANCELLED: chrome_batch was cancelled before extension dispatch.');
          }
          if (!Array.isArray(params.steps) || params.steps.length === 0 || params.steps.length > 32) {
            if (Array.isArray(params.actions)) {
              throw new Error('INVALID_PARAMS: chrome_batch expects "steps" (not "actions") — pass a non-empty steps array (1..32).');
            }
            throw new Error('batch requires a non-empty steps array (1..32).');
          }
          if (params.documentId !== undefined && (typeof params.documentId !== 'string' || params.documentId.trim() === '')) {
            throw new Error(`INVALID_PARAMS: documentId must be a non-empty string, got ${JSON.stringify(params.documentId)}.`);
          }
          let lockedFrameId = parseOptionalFrameId(params.frameId);
          const validatedSteps = params.steps.map((step, idx) => {
            if (!step || typeof step !== 'object' || Array.isArray(step)) {
              throw new Error(`INVALID_PARAMS: batch step ${idx} must be an object.`);
            }
            if (step.documentId !== undefined && (typeof step.documentId !== 'string' || step.documentId.trim() === '')) {
              throw new Error(`INVALID_PARAMS: batch step ${idx} documentId must be a non-empty string.`);
            }
            if (step.ref !== undefined) {
              if (typeof step.ref !== 'string' || step.ref.trim() === '') {
                throw new Error(`INVALID_REF: batch step ${idx} ref must be a non-empty snapshot-bound string, got ${JSON.stringify(step.ref)}.`);
              }
              const meta = snapshots.validateBoundRefOrThrow(step.ref, entry.browserId, targetTabId, lockedFrameId);
              if (lockedFrameId === null) lockedFrameId = meta.frameId;
              const callerDoc = step.documentId !== undefined ? step.documentId : params.documentId;
              if (callerDoc !== undefined && meta.documentId && callerDoc !== meta.documentId) {
                throw new Error(
                  `TARGET_MISMATCH: batch step ${idx} documentId "${callerDoc}" does not match ref "${step.ref}" documentId "${meta.documentId}".`
                );
              }
              if (meta.documentId) {
                return { ...step, documentId: meta.documentId };
              }
            }
            return step;
          });
          // Clamp batch duration to MAX_BATCH_DURATION_MS (120s) with 6s RPC headroom (< 130s CANCEL_TTL_MS)
          // so background-tab timer throttling never triggers an opaque Hub timeout before BATCH_TIMEOUT returns.
          const requestedBudgetMs = Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.round(rawTimeout)
            : 30000;
          const maxDurationMs = Math.min(MAX_BATCH_DURATION_MS, Math.max(500, requestedBudgetMs));
          timeoutMs = Math.min(maxDurationMs + 6000, MAX_BATCH_DURATION_MS + 6000);
          const deadlineEpochMs = Date.now() + maxDurationMs;
          const { observe: _stripBatchObserve, ...cleanBatchParams } = params;
          forwardParams = {
            ...cleanBatchParams,
            ...(batchId ? { batchId } : {}),
            ...(lockedFrameId !== null ? { frameId: lockedFrameId } : {}),
            steps: validatedSteps,
            maxDurationMs,
            deadlineEpochMs,
          };
          activeBatchId = batchId;
          activeBatchFrameId = lockedFrameId;
          activeBatchDeadlineEpochMs = deadlineEpochMs;
        }

        if (activeBatchId) {
          activeBatchTargets.set(activeBatchId, {
            browserId: entry.browserId,
            tabId: targetTabId,
            frameId: activeBatchFrameId,
            deadlineEpochMs: activeBatchDeadlineEpochMs,
          });
        }
        let res;
        try {
          res = await callExtension(entry, method, forwardParams, timeoutMs, { signal: rpcSignal });
        } catch (extErr) {
          if (method === 'upload_files' && extErr instanceof Error) {
            let safeMsg = extErr.message;
            for (const rp of [...(uploadRealPaths || []), ...(strictUploadStage?.stagedPaths || [])]) {
              if (rp && safeMsg.includes(rp)) {
                safeMsg = safeMsg.split(rp).join(path.basename(rp));
              }
            }
            if (safeMsg !== extErr.message) {
              const sanitizedErr = new Error(safeMsg);
              if (extErr.code !== undefined) sanitizedErr.code = extErr.code;
              throw sanitizedErr;
            }
          }
          throw extErr;
        } finally {
          if (activeBatchId) activeBatchTargets.delete(activeBatchId);
          strictUploadStage?.cleanup();
        }
        if (method === 'snapshot') {
          const cleanRes = res && typeof res === 'object' ? { ...res } : {};
          // Never accept extension- or page-supplied internal security scan handoff or diff keys.
          delete cleanRes._hubContentSecurityScan;
          delete cleanRes.diff;
          const publicRes = stripInternalSnapshotFields(cleanRes);
          const aliasVal = getOwnProfileAlias(aliases, entry.browserId) || null;
          const isPartialOrFullStale = Boolean(
            cleanRes.staleOutOfOrder
            || (Number.isInteger(cleanRes.staleFrameCount) && cleanRes.staleFrameCount > 0)
            || hasStaleFrameDoc(cleanRes.frameDocs)
          );
          let snapOut;
          if (cleanRes.snapshotId) {
            if (isPartialOrFullStale) {
              snapshots.recordOutOfOrderSnapshot(entry.browserId, targetTabId, cleanRes.snapshotId, cleanRes.documentId, snapSeq, cleanRes.frameDocs);
              const outOfOrderPayload = {
                browserId: entry.browserId,
                alias: aliasVal,
                ...publicRes,
                staleOutOfOrder: true,
              };
              snapOut = requestedSince
                ? applySnapshotDiff({
                  fullPayload: outOfOrderPayload,
                  rawRes: cleanRes,
                  requestedSince,
                  browserId: entry.browserId,
                  tabId: targetTabId,
                  currScope: snapshotScope,
                  currFramesById: null,
                  previousSnapshotId: null,
                  getSnapshotRecord: snapshots.getSnapshotRecord,
                })
                : outOfOrderPayload;
            } else {
              const baselineEntry = cleanRes.error
                ? undefined
                : (cleanRes.partialFrames === true
                  ? { skipReason: 'partial_frames_fallback' }
                  : buildBaselineSummary(cleanRes, snapshotScope));
              const recInfo = snapshots.recordTabSnapshot(
                entry.browserId,
                targetTabId,
                cleanRes.snapshotId,
                cleanRes.documentId,
                snapSeq,
                cleanRes.frameDocs || null,
                baselineEntry
              );
              if (!recInfo.accepted) {
                const outOfOrderPayload = {
                  browserId: entry.browserId,
                  alias: aliasVal,
                  ...publicRes,
                  staleOutOfOrder: true,
                };
                snapOut = requestedSince
                  ? applySnapshotDiff({
                    fullPayload: outOfOrderPayload,
                    rawRes: cleanRes,
                    requestedSince,
                    browserId: entry.browserId,
                    tabId: targetTabId,
                    currScope: snapshotScope,
                    currFramesById: null,
                    previousSnapshotId: null,
                    getSnapshotRecord: snapshots.getSnapshotRecord,
                  })
                  : outOfOrderPayload;
              } else {
                const fullPayload = { browserId: entry.browserId, alias: aliasVal, ...publicRes };
                snapOut = requestedSince
                  ? applySnapshotDiff({
                    fullPayload,
                    rawRes: cleanRes,
                    requestedSince,
                    browserId: entry.browserId,
                    tabId: targetTabId,
                    currScope: snapshotScope,
                    currFramesById: recInfo.framesById,
                    previousSnapshotId: recInfo.previousSnapshotId,
                    getSnapshotRecord: snapshots.getSnapshotRecord,
                  })
                  : fullPayload;
              }
            }
          } else {
            const noSnapPayload = { browserId: entry.browserId, alias: aliasVal, ...publicRes };
            snapOut = requestedSince
              ? applySnapshotDiff({
                fullPayload: noSnapPayload,
                rawRes: cleanRes,
                requestedSince,
                browserId: entry.browserId,
                tabId: targetTabId,
                currScope: snapshotScope,
                currFramesById: null,
                previousSnapshotId: null,
                getSnapshotRecord: snapshots.getSnapshotRecord,
              })
              : noSnapPayload;
          }
          if (params.includeScreenshot === true) {
            const shotRemainMs = Number.isFinite(rpcDeadlineEpochMs)
              ? (rpcDeadlineEpochMs - Date.now())
              : 25000;
            if (Number.isFinite(rpcDeadlineEpochMs) && shotRemainMs < 800) {
              snapOut = {
                ...snapOut,
                screenshotError: `SCREENSHOT_BUDGET_EXHAUSTED: remaining budget (${Math.max(0, shotRemainMs)}ms) was insufficient for screenshot.`,
              };
            } else {
              const shotMeta = await captureTabScreenshotPayload(entry, targetTabId, {
                format: params.screenshotFormat === 'png' ? 'png' : 'jpeg',
                grid: Boolean(params.grid),
                gridStep: params.gridStep,
                zoom: params.zoom,
                zoomPadding: params.zoomPadding,
                zoomMaxWidth: params.zoomMaxWidth,
                includeInline: true,
                signal: rpcSignal,
                timeoutMs: shotRemainMs,
              }, aliases);
              const { _inlineImage, ...metaOnly } = shotMeta;
              snapOut = {
                ...snapOut,
                screenshot: metaOnly,
                ...(_inlineImage ? { _inlineImage } : {}),
              };
            }
          }
          return snapOut;
        } else if (method === 'navigate' || method === 'close_tab') {
          snapshots.invalidateTabSnapshot(entry.browserId, targetTabId, method);
        } else if (method === 'cdp' && CDP_NAVIGATION_METHODS.has(String(params.method || ''))) {
          snapshots.invalidateTabSnapshot(entry.browserId, targetTabId, `cdp:${params.method}`);
        } else if (method === 'upload_files') {
          return {
            browserId: entry.browserId,
            alias: getOwnProfileAlias(aliases, entry.browserId) || null,
            ...res,
            files: uploadFileSummaries || [],
          };
        } else if (method === 'diagnostics') {
          return {
            browserId: entry.browserId,
            alias: getOwnProfileAlias(aliases, entry.browserId) || null,
            ...sanitizeDiagnosticsPayload(res, { includeHeaders: params.includeHeaders === true }),
          };
        } else if (method === 'dialog' && res && typeof res === 'object') {
          const cleanDialog = { ...res };
          if (cleanDialog.pending && typeof cleanDialog.pending === 'object' && typeof cleanDialog.pending.url === 'string') {
            cleanDialog.pending = { ...cleanDialog.pending, url: sanitizeUrl(cleanDialog.pending.url) };
          }
          if (cleanDialog.handledDialog && typeof cleanDialog.handledDialog === 'object' && typeof cleanDialog.handledDialog.url === 'string') {
            cleanDialog.handledDialog = { ...cleanDialog.handledDialog, url: sanitizeUrl(cleanDialog.handledDialog.url) };
          }
          if (cleanDialog.lastHandled && typeof cleanDialog.lastHandled === 'object' && typeof cleanDialog.lastHandled.url === 'string') {
            cleanDialog.lastHandled = { ...cleanDialog.lastHandled, url: sanitizeUrl(cleanDialog.lastHandled.url) };
          }
          return {
            browserId: entry.browserId,
            alias: getOwnProfileAlias(aliases, entry.browserId) || null,
            ...cleanDialog,
          };
        }
        const finalRes = {
          browserId: entry.browserId,
          alias: getOwnProfileAlias(aliases, entry.browserId) || null,
          ...res,
          ...(activateFocusSuppressed ? { focusWindowSuppressed: true } : {}),
        };
        if ((method === 'interact' || method === 'batch') && params.observe) {
          const observeDeadlineEpochMs = Number.isFinite(rpcDeadlineEpochMs)
            ? rpcDeadlineEpochMs
            : (rpcStartMs + (method === 'batch' ? Math.max(50000, timeoutMs + 5000) : 50000));
          await attachOptionalObservation(finalRes, {
            entry,
            targetTabId,
            aliases,
            observeOpt: params.observe,
            defaultQuietMs: 120,
            signal: rpcSignal,
            deadlineEpochMs: observeDeadlineEpochMs,
          });
        }
        return finalRes;
      }

      case 'cancel_batch': {
        const batchId = typeof params.batchId === 'string' ? params.batchId.trim() : '';
        if (!batchId) throw new Error('cancel_batch requires non-empty batchId.');
        const active = activeBatchTargets.get(batchId) || null;
        const cancelExpiresAtEpochMs = markBatchCancelled(batchId, active ? active.deadlineEpochMs + 10_000 : 0);
        const routedBy = active ? 'active_batch' : 'fallback_lookup';
        let delivered = false;
        let cancelError = '';
        const deliverCancel = async (entry, payload) => {
          const supportsAck = Boolean(entry.capabilities && entry.capabilities.has('cancel_batch_ack'));
          const extRes = await callExtension(entry, 'cancel_batch', { ...payload, expiresAtEpochMs: cancelExpiresAtEpochMs }, 3000);
          if (!supportsAck) {
            cancelError = 'legacy_extension_missing_cancel_batch_ack_reload_required';
            return;
          }
          if (extRes && extRes.ok === true && extRes.acked === true) {
            delivered = true;
          } else {
            cancelError = typeof extRes?.error === 'string' && extRes.error
              ? extRes.error
              : 'extension_reported_cancel_not_acked';
          }
        };
        if (active) {
          const entry = browsers.get(active.browserId);
          if (!entry) {
            cancelError = `target browser '${active.browserId}' disconnected`;
          } else {
            try {
              await deliverCancel(entry, {
                batchId,
                tabId: active.tabId,
                ...(active.frameId !== null ? { frameId: active.frameId } : {}),
              });
            } catch (err) {
              cancelError = err instanceof Error ? err.message : String(err);
            }
          }
        } else {
          const tabId = Number(params.tabId);
          if (Number.isInteger(tabId) && tabId >= 0) {
            const fbFrameId = Number.isInteger(params.frameId) && params.frameId >= 0 ? params.frameId : null;
            try {
              const entry = resolveTargetBrowser({
                browser: params.browser,
                tabId,
                allowAutoSelect: browsers.size === 1,
              });
              await deliverCancel(entry, {
                batchId,
                tabId,
                ...(fbFrameId !== null ? { frameId: fbFrameId } : {}),
              });
            } catch (err) {
              cancelError = err instanceof Error ? err.message : String(err);
            }
          } else {
            cancelError = 'missing_or_invalid_tabId';
          }
        }
        return {
          ok: true,
          batchId,
          delivered,
          routedBy,
          ...(cancelError ? { error: cancelError } : {}),
        };
      }

      case 'reload_extension': {
        return await reloadMgr.handleReloadExtensionRpc({
          params,
          aliases,
          rpcSignal,
          resolveTargetBrowser,
          callExtension,
        });
      }

      case 'screenshot': {
        const entry = resolveTargetBrowser({
          browser: params.browser,
          tabId: params.tabId,
        });
        assertBrowserNotReloading(entry.browserId);
        const shotMeta = await captureTabScreenshotPayload(entry, Number(params.tabId), {
          ...params,
          includeInline: params.inline === true,
          signal: rpcSignal,
        }, aliases);
        return {
          browserId: entry.browserId,
          alias: getOwnProfileAlias(aliases, entry.browserId) || null,
          ...shotMeta,
        };
      }

      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}:${port}`);

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          service: 'agy-chrome-bridge-hub',
          version: HUB_VERSION,
          capabilities: HUB_CAPABILITIES,
          connectedBrowsers: browsers.size,
          pid: process.pid,
          blockWindowFocus: isWindowFocusBlocked(),
        }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/rpc') {
        const clientToken = String(req.headers['x-agy-bridge-token'] || '');
        if (!timingSafeTokenEqual(secret.token, clientToken)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
          return;
        }

        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 8 * 1024 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'RPC request body too large' }));
            return;
          }
          chunks.push(chunk);
        }

        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error('INVALID_PARAMS: RPC request body must be a JSON object.');
        }
        const rpcAbort = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) {
            rpcAbort.abort();
          }
        };
        if (typeof res.on === 'function') {
          res.on('close', onResClose);
        }
        let result;
        try {
          result = await handleRpc(
            body.method,
            body.params === undefined ? {} : body.params,
            { signal: rpcAbort.signal }
          );
        } finally {
          if (typeof res.off === 'function') {
            res.off('close', onResClose);
          } else if (typeof res.removeListener === 'function') {
            res.removeListener('close', onResClose);
          }
        }
        if (!res.writableEnded && !res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    } catch (err) {
      if (!res.writableEnded && !res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  });

  const upgradedSockets = new Set();

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    if (url.pathname !== '/extension') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = String(req.headers.origin || '');
    const selfTestToken = String(req.headers['x-agy-local-selftest'] || '');
    const isExtensionOrigin = EXTENSION_ORIGIN_RE.test(origin);
    const isAuthorizedSelfTest = selfTestToken && timingSafeTokenEqual(secret.token, selfTestToken);

    if (!isExtensionOrigin && !isAuthorizedSelfTest) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeToWebSocket(req, socket, head);
    if (!ws) return;
    ws.on('error', () => {});

    const extensionId = isExtensionOrigin ? origin.slice('chrome-extension://'.length) : 'selftest-local';
    let authenticatedEntry = null;

    const authTimeout = setTimeout(() => {
      if (!authenticatedEntry) {
        ws.close(4001, 'Authentication timeout');
      }
    }, 5000);
    authTimeout.unref?.();

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        ws.close(1003, 'Invalid JSON');
        return;
      }

      if (!authenticatedEntry) {
        if (msg.type !== 'hello' || !timingSafeTokenEqual(secret.token, String(msg.token || ''))) {
          ws.close(4003, 'Invalid bridge secret');
          return;
        }
        clearTimeout(authTimeout);
        // Preserve exact non-blank raw browserId identically across online registration and durable known_browsers.json
        // so legacy profiles differing only by trailing/leading whitespace never overwrite or alias-merge each other.
        const browserId = toRawBrowserId(msg.browserId) || `chrome-${crypto.randomBytes(4).toString('hex')}`;
        // Always record in-memory for this Hub process first, then require durable persistence
        // before sending welcome so a failed disk write (e.g. ENOSPC) cannot drop a browserId across restarts.
        seenBrowserIds.add(browserId);
        try {
          recordKnownBrowserId(browserId);
        } catch {
          ws.close(1011, 'Failed to persist browserId registration');
          return;
        }

        // Replace stale connection from the same browserId cleanly
        const existing = browsers.get(browserId);
        if (existing && existing.ws !== ws) {
          for (const [, p] of Array.from(existing.pending.entries())) {
            p.reject(new ExtensionCallError('RECONNECTED', 'Browser session reconnected'));
          }
          existing.pending.clear();
          existing.ws.close(1000, 'Replaced by newer connection');
        }

        const connSeq = nextConnSeq++;
        const workerInstanceId = typeof msg.workerInstanceId === 'string' && msg.workerInstanceId.trim()
          ? msg.workerInstanceId.trim().slice(0, 128)
          : null;
        const completedReloadNonce = typeof msg.completedReloadNonce === 'string' && msg.completedReloadNonce.trim()
          ? msg.completedReloadNonce.trim().slice(0, 128)
          : null;
        authenticatedEntry = {
          browserId,
          ws,
          connSeq,
          extensionId,
          extensionVersion: typeof msg.extensionVersion === 'string' && msg.extensionVersion ? msg.extensionVersion : null,
          storeBuild: Boolean(msg.storeBuild),
          workerInstanceId,
          completedReloadNonce,
          capabilities: new Set(Array.isArray(msg.capabilities) ? msg.capabilities.filter((c) => typeof c === 'string') : []),
          profileEmail: String(msg.profileEmail || ''),
          userAgent: String(msg.userAgent || ''),
          connectedAt: new Date().toISOString(),
          lastSeenAt: Date.now(),
          focusedWindowId: null,
          tabs: Array.isArray(msg.tabs) ? msg.tabs : [],
          pending: new Map(),
          reloadFailedError: null,
        };
        snapshots.invalidateBrowserSnapshots(browserId, 'reconnected');
        browsers.set(browserId, authenticatedEntry);
        ws.sendJson({ type: 'welcome', browserId, serverTime: Date.now() });
        reloadMgr.onBrowserConnected(browserId, authenticatedEntry);
        return;
      }

      authenticatedEntry.lastSeenAt = Date.now();

      if (msg.type === 'ping') {
        if (Array.isArray(msg.tabs)) {
          authenticatedEntry.tabs = msg.tabs;
        }
        ws.sendJson({ type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.type === 'tabs_updated' && Array.isArray(msg.tabs)) {
        authenticatedEntry.tabs = msg.tabs;
        return;
      }

      if (msg.type === 'reload_invoking') {
        reloadMgr.onReloadInvoking(authenticatedEntry, ws, msg.reloadNonce);
        return;
      }

      if (msg.type === 'reload_failed') {
        reloadMgr.onReloadFailed(authenticatedEntry, ws, msg);
        return;
      }

      if (msg.type === 'response' && msg.reqId) {
        const pending = authenticatedEntry.pending.get(msg.reqId);
        if (pending) {
          if (msg.ok === true) {
            pending.resolve(msg.result !== undefined && msg.result !== null ? msg.result : {});
          } else {
            const isMalformed = typeof msg.ok !== 'boolean';
            const errMsg = typeof msg.error === 'string' && msg.error
              ? msg.error
              : (isMalformed
                ? 'Malformed extension response: non-boolean ok field'
                : 'Extension command failed');
            pending.reject(new ExtensionCallError('EXTENSION_ERROR', errMsg, { malformed: isMalformed }));
          }
        } else {
          reloadMgr.onOrphanResponse(authenticatedEntry, ws, msg);
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (authenticatedEntry) {
        for (const [, p] of Array.from(authenticatedEntry.pending.entries())) {
          p.reject(new ExtensionCallError('DISCONNECTED', `Chrome profile ${authenticatedEntry.browserId} disconnected`));
        }
        authenticatedEntry.pending.clear();
        if (browsers.get(authenticatedEntry.browserId) === authenticatedEntry) {
          browsers.delete(authenticatedEntry.browserId);
          snapshots.invalidateBrowserSnapshots(authenticatedEntry.browserId, 'disconnected');
        }
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    const now = Date.now();
    for (const entry of browsers.values()) {
      if (now - entry.lastSeenAt > 90000) {
        entry.ws.close(4000, 'Heartbeat stale');
      } else {
        entry.ws.ping('hb');
      }
    }
  }, 25000);
  heartbeatInterval.unref?.();

  return {
    server,
    secret,
    browsers,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async stop() {
      hubStopped = true;
      clearInterval(heartbeatInterval);
      reloadMgr.stopAll();
      ocrClient.shutdown();
      for (const entry of browsers.values()) {
        for (const [, p] of Array.from(entry.pending.entries())) {
          p.reject(new ExtensionCallError('HUB_STOPPING', 'Hub shutting down'));
        }
        entry.pending.clear();
        entry.ws.close(1001, 'Hub shutting down');
      }
      browsers.clear();
      for (const sock of upgradedSockets) {
        sock.destroy();
      }
      upgradedSockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// Run standalone daemon when invoked directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const hub = createBridgeHub();
  hub.start()
    .then((boundPort) => {
      process.stderr.write(`[agy-chrome-bridge-hub] listening on 127.0.0.1:${boundPort} (pid=${process.pid})\n`);
    })
    .catch((err) => {
      if (err && err.code === 'EADDRINUSE') {
        // Another hub instance is already serving; exit cleanly
        process.exit(0);
      }
      process.stderr.write(`[agy-chrome-bridge-hub] fatal: ${err?.stack || err}\n`);
      process.exit(1);
    });
}
