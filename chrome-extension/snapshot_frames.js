export function aggregateSnapshotFrames(injections, rawOpts) {
  const opts = rawOpts || {};
  const tabId = Number(opts.tabId);
  const sharedSnapId = typeof opts.sharedSnapId === 'string' ? opts.sharedSnapId : '';
  const allFrames = opts.allFrames === true;
  const hasExplicitFrame = opts.hasExplicitFrame === true;
  const explicitFrameId = hasExplicitFrame ? Number(opts.explicitFrameId) : null;
  const includeText = opts.includeText !== false;
  const maxTotalElements = Number(opts.maxTotalElements) || 500;
  const rawMaxChars = Number(opts.maxChars);
  const maxChars = Number.isInteger(rawMaxChars) && rawMaxChars > 0
    ? Math.min(rawMaxChars, 100000)
    : 12000;

  const validFrames = [];
  const frameDocs = {};
  const mergedElements = [];
  const textBlocks = [];
  let skippedFrames = 0;
  let staleFrameCount = 0;
  let primary = null;
  let usedChars = 0;

  for (const inj of (injections || [])) {
    const fid = Number.isInteger(inj?.frameId) ? inj.frameId : 0;
    const r = inj?.result;
    if (!r || r.error) {
      skippedFrames += 1;
      continue;
    }
    if (r.staleOutOfOrder) {
      staleFrameCount += 1;
      continue;
    }
    if (fid === 0 || !primary) primary = { fid, r };
    frameDocs[String(fid)] = { documentId: r.documentId };
    const frameEls = Array.isArray(r.elements) ? r.elements : [];
    let emittedForFrame = 0;
    for (const el of frameEls) {
      if (mergedElements.length >= maxTotalElements) break;
      const rewrittenRef = fid === 0
        ? el.ref
        : String(el.ref).replace(/^@([^:]+):(e\d+)$/, `@$1:f${fid}:$2`);
      mergedElements.push({
        ...el,
        ref: rewrittenRef,
        frameId: fid,
      });
      emittedForFrame += 1;
    }
    validFrames.push({
      frameId: fid,
      documentId: r.documentId,
      url: r.url || '',
      title: r.title || '',
      elementCount: emittedForFrame,
      isTopFrame: fid === 0,
      ...(Array.isArray(r.hiddenTextSuspects) && r.hiddenTextSuspects.length > 0
        ? { hiddenTextSuspects: r.hiddenTextSuspects }
        : {}),
    });
    if (includeText && r.text && usedChars < maxChars) {
      const remain = maxChars - usedChars;
      const header = fid === 0 ? '' : `\n\n[iframe frameId=${fid} url=${r.url || ''}]\n`;
      const chunk = `${header}${r.text}`.slice(0, remain);
      textBlocks.push(chunk);
      usedChars += chunk.length;
    }
  }

  if (!primary) {
    if (staleFrameCount > 0) {
      return { tabId, snapshotId: sharedSnapId, staleOutOfOrder: true, staleFrameCount, elementCount: 0, elements: [] };
    }
    const firstErr = (injections || []).find((i) => i?.result?.error)?.result?.error;
    throw new Error(firstErr || `STALE_REF: target frame${hasExplicitFrame ? `Id=${explicitFrameId}` : 's'} unavailable in tab ${tabId}.`);
  }

  return {
    tabId,
    snapshotId: sharedSnapId || primary.r.snapshotId,
    documentId: primary.r.documentId,
    title: primary.r.title || '',
    url: primary.r.url || '',
    viewport: primary.r.viewport || null,
    allFrames,
    ...(hasExplicitFrame ? { frameId: explicitFrameId } : {}),
    frameCount: validFrames.length,
    ...(skippedFrames > 0 ? { skippedFrames } : {}),
    ...(staleFrameCount > 0 ? { staleOutOfOrder: true, staleFrameCount } : {}),
    frames: validFrames,
    frameDocs,
    elementCount: mergedElements.length,
    elements: mergedElements,
    ...(includeText ? { text: textBlocks.join('') } : {}),
  };
}

export async function cancelBatchInTab(rawParams, executeScriptFn) {
  const params = rawParams || {};
  const tabId = Number(params.tabId);
  const batchId = typeof params.batchId === 'string' ? params.batchId.trim() : '';
  if (!batchId || !Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, error: 'invalid_cancel_batch_params' };
  }
  const hasFrame = Number.isInteger(params.frameId) && params.frameId >= 0;
  // Match case 'batch' targeting exactly: default executes in top frame { tabId }, explicit frameId in { tabId, frameIds: [frameId] }.
  const target = hasFrame ? { tabId, frameIds: [params.frameId] } : { tabId };
  const runScript = typeof executeScriptFn === 'function'
    ? executeScriptFn
    : (details) => chrome.scripting.executeScript(details);
  const explicitExp = Number(params.expiresAtEpochMs);
  const passExpiresAt = Number.isFinite(explicitExp) && explicitExp > 0 ? explicitExp : null;
  try {
    const injections = await runScript({
      target,
      func: (id, expiresAt) => {
        const now = Date.now();
        if (!window.__agyCancelledBatches) window.__agyCancelledBatches = new Set();
        if (!window.__agyCancelledBatchExpiry) window.__agyCancelledBatchExpiry = new Map();
        const active = window.__agyActiveBatches;
        // Never evict an active in-flight batch or an unexpired (<130s, beyond 120s maxDurationMs) acknowledged cancel mark.
        for (const [oldId, exp] of window.__agyCancelledBatchExpiry.entries()) {
          if (exp <= now && !(active && active.has(oldId))) {
            window.__agyCancelledBatchExpiry.delete(oldId);
            window.__agyCancelledBatches.delete(oldId);
          }
        }
        window.__agyCancelledBatches.add(id);
        // Share Hub's exact expiresAtEpochMs when supplied so TTL expiry matches Hub to the millisecond.
        const isActive = Boolean(active && active.has(id));
        const hasExp = typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0;
        const nextExp = hasExp
          ? ((isActive && expiresAt <= now) ? (now + 130000) : expiresAt)
          : (now + 130000);
        const prevExp = window.__agyCancelledBatchExpiry.get(id) || 0;
        window.__agyCancelledBatchExpiry.set(id, Math.max(prevExp, nextExp));
        return { cancelled: true };
      },
      args: [batchId, passExpiresAt],
    });
    const first = Array.isArray(injections) ? injections[0] : null;
    if (!first || first.error || first.result?.cancelled !== true) {
      const reason = first?.error?.message || first?.error || 'cancel_injection_no_result';
      return { ok: false, tabId, batchId, error: String(reason) };
    }
    return { ok: true, acked: true, tabId, batchId, frameId: hasFrame ? params.frameId : 0 };
  } catch (err) {
    return { ok: false, tabId, batchId, error: String(err?.message || err || 'executeScript_failed') };
  }
}
