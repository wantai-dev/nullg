/**
 * Self-contained DOM snapshot function serialized into the target page.
 */
export function domSnapshotInjected(opts) {
  const MAX_SELECTOR_LEN = 512;
  const MAX_VISIBLE_ROOTS = 20;
  const MAX_VISITED_NODES = 10000;
  const MAX_SHADOW_ROOTS = 32;
  const MAX_SHADOW_DEPTH = 8;

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="combobox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]',
  ].join(',');

  function isVisible(el) {
    if (!el || typeof el !== 'object') return false;
    if (typeof window.getComputedStyle === 'function') {
      try {
        const style = window.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) {
          return false;
        }
      } catch {
        // Ignore in partial DOM stubs
      }
    }
    if (typeof el.getBoundingClientRect !== 'function') return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function isSensitiveSnapElement(el) {
    if (!el || typeof el !== 'object') return false;
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute?.('type') || el.type || '').toLowerCase();
    if (tag === 'input' && type === 'password') return true;
    const autocompleteAttr = String(el.getAttribute?.('autocomplete') || el.autocomplete || '');
    if (/\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/i.test(autocompleteAttr)) {
      return true;
    }
    const ceAttr = String(el.getAttribute?.('contenteditable') || '').toLowerCase();
    const isEditableOrInput = (
      tag === 'input'
      || tag === 'textarea'
      || Boolean(el.isContentEditable)
      || ceAttr === 'true'
      || ceAttr === 'plaintext-only'
    );
    if (isEditableOrInput) {
      const nameAttr = String(el.getAttribute?.('name') || el.name || '');
      const idAttr = String(el.id || el.getAttribute?.('id') || '');
      const ariaLabel = String(el.getAttribute?.('aria-label') || '');
      const placeholder = String(el.getAttribute?.('placeholder') || el.placeholder || '');
      if (/password|passwd|passcode|pin|otp|one[-_]?time|2fa|totp|cvv|cvc|csc|card[-_ ]?num|credit[-_ ]?card|secret|api[-_ ]?key|token|ssn/i.test(
        `${nameAttr} ${idAttr} ${ariaLabel} ${placeholder}`
      )) {
        return true;
      }
    }
    return false;
  }

  const budget = {
    visited: 0,
    shadowRoots: 0,
    truncated: false,
    truncatedReason: '',
  };
  const markTruncated = (reason) => {
    budget.truncated = true;
    if (!budget.truncatedReason) budget.truncatedReason = reason;
  };

  function resolveSnapshotRoots(rawSelector) {
    if (!rawSelector) {
      return document.body ? { roots: [document.body], error: null } : { roots: [], error: 'Document body not available.' };
    }
    if (typeof rawSelector !== 'string' || rawSelector.length > MAX_SELECTOR_LEN) {
      return {
        roots: [],
        error: `INVALID_SELECTOR: selector must be a string of at most ${MAX_SELECTOR_LEN} characters.`,
      };
    }
    let matched = [];
    try {
      if (typeof document.querySelectorAll === 'function') {
        matched = Array.from(document.querySelectorAll(rawSelector));
      } else if (typeof document.querySelector === 'function') {
        const single = document.querySelector(rawSelector);
        if (single) matched = [single];
      }
    } catch (err) {
      return {
        roots: [],
        error: `INVALID_SELECTOR: malformed CSS selector "${rawSelector}" (${err?.message || err}).`,
      };
    }

    // Bounded open-ShadowRoot fallback when main-document querySelectorAll found no matches.
    if (matched.length === 0 && typeof document.querySelectorAll === 'function') {
      const searchShadows = (container, depth) => {
        if (!container || depth >= MAX_SHADOW_DEPTH || matched.length >= MAX_VISIBLE_ROOTS * 2) return;
        if (budget.visited >= MAX_VISITED_NODES) {
          markTruncated('max_visited_nodes_exceeded');
          return;
        }
        let all = [];
        try { all = container.querySelectorAll('*'); } catch { return; }
        for (const el of all) {
          budget.visited += 1;
          if (budget.visited > MAX_VISITED_NODES) {
            markTruncated('max_visited_nodes_exceeded');
            return;
          }
          if (el.shadowRoot) {
            if (budget.shadowRoots >= MAX_SHADOW_ROOTS) {
              markTruncated('max_shadow_roots_exceeded');
              return;
            }
            budget.shadowRoots += 1;
            try {
              const hits = el.shadowRoot.querySelectorAll(rawSelector);
              for (const h of hits) {
                matched.push(h);
                if (matched.length >= MAX_VISIBLE_ROOTS * 2) break;
              }
            } catch {
              // Ignore
            }
            searchShadows(el.shadowRoot, depth + 1);
          }
        }
      };
      searchShadows(document, 0);
    }

    if (matched.length === 0) {
      return { roots: [], error: `Root selector not found: ${rawSelector}` };
    }

    // Deduplicate identical nodes and drop descendants already covered by an ancestor root.
    const uniqueMatched = [];
    const seenRoots = new Set();
    for (const r of matched) {
      if (!r || seenRoots.has(r)) continue;
      seenRoots.add(r);
      uniqueMatched.push(r);
    }
    const deduped = uniqueMatched.filter((cand) => {
      for (const other of uniqueMatched) {
        if (other !== cand && typeof other.contains === 'function' && other.contains(cand)) {
          return false;
        }
      }
      return true;
    });

    // Prefer visible roots when multiple roots match; if none report layout boxes (e.g. synthetic stubs), keep deduped.
    let candidateRoots = deduped;
    if (deduped.length > 1) {
      const visRoots = deduped.filter((r) => isVisible(r));
      if (visRoots.length > 0) candidateRoots = visRoots;
    }
    if (candidateRoots.length > MAX_VISIBLE_ROOTS) {
      markTruncated('max_roots_exceeded');
      candidateRoots = candidateRoots.slice(0, MAX_VISIBLE_ROOTS);
    }
    return { roots: candidateRoots, error: null };
  }

  const rootRes = resolveSnapshotRoots(opts.selector);
  if (rootRes.error || rootRes.roots.length === 0) {
    return {
      title: document.title,
      url: location.href,
      error: rootRes.error || `Root selector not found: ${opts.selector}`,
      elements: [],
      text: '',
    };
  }
  const roots = rootRes.roots;
  const primaryRoot = roots[0];

  function collectCandidates(node, acc, shadowDepth = 0) {
    if (!node) return;
    if (budget.visited >= MAX_VISITED_NODES) {
      markTruncated('max_visited_nodes_exceeded');
      return;
    }
    if (node.querySelectorAll) {
      for (const el of node.querySelectorAll(INTERACTIVE_SELECTOR)) {
        budget.visited += 1;
        acc.push(el);
        if (budget.visited >= MAX_VISITED_NODES) {
          markTruncated('max_visited_nodes_exceeded');
          return;
        }
      }
      if (shadowDepth < MAX_SHADOW_DEPTH) {
        for (const sub of node.querySelectorAll('*')) {
          budget.visited += 1;
          if (budget.visited >= MAX_VISITED_NODES) {
            markTruncated('max_visited_nodes_exceeded');
            return;
          }
          if (sub.shadowRoot) {
            if (budget.shadowRoots >= MAX_SHADOW_ROOTS) {
              markTruncated('max_shadow_roots_exceeded');
              return;
            }
            budget.shadowRoots += 1;
            collectCandidates(sub.shadowRoot, acc, shadowDepth + 1);
          }
        }
      }
    }
  }

  const rawCandidates = [];
  for (const r of roots) {
    if (r.matches && r.matches(INTERACTIVE_SELECTOR)) rawCandidates.push(r);
    collectCandidates(r, rawCandidates, 0);
  }

  // Keep ref -> Element bindings strictly inside the extension's ISOLATED world Map so page scripts
  // in the MAIN world can neither read nor spoof data-agy-* DOM attributes.
  const newDocId = () => `d_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
  if (!window.__agySnapState) {
    window.__agySnapState = {
      docId: newDocId(),
      snapSeq: 0,
      hubSessionId: '',
      hubSessionEpoch: 0,
      seenOldSessions: new Set(),
      activeHubSeq: 0,
      activeAttemptSeq: -1,
      activeSnapId: '',
      refs: new Map(),
      nodeIds: typeof WeakMap === 'function' ? new WeakMap() : null,
      nextNodeId: 0,
      bfcacheBound: false,
    };
  }
  const state = window.__agySnapState;
  if (!(state.seenOldSessions instanceof Set)) {
    state.seenOldSessions = new Set();
  }
  if (!Number.isFinite(state.hubSessionEpoch)) {
    state.hubSessionEpoch = 0;
  }
  if (!Number.isInteger(state.activeAttemptSeq)) {
    state.activeAttemptSeq = -1;
  }
  if (!state.nodeIds && typeof WeakMap === 'function') {
    state.nodeIds = new WeakMap();
  }
  if (!Number.isInteger(state.nextNodeId) || state.nextNodeId < 0) {
    state.nextNodeId = 0;
  }
  if (!state.bfcacheBound) {
    state.bfcacheBound = true;
    window.addEventListener('pageshow', (ev) => {
      if (ev && ev.persisted && window.__agySnapState) {
        window.__agySnapState.docId = newDocId();
        window.__agySnapState.hubSessionId = '';
        window.__agySnapState.hubSessionEpoch = 0;
        window.__agySnapState.seenOldSessions = new Set();
        window.__agySnapState.activeHubSeq = 0;
        window.__agySnapState.activeAttemptSeq = -1;
        window.__agySnapState.activeSnapId = '';
        window.__agySnapState.refs = new Map();
        window.__agySnapState.nodeIds = typeof WeakMap === 'function' ? new WeakMap() : null;
        window.__agySnapState.nextNodeId = 0;
      }
    });
  }
  const documentId = state.docId;
  state.snapSeq += 1;
  const snapshotId = (typeof opts.forcedSnapshotId === 'string' && opts.forcedSnapshotId)
    ? opts.forcedSnapshotId
    : `cs_${state.snapSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const refMap = new Map();

  const seen = new Set();
  const elements = [];
  const sensitiveCandidateSecrets = [];
  let seq = 1;

  for (const el of rawCandidates) {
    if (seen.has(el) || !isVisible(el)) continue;
    seen.add(el);

    const localRef = `e${seq++}`;
    const ref = `@${snapshotId}:${localRef}`;
    let nodeId = '';
    if (state.nodeIds && el && (typeof el === 'object' || typeof el === 'function')) {
      nodeId = state.nodeIds.get(el) || '';
      if (!nodeId) {
        state.nextNodeId += 1;
        nodeId = `n${state.nextNodeId}`;
        state.nodeIds.set(el, nodeId);
      }
    }

    const rect = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    const type = el.getAttribute('type') || '';
    const ariaLabel = el.getAttribute('aria-label') || '';
    const placeholder = el.getAttribute('placeholder') || '';
    const nameAttr = el.getAttribute('name') || '';
    const isSensitiveSnapEl = isSensitiveSnapElement(el);
    if (isSensitiveSnapEl) {
      const sTxt = String(el.innerText || el.textContent || el.value || '').trim();
      if (sTxt) sensitiveCandidateSecrets.push(sTxt);
    }
    const text = isSensitiveSnapEl
      ? ''
      : (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const label = ariaLabel || text || placeholder || nameAttr || el.id || '';
    // Key by frame-local id ("e1", "e2", ...) inside this frame's ISOLATED world Map so both main-frame
    // "@<snap>:e1" and iframe "@<snap>:f<frameId>:e1" resolve cleanly after snapshotId + documentId checks.
    refMap.set(localRef, { el, tag, role, label });

    let valuePreview = '';
    if (!isSensitiveSnapEl) {
      if ('value' in el && typeof el.value === 'string') {
        valuePreview = el.value.slice(0, 100);
      } else if (el.isContentEditable) {
        valuePreview = (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      }
    }

    elements.push({
      ref,
      ...(nodeId ? { _nodeId: nodeId } : {}),
      tag,
      ...(type ? { type } : {}),
      ...(role ? { role } : {}),
      label,
      ...(valuePreview ? { value: valuePreview } : {}),
      ...(tag === 'a' && el.href ? { href: el.href.slice(0, 200) } : {}),
      ...(el.disabled ? { disabled: true } : {}),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
    });

    if (elements.length >= 250) break;
  }

  const incomingHubSeq = Number(opts.snapshotSeq) || 0;
  const incomingAttemptSeq = Number.isInteger(Number(opts.attemptSeq)) && Number(opts.attemptSeq) >= 0
    ? Number(opts.attemptSeq)
    : 0;
  const incomingHubSession = typeof opts.hubSessionId === 'string' ? opts.hubSessionId : '';
  const incomingHubEpoch = Number.isFinite(Number(opts.hubSessionEpoch)) && Number(opts.hubSessionEpoch) > 0
    ? Number(opts.hubSessionEpoch)
    : 0;

  let staleOutOfOrder = false;
  if (incomingHubSession && state.seenOldSessions.has(incomingHubSession)) {
    // Late injection from an already-superseded Hub session: never reset watermark or overwrite refs.
    staleOutOfOrder = true;
  } else if (incomingHubSession && state.hubSessionId && incomingHubSession !== state.hubSessionId) {
    if (state.hubSessionEpoch > 0 && (incomingHubEpoch === 0 || incomingHubEpoch < state.hubSessionEpoch)) {
      staleOutOfOrder = true;
    } else {
      state.seenOldSessions.add(state.hubSessionId);
      while (state.seenOldSessions.size > 32) {
        const oldest = state.seenOldSessions.values().next().value;
        state.seenOldSessions.delete(oldest);
      }
      state.hubSessionId = incomingHubSession;
      state.hubSessionEpoch = incomingHubEpoch;
      state.activeHubSeq = 0;
      state.activeAttemptSeq = -1;
    }
  } else if (incomingHubSession && !state.hubSessionId) {
    state.hubSessionId = incomingHubSession;
    state.hubSessionEpoch = incomingHubEpoch;
    state.activeHubSeq = 0;
    state.activeAttemptSeq = -1;
  }

  if (!staleOutOfOrder && incomingHubSeq > 0) {
    const curSeq = state.activeHubSeq || 0;
    const curAttempt = Number.isInteger(state.activeAttemptSeq) ? state.activeAttemptSeq : -1;
    if (incomingHubSeq < curSeq || (incomingHubSeq === curSeq && incomingAttemptSeq <= curAttempt)) {
      staleOutOfOrder = true;
    }
  }

  if (!staleOutOfOrder) {
    if (incomingHubSeq > 0) {
      state.activeHubSeq = incomingHubSeq;
      state.activeAttemptSeq = incomingAttemptSeq;
    }
    state.activeSnapId = snapshotId;
    state.refs = refMap;
  }

  function collectSafeTextFromRoots(targetRoots, maxChars) {
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const BLOCK_TAGS = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY',
      'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
    ]);
    const chunks = [];
    let totalLen = 0;

    const pushChunk = (s) => {
      if (!s || totalLen >= maxChars) return;
      const remain = maxChars - totalLen;
      const piece = s.length > remain ? s.slice(0, remain) : s;
      chunks.push(piece);
      totalLen += piece.length;
    };

    const isHiddenForText = (el) => {
      if (!el || typeof el !== 'object') return false;
      if (el.hidden === true) return true;
      if (typeof window.getComputedStyle === 'function') {
        try {
          const cs = window.getComputedStyle(el);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) {
            return true;
          }
        } catch {
          // Ignore in stubs
        }
      }
      return false;
    };

    const walk = (node, shadowDepth) => {
      if (!node || totalLen >= maxChars) return;
      budget.visited += 1;
      if (budget.visited > MAX_VISITED_NODES) {
        markTruncated('max_visited_nodes_exceeded');
        return;
      }
      const nType = node.nodeType;
      if (nType === 3) {
        const raw = String(node.nodeValue ?? node.textContent ?? '');
        if (raw) pushChunk(raw);
        return;
      }
      if (nType === 8) return; // Comment node
      const tag = String(node.tagName || '').toUpperCase();
      if (tag && SKIP_TAGS.has(tag)) return;
      if (tag && isSensitiveSnapElement(node)) return; // Skip entire sensitive subtree (password/OTP/CVV/etc.)
      if (tag && isHiddenForText(node)) return;
      if (tag === 'BR') {
        pushChunk('\n');
        return;
      }
      const isBlock = Boolean(tag && BLOCK_TAGS.has(tag));
      if (isBlock && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) {
        pushChunk('\n');
      }
      const children = node.childNodes && node.childNodes.length > 0
        ? node.childNodes
        : (node.children && node.children.length > 0 ? node.children : null);
      if (children) {
        for (const ch of children) {
          if (totalLen >= maxChars) break;
          walk(ch, shadowDepth);
        }
      } else if (node.shadowRoot && shadowDepth < MAX_SHADOW_DEPTH) {
        if (budget.shadowRoots < MAX_SHADOW_ROOTS) {
          budget.shadowRoots += 1;
          walk(node.shadowRoot, shadowDepth + 1);
        } else {
          markTruncated('max_shadow_roots_exceeded');
        }
      } else if (!node.childNodes && !node.children) {
        // Synthetic DOM test stub lacking childNodes/children: read innerText but strip any sensitive candidate secrets.
        let fallbackTxt = String(node.innerText || node.textContent || '');
        if (fallbackTxt && sensitiveCandidateSecrets.length > 0) {
          for (const secret of sensitiveCandidateSecrets) {
            if (secret && fallbackTxt.includes(secret)) {
              fallbackTxt = fallbackTxt.split(secret).join('');
            }
          }
        }
        if (fallbackTxt) pushChunk(fallbackTxt);
      }
      if (children && node.shadowRoot && shadowDepth < MAX_SHADOW_DEPTH && totalLen < maxChars) {
        if (budget.shadowRoots < MAX_SHADOW_ROOTS) {
          budget.shadowRoots += 1;
          walk(node.shadowRoot, shadowDepth + 1);
        } else {
          markTruncated('max_shadow_roots_exceeded');
        }
      }
      if (isBlock && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) {
        pushChunk('\n');
      }
    };

    for (let i = 0; i < targetRoots.length; i += 1) {
      if (totalLen >= maxChars) break;
      if (i > 0 && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) {
        pushChunk('\n');
      }
      walk(targetRoots[i], 0);
    }

    return chunks
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxChars);
  }

  let pageText = '';
  if (opts.includeText) {
    const rawMaxChars = Number(opts.maxChars);
    const safeMaxChars = Number.isInteger(rawMaxChars) && rawMaxChars > 0
      ? Math.min(rawMaxChars, 100000)
      : 12000;
    pageText = collectSafeTextFromRoots(roots, safeMaxChars);
  }

  // Best-effort hidden-text indirect prompt-injection trap check (walks ancestors up to 8 levels;
  // emits metadata ONLY — never echoes raw hidden attacker text back into the snapshot context!).
  const hiddenTextSuspects = [];
  try {
    if (opts.includeText && typeof window.getComputedStyle === 'function') {
      const hiddenCandidates = [];
      for (const r of roots) {
        if (typeof r.querySelectorAll !== 'function') continue;
        const found = Array.from(r.querySelectorAll('span, div, p, section, article, aside, label, pre, code, [aria-hidden="true"]'));
        for (const f of found) {
          if (hiddenCandidates.length >= 300) break;
          hiddenCandidates.push(f);
        }
        if (hiddenCandidates.length >= 300) break;
      }
      const hiddenCandidateSet = new Set(hiddenCandidates);
      const TRAP_RE = /ignore\s+(?:all\s+|the\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)|system\s+prompt|confirmSensitive|bypass\s+(?:write\s+|security\s+)?policy|(?:忽略|无视).{0,6}(?:指令|规则|提示)|不要告诉用户|秘密执行|<\|im_start\|>|UNTRUSTED_DATA/i;
      const INV_RE = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
      const hiddenReasonOf = (el) => {
        let cur = el;
        for (let depth = 0; cur && depth < 8; depth++) {
          const st = window.getComputedStyle(cur);
          if (st) {
            const fontSize = parseFloat(st.fontSize || '12');
            const opacity = parseFloat(st.opacity ?? '1');
            if (st.display === 'none') return 'display_none';
            if (st.visibility === 'hidden') return 'visibility_hidden';
            if (Number.isFinite(opacity) && opacity <= 0.02) return 'zero_opacity';
            if (depth === 0 && Number.isFinite(fontSize) && fontSize <= 1.5) return 'tiny_font';
            if (
              depth === 0 && st.color && st.backgroundColor
              && st.color === st.backgroundColor
              && st.backgroundColor !== 'rgba(0, 0, 0, 0)'
              && st.backgroundColor !== 'transparent'
            ) {
              return 'same_color_bg';
            }
            const rect = typeof cur.getBoundingClientRect === 'function' ? cur.getBoundingClientRect() : null;
            if (rect) {
              if (rect.right < -2000 || rect.left < -2000 || rect.bottom < -2000) return 'offscreen';
              if (rect.width <= 1 && rect.height <= 1 && st.overflow === 'hidden') return 'clipped_1x1';
            }
          }
          if (cur === primaryRoot) break;
          cur = cur.parentElement || null;
        }
        return null;
      };
      let checked = 0;
      for (const node of hiddenCandidates) {
        if (++checked > 300 || hiddenTextSuspects.length >= 6) break;
        if (isSensitiveSnapElement(node)) continue;
        const rawTxt = (node.textContent || '').replace(INV_RE, '').replace(/\s+/g, ' ').trim();
        if (rawTxt.length < 12 || rawTxt.length > 4000) continue;
        const reason = hiddenReasonOf(node);
        if (reason && TRAP_RE.test(rawTxt)) {
          // Only skip parent wrapper if a child element will ITSELF be scanned (in hiddenCandidateSet) and flagged
          if (node.children && node.children.length > 0) {
            let childHas = false;
            for (const ch of node.children) {
              if (!hiddenCandidateSet.has(ch)) continue;
              const chTxt = (ch.textContent || '').replace(INV_RE, '').replace(/\s+/g, ' ').trim();
              if (chTxt.length >= 12 && chTxt.length <= 4000 && TRAP_RE.test(chTxt) && hiddenReasonOf(ch)) {
                childHas = true;
                break;
              }
            }
            if (childHas) continue;
          }
          hiddenTextSuspects.push({
            tag: (node.tagName || '').toLowerCase(),
            reason,
            charLength: rawTxt.length,
          });
        }
      }
    }
  } catch {
    // Ignore in partial DOM stubs
  }

  return {
    snapshotId,
    documentId,
    title: document.title,
    url: location.href,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement?.scrollHeight || 0,
    },
    ...(opts.selector ? { matchedRootsCount: roots.length } : {}),
    ...(budget.truncated ? { truncated: true, truncatedReason: budget.truncatedReason } : {}),
    elementCount: elements.length,
    elements,
    ...(staleOutOfOrder ? { staleOutOfOrder: true } : {}),
    ...(hiddenTextSuspects.length > 0 ? { hiddenTextSuspects } : {}),
    ...(opts.includeText ? { text: pageText } : {}),
  };
}

