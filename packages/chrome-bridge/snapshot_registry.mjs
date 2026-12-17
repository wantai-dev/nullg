export const MAX_TRACKED_SNAPSHOTS = 256;
export const MAX_STORED_BASELINES = 32;
export const MAX_BASELINE_ENTRY_BYTES = 512 * 1024; // 512 KiB per snapshot baseline
export const MAX_TOTAL_BASELINE_BYTES = 8 * 1024 * 1024; // 8 MiB global baseline budget
export const CDP_NAVIGATION_METHODS = new Set(['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry']);

export function parseOptionalFrameId(val) {
  if (val === undefined) return null;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new Error(`INVALID_FRAME_ID: frameId must be a non-negative integer number, got ${JSON.stringify(val)}.`);
  }
  return val;
}

export function normalizeFrameDocs(rawFrameDocs) {
  if (!rawFrameDocs || typeof rawFrameDocs !== 'object') return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawFrameDocs)) {
    const fid = Number(k);
    if (!Number.isInteger(fid) || fid < 0 || !v || typeof v !== 'object') continue;
    if (v.staleOutOfOrder) continue;
    out[fid] = {
      documentId: typeof v.documentId === 'string' && v.documentId ? v.documentId : null,
    };
    count += 1;
  }
  return count > 0 ? out : {};
}

export function hasStaleFrameDoc(rawFrameDocs) {
  if (!rawFrameDocs || typeof rawFrameDocs !== 'object') return false;
  for (const v of Object.values(rawFrameDocs)) {
    if (v && typeof v === 'object' && v.staleOutOfOrder === true) return true;
  }
  return false;
}

