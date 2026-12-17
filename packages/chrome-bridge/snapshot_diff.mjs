import { annotateUntrustedPayload, scanUntrustedPayload } from './content_security.mjs';

export const DEFAULT_SNAPSHOT_MAX_CHARS = 12000;
export const MAX_SNAPSHOT_MAX_CHARS = 100000;

const MAX_SINCE_LEN = 128;
const MAX_NODE_ID_LEN = 64;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export function parseOptionalSince(val) {
  if (val === undefined) return null;
  if (typeof val !== 'string') {
    throw new Error(`INVALID_PARAMS: since must be a non-empty string ("latest" or a prior snapshotId), got ${JSON.stringify(val)}.`);
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed !== val || val.length > MAX_SINCE_LEN || CONTROL_CHAR_RE.test(val)) {
    throw new Error(`INVALID_PARAMS: since must be a non-empty snapshotId or "latest" without leading/trailing whitespace or control chars, got ${JSON.stringify(val)}.`);
  }
  return val;
}

export function buildSnapshotScope(params, explicitFrameId = null) {
  if (params?.selector !== undefined && typeof params.selector !== 'string') {
    throw new Error(`INVALID_PARAMS: selector must be a string, got ${JSON.stringify(params.selector)}.`);
  }
  if (params?.includeText !== undefined && typeof params.includeText !== 'boolean') {
    throw new Error(`INVALID_PARAMS: includeText must be a boolean, got ${JSON.stringify(params.includeText)}.`);
  }
  let maxChars = DEFAULT_SNAPSHOT_MAX_CHARS;
  if (params?.maxChars !== undefined) {
    if (
      typeof params.maxChars !== 'number'
      || !Number.isInteger(params.maxChars)
      || params.maxChars < 1
      || params.maxChars > MAX_SNAPSHOT_MAX_CHARS
    ) {
      throw new Error(
        `INVALID_PARAMS: maxChars must be an integer between 1 and ${MAX_SNAPSHOT_MAX_CHARS}, got ${JSON.stringify(params.maxChars)}.`
      );
    }
    maxChars = params.maxChars;
  }
  return {
    selector: params?.selector ?? '',
    includeText: params?.includeText !== false,
    maxChars,
    allFrames: params?.allFrames === true,
    frameId: explicitFrameId,
  };
}

function scopesEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.selector === b.selector
    && a.includeText === b.includeText
    && a.maxChars === b.maxChars
    && a.allFrames === b.allFrames
    && a.frameId === b.frameId
  );
}

function frameDocsEqual(baseFramesById, currFramesById) {
  const a = baseFramesById && typeof baseFramesById === 'object' ? baseFramesById : null;
  const b = currFramesById && typeof currFramesById === 'object' ? currFramesById : null;
  if (!a && !b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i]) return false;
    const docA = a[aKeys[i]]?.documentId;
    const docB = b[bKeys[i]]?.documentId;
    if (typeof docA !== 'string' || !docA || docA !== docB) return false;
  }
  return true;
}

function cloneRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  return {
    x: Number(rect.x) || 0,
    y: Number(rect.y) || 0,
    w: Number(rect.w) || 0,
    h: Number(rect.h) || 0,
  };
}

function rectsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function viewportsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.width === b.width
    && a.height === b.height
    && a.scrollX === b.scrollX
    && a.scrollY === b.scrollY
    && a.scrollHeight === b.scrollHeight
  );
}

function validNodeIdOf(el) {
  const nid = el?._nodeId;
  if (typeof nid !== 'string' || !nid || nid.length > MAX_NODE_ID_LEN || nid.trim() !== nid || CONTROL_CHAR_RE.test(nid)) {
    return null;
  }
  return nid;
}

function nodeKeyOf(el) {
  const nid = validNodeIdOf(el);
  if (!nid) return null;
  const fid = Number.isInteger(el?.frameId) ? el.frameId : 0;
  return `${fid}:${nid}`;
}

function buildUniqueNodeMap(elements) {
  const map = new Map();
  for (const el of elements) {
    const key = nodeKeyOf(el);
    if (!key || map.has(key)) return null;
    map.set(key, el);
  }
  return map;
}