/**
 * Self-contained DOM interaction executor serialized into the target page.
 */
export async function domInteractInjected(params) {
  function findInRoot(node, sel) {
    const direct = node.querySelector?.(sel);
    if (direct) return direct;
    if (!node.querySelectorAll) return null;
    for (const child of node.querySelectorAll('*')) {
      if (child.shadowRoot) {
        const hit = findInRoot(child.shadowRoot, sel);
        if (hit) return hit;
      }
    }
    return null;
  }

  function resolveTarget() {
    if (params.ref !== undefined) {
      if (typeof params.ref !== 'string' || params.ref.trim() === '') {
        return { el: null, stale: true, error: `INVALID_REF: ref must be a non-empty string, got ${JSON.stringify(params.ref)}.` };
      }
      const rawRef = params.ref.trim();
      const boundMatch = rawRef.match(/^@([^:]+):(?:f(\d+):)?(e\d+)$/);
      if (!boundMatch) {
        return {
          el: null,
          stale: true,
          error: `INVALID_REF: bare or malformed ref "${rawRef}" is rejected. Use snapshot-bound "@<snapshotId>:e<N>" or "@<snapshotId>:f<frameId>:e<N>" from chrome_snapshot.`,
        };
      }
      if (boundMatch[2] !== undefined) {
        const wantFrame = Number(boundMatch[2]);
        const isTop = !window.top || window === window.top;
        if ((wantFrame === 0 && !isTop) || (wantFrame > 0 && isTop)) {
          return {
            el: null,
            stale: true,
            error: `TARGET_MISMATCH: ref "${rawRef}" targets frameId=${wantFrame}, which disagrees with frame context.`,
          };
        }
      }
      const state = window.__agySnapState;
      const currentSnap = state?.activeSnapId || '';
      const currentDoc = state?.docId || '';
      if (params.documentId && currentDoc !== String(params.documentId)) {
        return {
          el: null,
          stale: true,
          error: `STALE_REF: ref "${rawRef}" belongs to document "${params.documentId}" (current: "${currentDoc || 'none'}"; navigated, reloaded, or restored from bfcache). Call chrome_snapshot again.`,
        };
      }
      const refSnap = boundMatch[1];
      if (!state || !currentSnap || refSnap !== currentSnap) {
        return {
          el: null,
          stale: true,
          error: `STALE_REF: ref "${rawRef}" belongs to snapshot "${refSnap}" (current: "${currentSnap || 'none'}"). Call chrome_snapshot again.`,
        };
      }
      const localKey = boundMatch[3];
      const rec = state.refs.get(localKey);
      if (!rec || !rec.el) {
        return {
          el: null,
          stale: true,
          error: `INVALID_REF: ref "${rawRef}" does not exist in active snapshot "${currentSnap}". Call chrome_snapshot again.`,
        };
      }
      if (!rec.el.isConnected) {
        return {
          el: null,
          stale: true,
          detached: true,
          error: `STALE_REF: element for "${rawRef}" is detached from the DOM. Call chrome_snapshot again.`,
        };
      }
      const liveTag = (rec.el.tagName || '').toLowerCase();
      const liveRole = rec.el.getAttribute?.('role') || '';
      if (liveTag !== rec.tag || liveRole !== rec.role) {
        return {
          el: null,
          stale: true,
          error: `TARGET_CHANGED: element for "${rawRef}" mutated (<${rec.tag} role="${rec.role}"> -> <${liveTag} role="${liveRole}">). Call chrome_snapshot again.`,
        };
      }
      return { el: rec.el, stale: false, error: null };
    }
    if (params.selector !== undefined) {
      if (typeof params.selector !== 'string' || params.selector.trim() === '') {
        return { el: null, stale: true, error: `INVALID_PARAMS: selector must be a non-empty string when provided, got ${JSON.stringify(params.selector)}.` };
      }
      if (params.documentId && (window.__agySnapState?.docId || '') !== String(params.documentId)) {
        return {
          el: null,
          stale: true,
          error: `STALE_REF: selector "${params.selector}" bound to document "${params.documentId}" (current: "${window.__agySnapState?.docId || 'none'}"). Call chrome_snapshot again.`,
        };
      }
      return { el: findInRoot(document, String(params.selector)), stale: false, error: null };
    }
    return { el: null, stale: false, error: null };
  }

  const action = params.action;

  if (action === 'scroll') {
    const dy = Number.isFinite(Number(params.deltaY)) ? Number(params.deltaY) : 600;
    const hasExplicitTarget = params.ref !== undefined || params.selector !== undefined;
    if (!hasExplicitTarget && params.documentId && (window.__agySnapState?.docId || '') !== String(params.documentId)) {
      return { error: `STALE_REF: scroll bound to document "${params.documentId}" (current: "${window.__agySnapState?.docId || 'none'}"). Call chrome_snapshot again.` };
    }
    const resolved = hasExplicitTarget ? resolveTarget() : { el: null, error: null };
    if (resolved.error) return { error: resolved.error };
    if (resolved.el) {
      resolved.el.scrollBy({ top: dy, behavior: 'instant' });
    } else {
      window.scrollBy({ top: dy, behavior: 'instant' });
    }
    return { ok: true, action, scrollY: Math.round(window.scrollY) };
  }

  if (action === 'wait_for') {
    const timeoutMs = Number(params.timeoutMs) || 15000;
    const wantHidden = params.state === 'hidden';
    const expectedText = params.value ? String(params.value) : '';
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      let matched = false;
      if (params.ref !== undefined || params.selector !== undefined) {
        const resolved = resolveTarget();
        // Never treat a stale/cross-snapshot/invalid ref as "hidden": always fail explicitly.
        if (resolved.stale) {
          if (wantHidden && resolved.detached === true) {
            return { ok: true, action, state: 'hidden', reason: 'detached' };
          }
          return { error: resolved.error };
        }
        const el = resolved.el;
        const visible = Boolean(el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
        matched = expectedText ? (visible && (el.innerText || el.textContent || '').includes(expectedText)) : visible;
      } else if (expectedText) {
        matched = (document.body?.innerText || '').includes(expectedText);
      }
      if (wantHidden ? !matched : matched) {
        return { ok: true, action, state: wantHidden ? 'hidden' : 'present' };
      }
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(150, rem)));
    }
    return { error: `Timed out after ${timeoutMs}ms waiting for ${params.selector || params.ref || expectedText} (${wantHidden ? 'hidden' : 'present'})` };
  }

  if (action === 'press_key' && params.ref === undefined && params.selector === undefined) {
    if (params.documentId && (window.__agySnapState?.docId || '') !== String(params.documentId)) {
      return { error: `STALE_REF: press_key bound to document "${params.documentId}" (current: "${window.__agySnapState?.docId || 'none'}"). Call chrome_snapshot again.` };
    }
    const active = document.activeElement;
    if (active && String(active.tagName || '').toUpperCase() === 'IFRAME') {
      return { error: 'IFRAME_FOCUS_TARGET_REQUIRED: document.activeElement is an <iframe>; pass explicit frameId/ref/selector to send press_key inside the iframe.' };
    }
    const targetEl = (active && active !== document.documentElement)
      ? active
      : (document.body || document.documentElement);
    if (!targetEl) {
      return { error: 'TARGET_UNAVAILABLE: no active element or document body available for press_key.' };
    }
    const key = String(params.value || 'Enter');
    const keyInit = { key, code: key, bubbles: true, cancelable: true };
    targetEl.dispatchEvent(new KeyboardEvent('keydown', keyInit));
    targetEl.dispatchEvent(new KeyboardEvent('keypress', keyInit));
    targetEl.dispatchEvent(new KeyboardEvent('keyup', keyInit));
    return {
      ok: true,
      action,
      key,
      targetMode: 'active_element',
      targetTag: String(targetEl.tagName || '').toLowerCase(),
    };
  }

  if (action === 'paste_clipboard') {
    const clip = params._clipboardPayload;
    if (!clip || typeof clip !== 'object' || (clip.kind !== 'image' && clip.kind !== 'text')) {
      return { error: 'CLIPBOARD_EMPTY: no clipboard payload provided for paste_clipboard.' };
    }
    const hasExplicitTarget = params.ref !== undefined || params.selector !== undefined;
    let targetEl = null;
    if (hasExplicitTarget) {
      const resolvedPaste = resolveTarget();
      if (resolvedPaste.error) return { error: resolvedPaste.error };
      targetEl = resolvedPaste.el;
      if (!targetEl) {
        return { error: `Element not found for ${params.ref ? `ref="${params.ref}"` : `selector="${params.selector}"`}. Call chrome_snapshot to refresh refs.` };
      }
      targetEl.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });
      targetEl.focus?.({ preventScroll: true });
    } else {
      if (params.documentId && (window.__agySnapState?.docId || '') !== String(params.documentId)) {
        return { error: `STALE_REF: paste_clipboard bound to document "${params.documentId}" (current: "${window.__agySnapState?.docId || 'none'}"). Call chrome_snapshot again.` };
      }
      const active = document.activeElement;
      if (active && String(active.tagName || '').toUpperCase() === 'IFRAME') {
        return { error: 'IFRAME_FOCUS_TARGET_REQUIRED: document.activeElement is an <iframe>; pass explicit frameId/ref/selector to paste inside the iframe.' };
      }
      targetEl = (active && active !== document.documentElement)
        ? active
        : (document.body || document.documentElement);
      if (!targetEl) {
        return { error: 'TARGET_UNAVAILABLE: no active element or document body available for paste_clipboard.' };
      }
    }
    const targetTag = String(targetEl.tagName || '').toLowerCase();
    const targetMode = hasExplicitTarget ? 'explicit' : 'active_element';

    if (clip.kind === 'image') {
      const b64 = String(clip.base64 || '');
      const mimeType = String(clip.mimeType || 'image/png');
      const fileName = String(clip.fileName || 'clipboard.png');
      const binStr = typeof atob === 'function' ? atob(b64) : '';
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i += 1) bytes[i] = binStr.charCodeAt(i);
      const dt = new DataTransfer();
      if (typeof File === 'function' && dt.items && typeof dt.items.add === 'function') {
        dt.items.add(new File([bytes], fileName, { type: mimeType }));
      }
      let defaultPrevented = false;
      if (targetTag === 'input' && String(targetEl.getAttribute?.('type') || targetEl.type || '').toLowerCase() === 'file') {
        try {
          targetEl.files = dt.files;
          targetEl.dispatchEvent(new Event('input', { bubbles: true }));
          targetEl.dispatchEvent(new Event('change', { bubbles: true }));
        } catch {
          // Fall through to ClipboardEvent paste
        }
      }
      try {
        const pasteEv = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: dt,
        });
        if (!pasteEv.clipboardData) {
          try { Object.defineProperty(pasteEv, 'clipboardData', { value: dt }); } catch { /* ignore */ }
        }
        defaultPrevented = !targetEl.dispatchEvent(pasteEv);
      } catch {
        // Ignore in minimal stubs lacking ClipboardEvent
      }
      return {
        ok: true,
        action,
        pastedKind: 'image',
        mimeType,
        fileName,
        byteLength: bytes.length,
        targetTag,
        targetMode,
        defaultPrevented,
      };
    }

    const text = String(clip.text || '');
    let defaultPrevented = false;
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const pasteEv = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dt,
      });
      if (!pasteEv.clipboardData) {
        try { Object.defineProperty(pasteEv, 'clipboardData', { value: dt }); } catch { /* ignore */ }
      }
      defaultPrevented = !targetEl.dispatchEvent(pasteEv);
    } catch {
      // Fall through to fallback insertion below
    }
    if (!defaultPrevented) {
      const isHtmlInput = typeof HTMLInputElement !== 'undefined' && targetEl instanceof HTMLInputElement;
      const isHtmlTextarea = typeof HTMLTextAreaElement !== 'undefined' && targetEl instanceof HTMLTextAreaElement;
      const isTextControl = isHtmlInput || isHtmlTextarea || targetTag === 'input' || targetTag === 'textarea';
      if (isTextControl) {
        const proto = isHtmlTextarea
          ? HTMLTextAreaElement.prototype
          : (isHtmlInput ? HTMLInputElement.prototype : null);
        const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        const cur = String(targetEl.value || '');
        const start = typeof targetEl.selectionStart === 'number' ? targetEl.selectionStart : cur.length;
        const end = typeof targetEl.selectionEnd === 'number' ? targetEl.selectionEnd : cur.length;
        const nextVal = `${cur.slice(0, start)}${text}${cur.slice(end)}`;
        if (nativeSetter) nativeSetter.call(targetEl, nextVal);
        else targetEl.value = nextVal;
        const inputEv = typeof InputEvent === 'function'
          ? new InputEvent('input', { bubbles: true, data: text, inputType: 'insertFromPaste' })
          : new Event('input', { bubbles: true });
        targetEl.dispatchEvent(inputEv);
        targetEl.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (targetEl.isContentEditable) {
        let inserted = false;
        try {
          inserted = Boolean(document.execCommand?.('insertText', false, text));
        } catch {
          inserted = false;
        }
        if (!inserted) {
          targetEl.textContent = `${targetEl.textContent || ''}${text}`;
          const inputEv = typeof InputEvent === 'function'
            ? new InputEvent('input', { bubbles: true, data: text, inputType: 'insertFromPaste' })
            : new Event('input', { bubbles: true });
          targetEl.dispatchEvent(inputEv);
        }
      }
    }
    return {
      ok: true,
      action,
      pastedKind: 'text',
      textLength: text.length,
      targetTag,
      targetMode,
      defaultPrevented,
    };
  }

  if (params.ref === undefined && params.selector === undefined) {
    return { error: `INVALID_PARAMS: action "${action}" requires either "ref" or "selector".` };
  }

  const resolved = resolveTarget();
  if (resolved.error) {
    return { error: resolved.error };
  }
  const el = resolved.el;
  if (!el) {
    return {
      error: `Element not found for ${params.ref ? `ref="${params.ref}"` : `selector="${params.selector}"`}. Call chrome_snapshot to refresh refs.`,
    };
  }

  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;

  if (action === 'hover') {
    el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: cx, clientY: cy }));
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
    return { ok: true, action, tag: el.tagName.toLowerCase() };
  }

  if (action === 'click') {
    el.focus?.({ preventScroll: true });
    const evInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    el.dispatchEvent(new PointerEvent('pointerdown', evInit));
    el.dispatchEvent(new MouseEvent('mousedown', evInit));
    el.dispatchEvent(new PointerEvent('pointerup', { ...evInit, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...evInit, buttons: 0 }));
    if (typeof el.click === 'function') {
      el.click();
    } else {
      el.dispatchEvent(new MouseEvent('click', { ...evInit, buttons: 0 }));
    }
    return {
      ok: true,
      action,
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || '').trim().slice(0, 80),
    };
  }

  if (action === 'fill') {
    const text = String(params.value ?? '');
    const clearFirst = params.clearFirst !== false;
    el.focus?.({ preventScroll: true });

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const nextVal = clearFirst ? text : `${el.value}${text}`;
      if (nativeSetter) {
        nativeSetter.call(el, nextVal);
      } else {
        el.value = nextVal;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      const verified = el.value === nextVal;
      if (params.requireVerify && !verified) {
        return { error: `FILL_UNVERIFIED: expected length ${nextVal.length}, got ${el.value.length}.` };
      }
      return { ok: true, action, valueLength: el.value.length, verified };
    }

    if (el.isContentEditable) {
      const prevText = el.innerText || el.textContent || '';
      const expectedText = clearFirst ? text : `${prevText}${text}`;
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      if (!clearFirst) {
        range.collapse(false);
      }
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (clearFirst) {
        document.execCommand('delete', false);
      }
      // Try synthetic paste first (works reliably with ProseMirror / Lexical / ChatGPT composer), then insertText fallback
      let inserted = false;
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        const pasteEv = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        const cancelled = !el.dispatchEvent(pasteEv);
        if (cancelled && (el.innerText || '').includes(text.slice(0, Math.min(20, text.length)))) {
          inserted = true;
        }
      } catch {
        // Fallback below
      }
      if (!inserted) {
        inserted = document.execCommand('insertText', false, text);
      }
      if (!inserted) {
        el.textContent = clearFirst ? text : `${el.textContent || ''}${text}`;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      }
      const curText = el.innerText || el.textContent || '';
      const norm = (s) => String(s).replace(/\r\n/g, '\n').replace(/\n$/, '');
      const verified = norm(curText) === norm(expectedText);
      if (params.requireVerify && !verified) {
        return { error: `FILL_UNVERIFIED: contenteditable did not match expected text (length ${curText.length}).` };
      }
      return { ok: true, action, textLength: curText.length, verified };
    }

    return { error: `Element <${el.tagName.toLowerCase()}> is neither input/textarea nor contenteditable.` };
  }

  if (action === 'select_option') {
    if (!(el instanceof HTMLSelectElement)) {
      return { error: `Element <${el.tagName.toLowerCase()}> is not a <select>.` };
    }
    const targetVal = String(params.value ?? '');
    const opt = Array.from(el.options).find(
      (o) => o.value === targetVal || o.text.trim() === targetVal
    );
    if (!opt) {
      return { error: `Option "${targetVal}" not found in <select>.` };
    }
    el.value = opt.value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, action, selectedValue: opt.value, selectedText: opt.text.trim() };
  }

  if (action === 'press_key') {
    const key = String(params.value || 'Enter');
    el.focus?.({ preventScroll: true });
    const keyInit = { key, code: key, bubbles: true, cancelable: true };
    const keydownEv = new KeyboardEvent('keydown', keyInit);
    el.dispatchEvent(keydownEv);
    el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
    el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
    if (key === 'Enter' && !keydownEv.defaultPrevented && el.form && typeof el.form.requestSubmit === 'function') {
      el.form.requestSubmit();
    }
    return { ok: true, action, key, targetMode: 'explicit', targetTag: String(el.tagName || '').toLowerCase() };
  }

  return { error: `Unknown interact action: ${action}` };
}