export function createSnapshotRegistry({
  maxTracked = MAX_TRACKED_SNAPSHOTS,
  maxBaselines = MAX_STORED_BASELINES,
  maxBaselineEntryBytes = MAX_BASELINE_ENTRY_BYTES,
  maxTotalBaselineBytes = MAX_TOTAL_BASELINE_BYTES,
} = {}) {
  /** @type {Map<string, { browserId: string, tabId: number, documentId: string | null, framesById: Record<number, { documentId: string | null }> | null, seq: number, invalidated: string | null, baselineInvalidated?: string | null, baselineSkipReason?: string | null, baselineBytes?: number, baseline?: any }>} */
  const snapshotRegistry = new Map();
  /** @type {string[]} */
  const baselineOrder = [];
  let totalBaselineBytes = 0;
  /** @type {Map<string, string>} */
  const latestSnapshotByTab = new Map();
  /** @type {Map<string, number>} */
  const nextSnapshotSeqByTab = new Map();
  /** @type {Map<string, number>} */
  const committedSnapshotSeqByTab = new Map();

  function dropBaselineFromRecord(snapshotId, rec, skipReason = null) {
    if (!rec) return;
    if (rec.baseline !== undefined) {
      totalBaselineBytes = Math.max(0, totalBaselineBytes - (rec.baselineBytes || 0));
      rec.baseline = undefined;
      rec.baselineBytes = 0;
      const idx = baselineOrder.indexOf(snapshotId);
      if (idx >= 0) baselineOrder.splice(idx, 1);
    }
    if (skipReason && !rec.baselineSkipReason) {
      rec.baselineSkipReason = skipReason;
    }
  }

  function evictOverflowBaselines() {
    while (baselineOrder.length > maxBaselines || totalBaselineBytes > maxTotalBaselineBytes) {
      const oldestSid = baselineOrder.shift();
      if (!oldestSid) {
        totalBaselineBytes = 0;
        break;
      }
      const rec = snapshotRegistry.get(oldestSid);
      if (rec && rec.baseline !== undefined) {
        totalBaselineBytes = Math.max(0, totalBaselineBytes - (rec.baselineBytes || 0));
        rec.baseline = undefined;
        rec.baselineBytes = 0;
        if (!rec.baselineSkipReason) rec.baselineSkipReason = 'baseline_evicted';
      }
    }
  }

  function allocateSnapshotSeq(browserId, tabId) {
    const tabKey = `${browserId}:${Number(tabId)}`;
    const seq = (nextSnapshotSeqByTab.get(tabKey) || 0) + 1;
    nextSnapshotSeqByTab.set(tabKey, seq);
    return seq;
  }

  function invalidateTabSnapshot(browserId, tabId, reason) {
    const numTabId = Number(tabId);
    const tabKey = `${browserId}:${numTabId}`;
    const prevSid = latestSnapshotByTab.get(tabKey);
    if (prevSid) {
      const prev = snapshotRegistry.get(prevSid);
      if (prev && !prev.invalidated) {
        prev.invalidated = reason;
      }
      latestSnapshotByTab.delete(tabKey);
    }
    // Drop & mark all earlier (including superseded) baselines for this tab so pre-navigation diffing fails closed.
    for (const [sid, rec] of snapshotRegistry.entries()) {
      if (rec.browserId === browserId && rec.tabId === numTabId) {
        dropBaselineFromRecord(sid, rec);
        if (!rec.baselineInvalidated) rec.baselineInvalidated = reason;
      }
    }
    // Advance committed seq so any in-flight snapshot issued before navigation cannot become active later.
    const bumped = (nextSnapshotSeqByTab.get(tabKey) || 0) + 1;
    nextSnapshotSeqByTab.set(tabKey, bumped);
    committedSnapshotSeqByTab.set(tabKey, bumped);
  }

  function invalidateBrowserSnapshots(browserId, reason) {
    const prefix = `${browserId}:`;
    for (const [tabKey, sid] of Array.from(latestSnapshotByTab.entries())) {
      if (tabKey.startsWith(prefix)) {
        const rec = snapshotRegistry.get(sid);
        if (rec && !rec.invalidated) rec.invalidated = reason;
        latestSnapshotByTab.delete(tabKey);
      }
    }
    for (const [sid, rec] of snapshotRegistry.entries()) {
      if (rec.browserId === browserId) {
        if (!rec.invalidated) rec.invalidated = reason;
        dropBaselineFromRecord(sid, rec);
        if (!rec.baselineInvalidated) rec.baselineInvalidated = reason;
      }
    }
    // Keep snapshotSeq strictly monotonic across reconnects so open tabs never reject post-reconnect snapshots.
    for (const tabKey of Array.from(nextSnapshotSeqByTab.keys())) {
      if (tabKey.startsWith(prefix)) {
        const bumped = (nextSnapshotSeqByTab.get(tabKey) || 0) + 1;
        nextSnapshotSeqByTab.set(tabKey, bumped);
        committedSnapshotSeqByTab.set(tabKey, bumped);
      }
    }
  }

  function evictOverflowSnapshots() {
    while (snapshotRegistry.size > maxTracked) {
      const oldestKey = snapshotRegistry.keys().next().value;
      if (oldestKey === undefined) break;
      const oldRec = snapshotRegistry.get(oldestKey);
      dropBaselineFromRecord(oldestKey, oldRec);
      snapshotRegistry.delete(oldestKey);
      if (oldRec) {
        const oldTabKey = `${oldRec.browserId}:${oldRec.tabId}`;
        if (latestSnapshotByTab.get(oldTabKey) === oldestKey) {
          latestSnapshotByTab.delete(oldTabKey);
        }
      }
    }
  }

  function recordOutOfOrderSnapshot(browserId, tabId, snapshotId, documentId, seq, rawFrameDocs = null) {
    const existing = snapshotRegistry.get(snapshotId);
    if (existing) dropBaselineFromRecord(snapshotId, existing);
    snapshotRegistry.set(snapshotId, {
      browserId,
      tabId: Number(tabId),
      documentId: typeof documentId === 'string' && documentId ? documentId : null,
      framesById: normalizeFrameDocs(rawFrameDocs),
      seq,
      invalidated: 'out_of_order',
      baselineInvalidated: 'out_of_order',
    });
    evictOverflowSnapshots();
  }

  function recordTabSnapshot(browserId, tabId, snapshotId, documentId, seq, rawFrameDocs = null, baselineEntry = undefined) {
    if (!snapshotId || typeof snapshotId !== 'string') return { accepted: false, reason: 'missing_id' };
    const tabKey = `${browserId}:${Number(tabId)}`;
    const committed = committedSnapshotSeqByTab.get(tabKey) || 0;
    const framesById = normalizeFrameDocs(rawFrameDocs);
    if (seq < committed) {
      // Out-of-order late response: record as invalidated so callers fail explicitly with STALE_REF.
      recordOutOfOrderSnapshot(browserId, tabId, snapshotId, documentId, seq, rawFrameDocs);
      return { accepted: false, reason: 'out_of_order' };
    }

    const prevSid = latestSnapshotByTab.get(tabKey);
    if (prevSid && prevSid !== snapshotId) {
      const prev = snapshotRegistry.get(prevSid);
      if (prev && !prev.invalidated) prev.invalidated = 'superseded';
    }
    const overwritten = snapshotRegistry.get(snapshotId);
    if (overwritten) dropBaselineFromRecord(snapshotId, overwritten);

    let storedBaseline = undefined;
    let storedBytes = 0;
    let baselineSkipReason = null;
    if (baselineEntry !== undefined && baselineEntry !== null) {
      if (baselineEntry.baseline === undefined && typeof baselineEntry.skipReason === 'string' && baselineEntry.skipReason) {
        baselineSkipReason = baselineEntry.skipReason;
      } else {
        const candidate = baselineEntry.baseline !== undefined ? baselineEntry.baseline : baselineEntry;
        const measured = Number.isInteger(baselineEntry.byteLength) && baselineEntry.byteLength >= 0
          ? baselineEntry.byteLength
          : Buffer.byteLength(JSON.stringify(candidate), 'utf8');
        if (measured > maxBaselineEntryBytes || measured > maxTotalBaselineBytes || maxBaselines <= 0) {
          baselineSkipReason = 'baseline_too_large';
        } else {
          storedBaseline = candidate;
          storedBytes = measured;
        }
      }
    }

    snapshotRegistry.set(snapshotId, {
      browserId,
      tabId: Number(tabId),
      documentId: typeof documentId === 'string' && documentId ? documentId : null,
      framesById,
      seq,
      invalidated: null,
      baselineInvalidated: null,
      baselineSkipReason,
      baselineBytes: storedBytes,
      ...(storedBaseline !== undefined ? { baseline: storedBaseline } : {}),
    });
    if (storedBaseline !== undefined) {
      baselineOrder.push(snapshotId);
      totalBaselineBytes += storedBytes;
      evictOverflowBaselines();
    }
    latestSnapshotByTab.set(tabKey, snapshotId);
    committedSnapshotSeqByTab.set(tabKey, seq);
    evictOverflowSnapshots();
    return { accepted: true, reason: null, previousSnapshotId: prevSid || null, framesById };
  }

  function getLatestSnapshotId(browserId, tabId) {
    return latestSnapshotByTab.get(`${browserId}:${Number(tabId)}`) || null;
  }

  function getSnapshotRecord(snapshotId) {
    return typeof snapshotId === 'string' ? (snapshotRegistry.get(snapshotId) || null) : null;
  }

  function getBaselineStats() {
    return { count: baselineOrder.length, totalBytes: totalBaselineBytes };
  }

  function validateBoundRefOrThrow(rawRef, entryBrowserId, targetTabId, expectedFrameId = null) {
    const trimmed = String(rawRef).trim();
    const boundMatch = trimmed.match(/^@([^:]+):(?:f(\d+):)?e\d+$/);
    if (!boundMatch) {
      throw new Error(
        `INVALID_REF: bare or malformed ref "${trimmed}" is rejected. Use snapshot-bound "@<snapshotId>:e<N>" or "@<snapshotId>:f<frameId>:e<N>" from chrome_snapshot.`
      );
    }
    const refSnap = boundMatch[1];
    const refFrameId = boundMatch[2] !== undefined ? Number(boundMatch[2]) : 0;
    const meta = snapshotRegistry.get(refSnap);
    if (!meta) {
      // Fail-closed: never forward unknown/evicted snapshot refs.
      throw new Error(
        `STALE_REF: unknown or evicted snapshot "${refSnap}" for ref "${trimmed}". Call chrome_snapshot again.`
      );
    }
    if (meta.browserId !== entryBrowserId || meta.tabId !== targetTabId) {
      throw new Error(
        `TARGET_MISMATCH: ref "${trimmed}" belongs to browser=${meta.browserId} tabId=${meta.tabId}, not browser=${entryBrowserId} tabId=${targetTabId}.`
      );
    }
    if (meta.invalidated) {
      throw new Error(
        `STALE_REF: ref "${trimmed}" was invalidated (${meta.invalidated}). Call chrome_snapshot again.`
      );
    }
    if (expectedFrameId !== null && refFrameId !== expectedFrameId) {
      throw new Error(
        `TARGET_MISMATCH: ref "${trimmed}" belongs to frameId=${refFrameId}, not frameId=${expectedFrameId}.`
      );
    }
    let resolvedDocId = meta.documentId;
    if (meta.framesById) {
      const fMeta = meta.framesById[refFrameId];
      if (!fMeta) {
        throw new Error(
          `STALE_REF: frameId=${refFrameId} for ref "${trimmed}" was not captured or was out-of-order in snapshot "${refSnap}". Call chrome_snapshot again.`
        );
      }
      resolvedDocId = fMeta.documentId;
    } else if (refFrameId !== 0) {
      throw new Error(
        `STALE_REF: snapshot "${refSnap}" has no subframe metadata for frameId=${refFrameId}. Call chrome_snapshot with allFrames:true.`
      );
    }
    return { ...meta, frameId: refFrameId, documentId: resolvedDocId };
  }

  return {
    allocateSnapshotSeq,
    invalidateTabSnapshot,
    invalidateBrowserSnapshots,
    evictOverflowSnapshots,
    recordOutOfOrderSnapshot,
    recordTabSnapshot,
    getLatestSnapshotId,
    getSnapshotRecord,
    getBaselineStats,
    validateBoundRefOrThrow,
  };
}
