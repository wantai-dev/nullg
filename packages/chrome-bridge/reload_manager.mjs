import crypto from 'node:crypto';
import { getOwnProfileAlias } from './config.mjs';

export const RELOAD_ALLOWED_PARAMS = new Set(['all', 'browser', 'waitForReconnect', 'waitMs', 'delayMs']);
export const DEFAULT_RELOAD_WAIT_MS = 6000;
export const MAX_RELOAD_WAIT_MS = 15000;
export const DEFAULT_RELOAD_DELAY_MS = 60;
export const MIN_RELOAD_DELAY_MS = 20;
export const MAX_RELOAD_DELAY_MS = 1000;
export const RELOAD_ACK_TIMEOUT_MS = 3000;
export const RELOAD_EXEC_PERSIST_TIMEOUT_MS = 1500;
export const RELOAD_GRACE_BUFFER_MS = 2500;
export const MAX_RELOAD_LOCK_MS = 10000;

export class ExtensionCallError extends Error {
  constructor(code, message, meta = undefined) {
    super(message);
    this.name = 'ExtensionCallError';
    this.code = code;
    if (meta && typeof meta === 'object') {
      if (meta.browserId !== undefined) this.browserId = meta.browserId;
      if (meta.dispatched !== undefined) this.dispatched = meta.dispatched;
      if (meta.malformed !== undefined) this.malformed = meta.malformed;
    }
  }
}

export function elapsedMsSince(startedNs) {
  const diffNs = process.hrtime.bigint() - startedNs;
  return diffNs > 0n ? Math.round(Number(diffNs) / 1_000_000) : 0;
}

export function remainingReloadGraceMs(lockObj) {
  const totalElapsed = elapsedMsSince(lockObj.startedNs);
  const totalCapRemaining = MAX_RELOAD_LOCK_MS - totalElapsed;
  if (lockObj.ackState === 'accepted' && lockObj.ackReceivedNs !== null) {
    const sinceAck = elapsedMsSince(lockObj.ackReceivedNs);
    const targetSinceAck = lockObj.delayMs + RELOAD_EXEC_PERSIST_TIMEOUT_MS + RELOAD_GRACE_BUFFER_MS;
    return Math.min(totalCapRemaining, targetSinceAck - sinceAck);
  }
  const targetFromStart = RELOAD_ACK_TIMEOUT_MS + lockObj.delayMs + RELOAD_EXEC_PERSIST_TIMEOUT_MS + RELOAD_GRACE_BUFFER_MS;
  return Math.min(totalCapRemaining, targetFromStart - totalElapsed);
}

export function validateReloadAck(extRes, lockObj) {
  if (!extRes || typeof extRes !== 'object' || Array.isArray(extRes)) {
    return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack' };
  }
  if (extRes.ok === false && extRes.reloading !== true) {
    const msg = typeof extRes.error === 'string' && extRes.error.trim()
      ? extRes.error.trim()
      : 'extension_refused_reload';
    return { valid: false, explicitRefusal: true, error: msg };
  }
  if (extRes.ok !== true || extRes.reloading !== true) {
    const msg = typeof extRes.error === 'string' && extRes.error.trim()
      ? extRes.error.trim()
      : 'extension_malformed_reload_ack';
    return { valid: false, explicitRefusal: false, error: msg };
  }
  if (extRes.currentVersion !== undefined && extRes.currentVersion !== null) {
    if (
      typeof extRes.currentVersion !== 'string'
      || !extRes.currentVersion.trim()
      || extRes.currentVersion.length > 64
    ) {
      return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack_version' };
    }
  }
  if (extRes.delayMs !== undefined) {
    if (
      typeof extRes.delayMs !== 'number'
      || !Number.isInteger(extRes.delayMs)
      || extRes.delayMs < MIN_RELOAD_DELAY_MS
      || extRes.delayMs > MAX_RELOAD_DELAY_MS
      || extRes.delayMs !== lockObj.delayMs
    ) {
      return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack_delay' };
    }
  }
  if (lockObj.prevSupportsWorkerProof) {
    if (!lockObj.prevWorkerInstanceId) {
      return { valid: false, explicitRefusal: false, error: 'malformed_worker_proof_hello' };
    }
    if (typeof extRes.workerInstanceId !== 'string' || extRes.workerInstanceId !== lockObj.prevWorkerInstanceId) {
      return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack_worker_id' };
    }
    if (typeof extRes.noncePersisted !== 'boolean') {
      return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack_nonce_persisted' };
    }
    return { valid: true, explicitRefusal: false, noncePersisted: extRes.noncePersisted };
  }
  if (extRes.noncePersisted !== undefined && typeof extRes.noncePersisted !== 'boolean') {
    return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack_nonce_persisted' };
  }
  if (extRes.workerInstanceId !== undefined && (typeof extRes.workerInstanceId !== 'string' || !extRes.workerInstanceId.trim())) {
    return { valid: false, explicitRefusal: false, error: 'extension_malformed_reload_ack_worker_id' };
  }
  return { valid: true, explicitRefusal: false, noncePersisted: false };
}