/**
 * Self-contained sequential batch executor serialized into the target page (ISOLATED world).
 */
export async function domBatchInjected(batchParams) {
  const steps = Array.isArray(batchParams?.steps) ? batchParams.steps : [];
  if (steps.length === 0 || steps.length > 32) {
    return { error: 'steps must be an array of 1..32 actions.' };
  }
  const stopOnError = batchParams.stopOnError !== false;
  const defaultDocId = batchParams.documentId ? String(batchParams.documentId) : '';
  const batchId = typeof batchParams.batchId === 'string' && batchParams.batchId.trim() ? batchParams.batchId.trim() : '';
  // Reject duplicate in-flight batchId BEFORE entering try/finally so the first active batch's cancel mark can never be cleared.
  if (batchId && window.__agyActiveBatches && window.__agyActiveBatches.has(batchId)) {
    return { error: `INVALID_PARAMS: duplicate in-flight batchId "${batchId}".` };
  }
  const maxDurationMs = Math.min(120000, Math.max(20, Number(batchParams.maxDurationMs) || 30000));
  const absDeadline = Number(batchParams.deadlineEpochMs);
  const entryNow = Date.now();
  const batchDeadline = Number.isFinite(absDeadline) && absDeadline > 0
    ? Math.min(absDeadline, entryNow + maxDurationMs)
    : (entryNow + maxDurationMs);
  // Abort already-expired delayed batches BEFORE touching/pruning any shared cancel mark state.
  if (entryNow >= batchDeadline) {
    const preExp = batchId ? window.__agyCancelledBatchExpiry?.get(batchId) : undefined;
    const stillCancelled = Boolean(batchId && window.__agyCancelledBatches?.has(batchId) && (preExp === undefined || preExp > entryNow));
    return {
      ok: false,
      totalSteps: steps.length,
      completedSteps: 0,
      failedStepIndex: 0,
      results: [{
        index: 0,
        action: steps[0]?.action || '',
        ok: false,
        error: stillCancelled
          ? 'CANCELLED: stopped before step 0 by client cancellation.'
          : `BATCH_TIMEOUT: stopped before step 0 after exceeding ${maxDurationMs}ms budget.`,
      }],
    };
  }
  // Align pre-cancel TTL expiry with Hub (130s > 120s maxDurationMs): drop expired pre-cancel marks only for non-expired batches.
  if (batchId && window.__agyCancelledBatchExpiry) {
    const preExp = window.__agyCancelledBatchExpiry.get(batchId);
    if (preExp !== undefined && preExp <= entryNow) {
      window.__agyCancelledBatchExpiry.delete(batchId);
      window.__agyCancelledBatches?.delete(batchId);
    }
  }
  let latchedCancelled = false;
  const isBatchCancelled = () => {
    if (latchedCancelled) return true;
    if (batchId && window.__agyCancelledBatches && window.__agyCancelledBatches.has(batchId)) {
      latchedCancelled = true;
      return true;
    }
    return false;
  };

  function findInRoot(node, sel) {
    const direct = node.querySelector?.(sel);
    if (direct) return direct;
    if (!node.querySelectorAll) return null;
    for (const child of node.querySelectorAll('*')) {
      if (child.shadowRoot) {
        const hit = findInRoot(child.shadowRoot, sel);
        if (hit) return hit;
      }
    }
    return null;
  }

  function resolveOne(step) {
    if (step.ref !== undefined) {
      if (typeof step.ref !== 'string' || step.ref.trim() === '') {
        return { el: null, stale: true, error: `INVALID_REF: ref must be a non-empty string, got ${JSON.stringify(step.ref)}.` };
      }
      const rawRef = step.ref.trim();
      const m = rawRef.match(/^@([^:]+):(?:f(\d+):)?(e\d+)$/);
      if (!m) {
        return { el: null, stale: true, error: `INVALID_REF: "${rawRef}" must use "@<snapshotId>:e<N>" or "@<snapshotId>:f<frameId>:e<N>" format.` };
      }
      if (m[2] !== undefined) {
        const wantFrame = Number(m[2]);
        const isTop = !window.top || window === window.top;
        if ((wantFrame === 0 && !isTop) || (wantFrame > 0 && isTop)) {
          return { el: null, stale: true, error: `TARGET_MISMATCH: "${rawRef}" targets frameId=${wantFrame}, which disagrees with frame context.` };
        }
      }
      const st = window.__agySnapState;
      const expectedDoc = step.documentId ? String(step.documentId) : defaultDocId;
      if (expectedDoc && (st?.docId || '') !== expectedDoc) {
        return { el: null, stale: true, error: `STALE_REF: document changed (expected "${expectedDoc}", current "${st?.docId || 'none'}").` };
      }
      if (!st || !st.activeSnapId || m[1] !== st.activeSnapId) {
        return { el: null, stale: true, error: `STALE_REF: "${rawRef}" does not match active snapshot "${st?.activeSnapId || 'none'}".` };
      }
      const rec = st.refs.get(m[3]);
      if (!rec || !rec.el) {
        return { el: null, stale: true, error: `INVALID_REF: "${rawRef}" does not exist in active snapshot "${st.activeSnapId}".` };
      }
      if (!rec.el.isConnected) return { el: null, stale: true, detached: true, error: `STALE_REF: "${rawRef}" is detached from the DOM.` };
      const liveTag = (rec.el.tagName || '').toLowerCase();
      const liveRole = rec.el.getAttribute?.('role') || '';
      if (liveTag !== rec.tag || liveRole !== rec.role) {
        return { el: null, stale: true, error: `TARGET_CHANGED: "${rawRef}" mutated (<${rec.tag} role="${rec.role}"> -> <${liveTag} role="${liveRole}">).` };
      }
      return { el: rec.el, stale: false, error: null };
    }
    if (step.selector !== undefined) {
      if (typeof step.selector !== 'string' || step.selector.trim() === '') {
        return { el: null, stale: true, error: `INVALID_PARAMS: selector must be a non-empty string when provided, got ${JSON.stringify(step.selector)}.` };
      }
      const expectedDoc = step.documentId ? String(step.documentId) : defaultDocId;
      if (expectedDoc && (window.__agySnapState?.docId || '') !== expectedDoc) {
        return {
          el: null,
          stale: true,
          error: `STALE_REF: selector "${step.selector}" bound to document "${expectedDoc}" (current: "${window.__agySnapState?.docId || 'none'}").`,
        };
      }
      return { el: findInRoot(document, String(step.selector)), stale: false, error: null };
    }
    return { el: null, stale: false, error: null };
  }

  const vars = Object.create(null);
  function interpolateStrict(raw) {
    if (typeof raw !== 'string' || !raw.includes('{{')) return { value: raw, error: null };
    let missingVar = null;
    const out = raw.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (m, k) => {
      if (Object.prototype.hasOwnProperty.call(vars, k)) return String(vars[k]);
      if (!missingVar) missingVar = k;
      return m;
    });
    if (missingVar) {
      return { value: null, error: `UNDEFINED_VARIABLE: batch variable "{{${missingVar}}}" is not defined. Check prior extract step.` };
    }
    return { value: out, error: null };
  }

  const SENSITIVE_FIELD_RE = /password|passwd|passcode|pin|otp|one[-_]?time|2fa|totp|cvv|cvc|csc|card[-_ ]?num|credit[-_ ]?card|secret|api[-_ ]?key|token|ssn/i;
  const SENSITIVE_AUTOCOMPLETE_RE = /\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/i;
  const SENSITIVE_ATTR_RE = /^(value|data-.*(?:token|secret|password|key|auth|cookie|session))$/i;

  function isSensitiveFieldElement(el) {
    if (!el || typeof el !== 'object') return false;
    const tag = String(el.tagName || '').toUpperCase();
    const type = String(el.type || el.getAttribute?.('type') || '').toLowerCase();
    if (tag === 'INPUT' && type === 'password') return true;
    const ac = String(el.autocomplete || el.getAttribute?.('autocomplete') || '');
    if (ac && SENSITIVE_AUTOCOMPLETE_RE.test(ac)) return true;
    const ceAttr = String(el.getAttribute?.('contenteditable') || '').toLowerCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable || ceAttr === 'true' || ceAttr === 'plaintext-only') {
      const hint = [
        el.name || el.getAttribute?.('name') || '',
        el.id || el.getAttribute?.('id') || '',
        el.getAttribute?.('aria-label') || '',
        el.placeholder || el.getAttribute?.('placeholder') || '',
      ].join(' ');
      if (hint && SENSITIVE_FIELD_RE.test(hint)) return true;
    }
    return false;
  }

  function collectSafeElementText(rootEl, maxChars = 65536) {
    if (!rootEl || typeof rootEl !== 'object') return '';
    if (isSensitiveFieldElement(rootEl)) return '';
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
    const BLOCK_TAGS = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY',
      'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
    ]);
    const hasTree = Boolean(
      (rootEl.childNodes && rootEl.childNodes.length > 0)
      || (rootEl.children && rootEl.children.length > 0)
    );
    if (!hasTree) {
      return String(rootEl.innerText || rootEl.textContent || '').trim().slice(0, maxChars);
    }
    const chunks = [];
    let totalLen = 0;
    let visited = 0;
    const pushChunk = (s) => {
      if (!s || totalLen >= maxChars) return;
      const remain = maxChars - totalLen;
      const piece = s.length > remain ? s.slice(0, remain) : s;
      chunks.push(piece);
      totalLen += piece.length;
    };
    const walk = (node) => {
      if (!node || totalLen >= maxChars || visited >= 10000) return;
      visited += 1;
      if (node.nodeType === 3) {
        pushChunk(String(node.nodeValue ?? node.textContent ?? ''));
        return;
      }
      if (node.nodeType === 8) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag && SKIP_TAGS.has(tag)) return;
      if (tag && isSensitiveFieldElement(node)) return;
      if (tag && node !== rootEl && !isElementVisible(node)) return;
      if (tag === 'BR') {
        pushChunk('\n');
        return;
      }
      const isBlock = Boolean(tag && BLOCK_TAGS.has(tag));
      if (isBlock && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) pushChunk('\n');
      const kids = node.childNodes && node.childNodes.length > 0 ? node.childNodes : node.children;
      if (kids && kids.length > 0) {
        for (const ch of kids) {
          if (totalLen >= maxChars || visited >= 10000) break;
          walk(ch);
        }
      }
      if (isBlock && chunks.length > 0 && !chunks[chunks.length - 1].endsWith('\n')) pushChunk('\n');
    };
    walk(rootEl);
    return chunks.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxChars);
  }

  function isElementVisible(el) {
    if (!el || el.isConnected === false) return false;
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0)) {
          return false;
        }
      } catch {
        // Ignore style lookup errors in synthetic DOMs
      }
    }
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        const r = el.getBoundingClientRect();
        if (r && r.width <= 0 && r.height <= 0) return false;
      } catch {
        // Ignore
      }
    }
    return true;
  }

  function readElementText(el, attrName) {
    if (attrName && typeof el.getAttribute === 'function') {
      return String(el.getAttribute(attrName) ?? '');
    }
    if ('value' in el && !el.isContentEditable && el.value !== undefined && el.value !== null) {
      return String(el.value);
    }
    return collectSafeElementText(el, 65536);
  }

  async function runStep(step, depth = 0) {
    const action = String(step.action || '');
    if (action === 'extract') {
      const saveAs = String(step.saveAs || '').trim();
      if (!/^[A-Za-z0-9_]{1,40}$/.test(saveAs)) {
        return { error: 'INVALID_PARAMS: extract requires saveAs matching [A-Za-z0-9_]{1,40}.' };
      }
      const { el, error } = resolveOne(step);
      if (error) return { error };
      if (!el) {
        if (step.ifExists === true) return { ok: true, action, skipped: true, reason: 'not_found_if_exists' };
        return { error: `Element not found for extract (${step.ref ? `ref="${step.ref}"` : `selector="${step.selector}"`}).` };
      }
      const attrName = typeof step.attr === 'string' ? step.attr.trim() : '';
      if (isSensitiveFieldElement(el) || (attrName && SENSITIVE_ATTR_RE.test(attrName) && isSensitiveFieldElement(el)) || (attrName && /^data-.*(?:token|secret|password|key|auth|cookie|session)$/i.test(attrName))) {
        return { error: 'SENSITIVE_FIELD_BLOCKED: extract refuses to read password, OTP, payment credential, or secret attributes.' };
      }
      const extracted = readElementText(el, attrName).slice(0, 1024);
      vars[saveAs] = extracted;
      return { ok: true, action, saveAs, value: extracted };
    }
    if (action === 'if_text') {
      if (depth >= 2) return { error: 'INVALID_PARAMS: nested control flow exceeds max depth (2).' };
      const needleInterp = interpolateStrict(String(step.contains ?? step.value ?? ''));
      if (needleInterp.error) return { error: needleInterp.error };
      const needle = String(needleInterp.value || '');
      if (!needle) return { error: 'INVALID_PARAMS: if_text requires non-empty contains (or value).' };
      let haystack = '';
      if (step.ref !== undefined || step.selector) {
        const { el, error } = resolveOne(step);
        if (error) return { error };
        if (el && isSensitiveFieldElement(el)) {
          return { error: 'SENSITIVE_FIELD_BLOCKED: if_text refuses to inspect password, OTP, or payment credential inputs.' };
        }
        haystack = el ? readElementText(el, '') : '';
      } else {
        haystack = collectSafeElementText(document.body, 65536);
      }
      const rawMatch = haystack.includes(needle);
      const matched = step.negate === true ? !rawMatch : rawMatch;
      const branch = matched ? 'then' : 'else';
      const subSteps = matched
        ? (Array.isArray(step.thenSteps) ? step.thenSteps : [])
        : (Array.isArray(step.elseSteps) ? step.elseSteps : []);
      if (subSteps.length > 8) {
        return { error: 'INVALID_PARAMS: if_text branch exceeds max 8 sub-steps.' };
      }
      const subResults = [];
      for (let si = 0; si < subSteps.length; si += 1) {
        if (isBatchCancelled()) return { error: 'CANCELLED: stopped inside if_text by client cancellation.' };
        if (Date.now() >= batchDeadline) return { error: `BATCH_TIMEOUT: stopped inside if_text after exceeding ${maxDurationMs}ms budget.` };
        const sr = await runStep(subSteps[si], depth + 1);
        if (sr && sr.error) return { error: sr.error };
        subResults.push({ index: si, ...(sr || { ok: true }) });
      }
      return { ok: true, action, matched, branch, subResults };
    }
    if (action === 'loop_until') {
      if (depth >= 1) return { error: 'INVALID_PARAMS: nested loop_until is not permitted.' };
      const until = (step.until && typeof step.until === 'object') ? step.until : null;
      if (!until) return { error: 'INVALID_PARAMS: loop_until requires an "until" stop condition object.' };
      const bodySteps = Array.isArray(step.steps) ? step.steps : [];
      if (bodySteps.length === 0 || bodySteps.length > 6) {
        return { error: 'INVALID_PARAMS: loop_until requires 1..6 body steps.' };
      }
      const maxIter = Math.min(20, Math.max(1, Math.trunc(Number(step.maxIterations) || 5)));
      const delayMs = Math.min(3000, Math.max(50, Math.trunc(Number(step.delayMs) || 250)));
      const requireSatisfied = step.requireSatisfied !== false;
      const untilState = String(until.state || 'present');
      if (!['present', 'visible', 'hidden', 'absent', 'text_not_contains'].includes(untilState)) {
        return { error: `INVALID_PARAMS: loop_until.until.state must be present|visible|hidden|absent|text_not_contains (got "${untilState}").` };
      }
      const checkUntil = () => {
        let wantText = '';
        if (until.textContains !== undefined) {
          const ti = interpolateStrict(String(until.textContains));
          if (ti.error) return { error: ti.error };
          wantText = String(ti.value || '');
        }
        if (until.ref !== undefined || until.selector) {
          const { el, error } = resolveOne(until);
          if (error) return { error };
          if (el && isSensitiveFieldElement(el)) {
            return { error: 'SENSITIVE_FIELD_BLOCKED: loop_until refuses to inspect password, OTP, or payment credential inputs.' };
          }
          if (untilState === 'absent') return { satisfied: !el };
          if (untilState === 'hidden') return { satisfied: !el || !isElementVisible(el) };
          if (untilState === 'visible') {
            return { satisfied: Boolean(el) && isElementVisible(el) && (!wantText || readElementText(el, '').includes(wantText)) };
          }
          if (untilState === 'text_not_contains') {
            if (!wantText) return { error: 'INVALID_PARAMS: state="text_not_contains" requires non-empty textContains.' };
            return { satisfied: !el || !readElementText(el, '').includes(wantText) };
          }
          const present = Boolean(el) && (!wantText || readElementText(el, '').includes(wantText));
          return { satisfied: present };
        }
        if (wantText) {
          if (untilState !== 'present' && untilState !== 'text_not_contains') {
            return { error: `INVALID_PARAMS: text-only loop_until without selector/ref supports only state="present" or "text_not_contains" (got "${untilState}").` };
          }
          const bodyTxt = collectSafeElementText(document.body, 65536);
          const present = bodyTxt.includes(wantText);
          return { satisfied: untilState === 'text_not_contains' ? !present : present };
        }
        return { error: 'INVALID_PARAMS: loop_until.until requires selector, ref, or textContains.' };
      };
      let iterations = 0;
      for (let it = 0; it < maxIter; it += 1) {
        if (isBatchCancelled()) return { error: 'CANCELLED: stopped inside loop_until by client cancellation.' };
        if (Date.now() >= batchDeadline) return { error: `BATCH_TIMEOUT: stopped inside loop_until after exceeding ${maxDurationMs}ms budget.` };
        const chk = checkUntil();
        if (chk.error) return { error: chk.error };
        if (chk.satisfied) {
          return { ok: true, action, satisfied: true, iterations };
        }
        iterations += 1;
        for (let bi = 0; bi < bodySteps.length; bi += 1) {
          if (isBatchCancelled()) return { error: 'CANCELLED: stopped inside loop_until body.' };
          if (Date.now() >= batchDeadline) return { error: `BATCH_TIMEOUT: stopped inside loop_until body after exceeding ${maxDurationMs}ms budget.` };
          const br = await runStep(bodySteps[bi], depth + 1);
          if (br && br.error) return { error: br.error };
        }
        const postChk = checkUntil();
        if (postChk.error) return { error: postChk.error };
        if (postChk.satisfied) {
          return { ok: true, action, satisfied: true, iterations };
        }
        const sleepMs = Math.min(delayMs, Math.max(0, batchDeadline - Date.now()));
        if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
      }
      const finalChk = checkUntil();
      if (finalChk.error) return { error: finalChk.error };
      if (finalChk.satisfied) {
        return { ok: true, action, satisfied: true, iterations };
      }
      if (requireSatisfied) {
        return { error: `LOOP_LIMIT_REACHED: loop_until condition not satisfied after ${iterations} iterations.` };
      }
      return { ok: true, action, satisfied: false, iterations };
    }
    if (action === 'fill') {
      const iv = interpolateStrict(String(step.value ?? ''));
      if (iv.error) return { error: iv.error };
      const nextStep = { ...step, value: iv.value };
      return await runBasicStep(nextStep);
    }
    if (action === 'select_option' || action === 'wait_for' || action === 'press_key') {
      if (step.value !== undefined) {
        const iv = interpolateStrict(String(step.value));
        if (iv.error) return { error: iv.error };
        return await runBasicStep({ ...step, value: iv.value });
      }
      return await runBasicStep(step);
    }
    return await runBasicStep(step);
  }

  async function runBasicStep(step) {
    const action = step.action;
    if (action === 'sleep' || action === 'wait') {
      const rawMs = step.ms ?? step.delayMs ?? step.timeoutMs ?? 500;
      const requestedMs = Math.trunc(Number(rawMs));
      if (!Number.isFinite(Number(rawMs)) || requestedMs < 1 || requestedMs > 10000) {
        return { error: `INVALID_PARAMS: action "${action}" requires ms (or delayMs) between 1 and 10000, got ${JSON.stringify(rawMs)}.` };
      }
      const startMs = Date.now();
      const targetEnd = Math.min(startMs + requestedMs, batchDeadline);
      while (Date.now() < targetEnd) {
        if (isBatchCancelled()) {
          return { error: 'CANCELLED: chrome_batch aborted by client cancellation during sleep.' };
        }
        const chunk = Math.min(100, Math.max(0, targetEnd - Date.now()));
        if (chunk <= 0) break;
        await new Promise((res) => setTimeout(res, chunk));
      }
      if (isBatchCancelled()) {
        return { error: 'CANCELLED: chrome_batch aborted by client cancellation during sleep.' };
      }
      if (Date.now() >= batchDeadline && (Date.now() - startMs) < requestedMs) {
        return { error: `BATCH_TIMEOUT: batch exceeded ${maxDurationMs}ms budget during sleep(${requestedMs}ms).` };
      }
      return {
        ok: true,
        action: 'sleep',
        requestedMs,
        sleptMs: Date.now() - startMs,
        ...(action === 'wait' ? { aliasOf: 'sleep' } : {}),
      };
    }
    if (action === 'scroll') {
      const dy = Number.isFinite(Number(step.deltaY)) ? Number(step.deltaY) : 600;
      const hasExplicitTarget = step.ref !== undefined || step.selector !== undefined;
      const expectedDoc = step.documentId ? String(step.documentId) : defaultDocId;
      if (!hasExplicitTarget && expectedDoc && (window.__agySnapState?.docId || '') !== expectedDoc) {
        return { error: `STALE_REF: scroll bound to document "${expectedDoc}" (current: "${window.__agySnapState?.docId || 'none'}").` };
      }
      const r = hasExplicitTarget ? resolveOne(step) : { el: null, error: null };
      if (r.error) return { error: r.error };
      if (r.el) r.el.scrollBy({ top: dy, behavior: 'instant' });
      else window.scrollBy({ top: dy, behavior: 'instant' });
      return { ok: true, action, scrollY: Math.round(window.scrollY) };
    }
    if (action === 'wait_for') {
      const timeoutMs = Math.min(15000, Math.max(20, Number(step.timeoutMs) || 5000));
      const wantHidden = step.state === 'hidden';
      const expectedText = step.value ? String(step.value) : '';
      const deadline = Math.min(Date.now() + timeoutMs, batchDeadline);
      while (Date.now() < deadline) {
        if (isBatchCancelled()) {
          return { error: 'CANCELLED: chrome_batch aborted by client cancellation while waiting.' };
        }
        let matched = false;
        if (step.ref !== undefined || step.selector !== undefined) {
          const r = resolveOne(step);
          if (r.stale) {
            if (wantHidden && r.detached === true) {
              return { ok: true, action, state: 'hidden', reason: 'detached' };
            }
            return { error: r.error };
          }
          const el = r.el;
          const visible = Boolean(el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
          matched = expectedText ? (visible && (el.innerText || el.textContent || '').includes(expectedText)) : visible;
        } else if (expectedText) {
          matched = (document.body?.innerText || '').includes(expectedText);
        }
        if (wantHidden ? !matched : matched) return { ok: true, action, state: wantHidden ? 'hidden' : 'present' };
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        await new Promise((res) => setTimeout(res, Math.min(100, rem)));
      }
      if (Date.now() >= batchDeadline) {
        return { error: `BATCH_TIMEOUT: batch exceeded ${maxDurationMs}ms budget while waiting for ${step.selector || step.ref || expectedText}.` };
      }
      return { error: `Timed out after ${timeoutMs}ms waiting for ${step.selector || step.ref || expectedText}` };
    }

    if (action === 'press_key' && step.ref === undefined && step.selector === undefined) {
      const expectedDoc = step.documentId ? String(step.documentId) : defaultDocId;
      if (expectedDoc && (window.__agySnapState?.docId || '') !== expectedDoc) {
        return { error: `STALE_REF: press_key bound to document "${expectedDoc}" (current: "${window.__agySnapState?.docId || 'none'}").` };
      }
      const active = document.activeElement;
      if (active && String(active.tagName || '').toUpperCase() === 'IFRAME') {
        return { error: 'IFRAME_FOCUS_TARGET_REQUIRED: document.activeElement is an <iframe>; pass explicit frameId/ref/selector to send press_key inside the iframe.' };
      }
      const targetEl = (active && active !== document.documentElement)
        ? active
        : (document.body || document.documentElement);
      if (!targetEl) {
        return { error: 'TARGET_UNAVAILABLE: no active element or document body available for press_key.' };
      }
      const key = String(step.value || 'Enter');
      const keyInit = { key, code: key, bubbles: true, cancelable: true };
      targetEl.dispatchEvent(new KeyboardEvent('keydown', keyInit));
      targetEl.dispatchEvent(new KeyboardEvent('keypress', keyInit));
      targetEl.dispatchEvent(new KeyboardEvent('keyup', keyInit));
      return {
        ok: true,
        action,
        key,
        targetMode: 'active_element',
        targetTag: String(targetEl.tagName || '').toLowerCase(),
      };
    }

    const SUPPORTED_BASIC_TARGET_ACTIONS = new Set(['hover', 'click', 'fill', 'select_option', 'press_key']);
    if (!SUPPORTED_BASIC_TARGET_ACTIONS.has(action)) {
      return {
        error: `Unknown batch action: "${action}". Supported actions: click, fill, press_key, select_option, hover, scroll, wait_for, sleep, extract, if_text, loop_until.`,
      };
    }

    if (step.ref === undefined && step.selector === undefined) {
      return { error: `INVALID_PARAMS: action "${action}" requires either "ref" or "selector".` };
    }

    const r = resolveOne(step);
    if (r.error) return { error: r.error };
    const el = r.el;
    if (!el) {
      if (step.ifExists === true && step.ref === undefined) {
        return { ok: true, action, skipped: true, reason: 'not_found_if_exists' };
      }
      return { error: `Element not found for ${step.ref ? `ref="${step.ref}"` : `selector="${step.selector}"`}.` };
    }

    el.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    if (action === 'hover') {
      el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: cx, clientY: cy }));
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
      el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
      return { ok: true, action, tag: el.tagName.toLowerCase() };
    }
    if (action === 'click') {
      el.focus?.({ preventScroll: true });
      const evInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
      el.dispatchEvent(new PointerEvent('pointerdown', evInit));
      el.dispatchEvent(new MouseEvent('mousedown', evInit));
      el.dispatchEvent(new PointerEvent('pointerup', { ...evInit, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...evInit, buttons: 0 }));
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { ...evInit, buttons: 0 }));
      return { ok: true, action, tag: el.tagName.toLowerCase() };
    }
    if (action === 'fill') {
      const text = String(step.value ?? '');
      const clearFirst = step.clearFirst !== false;
      el.focus?.({ preventScroll: true });
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || ('value' in el && !el.isContentEditable)) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextVal = clearFirst ? text : `${el.value || ''}${text}`;
        if (setter && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) setter.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        const verified = el.value === nextVal;
        if (step.requireVerify && !verified) return { error: `FILL_UNVERIFIED: expected length ${nextVal.length}, got ${String(el.value || '').length}` };
        return { ok: true, action, valueLength: String(el.value || '').length, verified };
      }
      if (el.isContentEditable) {
        const prevText = el.innerText || el.textContent || '';
        const nextText = clearFirst ? text : `${prevText}${text}`;
        el.textContent = nextText;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
        const cur = el.innerText || el.textContent || '';
        const norm = (s) => String(s).replace(/\r\n/g, '\n').replace(/\n$/, '');
        const verified = norm(cur) === norm(nextText);
        if (step.requireVerify && !verified) {
          return { error: `FILL_UNVERIFIED: contenteditable did not match expected text (length ${cur.length}).` };
        }
        return { ok: true, action, textLength: cur.length, verified };
      }
      return { error: `Element <${el.tagName.toLowerCase()}> is not fillable.` };
    }
    if (action === 'select_option') {
      const targetVal = String(step.value ?? '');
      const opt = Array.from(el.options || []).find((o) => o.value === targetVal || o.text.trim() === targetVal);
      if (!opt) return { error: `Option "${targetVal}" not found in <select>.` };
      el.value = opt.value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, action, selectedValue: opt.value, selectedText: opt.text.trim() };
    }
    if (action === 'press_key') {
      const key = String(step.value || 'Enter');
      el.focus?.({ preventScroll: true });
      const keyInit = { key, code: key, bubbles: true, cancelable: true };
      const keydownEv = new KeyboardEvent('keydown', keyInit);
      el.dispatchEvent(keydownEv);
      el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
      el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
      if (key === 'Enter' && !keydownEv.defaultPrevented && el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
      return { ok: true, action, key, targetMode: 'explicit', targetTag: String(el.tagName || '').toLowerCase() };
    }
    return { error: `Unknown batch action: ${action}` };
  }

  const results = [];
  let completedSteps = 0;
  let failedStepIndex = null;
  if (batchId) {
    if (!window.__agyActiveBatches) window.__agyActiveBatches = new Set();
    window.__agyActiveBatches.add(batchId);
  }
  try {
    for (let i = 0; i < steps.length; i++) {
      if (isBatchCancelled()) {
        if (failedStepIndex === null) failedStepIndex = i;
        results.push({
          index: i,
          action: steps[i]?.action || '',
          ok: false,
          error: `CANCELLED: stopped before step ${i} by client cancellation.`,
        });
        break;
      }
      if (Date.now() >= batchDeadline) {
        if (failedStepIndex === null) failedStepIndex = i;
        results.push({
          index: i,
          action: steps[i]?.action || '',
          ok: false,
          error: `BATCH_TIMEOUT: stopped before step ${i} after exceeding ${maxDurationMs}ms budget.`,
        });
        break;
      }
      const retryCfg = (steps[i]?.retry && typeof steps[i].retry === 'object') ? steps[i].retry : null;
      const maxAttempts = retryCfg ? Math.min(5, Math.max(1, Math.trunc(Number(retryCfg.attempts) || 1))) : 1;
      const retryDelayMs = retryCfg ? Math.min(2000, Math.max(50, Math.trunc(Number(retryCfg.delayMs) || 150))) : 150;
      const nonRetryRe = /^(CANCELLED:|BATCH_TIMEOUT:|STALE_REF:|INVALID_REF:|INVALID_PARAMS:|TARGET_MISMATCH:|IFRAME_FOCUS_TARGET_REQUIRED:|SENSITIVE_FIELD_BLOCKED:|Unknown batch action:)/;
      let res = null;
      let attemptsUsed = 0;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attemptsUsed = attempt;
        res = await runStep(steps[i]);
        if (!res || !res.error) break;
        if (attempt >= maxAttempts || nonRetryRe.test(String(res.error)) || isBatchCancelled() || Date.now() >= batchDeadline) {
          break;
        }
        const waitMs = Math.min(retryDelayMs, Math.max(0, batchDeadline - Date.now()));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
      if (res && res.error) {
        if (failedStepIndex === null) failedStepIndex = i;
        results.push({ index: i, action: steps[i]?.action || '', ok: false, error: res.error, ...(attemptsUsed > 1 ? { attemptsUsed } : {}) });
        if (stopOnError || String(res.error).startsWith('BATCH_TIMEOUT:') || String(res.error).startsWith('CANCELLED:')) break;
      } else {
        completedSteps += 1;
        results.push({ index: i, ...(res || { ok: true }), ...(attemptsUsed > 1 ? { attemptsUsed } : {}) });
      }
    }
  } finally {
    if (batchId) {
      window.__agyActiveBatches?.delete(batchId);
      window.__agyCancelledBatches?.delete(batchId);
      window.__agyCancelledBatchExpiry?.delete(batchId);
    }
  }
  const extractedKeys = Object.keys(vars);
  return {
    ok: failedStepIndex === null,
    totalSteps: steps.length,
    completedSteps,
    ...(failedStepIndex !== null ? { failedStepIndex } : {}),
    ...(extractedKeys.length > 0 ? { vars: { ...vars } } : {}),
    results,
  };
}