function elementIdentityKey(el) {
  const fid = Number.isInteger(el?.frameId) ? el.frameId : 0;
  return JSON.stringify([
    fid,
    typeof el?.tag === 'string' ? el.tag : '',
    typeof el?.type === 'string' ? el.type : '',
    typeof el?.role === 'string' ? el.role : '',
    typeof el?.label === 'string' ? el.label : '',
    typeof el?.href === 'string' ? el.href : '',
  ]);
}

function buildUniqueSignatureMap(elements) {
  const map = new Map();
  for (const el of elements) {
    const key = elementIdentityKey(el);
    if (map.has(key)) return null;
    map.set(key, el);
  }
  return map;
}

export function stripInternalElementFields(el) {
  if (!el || typeof el !== 'object') return el;
  if (!('_nodeId' in el)) return el;
  const { _nodeId: _omit, ...pub } = el;
  return pub;
}

export function stripInternalSnapshotFields(res) {
  if (!res || typeof res !== 'object') return res;
  if (!Array.isArray(res.elements)) return res;
  let hasInternal = false;
  for (const el of res.elements) {
    if (el && typeof el === 'object' && '_nodeId' in el) {
      hasInternal = true;
      break;
    }
  }
  if (!hasInternal) return res;
  return {
    ...res,
    elements: res.elements.map(stripInternalElementFields),
  };
}

function normalizeStoredElement(el) {
  const hasFrameId = Number.isInteger(el?.frameId);
  const nodeId = validNodeIdOf(el);
  return {
    ref: typeof el?.ref === 'string' ? el.ref : '',
    ...(nodeId ? { _nodeId: nodeId } : {}),
    ...(hasFrameId ? { frameId: el.frameId } : {}),
    tag: typeof el?.tag === 'string' ? el.tag : '',
    ...(typeof el?.type === 'string' && el.type ? { type: el.type } : {}),
    ...(typeof el?.role === 'string' && el.role ? { role: el.role } : {}),
    label: typeof el?.label === 'string' ? el.label : '',
    ...(typeof el?.value === 'string' && el.value ? { value: el.value } : {}),
    ...(typeof el?.href === 'string' && el.href ? { href: el.href } : {}),
    ...(el?.disabled === true ? { disabled: true } : {}),
    rect: cloneRect(el?.rect),
  };
}

export function buildBaselineSummary(rawRes, scope) {
  const elements = Array.isArray(rawRes?.elements)
    ? rawRes.elements.map(normalizeStoredElement)
    : [];
  const vp = rawRes?.viewport && typeof rawRes.viewport === 'object'
    ? {
      width: rawRes.viewport.width,
      height: rawRes.viewport.height,
      scrollX: rawRes.viewport.scrollX,
      scrollY: rawRes.viewport.scrollY,
      scrollHeight: rawRes.viewport.scrollHeight,
    }
    : null;
  const baseline = {
    snapshotId: typeof rawRes?.snapshotId === 'string' ? rawRes.snapshotId : '',
    scope,
    title: typeof rawRes?.title === 'string' ? rawRes.title : '',
    url: typeof rawRes?.url === 'string' ? rawRes.url : '',
    viewport: vp,
    elements,
    text: scope.includeText && typeof rawRes?.text === 'string' ? rawRes.text : null,
  };
  return {
    baseline,
    byteLength: Buffer.byteLength(JSON.stringify(baseline), 'utf8'),
  };
}