export function evaluateReloadProof(spec, newEntry) {
  if (!newEntry || newEntry.ws === spec.prevWs || newEntry.connSeq <= spec.prevConnSeq) {
    return { kind: 'ignore' };
  }
  if (newEntry.extensionId !== spec.prevExtensionId || newEntry.ws.closed) {
    return { kind: 'ignore' };
  }
  const newWorkerId = typeof newEntry.workerInstanceId === 'string' && newEntry.workerInstanceId
    ? newEntry.workerInstanceId
    : null;
  const prevWorkerId = spec.prevWorkerInstanceId || null;
  const versionChanged = Boolean(
    spec.previousVersion
    && newEntry.extensionVersion
    && newEntry.extensionVersion !== spec.previousVersion
  );
  const nonceMatched = Boolean(
    spec.reloadNonce
    && typeof newEntry.completedReloadNonce === 'string'
    && newEntry.completedReloadNonce === spec.reloadNonce
  );

  if (spec.prevSupportsWorkerProof) {
    if (prevWorkerId && newWorkerId && newWorkerId === prevWorkerId) {
      return { kind: 'ignore' };
    }
    // Modern worker-proof protocol ALWAYS requires:
    //   (1) distinct non-empty workerInstanceId,
    //   (2) matching completedReloadNonce, AND
    //   (3) independent reload_invoking confirmation from the source worker!
    // When ackState==='unknown' or noncePersisted===false, worker-ID-only bypass is strictly forbidden.
    if (spec.ackState === 'accepted' && !spec.noncePersisted) {
      return { kind: 'unverified', verification: 'modern_reload_nonce_not_persisted' };
    }
    if (!prevWorkerId || !newWorkerId || newWorkerId === prevWorkerId) {
      return { kind: 'unverified', verification: 'missing_worker_or_nonce_proof' };
    }
    if (!nonceMatched) {
      return {
        kind: 'unverified',
        verification: spec.ackState === 'unknown'
          ? 'ack_unknown_missing_matching_reload_nonce'
          : 'worker_changed_without_matching_reload_nonce',
      };
    }
    if (!spec.executionConfirmed) {
      return { kind: 'unverified', verification: 'executing_not_confirmed_by_source_worker' };
    }
    return {
      kind: 'verified',
      verification: versionChanged
        ? 'reload_invoking_nonce_worker_and_version_changed'
        : 'reload_invoking_nonce_and_worker_changed',
    };
  }

  // Legacy pre-1.5.10 extension protocol (no reload_worker_proof capability on previous connection)
  if (newWorkerId && versionChanged) {
    return { kind: 'verified', verification: 'version_changed_and_worker_proof' };
  }
  if (newWorkerId) {
    return { kind: 'verified', verification: 'upgraded_to_worker_proof' };
  }
  if (versionChanged) {
    return { kind: 'verified', verification: 'version_changed' };
  }
  return { kind: 'unverified', verification: 'unverified_ws_reconnect' };
}

