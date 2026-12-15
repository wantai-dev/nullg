export const RELOAD_SCHED_PERSIST_TIMEOUT_MS = 1000;
export const RELOAD_EXEC_PERSIST_TIMEOUT_MS = 1000;
export const BOOT_STORAGE_TIMEOUT_MS = 1000;
export const PENDING_RELOAD_KEY_PREFIX = 'agyPendingReload:';
export const PENDING_RELOAD_KEYS_INDEX = 'agyPendingReloadKeys';
export const CANCELLED_RELOAD_NONCES_KEY = 'agyCancelledReloadNonces';
export const CANCELLED_RELOAD_META_KEY = 'agyCancelledReloadMeta';
export const CANCELLED_RELOAD_KEY_PREFIX = 'agyCancelledReload:';
export const MAX_CANCELLED_RELOAD_NONCES = 32;
export const MAX_PENDING_RELOAD_KEYS = 32;

export function pendingReloadKey(reloadNonce) {
  return `${PENDING_RELOAD_KEY_PREFIX}${reloadNonce}`;
}

export function cancelledReloadKey(reloadNonce) {
  return `${CANCELLED_RELOAD_KEY_PREFIX}${reloadNonce}`;
}

export function monoNow() {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

export async function raceWithTimeout(promise, timeoutMs) {
  const safeMs = Math.max(1, Math.floor(timeoutMs));
  let t = null;
  try {
    return await Promise.race([
      Promise.resolve(promise).then(
        (value) => ({ status: 'fulfilled', value }),
        (error) => ({ status: 'rejected', error })
      ),
      new Promise((resolve) => {
        t = setTimeout(() => resolve({ status: 'timeout' }), safeMs);
      }),
    ]);
  } finally {
    if (t !== null) clearTimeout(t);
  }
}

export function mergeOrderedUnique(existingList, newerList, maxLen) {
  const out = [];
  const seen = new Set();
  for (const list of [existingList, newerList]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > maxLen ? out.slice(out.length - maxLen) : out;
}

export function mergeCancelledTombstones(storedList, storedMeta, fallbackEntries, localList, localTsMap, maxLen, initialMaxTs = 0) {
  const metaObj = storedMeta && typeof storedMeta === 'object' && !Array.isArray(storedMeta) ? storedMeta : null;
  const cleanStored = [];
  const storedSeen = new Set();
  let hasUntimestampedStored = false;
  if (Array.isArray(storedList)) {
    for (const nonce of storedList) {
      if (typeof nonce !== 'string' || !nonce || storedSeen.has(nonce)) continue;
      storedSeen.add(nonce);
      const metaTs = metaObj && Object.prototype.hasOwnProperty.call(metaObj, nonce) ? metaObj[nonce] : undefined;
      const hasTs = typeof metaTs === 'number' && Number.isFinite(metaTs);
      if (!hasTs) hasUntimestampedStored = true;
      cleanStored.push({ nonce, ts: hasTs ? metaTs : 0, hasTs });
    }
  }

  const cleanFallback = [];
  if (Array.isArray(fallbackEntries)) {
    const dedupFb = new Map();
    for (let i = 0; i < fallbackEntries.length; i += 1) {
      const e = fallbackEntries[i];
      if (!e || typeof e.nonce !== 'string' || !e.nonce) continue;
      const hasTs = typeof e.ts === 'number' && Number.isFinite(e.ts);
      const ts = hasTs ? e.ts : 0;
      const prev = dedupFb.get(e.nonce);
      if (!prev || (hasTs && !prev.hasTs) || (hasTs === prev.hasTs && ts >= prev.ts)) {
        dedupFb.set(e.nonce, { nonce: e.nonce, ts, hasTs, order: i });
      }
    }
    for (const e of dedupFb.values()) cleanFallback.push(e);
    cleanFallback.sort((a, b) => {
      if (a.hasTs !== b.hasTs) return a.hasTs ? 1 : -1;
      if (a.ts !== b.ts) return a.ts - b.ts;
      return a.order - b.order;
    });
  }

  const cleanLocal = [];
  const localSeen = new Set();
  if (Array.isArray(localList)) {
    for (let i = 0; i < localList.length; i += 1) {
      const nonce = localList[i];
      if (typeof nonce !== 'string' || !nonce || localSeen.has(nonce)) continue;
      localSeen.add(nonce);
      const localTs = localTsMap?.get(nonce);
      const hasTs = typeof localTs === 'number' && Number.isFinite(localTs);
      cleanLocal.push({ nonce, ts: hasTs ? localTs : 0, hasTs, order: i });
    }
  }

  const unionSet = new Set([
    ...cleanFallback.map((e) => e.nonce),
    ...cleanStored.map((e) => e.nonce),
    ...cleanLocal.map((e) => e.nonce),
  ]);
  let maxTs = initialMaxTs;
  for (const e of [...cleanFallback, ...cleanStored, ...cleanLocal]) {
    if (e.hasTs && e.ts > maxTs) maxTs = e.ts;
  }

  // Legacy migration guard: when storedList contains untimestamped v1.5.14 entries whose age
  // relative to standalone fallback keys cannot be established, never mix fallback keys into
  // the legacy untimestamped list (so neither an immediate overflow nor a later cancellation can
  // let an older fallback key evict a newer untimestamped entry). Preserve storedList order
  // (plus strictly newer local cancellations), and keep unmerged fallback keys standalone on disk.
  if (hasUntimestampedStored && cleanFallback.length > 0) {
    const orderedBase = [];
    const idxByNonce = new Map();
    for (const e of cleanStored) {
      idxByNonce.set(e.nonce, orderedBase.length);
      orderedBase.push(e);
    }
    for (const e of cleanLocal) {
      if (idxByNonce.has(e.nonce)) {
        const oldIdx = orderedBase.findIndex((x) => x.nonce === e.nonce);
        if (oldIdx >= 0) orderedBase.splice(oldIdx, 1);
      }
      idxByNonce.set(e.nonce, orderedBase.length);
      orderedBase.push(e);
    }
    const kept = orderedBase.length > maxLen ? orderedBase.slice(orderedBase.length - maxLen) : orderedBase;
    const keptList = kept.map((e) => e.nonce);
    const keptSet = new Set(keptList);
    const keptTsMap = new Map();
    for (const e of kept) {
      if (e.hasTs) keptTsMap.set(e.nonce, e.ts);
    }
    const incomparableFallbackNonces = new Set();
    for (const e of cleanFallback) {
      if (!keptSet.has(e.nonce)) incomparableFallbackNonces.add(e.nonce);
    }
    return { unionSet, keptList, keptTsMap, maxTs, incomparableFallbackNonces };
  }

  const byNonce = new Map();
  const upsert = (nonce, ts, hasTs, sourceRank, order) => {
    const prev = byNonce.get(nonce);
    if (!prev) {
      byNonce.set(nonce, { nonce, ts, hasTs, sourceRank, order });
      return;
    }
    const replace = (
      (hasTs && !prev.hasTs)
      || (hasTs === prev.hasTs && ts > prev.ts)
      || (hasTs === prev.hasTs && ts === prev.ts && (sourceRank > prev.sourceRank || (sourceRank === prev.sourceRank && order > prev.order)))
    );
    if (replace) {
      byNonce.set(nonce, { nonce, ts, hasTs, sourceRank, order });
    }
  };

  for (let i = 0; i < cleanFallback.length; i += 1) {
    const e = cleanFallback[i];
    upsert(e.nonce, e.ts, e.hasTs, 0, i);
  }
  for (let i = 0; i < cleanStored.length; i += 1) {
    const e = cleanStored[i];
    upsert(e.nonce, e.ts, e.hasTs, 1, i);
  }
  for (let i = 0; i < cleanLocal.length; i += 1) {
    const e = cleanLocal[i];
    upsert(e.nonce, e.ts, e.hasTs, 2, i);
  }

  const sorted = Array.from(byNonce.values()).sort((a, b) => {
    if (a.hasTs !== b.hasTs) return a.hasTs ? 1 : -1;
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.sourceRank !== b.sourceRank) return a.sourceRank - b.sourceRank;
    return a.order - b.order;
  });
  const kept = sorted.length > maxLen ? sorted.slice(sorted.length - maxLen) : sorted;
  const keptList = kept.map((e) => e.nonce);
  const keptTsMap = new Map();
  for (const e of kept) {
    if (e.hasTs) keptTsMap.set(e.nonce, e.ts);
  }
  return { unionSet, keptList, keptTsMap, maxTs, incomparableFallbackNonces: new Set() };
}

export async function setStorageWithTimeout(obj, timeoutMs, onLateResolve = null) {
  const writeStartMono = monoNow();
  let t = null;
  let timedOut = false;
  let writeP;
  try {
    writeP = Promise.resolve(chrome.storage.local.set(obj));
  } catch (syncErr) {
    throw syncErr;
  }
  writeP.then(
    () => {
      if (timedOut && typeof onLateResolve === 'function') {
        try {
          onLateResolve();
        } catch {
          // Ignore secondary cleanup error
        }
      }
    },
    () => {}
  );
  try {
    await Promise.race([
      writeP,
      new Promise((_resolve, reject) => {
        t = setTimeout(() => {
          timedOut = true;
          reject(new Error('storage_persist_timeout'));
        }, timeoutMs);
      }),
    ]);
    if (monoNow() - writeStartMono > timeoutMs) {
      timedOut = true;
      if (typeof onLateResolve === 'function') {
        try {
          onLateResolve();
        } catch {
          // Ignore secondary cleanup error
        }
      }
      throw new Error('storage_persist_timeout');
    }
  } finally {
    if (t !== null) clearTimeout(t);
  }
}

export function createReloadStorage(workerInstanceId) {
  let bootReloadNonceLoaded = false;
  let pendingCompletedReloadNonce = null;
  let reloadSeqCounter = 0;
  let cancelledNoncesHydrated = false;
  let lastCancelledTs = 0;
  const cancelledReloadNonces = [];
  const cancelledReloadTimestamps = new Map();
  const localFallbackCancelledKeys = new Set();
  const knownPendingReloadKeys = [];

  function nextCancelledTs() {
    const now = Date.now();
    const ts = Number.isFinite(now) && now > lastCancelledTs ? now : lastCancelledTs + 1;
    lastCancelledTs = ts;
    return ts;
  }

  function safeRemoveStorageKeys(keys) {
    if (!Array.isArray(keys) || keys.length === 0 || typeof chrome?.storage?.local?.remove !== 'function') {
      return Promise.resolve(false);
    }
    try {
      return Promise.resolve(chrome.storage.local.remove(keys)).then(
        () => true,
        () => false
      );
    } catch {
      return Promise.resolve(false);
    }
  }

  function prunePendingReloadKeysIndex(removedKeys) {
    if (!Array.isArray(removedKeys) || removedKeys.length === 0) return;
    const removedSet = new Set(removedKeys);
    const remaining = knownPendingReloadKeys.filter((k) => !removedSet.has(k));
    knownPendingReloadKeys.length = 0;
    knownPendingReloadKeys.push(...remaining);
    if (typeof chrome?.storage?.local?.set === 'function') {
      try {
        Promise.resolve(chrome.storage.local.set({ [PENDING_RELOAD_KEYS_INDEX]: remaining.slice() })).catch(() => {});
      } catch {
        // Ignore index prune error
      }
    }
  }

  function buildCancelledMetaSnapshot() {
    const meta = Object.create(null);
    for (const nonce of cancelledReloadNonces) {
      const ts = cancelledReloadTimestamps.get(nonce);
      if (typeof ts === 'number' && Number.isFinite(ts)) {
        meta[nonce] = ts;
      }
    }
    return meta;
  }

  function applyHydratedCancelledNonces(storedList, storedMeta = null, fallbackEntries = []) {
    const { unionSet, keptList, keptTsMap, maxTs, incomparableFallbackNonces } = mergeCancelledTombstones(
      storedList,
      storedMeta,
      fallbackEntries,
      cancelledReloadNonces,
      cancelledReloadTimestamps,
      MAX_CANCELLED_RELOAD_NONCES,
      lastCancelledTs
    );
    if (maxTs > lastCancelledTs) lastCancelledTs = maxTs;
    cancelledReloadNonces.length = 0;
    cancelledReloadNonces.push(...keptList);
    cancelledReloadTimestamps.clear();
    for (const [n, ts] of keptTsMap.entries()) {
      cancelledReloadTimestamps.set(n, ts);
    }
    cancelledNoncesHydrated = true;
    return { unionSet, incomparableFallbackNonces };
  }

  function applyHydratedPendingKeys(storedList) {
    const filtered = Array.isArray(storedList)
      ? storedList.filter((k) => typeof k === 'string' && k.startsWith(PENDING_RELOAD_KEY_PREFIX))
      : [];
    const merged = mergeOrderedUnique(filtered, knownPendingReloadKeys, MAX_PENDING_RELOAD_KEYS);
    knownPendingReloadKeys.length = 0;
    knownPendingReloadKeys.push(...merged);
  }

  function recordPendingReloadKey(key) {
    if (typeof key !== 'string' || !key.startsWith(PENDING_RELOAD_KEY_PREFIX)) return;
    const merged = mergeOrderedUnique(knownPendingReloadKeys, [key], MAX_PENDING_RELOAD_KEYS);
    knownPendingReloadKeys.length = 0;
    knownPendingReloadKeys.push(...merged);
  }

  function recordCancelledReloadNonce(reloadNonce) {
    if (typeof reloadNonce !== 'string' || !reloadNonce) return null;
    const ts = nextCancelledTs();
    cancelledReloadTimestamps.set(reloadNonce, ts);
    const { keptList, keptTsMap } = mergeCancelledTombstones(
      null,
      null,
      null,
      [...cancelledReloadNonces, reloadNonce],
      cancelledReloadTimestamps,
      MAX_CANCELLED_RELOAD_NONCES,
      lastCancelledTs
    );
    cancelledReloadNonces.length = 0;
    cancelledReloadNonces.push(...keptList);
    cancelledReloadTimestamps.clear();
    for (const [n, v] of keptTsMap.entries()) {
      cancelledReloadTimestamps.set(n, v);
    }
    return ts;
  }

  async function hydrateReloadStorageState(timeoutMs = RELOAD_SCHED_PERSIST_TIMEOUT_MS) {
    if (cancelledNoncesHydrated) return;
    if (typeof chrome?.storage?.local?.get !== 'function') {
      cancelledNoncesHydrated = true;
      return;
    }
    const readStartMono = monoNow();
    try {
      const r = await raceWithTimeout(
        Promise.resolve().then(() => chrome.storage.local.get([
          CANCELLED_RELOAD_NONCES_KEY,
          CANCELLED_RELOAD_META_KEY,
          PENDING_RELOAD_KEYS_INDEX,
        ])),
        timeoutMs
      );
      if (r.status !== 'fulfilled' || monoNow() - readStartMono > timeoutMs) return;
      applyHydratedCancelledNonces(
        r.value?.[CANCELLED_RELOAD_NONCES_KEY],
        r.value?.[CANCELLED_RELOAD_META_KEY]
      );
      applyHydratedPendingKeys(r.value?.[PENDING_RELOAD_KEYS_INDEX]);
    } catch {
      // Keep cancelledNoncesHydrated=false so cancellation falls back to async read-merge-write.
    }
  }

  function persistCancelledReloadNoncesBestEffort(fallbackNonce = null, fallbackTs = null) {
    if (typeof chrome?.storage?.local?.set !== 'function') return;
    const writeSnapshot = () => {
      const snapshotList = cancelledReloadNonces.slice();
      const snapshotSet = new Set(snapshotList);
      // Only remove standalone fallback tombstones that are actually covered by this persisted snapshot.
      const keysToPrune = Array.from(localFallbackCancelledKeys).filter((k) => (
        snapshotSet.has(k.slice(CANCELLED_RELOAD_KEY_PREFIX.length))
      ));
      try {
        Promise.resolve(chrome.storage.local.set({
          [CANCELLED_RELOAD_NONCES_KEY]: snapshotList,
          [CANCELLED_RELOAD_META_KEY]: buildCancelledMetaSnapshot(),
        })).then(
          () => {
            if (keysToPrune.length > 0) {
              safeRemoveStorageKeys(keysToPrune).then((ok) => {
                if (ok) {
                  for (const k of keysToPrune) localFallbackCancelledKeys.delete(k);
                }
              });
            }
          },
          () => {}
        );
      } catch {
        // Never skip subsequent cleanup or reload_failed emission on synchronous storage error
      }
    };
    const writeFallbackPerNonce = () => {
      if (typeof fallbackNonce !== 'string' || !fallbackNonce) return;
      const fbKey = cancelledReloadKey(fallbackNonce);
      const ts = typeof fallbackTs === 'number' && Number.isFinite(fallbackTs) ? fallbackTs : nextCancelledTs();
      try {
        Promise.resolve(chrome.storage.local.set({ [fbKey]: ts })).then(
          () => { localFallbackCancelledKeys.add(fbKey); },
          () => {}
        );
      } catch {
        // Never skip subsequent cleanup or reload_failed emission on synchronous storage error
      }
    };
    if (cancelledNoncesHydrated || typeof chrome?.storage?.local?.get !== 'function') {
      writeSnapshot();
      return;
    }
    try {
      Promise.resolve(chrome.storage.local.get([CANCELLED_RELOAD_NONCES_KEY, CANCELLED_RELOAD_META_KEY])).then(
        (res) => {
          if (!cancelledNoncesHydrated) {
            applyHydratedCancelledNonces(
              res?.[CANCELLED_RELOAD_NONCES_KEY],
              res?.[CANCELLED_RELOAD_META_KEY]
            );
          }
          writeSnapshot();
        },
        () => {
          // Do NOT overwrite prior worker tombstones in agyCancelledReloadNonces when get() fails;
          // persist a per-nonce fallback tombstone instead.
          writeFallbackPerNonce();
        }
      );
    } catch {
      writeFallbackPerNonce();
    }
  }

  function invalidatePendingReloadStorage(reloadNonce) {
    if (typeof reloadNonce !== 'string' || !reloadNonce) return;
    const key = pendingReloadKey(reloadNonce);
    const cancelTs = recordCancelledReloadNonce(reloadNonce);
    persistCancelledReloadNoncesBestEffort(reloadNonce, cancelTs);
    if (typeof chrome?.storage?.local?.set === 'function') {
      try {
        Promise.resolve(chrome.storage.local.set({
          [key]: {
            nonce: reloadNonce,
            prevWorkerInstanceId: workerInstanceId,
            phase: 'aborted',
          },
        })).catch(() => {});
      } catch {
        // Never skip remove() or reload_failed emission on synchronous storage error
      }
    }
    if (typeof chrome?.storage?.local?.remove === 'function') {
      try {
        Promise.resolve(chrome.storage.local.remove([key])).catch(() => {});
      } catch {
        // Never let cleanup throw mask reload_failed emission
      }
    }
  }

  async function readAllReloadStorage(timeoutMs = BOOT_STORAGE_TIMEOUT_MS) {
    const deadlineMono = monoNow() + timeoutMs;
    const remainingMs = () => Math.max(1, deadlineMono - monoNow());
    const fullRes = await raceWithTimeout(
      Promise.resolve().then(() => chrome.storage.local.get(null)),
      remainingMs()
    );
    if (fullRes.status === 'timeout') {
      return { timedOut: true, data: null };
    }
    if (
      fullRes.status === 'fulfilled'
      && fullRes.value
      && typeof fullRes.value === 'object'
      && !Array.isArray(fullRes.value)
      && Object.keys(fullRes.value).length > 0
    ) {
      return { timedOut: false, data: fullRes.value };
    }
    // Minimal storage stubs may reject get(null) or return {}; fall back to indexed lookup including per-nonce fallback tombstones.
    const baseRes = await raceWithTimeout(
      Promise.resolve().then(() => chrome.storage.local.get([
        CANCELLED_RELOAD_NONCES_KEY,
        CANCELLED_RELOAD_META_KEY,
        PENDING_RELOAD_KEYS_INDEX,
        'agyPendingReload',
      ])),
      remainingMs()
    );
    if (baseRes.status === 'timeout') {
      return { timedOut: true, data: null };
    }
    if (baseRes.status === 'rejected') {
      throw baseRes.error;
    }
    const base = baseRes.value;
    const idxKeys = Array.isArray(base?.[PENDING_RELOAD_KEYS_INDEX])
      ? base[PENDING_RELOAD_KEYS_INDEX].filter((k) => typeof k === 'string' && k.startsWith(PENDING_RELOAD_KEY_PREFIX))
      : [];
    const mergedKeys = mergeOrderedUnique(idxKeys, knownPendingReloadKeys, MAX_PENDING_RELOAD_KEYS);
    const fallbackCancelKeys = mergedKeys.map((k) => cancelledReloadKey(k.slice(PENDING_RELOAD_KEY_PREFIX.length)));
    const extraKeys = [...mergedKeys, ...fallbackCancelKeys];
    if (extraKeys.length === 0) {
      return { timedOut: false, data: { ...(base || {}) } };
    }
    const perRes = await raceWithTimeout(
      Promise.resolve().then(() => chrome.storage.local.get(extraKeys)),
      remainingMs()
    );
    if (perRes.status === 'timeout') {
      return { timedOut: true, data: null };
    }
    if (perRes.status === 'rejected') {
      throw perRes.error;
    }
    return { timedOut: false, data: { ...(base || {}), ...(perRes.value || {}) } };
  }

  async function getBootCompletedReloadNonce() {
    if (bootReloadNonceLoaded) return pendingCompletedReloadNonce;
    try {
      if (!chrome?.storage?.local?.get) {
        bootReloadNonceLoaded = true;
        cancelledNoncesHydrated = true;
        return null;
      }
      const readResult = await readAllReloadStorage(BOOT_STORAGE_TIMEOUT_MS);
      if (readResult.timedOut) {
        // Storage read hung at boot: fail closed (null nonce) so connectBridge() never stalls,
        // and leave cancelledNoncesHydrated=false so future cancellations will not clobber stored tombstones.
        bootReloadNonceLoaded = true;
        return null;
      }
      const stored = readResult.data;
      const fallbackCancelledEntries = [];
      for (const [k, v] of Object.entries(stored || {})) {
        if (!k.startsWith(CANCELLED_RELOAD_KEY_PREFIX)) continue;
        const nonce = k.slice(CANCELLED_RELOAD_KEY_PREFIX.length);
        if (nonce) {
          fallbackCancelledEntries.push({
            key: k,
            nonce,
            ts: typeof v === 'number' && Number.isFinite(v) ? v : undefined,
          });
        }
      }
      // Use the UNTRUNCATED union of all stored, fallback, and local cancelled nonces to filter executing records,
      // while preserving untimestamped legacy v1.5.14 list order and keeping incomparable fallback keys standalone on disk.
      const { unionSet: cancelledSet, incomparableFallbackNonces } = applyHydratedCancelledNonces(
        stored?.[CANCELLED_RELOAD_NONCES_KEY],
        stored?.[CANCELLED_RELOAD_META_KEY],
        fallbackCancelledEntries
      );
      applyHydratedPendingKeys(stored?.[PENDING_RELOAD_KEYS_INDEX]);

      const pendingKeysToRemove = [];
      const pendingNoncesPresent = new Set();
      const pendingNoncesQueuedForRemoval = new Set();
      const executingCandidates = [];
      let sawSelfPending = false;
      let sawForeignNonExecuting = false;

      for (const [k, rec] of Object.entries(stored || {})) {
        if (!k.startsWith(PENDING_RELOAD_KEY_PREFIX)) continue;
        const keyNonce = k.slice(PENDING_RELOAD_KEY_PREFIX.length);
        if (keyNonce) pendingNoncesPresent.add(keyNonce);
        if (rec && typeof rec === 'object' && typeof rec.nonce === 'string' && rec.nonce) {
          pendingNoncesPresent.add(rec.nonce);
        }
        if (
          !rec
          || typeof rec !== 'object'
          || typeof rec.nonce !== 'string'
          || !rec.nonce
          || typeof rec.prevWorkerInstanceId !== 'string'
          || !rec.prevWorkerInstanceId
        ) {
          pendingKeysToRemove.push(k);
          continue;
        }
        if (k !== pendingReloadKey(rec.nonce)) {
          pendingKeysToRemove.push(k);
          continue;
        }
        if (rec.prevWorkerInstanceId === workerInstanceId) {
          sawSelfPending = true;
          continue;
        }
        if (cancelledSet.has(rec.nonce) || rec.phase === 'aborted') {
          pendingKeysToRemove.push(k);
          pendingNoncesQueuedForRemoval.add(rec.nonce);
          sawForeignNonExecuting = true;
          continue;
        }
        if (rec.phase !== 'executing') {
          pendingKeysToRemove.push(k);
          pendingNoncesQueuedForRemoval.add(rec.nonce);
          sawForeignNonExecuting = true;
          continue;
        }
        executingCandidates.push({ key: k, rec });
        pendingKeysToRemove.push(k);
        pendingNoncesQueuedForRemoval.add(rec.nonce);
      }

      const cleanupDeadlineMono = monoNow() + BOOT_STORAGE_TIMEOUT_MS;
      const cleanupRemainingMs = () => Math.max(1, cleanupDeadlineMono - monoNow());

      const snapshotList = cancelledReloadNonces.slice();
      const snapshotSet = new Set(snapshotList);
      const fbKeysCovered = [];
      const fbKeysEvictedNoPending = [];
      const fbKeysEvictedWithPending = [];
      for (const e of fallbackCancelledEntries) {
        if (snapshotSet.has(e.nonce)) {
          fbKeysCovered.push(e.key);
        } else if (!incomparableFallbackNonces.has(e.nonce)) {
          if (!pendingNoncesPresent.has(e.nonce)) {
            fbKeysEvictedNoPending.push(e.key);
          } else if (pendingNoncesQueuedForRemoval.has(e.nonce)) {
            fbKeysEvictedWithPending.push(e.key);
          }
        }
      }

      const needConsolidate = (
        fbKeysCovered.length > 0
        || fbKeysEvictedNoPending.length > 0
        || fbKeysEvictedWithPending.length > 0
      );
      let consolidateOkP = Promise.resolve(false);
      let consolidateImmediateOk = false;
      if (needConsolidate && typeof chrome.storage.local.set === 'function') {
        consolidateOkP = Promise.resolve()
          .then(() => chrome.storage.local.set({
            [CANCELLED_RELOAD_NONCES_KEY]: snapshotList,
            [CANCELLED_RELOAD_META_KEY]: buildCancelledMetaSnapshot(),
          }))
          .then(() => true, () => false);
        const consRes = await raceWithTimeout(consolidateOkP, cleanupRemainingMs());
        consolidateImmediateOk = consRes.status === 'fulfilled' && consRes.value === true;
      }

      let pendingRemoveOkP = Promise.resolve(false);
      let pendingRemoveImmediateOk = false;
      if (pendingKeysToRemove.length > 0 && typeof chrome.storage.local.remove === 'function') {
        pendingRemoveOkP = safeRemoveStorageKeys(pendingKeysToRemove).then((ok) => {
          if (ok) {
            prunePendingReloadKeysIndex(pendingKeysToRemove);
          }
          return ok;
        });
        const remRes = await raceWithTimeout(pendingRemoveOkP, cleanupRemainingMs());
        pendingRemoveImmediateOk = remRes.status === 'fulfilled' && remRes.value === true;
      }

      const markRemovedFallback = (keys) => {
        for (const k of keys) localFallbackCancelledKeys.delete(k);
      };
      const safeFbImmediate = [...fbKeysCovered, ...fbKeysEvictedNoPending];
      if (safeFbImmediate.length > 0) {
        if (consolidateImmediateOk) {
          const fbRemP = safeRemoveStorageKeys(safeFbImmediate).then((ok) => {
            if (ok) markRemovedFallback(safeFbImmediate);
            return ok;
          });
          await raceWithTimeout(fbRemP, cleanupRemainingMs());
        } else if (needConsolidate) {
          // Delete covered/no-pending fallback keys ONLY after consolidation set() actually fulfills.
          consolidateOkP.then((consOk) => {
            if (!consOk) return;
            safeRemoveStorageKeys(safeFbImmediate).then((ok) => {
              if (ok) markRemovedFallback(safeFbImmediate);
            });
          });
        }
      }
      if (fbKeysEvictedWithPending.length > 0) {
        if (consolidateImmediateOk && pendingRemoveImmediateOk) {
          const fbEvRemP = safeRemoveStorageKeys(fbKeysEvictedWithPending).then((ok) => {
            if (ok) markRemovedFallback(fbKeysEvictedWithPending);
            return ok;
          });
          await raceWithTimeout(fbEvRemP, cleanupRemainingMs());
        } else if (needConsolidate) {
          // Never delete an evicted fallback tombstone whose pending executing record exists until
          // BOTH consolidation set() AND removal of the pending record succeed.
          Promise.all([consolidateOkP, pendingRemoveOkP]).then(([consOk, remOk]) => {
            if (!consOk || !remOk) return;
            safeRemoveStorageKeys(fbKeysEvictedWithPending).then((ok) => {
              if (ok) markRemovedFallback(fbKeysEvictedWithPending);
            });
          });
        }
      }

      if (executingCandidates.length > 0) {
        executingCandidates.sort((a, b) => {
          if (a.rec.prevWorkerInstanceId === b.rec.prevWorkerInstanceId) {
            const sa = typeof a.rec.seq === 'number' && Number.isFinite(a.rec.seq) ? a.rec.seq : 0;
            const sb = typeof b.rec.seq === 'number' && Number.isFinite(b.rec.seq) ? b.rec.seq : 0;
            return sa - sb;
          }
          const ta = typeof a.rec.createdAtMs === 'number' && Number.isFinite(a.rec.createdAtMs) ? a.rec.createdAtMs : 0;
          const tb = typeof b.rec.createdAtMs === 'number' && Number.isFinite(b.rec.createdAtMs) ? b.rec.createdAtMs : 0;
          if (ta !== tb) return ta - tb;
          const sa = typeof a.rec.seq === 'number' && Number.isFinite(a.rec.seq) ? a.rec.seq : 0;
          const sb = typeof b.rec.seq === 'number' && Number.isFinite(b.rec.seq) ? b.rec.seq : 0;
          return sa - sb;
        });
        pendingCompletedReloadNonce = executingCandidates[executingCandidates.length - 1].rec.nonce;
        bootReloadNonceLoaded = true;
        return pendingCompletedReloadNonce;
      }

      if (sawSelfPending && !sawForeignNonExecuting) {
        // Same worker reconnecting while its own reload is pending: leave records intact and do not return a nonce.
        return null;
      }

      bootReloadNonceLoaded = true;
      return null;
    } catch {
      bootReloadNonceLoaded = true;
      return null;
    }
  }

  return {
    get bootReloadNonceLoaded() { return bootReloadNonceLoaded; },
    set bootReloadNonceLoaded(v) { bootReloadNonceLoaded = Boolean(v); },
    get pendingCompletedReloadNonce() { return pendingCompletedReloadNonce; },
    set pendingCompletedReloadNonce(v) { pendingCompletedReloadNonce = v; },
    get cancelledNoncesHydrated() { return cancelledNoncesHydrated; },
    set cancelledNoncesHydrated(v) { cancelledNoncesHydrated = Boolean(v); },
    get lastCancelledTs() { return lastCancelledTs; },
    set lastCancelledTs(v) { lastCancelledTs = v; },
    cancelledReloadNonces,
    cancelledReloadTimestamps,
    knownPendingReloadKeys,
    nextReloadSeq() { return ++reloadSeqCounter; },
    clearPendingCompletedReloadNonce() { pendingCompletedReloadNonce = null; },
    hydrateReloadStorageState,
    recordPendingReloadKey,
    invalidatePendingReloadStorage,
    getBootCompletedReloadNonce,
  };
}