function extractLocalRef(ref, snapshotId) {
  if (typeof ref !== 'string' || typeof snapshotId !== 'string' || !snapshotId) return null;
  const prefix = `@${snapshotId}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
}

function diffTextLines(prevText, currText) {
  if (prevText === currText) {
    return { textChanged: false, textPatch: null, includeFullText: false };
  }
  const prevLines = prevText.split('\n');
  const currLines = currText.split('\n');
  let prefix = 0;
  const minLen = Math.min(prevLines.length, currLines.length);
  while (prefix < minLen && prevLines[prefix] === currLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < (prevLines.length - prefix)
    && suffix < (currLines.length - prefix)
    && prevLines[prevLines.length - 1 - suffix] === currLines[currLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removedLineCount = prevLines.length - prefix - suffix;
  const addedLines = currLines.slice(prefix, currLines.length - suffix);
  const addedText = addedLines.join('\n');
  const patch = {
    mode: 'line_splice',
    unchangedPrefixLines: prefix,
    unchangedSuffixLines: suffix,
    removedLineCount,
    addedLineCount: addedLines.length,
    addedText,
  };
  const patchCompact = Buffer.byteLength(JSON.stringify(patch), 'utf8');
  const patchPretty = Buffer.byteLength(JSON.stringify(patch, null, 2), 'utf8');
  const fullCompact = Buffer.byteLength(JSON.stringify(currText), 'utf8');
  if (patchCompact + 16 < fullCompact && patchPretty + 16 < fullCompact) {
    return { textChanged: true, textPatch: patch, includeFullText: false };
  }
  return { textChanged: true, textPatch: { mode: 'full' }, includeFullText: true };
}

function makeFullFallback(fullPayload, requestedSince, reason, baseSnapshotId = null, extra = {}) {
  return {
    ...fullPayload,
    diff: {
      mode: 'full_fallback',
      reason,
      requestedSince,
      ...(baseSnapshotId ? { baseSnapshotId } : {}),
      ...extra,
    },
  };
}

/**
 * Compute a fail-closed incremental diff for chrome_snapshot when `since` is requested.
 *
 * Identity matching:
 * - Prefers per-document ISOLATED-world DOM Element identities (`(frameId, _nodeId)` from WeakMap)
 *   when every element in both baseline and current snapshot carries a unique valid `_nodeId`.
 *   Head insertion, removal, reorder, and label edits on duplicate-text siblings map 100% accurately.
 * - Falls back to structural signature `(frameId, tag, type, role, label, href)` ONLY when every
 *   signature is strictly unique in both snapshots; any duplicate sibling without `_nodeId` fails
 *   closed to `full_fallback` (`reason: "ambiguous_element_identity"`).
 *
 * Size gate:
 * - Enforces strict reduction (`<`) in BOTH compact JSON and pretty-printed (`null, 2`, matching MCP)
 *   UTF-8 byte counts on the exact final serialized candidate payload.
 *
 * Security:
 * - Always scans the FULL sanitized snapshot (`fullPayload`) and attaches metadata-only
 *   `_hubContentSecurityScan` (consumed & stripped by mcp_server.mjs) so omitted text/elements
 *   cannot hide warnings and removed labels never inflate current-snapshot `invisibleCharCount`.
 */
export function applySnapshotDiff({
  fullPayload,
  rawRes,
  requestedSince,
  browserId,
  tabId,
  currScope,
  currFramesById,
  previousSnapshotId,
  getSnapshotRecord,
}) {
  if (!requestedSince) {
    return fullPayload;
  }
  if (!rawRes || typeof rawRes !== 'object' || rawRes.error) {
    return makeFullFallback(fullPayload, requestedSince, 'snapshot_error');
  }
  if (fullPayload.staleOutOfOrder) {
    return makeFullFallback(fullPayload, requestedSince, 'stale_out_of_order');
  }
  if (fullPayload.partialFrames === true || rawRes.partialFrames === true) {
    return makeFullFallback(fullPayload, requestedSince, 'partial_frames_fallback');
  }

  const targetBaseId = requestedSince === 'latest' ? previousSnapshotId : requestedSince;
  if (!targetBaseId) {
    return makeFullFallback(fullPayload, requestedSince, 'no_prior_snapshot');
  }
  if (targetBaseId === rawRes.snapshotId) {
    return makeFullFallback(fullPayload, requestedSince, 'same_snapshot_id', targetBaseId);
  }

  const baseRec = getSnapshotRecord(targetBaseId);
  // Treat missing and cross-browser baselines identically to avoid exposing cross-profile snapshot existence.
  if (!baseRec || baseRec.browserId !== browserId) {
    return makeFullFallback(fullPayload, requestedSince, 'baseline_not_found');
  }
  if (baseRec.tabId !== tabId) {
    return makeFullFallback(fullPayload, requestedSince, 'baseline_tab_mismatch', targetBaseId);
  }
  if (baseRec.baselineInvalidated) {
    return makeFullFallback(fullPayload, requestedSince, `baseline_invalidated:${baseRec.baselineInvalidated}`, targetBaseId);
  }
  if (baseRec.invalidated && baseRec.invalidated !== 'superseded') {
    return makeFullFallback(fullPayload, requestedSince, `baseline_invalidated:${baseRec.invalidated}`, targetBaseId);
  }
  if (!baseRec.baseline) {
    return makeFullFallback(fullPayload, requestedSince, baseRec.baselineSkipReason || 'baseline_evicted', targetBaseId);
  }
  if (!scopesEqual(baseRec.baseline.scope, currScope)) {
    return makeFullFallback(fullPayload, requestedSince, 'scope_mismatch', targetBaseId);
  }
  const currDocId = typeof rawRes.documentId === 'string' && rawRes.documentId ? rawRes.documentId : null;
  if (!baseRec.documentId || !currDocId || baseRec.documentId !== currDocId) {
    return makeFullFallback(fullPayload, requestedSince, 'document_changed', targetBaseId);
  }
  if (!frameDocsEqual(baseRec.framesById, currFramesById)) {
    return makeFullFallback(fullPayload, requestedSince, 'frame_documents_changed', targetBaseId);
  }

  const prev = baseRec.baseline;
  const currElements = Array.isArray(rawRes.elements) ? rawRes.elements : [];

  const prevNodeMap = buildUniqueNodeMap(prev.elements);
  const currNodeMap = prevNodeMap ? buildUniqueNodeMap(currElements) : null;
  const useNodeId = Boolean(prevNodeMap && currNodeMap);

  let prevLookup = null;
  if (useNodeId) {
    prevLookup = new Map(prevNodeMap);
  } else {
    const prevSigMap = buildUniqueSignatureMap(prev.elements);
    const currSigMap = prevSigMap ? buildUniqueSignatureMap(currElements) : null;
    if (!prevSigMap || !currSigMap) {
      return makeFullFallback(fullPayload, requestedSince, 'ambiguous_element_identity', targetBaseId);
    }
    prevLookup = new Map(prevSigMap);
  }

  const added = [];
  const changed = [];
  const unchangedRefShifts = [];
  let unchangedCount = 0;

  for (const currEl of currElements) {
    const key = useNodeId ? nodeKeyOf(currEl) : elementIdentityKey(currEl);
    const prevEl = prevLookup.get(key) || null;
    if (!prevEl) {
      added.push(stripInternalElementFields(currEl));
      continue;
    }
    prevLookup.delete(key);

    const prevTag = typeof prevEl.tag === 'string' ? prevEl.tag : '';
    const currTag = typeof currEl.tag === 'string' ? currEl.tag : '';
    const prevType = typeof prevEl.type === 'string' ? prevEl.type : '';
    const currType = typeof currEl.type === 'string' ? currEl.type : '';
    const prevRole = typeof prevEl.role === 'string' ? prevEl.role : '';
    const currRole = typeof currEl.role === 'string' ? currEl.role : '';
    const prevLabel = typeof prevEl.label === 'string' ? prevEl.label : '';
    const currLabel = typeof currEl.label === 'string' ? currEl.label : '';
    const prevHref = typeof prevEl.href === 'string' ? prevEl.href : '';
    const currHref = typeof currEl.href === 'string' ? currEl.href : '';
    const prevVal = typeof prevEl.value === 'string' ? prevEl.value : '';
    const currVal = typeof currEl.value === 'string' ? currEl.value : '';
    const prevDis = prevEl.disabled === true;
    const currDis = currEl.disabled === true;
    const currRect = cloneRect(currEl.rect);

    const changes = {};
    if (prevTag !== currTag) changes.tag = currTag;
    if (prevType !== currType) changes.type = currType;
    if (prevRole !== currRole) changes.role = currRole;
    if (prevLabel !== currLabel) changes.label = currLabel;
    if (prevHref !== currHref) changes.href = currHref;
    if (prevVal !== currVal) changes.value = currVal;
    if (prevDis !== currDis) changes.disabled = currDis;
    if (!rectsEqual(prevEl.rect, currRect)) changes.rect = currRect;

    if (Object.keys(changes).length > 0) {
      changed.push({
        ref: currEl.ref,
        prevRef: prevEl.ref,
        ...(Number.isInteger(currEl.frameId) ? { frameId: currEl.frameId } : {}),
        tag: currTag,
        label: currLabel,
        changes,
      });
    } else {
      unchangedCount += 1;
      const prevLocal = extractLocalRef(prevEl.ref, targetBaseId);
      const currLocal = extractLocalRef(currEl.ref, rawRes.snapshotId);
      if (prevLocal === null || currLocal === null || prevLocal !== currLocal) {
        unchangedRefShifts.push([prevEl.ref, currEl.ref]);
      }
    }
  }

  const removed = [];
  for (const prevEl of prevLookup.values()) {
    removed.push({
      prevRef: prevEl.ref,
      ...(Number.isInteger(prevEl.frameId) ? { frameId: prevEl.frameId } : {}),
      tag: prevEl.tag,
      ...(prevEl.role ? { role: prevEl.role } : {}),
      label: prevEl.label,
    });
  }

  const currTitle = typeof rawRes.title === 'string' ? rawRes.title : '';
  const currUrl = typeof rawRes.url === 'string' ? rawRes.url : '';
  const currViewport = rawRes.viewport && typeof rawRes.viewport === 'object' ? rawRes.viewport : null;
  const titleChanged = currTitle !== prev.title;
  const urlChanged = currUrl !== prev.url;
  const viewportChanged = !viewportsEqual(prev.viewport, currViewport);

  let textChanged = false;
  let textPatch = null;
  let includeFullText = false;
  if (currScope.includeText) {
    const prevText = typeof prev.text === 'string' ? prev.text : '';
    const currText = typeof rawRes.text === 'string' ? rawRes.text : '';
    ({ textChanged, textPatch, includeFullText } = diffTextLines(prevText, currText));
  }

  const baseDiffMeta = {
    mode: 'incremental',
    identityMode: useNodeId ? 'dom_node_id' : 'unique_signature',
    baseSnapshotId: targetBaseId,
    baseRefPrefix: `@${targetBaseId}:`,
    refPrefix: `@${rawRes.snapshotId}:`,
    added,
    changed,
    removed,
    unchangedCount,
    unchangedRefMode: unchangedRefShifts.length === 0 ? 'prefix_swap' : 'prefix_swap_with_shifts',
    ...(unchangedRefShifts.length > 0 ? { unchangedRefShifts } : {}),
    titleChanged,
    urlChanged,
    viewportChanged,
    textChanged,
    ...(currScope.includeText && textChanged && textPatch ? { textPatch } : {}),
  };

  const incrementalCore = {
    browserId: fullPayload.browserId,
    alias: fullPayload.alias,
    tabId: fullPayload.tabId,
    snapshotId: rawRes.snapshotId,
    documentId: currDocId,
    // Always preserve top-level url so contentSecurity.sourceOrigin stays exact
    url: currUrl,
    ...(titleChanged ? { title: currTitle } : {}),
    ...(viewportChanged ? { viewport: currViewport } : {}),
    ...(rawRes.allFrames !== undefined ? { allFrames: rawRes.allFrames } : {}),
    ...(rawRes.frameId !== undefined ? { frameId: rawRes.frameId } : {}),
    ...(rawRes.frameCount !== undefined ? { frameCount: rawRes.frameCount } : {}),
    ...(rawRes.skippedFrames !== undefined ? { skippedFrames: rawRes.skippedFrames } : {}),
    // Always preserve metadata-only hiddenTextSuspects (and per-frame hiddenTextSuspects)
    ...(Array.isArray(rawRes.hiddenTextSuspects) && rawRes.hiddenTextSuspects.length > 0
      ? { hiddenTextSuspects: rawRes.hiddenTextSuspects }
      : {}),
    ...(Array.isArray(rawRes.frames) ? { frames: rawRes.frames } : {}),
    ...(rawRes.frameDocs ? { frameDocs: rawRes.frameDocs } : {}),
    elementCount: currElements.length,
    ...(includeFullText && typeof rawRes.text === 'string' ? { text: rawRes.text } : {}),
    diff: baseDiffMeta,
  };

  const fullCompactBytes = Buffer.byteLength(JSON.stringify(fullPayload), 'utf8');
  const fullPrettyBytes = Buffer.byteLength(JSON.stringify(fullPayload, null, 2), 'utf8');
  const sizedPayload = {
    ...incrementalCore,
    diff: {
      ...baseDiffMeta,
      fullBytes: fullCompactBytes,
      diffBytes: 0,
      bytesSaved: 0,
      reductionPct: 0,
    },
  };

  let converged = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const measured = Buffer.byteLength(JSON.stringify(sizedPayload), 'utf8');
    const saved = fullCompactBytes - measured;
    const pct = fullCompactBytes > 0 ? Number(((saved / fullCompactBytes) * 100).toFixed(1)) : 0;
    if (
      sizedPayload.diff.diffBytes === measured
      && sizedPayload.diff.bytesSaved === saved
      && sizedPayload.diff.reductionPct === pct
    ) {
      converged = true;
      break;
    }
    sizedPayload.diff.diffBytes = measured;
    sizedPayload.diff.bytesSaved = saved;
    sizedPayload.diff.reductionPct = pct;
  }
  if (!converged) {
    delete sizedPayload.diff.diffBytes;
    delete sizedPayload.diff.bytesSaved;
    delete sizedPayload.diff.reductionPct;
  }

  const fullScan = scanUntrustedPayload(fullPayload);
  const diffOnlyScan = removed.length > 0
    ? scanUntrustedPayload({ removed })
    : { signals: [], invisibleCharCount: 0 };
  const combinedScanMeta = { fullScan, diffOnlyScan };

  const finalCompactBytes = Buffer.byteLength(JSON.stringify(sizedPayload), 'utf8');
  const finalPrettyBytes = Buffer.byteLength(JSON.stringify(sizedPayload, null, 2), 'utf8');
  // Also enforce strict reduction on the exact final MCP annotated JSON (with contentSecurity wrapper;
  // boundaryNonce is always 12 hex chars so byte length matches mcp_server.mjs output byte-for-byte).
  const annotatedFull = annotateUntrustedPayload(fullPayload, { sourceKind: 'chrome_snapshot', extraScan: fullScan });
  const annotatedDiff = annotateUntrustedPayload(sizedPayload, { sourceKind: 'chrome_snapshot', extraScan: combinedScanMeta });
  const fullAnnotatedCompact = Buffer.byteLength(JSON.stringify(annotatedFull), 'utf8');
  const fullAnnotatedPretty = Buffer.byteLength(JSON.stringify(annotatedFull, null, 2), 'utf8');
  const diffAnnotatedCompact = Buffer.byteLength(JSON.stringify(annotatedDiff), 'utf8');
  const diffAnnotatedPretty = Buffer.byteLength(JSON.stringify(annotatedDiff, null, 2), 'utf8');

  if (
    finalCompactBytes >= fullCompactBytes
    || finalPrettyBytes >= fullPrettyBytes
    || diffAnnotatedCompact >= fullAnnotatedCompact
    || diffAnnotatedPretty >= fullAnnotatedPretty
  ) {
    return makeFullFallback(fullPayload, requestedSince, 'diff_not_smaller', targetBaseId, {
      fullBytes: fullCompactBytes,
      fullPrettyBytes,
      fullMcpBytes: fullAnnotatedPretty,
      candidateDiffBytes: finalCompactBytes,
      candidatePrettyDiffBytes: finalPrettyBytes,
      candidateMcpBytes: diffAnnotatedPretty,
    });
  }

  // Always attach the authoritative FULL current snapshot scan + diff-only removed scan
  // (consumed & stripped by mcp_server.mjs) so omitted text/elements cannot suppress risk signals
  // AND removed/duplicated labels never distort current-snapshot invisibleCharCount.
  sizedPayload._hubContentSecurityScan = combinedScanMeta;
  return sizedPayload;
}