export function isReloadFailureFromSameSource(spec, entry, ws, msgReloadNonce = undefined) {
  if (msgReloadNonce !== undefined) {
    if (typeof msgReloadNonce !== 'string' || !msgReloadNonce || msgReloadNonce !== spec.reloadNonce) {
      return false;
    }
  }
  if (spec.prevWs === ws) return true;
  return Boolean(
    spec.prevSupportsWorkerProof
    && spec.prevWorkerInstanceId
    && entry.workerInstanceId
    && entry.workerInstanceId === spec.prevWorkerInstanceId
  );
}

export function createReloadManager({ browsers, isHubStopped, hasActiveBatchForBrowser }) {
  /** @type {Map<string, any>} */
  const reloadingBrowsers = new Map();
  /** @type {Map<string, Set<{ lockObj: any, resolve: Function }>>} */
  const reloadWaiters = new Map();

  function releaseReloadLock(browserId, lockObj) {
    const cur = reloadingBrowsers.get(browserId);
    if (!cur || (lockObj && cur !== lockObj)) return;
    if (cur.releaseTimer) {
      clearTimeout(cur.releaseTimer);
      cur.releaseTimer = null;
    }
    reloadingBrowsers.delete(browserId);
  }

  function armReloadGraceRelease(browserId, lockObj, graceMs) {
    if (reloadingBrowsers.get(browserId) !== lockObj) return;
    if (lockObj.releaseTimer) {
      clearTimeout(lockObj.releaseTimer);
      lockObj.releaseTimer = null;
    }
    const bounded = Math.min(MAX_RELOAD_WAIT_MS, Math.round(graceMs));
    if (!Number.isFinite(bounded) || bounded <= 0) {
      releaseReloadLock(browserId, lockObj);
      return;
    }
    lockObj.releaseTimer = setTimeout(() => {
      releaseReloadLock(browserId, lockObj);
    }, bounded);
    lockObj.releaseTimer.unref?.();
  }

  function wakeReloadWaiters(browserId, resolver) {
    const set = reloadWaiters.get(browserId);
    if (!set || set.size === 0) return;
    for (const waiter of Array.from(set)) {
      const outcome = resolver(waiter);
      if (outcome) {
        set.delete(waiter);
        waiter.resolve(outcome);
      }
    }
    if (set.size === 0) {
      reloadWaiters.delete(browserId);
    }
  }

  function assertBrowserNotReloading(browserId) {
    if (reloadingBrowsers.has(browserId)) {
      throw new ExtensionCallError(
        'RELOADING',
        `EXTENSION_RELOADING: Chrome profile ${browserId} is currently reloading.`,
        { browserId }
      );
    }
  }

  function waitForBrowserReconnect({ lockObj, waitMs, signal }) {
    const browserId = lockObj.browserId;
    return new Promise((resolve) => {
      if (isHubStopped()) {
        resolve({ kind: 'hub_stopping' });
        return;
      }
      const existing = browsers.get(browserId);
      if (existing) {
        const proof = evaluateReloadProof(lockObj, existing);
        if (proof.kind === 'verified') {
          resolve({ kind: 'reconnected', entry: existing, verification: proof.verification });
          return;
        }
        if (proof.kind === 'unverified') {
          resolve({ kind: 'reconnected_unverified', entry: existing, verification: proof.verification });
          return;
        }
      }
      if (signal?.aborted) {
        resolve({ kind: 'aborted' });
        return;
      }
      if (waitMs <= 0) {
        resolve({ kind: 'timeout' });
        return;
      }

      let settled = false;
      let timer = null;
      const waiter = {
        lockObj,
        resolve(outcome) {
          finish(outcome);
        },
      };

      const onAbort = () => finish({ kind: 'aborted' });

      function finish(outcome) {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        const set = reloadWaiters.get(browserId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) reloadWaiters.delete(browserId);
        }
        resolve(outcome);
      }

      let set = reloadWaiters.get(browserId);
      if (!set) {
        set = new Set();
        reloadWaiters.set(browserId, set);
      }
      set.add(waiter);

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => finish({ kind: 'timeout' }), waitMs);
      timer.unref?.();
    });
  }

  function onBrowserConnected(browserId, authenticatedEntry) {
    const activeReloadLock = reloadingBrowsers.get(browserId);
    if (activeReloadLock && (activeReloadLock.ackState === 'accepted' || activeReloadLock.ackState === 'unknown')) {
      const lockProof = evaluateReloadProof(activeReloadLock, authenticatedEntry);
      if (lockProof.kind === 'verified') {
        releaseReloadLock(browserId, activeReloadLock);
      }
    }
    wakeReloadWaiters(browserId, (w) => {
      const proof = evaluateReloadProof(w.lockObj, authenticatedEntry);
      if (proof.kind === 'verified') {
        return { kind: 'reconnected', entry: authenticatedEntry, verification: proof.verification };
      }
      if (proof.kind === 'unverified') {
        return { kind: 'reconnected_unverified', entry: authenticatedEntry, verification: proof.verification };
      }
      return null;
    });
  }

  function onReloadInvoking(authenticatedEntry, ws, reloadNonce) {
    if (typeof reloadNonce !== 'string' || reloadNonce.length === 0) return;
    const lock = reloadingBrowsers.get(authenticatedEntry.browserId);
    if (lock && isReloadFailureFromSameSource(lock, authenticatedEntry, ws, reloadNonce)) {
      lock.executionConfirmed = true;
    }
    const wSet = reloadWaiters.get(authenticatedEntry.browserId);
    if (wSet) {
      for (const w of wSet) {
        if (isReloadFailureFromSameSource(w.lockObj, authenticatedEntry, ws, reloadNonce)) {
          w.lockObj.executionConfirmed = true;
        }
      }
    }
  }

  function onReloadFailed(authenticatedEntry, ws, msg) {
    const errText = typeof msg.error === 'string' && msg.error.trim()
      ? msg.error.trim().slice(0, 500)
      : 'extension_reload_threw';
    const formattedErr = `extension_reload_threw: ${errText}`;
    const lock = reloadingBrowsers.get(authenticatedEntry.browserId);
    if (lock && isReloadFailureFromSameSource(lock, authenticatedEntry, ws, msg.reloadNonce)) {
      authenticatedEntry.reloadFailedError = formattedErr;
      lock.executionConfirmed = false;
      lock.reloadFailedError = formattedErr;
      releaseReloadLock(authenticatedEntry.browserId, lock);
    }
    wakeReloadWaiters(authenticatedEntry.browserId, (w) => {
      if (!isReloadFailureFromSameSource(w.lockObj, authenticatedEntry, ws, msg.reloadNonce)) {
        return null;
      }
      w.lockObj.executionConfirmed = false;
      return { kind: 'reload_failed', error: formattedErr };
    });
  }

  function onOrphanResponse(authenticatedEntry, ws, msg) {
    const orphanLock = reloadingBrowsers.get(authenticatedEntry.browserId);
    if (orphanLock && orphanLock.reloadReqId === msg.reqId && orphanLock.prevWs === ws && orphanLock.ackState !== 'accepted') {
      if (msg.ok === false) {
        releaseReloadLock(authenticatedEntry.browserId, orphanLock);
      } else if (msg.ok === true) {
        const lateCheck = validateReloadAck(msg.result, orphanLock);
        if (lateCheck.valid) {
          orphanLock.ackState = 'accepted';
          orphanLock.ackReceivedNs = process.hrtime.bigint();
          orphanLock.noncePersisted = lateCheck.noncePersisted;
          armReloadGraceRelease(authenticatedEntry.browserId, orphanLock, remainingReloadGraceMs(orphanLock));
        } else if (lateCheck.explicitRefusal) {
          releaseReloadLock(authenticatedEntry.browserId, orphanLock);
        }
        // Malformed late ack keeps ackState='unknown' and retains bounded grace lock.
      }
      // Non-boolean outer msg.ok (e.g. "false") is malformed -> keep ackState='unknown' and retain bounded grace lock.
    }
  }

  async function handleReloadExtensionRpc({ params, aliases, rpcSignal, resolveTargetBrowser, callExtension }) {
    if (isHubStopped()) {
      throw new ExtensionCallError('HUB_STOPPING', 'Hub is shutting down.');
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new Error('INVALID_PARAMS: reload_extension params must be a JSON object.');
    }
    for (const key of Object.keys(params)) {
      if (!RELOAD_ALLOWED_PARAMS.has(key)) {
        throw new Error(`INVALID_PARAMS: unknown reload_extension parameter "${key}".`);
      }
    }
    if (params.all !== undefined && typeof params.all !== 'boolean') {
      throw new Error('INVALID_PARAMS: "all" must be a boolean.');
    }
    if (params.browser !== undefined && (typeof params.browser !== 'string' || params.browser.trim().length === 0)) {
      throw new Error('INVALID_PARAMS: "browser" must be a non-empty string.');
    }
    if (params.all === true && params.browser !== undefined) {
      throw new Error('INVALID_PARAMS: "all" and "browser" are mutually exclusive.');
    }
    if (params.waitForReconnect !== undefined && typeof params.waitForReconnect !== 'boolean') {
      throw new Error('INVALID_PARAMS: "waitForReconnect" must be a boolean.');
    }
    const reloadAll = params.all === true;
    const waitForReconnect = params.waitForReconnect !== false;
    if (!waitForReconnect && params.waitMs !== undefined) {
      throw new Error('INVALID_PARAMS: "waitMs" cannot be combined with waitForReconnect: false.');
    }
    let waitMs = DEFAULT_RELOAD_WAIT_MS;
    if (params.waitMs !== undefined) {
      if (
        typeof params.waitMs !== 'number'
        || !Number.isInteger(params.waitMs)
        || params.waitMs < 0
        || params.waitMs > MAX_RELOAD_WAIT_MS
      ) {
        throw new Error(`INVALID_PARAMS: "waitMs" must be an integer between 0 and ${MAX_RELOAD_WAIT_MS}.`);
      }
      waitMs = params.waitMs === 0 ? 0 : params.waitMs;
    }
    let delayMs = DEFAULT_RELOAD_DELAY_MS;
    if (params.delayMs !== undefined) {
      if (
        typeof params.delayMs !== 'number'
        || !Number.isInteger(params.delayMs)
        || params.delayMs < MIN_RELOAD_DELAY_MS
        || params.delayMs > MAX_RELOAD_DELAY_MS
      ) {
        throw new Error(`INVALID_PARAMS: "delayMs" must be an integer between ${MIN_RELOAD_DELAY_MS} and ${MAX_RELOAD_DELAY_MS}.`);
      }
      delayMs = params.delayMs;
    }

    const makeConflictItem = (browserId, alias, previousVersion, currentVersion, startedNs) => ({
      ok: false,
      status: 'conflict',
      browserId,
      alias: alias || null,
      supported: true,
      accepted: false,
      reloaded: false,
      reconnected: false,
      reloadVerified: false,
      previousVersion: previousVersion || null,
      currentVersion: currentVersion ?? null,
      error: 'reload_already_in_progress',
      elapsedMs: elapsedMsSince(startedNs),
    });

    let targets = [];
    const preConflictResults = [];
    if (reloadAll) {
      targets = Array.from(browsers.values());
      for (const [reloadingId, lock] of reloadingBrowsers.entries()) {
        if (!browsers.has(reloadingId)) {
          preConflictResults.push(
            makeConflictItem(reloadingId, getOwnProfileAlias(aliases, reloadingId) || lock.alias, lock.previousVersion, null, process.hrtime.bigint())
          );
        }
      }
      if (targets.length === 0 && preConflictResults.length === 0) {
        throw new Error('No Chrome profile connected to reload.');
      }
    } else {
      const selector = params.browser !== undefined ? params.browser.trim() : undefined;
      try {
        const totalKnown = new Set([...browsers.keys(), ...reloadingBrowsers.keys()]).size;
        targets = [resolveTargetBrowser({ browser: selector, allowAutoSelect: totalKnown === 1 })];
      } catch (err) {
        if (err instanceof ExtensionCallError && err.code === 'RELOADING' && err.browserId && reloadingBrowsers.has(err.browserId)) {
          const lock = reloadingBrowsers.get(err.browserId);
          preConflictResults.push(
            makeConflictItem(lock.browserId, getOwnProfileAlias(aliases, lock.browserId) || lock.alias, lock.previousVersion, null, process.hrtime.bigint())
          );
        } else {
          throw err;
        }
      }
    }

    const liveResults = await Promise.all(targets.map(async (entry) => {
      const startedNs = process.hrtime.bigint();
      const browserId = entry.browserId;
      const alias = getOwnProfileAlias(aliases, browserId) || null;
      const previousVersion = entry.extensionVersion || null;
      const previousConnectedAt = entry.connectedAt || null;
      const prevWs = entry.ws;
      const prevConnSeq = entry.connSeq;
      const prevExtensionId = entry.extensionId;
      const prevWorkerInstanceId = entry.workerInstanceId || null;
      const prevSupportsWorkerProof = Boolean(entry.capabilities && entry.capabilities.has('reload_worker_proof'));

      if (!entry.capabilities || !entry.capabilities.has('reload_extension')) {
        return {
          ok: false,
          status: 'unsupported',
          browserId,
          alias,
          supported: false,
          accepted: false,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: previousVersion,
          error: 'legacy_extension_missing_reload_extension_manual_reload_required',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }
      if (prevSupportsWorkerProof && !prevWorkerInstanceId) {
        return {
          ok: false,
          status: 'rejected',
          browserId,
          alias,
          supported: true,
          accepted: false,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: entry.extensionVersion || previousVersion,
          error: 'malformed_worker_proof_hello',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }
      if (reloadingBrowsers.has(browserId)) {
        return makeConflictItem(browserId, alias, previousVersion, entry.extensionVersion || previousVersion, startedNs);
      }
      if (entry.pending.size > 0 || hasActiveBatchForBrowser(browserId)) {
        return {
          ok: false,
          status: 'busy',
          browserId,
          alias,
          supported: true,
          accepted: false,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: entry.extensionVersion || previousVersion,
          inFlightCount: entry.pending.size,
          error: 'profile_busy_in_flight_commands',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      const reloadNonce = crypto.randomUUID();
      const deadlineEpochMs = Date.now() + RELOAD_ACK_TIMEOUT_MS + delayMs + RELOAD_EXEC_PERSIST_TIMEOUT_MS;
      const lockObj = {
        browserId,
        prevWs,
        prevConnSeq,
        prevExtensionId,
        prevWorkerInstanceId,
        prevSupportsWorkerProof,
        reloadNonce,
        noncePersisted: false,
        executionConfirmed: false,
        ackState: 'pending', // 'pending' | 'accepted' | 'unknown'
        ackReceivedNs: null,
        reloadReqId: null,
        delayMs,
        deadlineEpochMs,
        startedNs,
        alias,
        profileEmail: entry.profileEmail || '',
        previousVersion,
        tabIds: new Set((entry.tabs || []).map((t) => t?.id).filter((id) => Number.isInteger(id))),
        reloadFailedError: null,
        releaseTimer: null,
      };
      reloadingBrowsers.set(browserId, lockObj);
      // Enforce hard bounded lock TTL from dispatch time, strictly independent of caller's waitMs (up to 15000ms).
      armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
      entry.reloadFailedError = null;

      let extRes;
      try {
        extRes = await callExtension(
          entry,
          'reload_extension',
          { delayMs, reloadNonce, deadlineEpochMs },
          RELOAD_ACK_TIMEOUT_MS,
          {
            signal: rpcSignal,
            onDispatched(reqId) {
              lockObj.reloadReqId = reqId;
            },
          }
        );
      } catch (err) {
        const code = err instanceof ExtensionCallError ? err.code : 'UNKNOWN';
        const dispatched = err instanceof ExtensionCallError ? err.dispatched !== false : true;
        const msg = err instanceof Error ? err.message : String(err);
        const cur = browsers.get(browserId);
        if (code === 'EXTENSION_ERROR') {
          if (err instanceof ExtensionCallError && err.malformed === true) {
            lockObj.ackState = 'unknown';
            armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
          } else {
            releaseReloadLock(browserId, lockObj);
          }
          return {
            ok: false,
            status: 'rejected',
            browserId,
            alias,
            supported: true,
            accepted: false,
            reloaded: false,
            reconnected: false,
            reloadVerified: false,
            previousVersion,
            currentVersion: cur?.extensionVersion ?? previousVersion,
            error: msg,
            elapsedMs: elapsedMsSince(startedNs),
          };
        }
        if (code === 'NOT_CONNECTED' || code === 'SEND_FAILED') {
          releaseReloadLock(browserId, lockObj);
          return {
            ok: false,
            status: 'send_failed',
            browserId,
            alias,
            supported: true,
            accepted: false,
            reloaded: false,
            reconnected: false,
            reloadVerified: false,
            previousVersion,
            currentVersion: cur?.extensionVersion ?? null,
            error: msg,
            elapsedMs: elapsedMsSince(startedNs),
          };
        }
        if (code === 'HUB_STOPPING') {
          releaseReloadLock(browserId, lockObj);
          return {
            ok: false,
            status: 'hub_stopping',
            browserId,
            alias,
            supported: true,
            accepted: false,
            reloaded: false,
            reconnected: false,
            reloadVerified: false,
            previousVersion,
            currentVersion: null,
            error: msg,
            elapsedMs: elapsedMsSince(startedNs),
          };
        }
        if (code === 'ABORTED') {
          if (!dispatched) {
            releaseReloadLock(browserId, lockObj);
          } else {
            lockObj.ackState = 'unknown';
            armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
          }
          return {
            ok: false,
            status: 'cancelled',
            browserId,
            alias,
            supported: true,
            accepted: false,
            reloaded: false,
            reconnected: false,
            reloadVerified: false,
            previousVersion,
            currentVersion: cur?.extensionVersion ?? null,
            error: dispatched ? 'client_aborted_before_reload_ack' : 'client_aborted_before_dispatch',
            elapsedMs: elapsedMsSince(startedNs),
          };
        }
        // DISCONNECTED / RECONNECTED / TIMEOUT after dispatch: explicit unknown ACK state
        lockObj.ackState = 'unknown';
        if (code === 'RECONNECTED' && cur && evaluateReloadProof(lockObj, cur).kind === 'verified') {
          releaseReloadLock(browserId, lockObj);
        } else {
          armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
        }
        return {
          ok: false,
          status: 'unknown',
          browserId,
          alias,
          supported: true,
          accepted: false,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: cur?.extensionVersion ?? null,
          error: code === 'TIMEOUT'
            ? 'reload_ack_timeout_outcome_unknown'
            : 'transport_disconnected_before_reload_ack',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      const ackCheck = validateReloadAck(extRes, lockObj);
      if (!ackCheck.valid) {
        if (ackCheck.explicitRefusal) {
          releaseReloadLock(browserId, lockObj);
        } else {
          lockObj.ackState = 'unknown';
          armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
        }
        const cur = browsers.get(browserId);
        return {
          ok: false,
          status: 'rejected',
          browserId,
          alias,
          supported: true,
          accepted: false,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: cur?.extensionVersion ?? previousVersion,
          error: ackCheck.error,
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      lockObj.ackState = 'accepted';
      lockObj.ackReceivedNs = process.hrtime.bigint();
      lockObj.noncePersisted = ackCheck.noncePersisted;
      // Re-arm bounded lock TTL anchored to ACK time immediately (never stretched by long waitMs).
      armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));

      const immediateFail = lockObj.reloadFailedError || entry.reloadFailedError;
      if (immediateFail) {
        releaseReloadLock(browserId, lockObj);
        return {
          ok: false,
          status: 'reload_failed',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: browsers.get(browserId)?.extensionVersion ?? previousVersion,
          previousConnectedAt,
          error: immediateFail,
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      if (!waitForReconnect) {
        const curAfterAck = browsers.get(browserId);
        if (curAfterAck && evaluateReloadProof(lockObj, curAfterAck).kind === 'verified') {
          releaseReloadLock(browserId, lockObj);
        } else {
          armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
        }
        return {
          ok: true,
          status: 'accepted',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: null,
          previousConnectedAt,
          delayMs,
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      const outcome = await waitForBrowserReconnect({
        lockObj,
        waitMs,
        signal: rpcSignal,
      });

      if (outcome.kind === 'reconnected') {
        releaseReloadLock(browserId, lockObj);
        const reconnectedEntry = outcome.entry;
        return {
          ok: true,
          status: 'reconnected',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: true,
          reconnected: true,
          reloadVerified: true,
          verification: outcome.verification,
          previousVersion,
          currentVersion: reconnectedEntry.extensionVersion || null,
          previousConnectedAt,
          connectedAt: reconnectedEntry.connectedAt,
          capabilities: Array.from(reconnectedEntry.capabilities || []),
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      if (outcome.kind === 'reconnected_unverified') {
        armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
        const reconnectedEntry = outcome.entry;
        return {
          ok: false,
          status: 'reconnected_unverified',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: false,
          reconnected: true,
          reloadVerified: false,
          verification: outcome.verification,
          previousVersion,
          currentVersion: reconnectedEntry.extensionVersion || null,
          previousConnectedAt,
          connectedAt: reconnectedEntry.connectedAt,
          capabilities: Array.from(reconnectedEntry.capabilities || []),
          error: 'reconnect_observed_without_worker_restart_proof',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      if (outcome.kind === 'aborted') {
        armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
        return {
          ok: false,
          status: 'cancelled',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: null,
          previousConnectedAt,
          error: 'client_aborted_while_waiting_for_reconnect',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }

      if (outcome.kind === 'reload_failed') {
        releaseReloadLock(browserId, lockObj);
        return {
          ok: false,
          status: 'reload_failed',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: browsers.get(browserId)?.extensionVersion ?? previousVersion,
          previousConnectedAt,
          error: outcome.error,
          elapsedMs: elapsedMsSince(startedNs),
        };
      }
      if (outcome.kind === 'hub_stopping') {
        releaseReloadLock(browserId, lockObj);
        return {
          ok: false,
          status: 'hub_stopping',
          browserId,
          alias,
          supported: true,
          accepted: true,
          reloaded: false,
          reconnected: false,
          reloadVerified: false,
          previousVersion,
          currentVersion: null,
          previousConnectedAt,
          error: 'hub_stopped_while_waiting_for_reconnect',
          elapsedMs: elapsedMsSince(startedNs),
        };
      }
      // Caller's waitMs expired: keep bounded grace lock independent of short waitMs until reload proof, reload_failed, hub.stop(), or grace TTL elapses.
      armReloadGraceRelease(browserId, lockObj, remainingReloadGraceMs(lockObj));
      return {
        ok: false,
        status: 'timeout',
        browserId,
        alias,
        supported: true,
        accepted: true,
        reloaded: false,
        reconnected: false,
        reloadVerified: false,
        previousVersion,
        currentVersion: browsers.get(browserId)?.extensionVersion ?? null,
        previousConnectedAt,
        elapsedMs: elapsedMsSince(startedNs),
        error: `Extension did not reconnect within ${waitMs}ms after reload.`,
      };
    }));

    const results = [...preConflictResults, ...liveResults];
    return {
      ok: results.length > 0 && results.every((r) => r.ok === true),
      count: results.length,
      results,
    };
  }

  function stopAll() {
    for (const [browserId, lock] of Array.from(reloadingBrowsers.entries())) {
      releaseReloadLock(browserId, lock);
    }
    for (const browserId of Array.from(reloadWaiters.keys())) {
      wakeReloadWaiters(browserId, () => ({ kind: 'hub_stopping' }));
    }
    reloadWaiters.clear();
  }

  return {
    reloadingBrowsers,
    reloadWaiters,
    releaseReloadLock,
    armReloadGraceRelease,
    wakeReloadWaiters,
    assertBrowserNotReloading,
    waitForBrowserReconnect,
    onBrowserConnected,
    onReloadInvoking,
    onReloadFailed,
    onOrphanResponse,
    handleReloadExtensionRpc,
    stopAll,
  };
}
