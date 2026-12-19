import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { domBatchInjected, domInteractInjected, domSnapshotInjected } from '../../chrome-extension/dom_injected.js';
import { isWindowFocusBlocked, loadChromePolicy } from '../../packages/chrome-bridge/config.mjs';
import { readLocalClipboardForPaste } from '../../packages/chrome-bridge/narrow_tools.mjs';
import { createLocalOcrClient } from '../../packages/chrome-bridge/ocr_client.mjs';
import { detectToolError } from '../../scripts/daily_telemetry_audit.mjs';
import { REPO_ROOT, connectMaskedWsClient, inlineExtensionBackgroundSource, spawnMcpClient } from './helpers.mjs';

function makeRealishEl({
  tagName = 'DIV',
  id = '',
  name = '',
  type = '',
  role = '',
  autocomplete = '',
  isContentEditable = false,
  innerText = '',
  textContent = '',
  value = undefined,
  childNodes = null,
  style = null,
  rect = { left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40 },
  form = null,
  attrs = {},
} = {}) {
  const listeners = new Map();
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id,
    name,
    type,
    autocomplete,
    isContentEditable,
    isConnected: true,
    innerText,
    textContent: textContent || innerText,
    ...(value !== undefined ? { value } : {}),
    childNodes: childNodes || [],
    children: (childNodes || []).filter((n) => n && n.nodeType === 1),
    style: style || { display: 'block', visibility: 'visible', opacity: '1', fontSize: '14px' },
    form,
    scrolled: 0,
    focused: 0,
    events: [],
    getAttribute(k) {
      if (k === 'id') return id || null;
      if (k === 'name') return name || null;
      if (k === 'type') return type || null;
      if (k === 'role') return role || null;
      if (k === 'autocomplete') return autocomplete || null;
      if (k === 'contenteditable') return isContentEditable ? 'true' : null;
      return attrs[k] ?? null;
    },
    getBoundingClientRect: () => rect,
    matches: (sel) => {
      if (sel.includes('[contenteditable="true"]') && isContentEditable) return true;
      if (sel.includes('button') && tagName.toUpperCase() === 'BUTTON') return true;
      if (sel.includes('input') && tagName.toUpperCase() === 'INPUT') return true;
      return false;
    },
    contains(other) {
      if (other === this) return true;
      for (const ch of (this.childNodes || [])) {
        if (ch === other) return true;
        if (typeof ch?.contains === 'function' && ch.contains(other)) return true;
      }
      return false;
    },
    scrollIntoView() { this.scrolled += 1; },
    focus() { this.focused += 1; },
    addEventListener(evType, fn) {
      const list = listeners.get(evType) || [];
      list.push(fn);
      listeners.set(evType, list);
    },
    dispatchEvent(ev) {
      this.events.push(ev);
      for (const fn of (listeners.get(ev.type) || [])) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (sel === '*' || ch.matches?.(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function makeTextNode(text) {
  return { nodeType: 3, nodeValue: text, textContent: text };
}

export async function runV101HardeningSuite({ tempRoot, createBridgeHub, cuBin }) {
  // ===========================================================================
  // 1. P0-04 + P0-06 + P1-08: domSnapshotInjected monotonicity, OTP redaction, bounded multi-root
  // ===========================================================================
  {
    const mkBtn = (label) => makeRealishEl({
      tagName: 'BUTTON',
      role: 'button',
      innerText: label,
      childNodes: [makeTextNode(label)],
    });
    const fallbackBtn = mkBtn('FallbackAction');
    const lateBtn = mkBtn('LateAllFramesAction');
    const otpDiv = makeRealishEl({
      tagName: 'DIV',
      id: 'otp',
      isContentEditable: true,
      innerText: 'TEST_OTP_123',
      childNodes: [makeTextNode('TEST_OTP_123')],
    });
    const publicSpan = makeRealishEl({
      tagName: 'SPAN',
      innerText: 'Visible Order #42',
      childNodes: [makeTextNode('Visible Order #42')],
    });
    const bodyEl = makeRealishEl({
      tagName: 'BODY',
      innerText: 'Visible Order #42 TEST_OTP_123',
      childNodes: [fallbackBtn, publicSpan, otpDiv],
    });
    let currentButtons = [fallbackBtn];
    bodyEl.querySelectorAll = (sel) => {
      if (sel === '*') return [publicSpan, otpDiv, ...currentButtons];
      if (sel.includes('aria-hidden')) return [];
      return [...currentButtons, otpDiv];
    };

    const sWin = {
      innerWidth: 1280,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      getComputedStyle: (el) => el?.style || { display: 'block', visibility: 'visible', opacity: '1', fontSize: '14px' },
      addEventListener() {},
      Date, Math, Map, Set, WeakMap, Array, Number, String, Boolean, Object, RegExp, parseFloat, isFinite,
      document: {
        title: 'Hardening Test',
        documentElement: { scrollHeight: 1000 },
        body: bodyEl,
        querySelectorAll: () => [],
      },
      location: { href: 'https://hardening.example.test/' },
    };
    sWin.window = sWin;
    const sCtx = vm.createContext(sWin);
    vm.runInContext(`${domSnapshotInjected.toString()}\nglobalThis.domSnapshotInjected = domSnapshotInjected;`, sCtx);

    // 1a. P0-06: Sensitive OTP contenteditable MUST be redacted from BOTH elements[] AND aggregated pageText
    const sOtp = sCtx.domSnapshotInjected({
      includeText: true,
      maxChars: 4000,
      snapshotSeq: 1,
      attemptSeq: 0,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_otp1',
    });
    assert.ok(!sOtp.text.includes('TEST_OTP_123'), `OTP leaked into pageText: ${sOtp.text}`);
    assert.ok(sOtp.text.includes('Visible Order #42'), `Public text missing from pageText: ${sOtp.text}`);
    const otpSnapEl = sOtp.elements.find((e) => e.tag === 'div');
    assert.equal(otpSnapEl?.value, undefined, 'Sensitive contenteditable value must be omitted');

    // 1b. P0-04: Monotonic (hubSessionEpoch, snapshotSeq, attemptSeq) prevents same-seq ref hijacking
    currentButtons = [fallbackBtn];
    const sFallback = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 105,
      attemptSeq: 1,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_fallback',
    });
    assert.equal(sFallback.staleOutOfOrder, undefined);
    assert.equal(sWin.__agySnapState.activeSnapId, 'cs_fallback');
    assert.equal(sWin.__agySnapState.refs.get('e1').el, fallbackBtn);

    // Late allFrames attemptSeq=0 with SAME snapshotSeq=105 MUST be rejected & MUST NOT overwrite refs!
    currentButtons = [lateBtn];
    const sLateSameSeq = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 105,
      attemptSeq: 0,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_late_allframes',
    });
    assert.equal(sLateSameSeq.staleOutOfOrder, true, 'Late attemptSeq=0 MUST be rejected as staleOutOfOrder');
    assert.equal(sWin.__agySnapState.activeSnapId, 'cs_fallback', 'Active snapshotId MUST remain cs_fallback');
    assert.equal(sWin.__agySnapState.refs.get('e1').el, fallbackBtn, 'Active refs MUST NOT be hijacked by late allFrames');

    // Duplicate replay of exact same (105, 1) MUST also be rejected
    const sDup = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 105,
      attemptSeq: 1,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_dup',
    });
    assert.equal(sDup.staleOutOfOrder, true);
    assert.equal(sWin.__agySnapState.activeSnapId, 'cs_fallback');

    // Newer concurrent seq=106 advances watermark; late fallback seq=105 attempt=2 MUST be rejected
    const s106 = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 106,
      attemptSeq: 0,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_106',
    });
    assert.equal(s106.staleOutOfOrder, undefined);
    const sLateFallback = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 105,
      attemptSeq: 2,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_105_fb2',
    });
    assert.equal(sLateFallback.staleOutOfOrder, true);
    assert.equal(sWin.__agySnapState.activeSnapId, 'cs_106');

    // Cross-session: newer Hub session B supersedes A; late A (same or lower epoch) MUST be rejected!
    const sHubB = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 1,
      attemptSeq: 0,
      hubSessionId: 'hub-B',
      hubSessionEpoch: 2000,
      forcedSnapshotId: 'cs_hubB',
    });
    assert.equal(sHubB.staleOutOfOrder, undefined);
    const sLateHubA = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 999,
      attemptSeq: 0,
      hubSessionId: 'hub-A',
      hubSessionEpoch: 1000,
      forcedSnapshotId: 'cs_late_hubA',
    });
    assert.equal(sLateHubA.staleOutOfOrder, true, 'Superseded hub-A MUST NOT reset watermark or hijack hub-B');
    const sUnseenOldHub = sCtx.domSnapshotInjected({
      includeText: false,
      snapshotSeq: 1,
      attemptSeq: 0,
      hubSessionId: 'hub-older-unseen',
      hubSessionEpoch: 500,
      forcedSnapshotId: 'cs_older_unseen',
    });
    assert.equal(sUnseenOldHub.staleOutOfOrder, true, 'Unseen lower-epoch session MUST be rejected');
    assert.equal(sWin.__agySnapState.activeSnapId, 'cs_hubB');

    // 1c. P1-08: Bounded multi-root opts.selector (length cap, syntax error, ancestor dedupe, >20 truncation)
    const tooLongRes = sCtx.domSnapshotInjected({ selector: 'a'.repeat(513), includeText: false });
    assert.match(String(tooLongRes.error || ''), /INVALID_SELECTOR/);

    const childSection = makeRealishEl({ tagName: 'DIV', childNodes: [makeTextNode('InsideChild')] });
    const parentSection = makeRealishEl({ tagName: 'SECTION', childNodes: [makeTextNode('ParentPrefix '), childSection] });
    const extraRoots = Array.from({ length: 24 }, (_, idx) => makeRealishEl({
      tagName: 'ARTICLE',
      childNodes: [makeTextNode(`Card-${idx}`)],
    }));
    sWin.document.querySelectorAll = (sel) => {
      if (sel === '.dedupe') return [parentSection, childSection];
      if (sel === '.many') return extraRoots;
      if (sel === '[invalid') throw new Error('SyntaxError');
      return [];
    };
    const badSyntax = sCtx.domSnapshotInjected({ selector: '[invalid', includeText: false });
    assert.match(String(badSyntax.error || ''), /INVALID_SELECTOR/);

    const dedupeRes = sCtx.domSnapshotInjected({ selector: '.dedupe', includeText: true, maxChars: 2000 });
    assert.equal(dedupeRes.matchedRootsCount, 1, 'Descendant root covered by ancestor MUST be deduplicated');
    assert.equal(dedupeRes.text.split('InsideChild').length - 1, 1, 'Child text MUST NOT be duplicated');

    const manyRes = sCtx.domSnapshotInjected({ selector: '.many', includeText: true, maxChars: 4000 });
    assert.equal(manyRes.matchedRootsCount, 20, 'Visible roots MUST cap at 20');
    assert.equal(manyRes.truncated, true);
    assert.equal(manyRes.truncatedReason, 'max_roots_exceeded');
  }

  // ===========================================================================
  // 2. P1-06 + P0-06: domInteractInjected & domBatchInjected safe press_key + container extract redaction
  // ===========================================================================
  {
    class MockKeyboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.key = init.key || '';
        this.code = init.code || '';
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
        this.defaultPrevented = false;
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
    }
    const formSubmits = [];
    const mockForm = { requestSubmit() { formSubmits.push('submit'); } };
    const activeInput = makeRealishEl({ tagName: 'INPUT', type: 'text', value: 'hello', form: mockForm });
    const preventedInput = makeRealishEl({ tagName: 'INPUT', type: 'text', value: 'x', form: mockForm });
    preventedInput.addEventListener('keydown', (ev) => ev.preventDefault());
    const iframeEl = makeRealishEl({ tagName: 'IFRAME' });
    const otpChild = makeRealishEl({
      tagName: 'DIV',
      id: 'otp',
      isContentEditable: true,
      innerText: 'TEST_OTP_123',
      childNodes: [makeTextNode('TEST_OTP_123')],
    });
    const containerEl = makeRealishEl({
      tagName: 'DIV',
      id: 'card',
      innerText: 'Public Label TEST_OTP_123',
      childNodes: [makeRealishEl({ tagName: 'SPAN', innerText: 'Public Label', childNodes: [makeTextNode('Public Label')] }), otpChild],
    });
    const bodyEl = makeRealishEl({ tagName: 'BODY', childNodes: [activeInput, preventedInput, containerEl] });

    const iWin = {
      innerWidth: 800,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
      getComputedStyle: (el) => el?.style || { display: 'block', visibility: 'visible', opacity: '1' },
      setTimeout, clearTimeout, Date, Math, Promise, Map, Set, Array, Number, String, Boolean, Object, RegExp, parseFloat, isFinite,
      KeyboardEvent: MockKeyboardEvent,
      Event: class { constructor(t) { this.type = t; } },
      MouseEvent: class { constructor(t) { this.type = t; } },
      PointerEvent: class { constructor(t) { this.type = t; } },
      InputEvent: class { constructor(t) { this.type = t; } },
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      __agySnapState: { docId: 'doc_live_1', activeSnapId: 'cs_1', refs: new Map() },
      document: {
        activeElement: activeInput,
        body: bodyEl,
        documentElement: makeRealishEl({ tagName: 'HTML' }),
        querySelector(sel) {
          if (sel === '#in') return activeInput;
          if (sel === '#prev') return preventedInput;
          if (sel === '#card') return containerEl;
          return null;
        },
        querySelectorAll: () => [],
      },
    };
    iWin.window = iWin;
    const iCtx = vm.createContext(iWin);
    vm.runInContext(
      `${domInteractInjected.toString()}\n${domBatchInjected.toString()}\nglobalThis.domInteractInjected = domInteractInjected;\nglobalThis.domBatchInjected = domBatchInjected;`,
      iCtx
    );

    // 2a. Targetless press_key: dispatches to activeElement, ZERO scroll, ZERO focus steal, ZERO implicit form.requestSubmit!
    const tkRes = await iCtx.domInteractInjected({ action: 'press_key', value: 'Enter', documentId: 'doc_live_1' });
    assert.equal(tkRes.ok, true);
    assert.equal(tkRes.targetMode, 'active_element');
    assert.equal(activeInput.events.map((e) => e.type).join(','), 'keydown,keypress,keyup');
    assert.equal(activeInput.scrolled, 0, 'Targetless press_key must NOT scroll');
    assert.equal(activeInput.focused, 0, 'Targetless press_key must NOT steal focus');
    assert.equal(formSubmits.length, 0, 'Targetless Enter MUST NOT implicitly call form.requestSubmit()');

    // 2b. Targeted Enter: submits only when keydown NOT defaultPrevented
    const tPrev = await iCtx.domInteractInjected({ action: 'press_key', selector: '#prev', value: 'Enter' });
    assert.equal(tPrev.ok, true);
    assert.equal(formSubmits.length, 0, 'defaultPrevented keydown MUST block form.requestSubmit()');
    const tSub = await iCtx.domInteractInjected({ action: 'press_key', selector: '#in', value: 'Enter' });
    assert.equal(tSub.ok, true);
    assert.equal(formSubmits.length, 1, 'Targeted non-prevented Enter submits form');

    // 2c. Mismatched documentId fails closed on targetless press_key
    const badDocInteract = await iCtx.domInteractInjected({ action: 'press_key', value: 'Escape', documentId: 'doc_stale' });
    assert.match(String(badDocInteract.error || ''), /STALE_REF/);

    // 2d. activeElement === IFRAME fails closed with IFRAME_FOCUS_TARGET_REQUIRED
    iWin.document.activeElement = iframeEl;
    const iframeErr = await iCtx.domInteractInjected({ action: 'press_key', value: 'Escape' });
    assert.match(String(iframeErr.error || ''), /IFRAME_FOCUS_TARGET_REQUIRED/);
    iWin.document.activeElement = activeInput;

    // 2e. Explicit empty/null selector MUST return INVALID_PARAMS (never targetless)
    for (const badSel of [null, '', '   ']) {
      const rSel = await iCtx.domInteractInjected({ action: 'press_key', selector: badSel, value: 'Escape' });
      assert.match(String(rSel.error || ''), /INVALID_PARAMS/, `selector=${JSON.stringify(badSel)} must fail with INVALID_PARAMS`);
    }

    // 2f. Targetless click MUST return INVALID_PARAMS (never selector="undefined")
    const noTargetClick = await iCtx.domInteractInjected({ action: 'click' });
    assert.match(String(noTargetClick.error || ''), /INVALID_PARAMS/);
    assert.ok(!String(noTargetClick.error || '').includes('selector="undefined"'));

    // 2g. Batch targetless press_key inherits top-level documentId inside if_text, and container extract redacts nested OTP!
    const batchStaleNested = await iCtx.domBatchInjected({
      documentId: 'doc_stale',
      steps: [{
        action: 'if_text',
        selector: '#card',
        contains: 'Public Label',
        thenSteps: [{ action: 'press_key', value: 'Escape' }],
      }],
    });
    assert.equal(batchStaleNested.ok, false);
    assert.match(String(batchStaleNested.results?.[0]?.error || ''), /STALE_REF/);

    const batchOk = await iCtx.domBatchInjected({
      documentId: 'doc_live_1',
      steps: [
        { action: 'extract', selector: '#card', saveAs: 'cardText' },
        { action: 'sleep', ms: 20 },
        { action: 'wait', ms: 15 },
        { action: 'press_key', value: 'Escape' },
      ],
    });
    assert.equal(batchOk.ok, true, `batchOk failed: ${JSON.stringify(batchOk)}`);
    assert.equal(batchOk.vars?.cardText, 'Public Label', 'Container extract MUST redact nested sensitive OTP element');
    assert.ok(!String(batchOk.vars?.cardText || '').includes('TEST_OTP_123'));
    assert.equal(batchOk.results?.[1]?.action, 'sleep');
    assert.equal(batchOk.results?.[1]?.requestedMs, 20);
    assert.equal(batchOk.results?.[2]?.action, 'sleep');
    assert.equal(batchOk.results?.[2]?.aliasOf, 'sleep');

    // 2g-ii. v1.0.3: chrome_batch sleep bounds + unknown action MUST fail with Unknown batch action (never misleading ref/selector error)
    const batchBadSleep = await iCtx.domBatchInjected({
      documentId: 'doc_live_1',
      steps: [{ action: 'sleep', ms: 25000 }],
    });
    assert.equal(batchBadSleep.ok, false);
    assert.match(String(batchBadSleep.results?.[0]?.error || ''), /INVALID_PARAMS.*1 and 10000/);

    const batchUnknownAct = await iCtx.domBatchInjected({
      documentId: 'doc_live_1',
      steps: [{ action: 'nonexistent_op' }],
    });
    assert.equal(batchUnknownAct.ok, false);
    assert.match(String(batchUnknownAct.results?.[0]?.error || ''), /Unknown batch action: "nonexistent_op"/);
    assert.ok(!String(batchUnknownAct.results?.[0]?.error || '').includes('requires either "ref" or "selector"'));

    // 2g-iii. v1.0.5: domInteractInjected(wait_for) clamps poll sleep to remaining deadline
    const waitT0 = Date.now();
    const waitRes = await iCtx.domInteractInjected({
      action: 'wait_for',
      value: '__NEVER_PRESENT_V105__',
      timeoutMs: 65,
    });
    const waitElapsed = Date.now() - waitT0;
    assert.match(String(waitRes?.error || ''), /Timed out after 65ms waiting for __NEVER_PRESENT_V105__/);
    assert.ok(waitElapsed < 220, `wait_for sleep must clamp to deadline (elapsed=${waitElapsed}ms)`);

    // 2h. v1.0.2: Zero-hijack background paste_clipboard (text, prevented text, image, file input, documentId & iframe guards)
    class MockDataTransfer {
      constructor() {
        this._map = new Map();
        this._items = [];
        this.files = [];
        this.items = {
          add: (f) => {
            this._items.push(f);
            this.files.push(f);
          },
          get length() { return 0; },
        };
      }
      setData(k, v) { this._map.set(k, String(v)); }
      getData(k) { return this._map.get(k) || ''; }
    }
    class MockClipboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
        this.composed = Boolean(init.composed);
        this.clipboardData = init.clipboardData || null;
        this.defaultPrevented = false;
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
    }
    class MockFile {
      constructor(parts, name, opts = {}) {
        this.parts = parts;
        this.name = name;
        this.type = opts.type || '';
      }
    }
    iWin.DataTransfer = MockDataTransfer;
    iWin.ClipboardEvent = MockClipboardEvent;
    iWin.File = MockFile;
    iWin.atob = (b64) => Buffer.from(b64, 'base64').toString('binary');

    const pasteInput = makeRealishEl({ tagName: 'INPUT', type: 'text', value: 'pre-' });
    const pastePrevented = makeRealishEl({ tagName: 'INPUT', type: 'text', value: 'stay' });
    pastePrevented.addEventListener('paste', (ev) => ev.preventDefault());
    const pasteFileInput = makeRealishEl({ tagName: 'INPUT', type: 'file', value: '' });
    const prevQs = iWin.document.querySelector;
    iWin.document.querySelector = (sel) => {
      if (sel === '#paste-in') return pasteInput;
      if (sel === '#paste-prev') return pastePrevented;
      if (sel === '#paste-file') return pasteFileInput;
      return prevQs(sel);
    };

    // Text paste falls back to inserting text when paste event is not prevented, and NEVER echoes secret text
    const textPasteRes = await iCtx.domInteractInjected({
      action: 'paste_clipboard',
      selector: '#paste-in',
      _clipboardPayload: { kind: 'text', text: 'SECRET_CLIP_VALUE_42', byteLength: 20 },
    });
    assert.equal(textPasteRes.ok, true);
    assert.equal(textPasteRes.pastedKind, 'text');
    assert.equal(textPasteRes.textLength, 20);
    assert.equal(pasteInput.value, 'pre-SECRET_CLIP_VALUE_42');
    assert.ok(!JSON.stringify(textPasteRes).includes('SECRET_CLIP_VALUE_42'), 'paste_clipboard MUST NOT echo raw clipboard text');

    // Prevented text paste respects preventDefault and does NOT double-insert
    const preventedPasteRes = await iCtx.domInteractInjected({
      action: 'paste_clipboard',
      selector: '#paste-prev',
      _clipboardPayload: { kind: 'text', text: 'SHOULD_NOT_APPEND', byteLength: 17 },
    });
    assert.equal(preventedPasteRes.ok, true);
    assert.equal(preventedPasteRes.defaultPrevented, true);
    assert.equal(pastePrevented.value, 'stay', 'defaultPrevented paste MUST NOT fall back to mutating value');

    // Image paste decodes base64 into File + dispatches ClipboardEvent('paste') and sets files on <input type="file">
    const imgPasteRes = await iCtx.domInteractInjected({
      action: 'paste_clipboard',
      selector: '#paste-file',
      _clipboardPayload: {
        kind: 'image',
        mimeType: 'image/png',
        fileName: 'shot.png',
        base64: Buffer.from([137, 80, 78, 71]).toString('base64'),
        byteLength: 4,
      },
    });
    assert.equal(imgPasteRes.ok, true);
    assert.equal(imgPasteRes.pastedKind, 'image');
    assert.equal(imgPasteRes.byteLength, 4);
    assert.equal(pasteFileInput.files?.length, 1);
    assert.equal(pasteFileInput.files[0].name, 'shot.png');
    assert.ok(pasteFileInput.events.some((e) => e.type === 'paste' && e.clipboardData?.files?.length === 1));

    // Stale documentId & IFRAME activeElement fail closed on targetless paste_clipboard
    const stalePaste = await iCtx.domInteractInjected({
      action: 'paste_clipboard',
      documentId: 'doc_stale',
      _clipboardPayload: { kind: 'text', text: 'abc', byteLength: 3 },
    });
    assert.match(String(stalePaste.error || ''), /STALE_REF/);

    iWin.document.activeElement = iframeEl;
    const iframePaste = await iCtx.domInteractInjected({
      action: 'paste_clipboard',
      _clipboardPayload: { kind: 'text', text: 'abc', byteLength: 3 },
    });
    assert.match(String(iframePaste.error || ''), /IFRAME_FOCUS_TARGET_REQUIRED/);
    iWin.document.activeElement = activeInput;

    // Invalid prefer in readLocalClipboardForPaste fails closed with INVALID_PARAMS
    assert.throws(
      () => readLocalClipboardForPaste({ prefer: 'binary' }),
      /INVALID_PARAMS/
    );
  }

  // ===========================================================================
  // 3. P0-03 + P0-04 + P0-05: Real chrome-extension/background.js VM checks
  // ===========================================================================
  {
    const bgSrc = inlineExtensionBackgroundSource();
    let detachCalls = 0;
    const sentCdpMethods = [];
    const windowUpdateCalls = [];
    const tabUpdateCalls = [];
    let liveVp = { dpr: 2, scrollX: 0, scrollY: 0, width: 1280, height: 800, url: 'https://a.test/', docId: 'doc_1' };
    let resolveHangingEval = null;
    let allFramesCallCount = 0;
    const bgCtx = vm.createContext({
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      TextEncoder,
      TextDecoder,
      WebSocket: { OPEN: 1, CONNECTING: 0 },
      navigator: { userAgent: 'test' },
      crypto: { randomUUID: () => 'u-v101', getRandomValues: (a) => a },
      chrome: {
        runtime: {
          id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          getURL: (p) => `chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/${p}`,
          getManifest: () => ({ version: '1.0.5' }),
          onStartup: { addListener: () => {} },
          onInstalled: { addListener: () => {} },
          onMessage: { addListener: () => {} },
        },
        storage: { local: { get: async () => ({ agyAgentPaused: false }), set: async () => {} } },
        alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, onClicked: { addListener: () => {} } },
        tabs: {
          onCreated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
          query: async () => [],
          get: async (tid) => ({ id: tid, active: false, windowId: 1, width: 1280, height: 800, url: liveVp.url }),
          update: async (tid, opts) => {
            tabUpdateCalls.push({ tid, opts });
            return { id: tid, active: true, windowId: 9, title: 'Tab', url: liveVp.url };
          },
        },
        windows: {
          onFocusChanged: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
          getAll: async () => [],
          update: async (wid, opts) => {
            windowUpdateCalls.push({ wid, opts });
            return { id: wid, focused: Boolean(opts?.focused) };
          },
        },
        scripting: {
          executeScript: async ({ target, world, func, args }) => {
            if (world === 'MAIN' && typeof func === 'function') {
              return [{ frameId: 0, result: await func(...(args || [])) }];
            }
            // Viewport probe
            if (!args || args.length === 0) {
              return [{ frameId: 0, result: { ...liveVp } }];
            }
            // Snapshot test: stall allFrames:true, succeed main-frame [0]
            if (target?.allFrames === true) {
              allFramesCallCount += 1;
              return await new Promise(() => {}); // Never resolves (simulates hung iframe)
            }
            if (Array.isArray(target?.frameIds) && target.frameIds[0] === 0) {
              const opt = args[0] || {};
              return [{
                frameId: 0,
                result: {
                  snapshotId: opt.forcedSnapshotId || 'cs_main_fb',
                  documentId: 'doc_main_1',
                  title: 'Main Page',
                  url: liveVp.url,
                  viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 1000 },
                  elementCount: 1,
                  elements: [{ ref: `@${opt.forcedSnapshotId}:e1`, tag: 'button', label: 'OK' }],
                  text: 'Main Page',
                  _attemptSeq: opt.attemptSeq,
                },
              }];
            }
            return [{ frameId: 0, result: { ok: true } }];
          },
        },
        debugger: {
          attach: async () => {},
          detach: async () => { detachCalls += 1; },
          sendCommand: async (_target, method, _params) => {
            sentCdpMethods.push(method);
            if (method === 'Runtime.evaluate') {
              return await new Promise((resolve) => { resolveHangingEval = resolve; });
            }
            return {};
          },
          onEvent: { addListener: () => {} },
          onDetach: { addListener: () => {} },
        },
      },
    });
    vm.runInContext(`${bgSrc}\nglobalThis.__exec = executeCommand;\nglobalThis.__leases = debuggerLeases;\nglobalThis.__bridgeConfig = BRIDGE_CONFIG;`, bgCtx);

    // 3a. P0-03: eval timeout preserves active dialog hold, never calls Runtime.terminateExecution, blocks concurrent eval with EVAL_BUSY
    await bgCtx.__exec('dialog', { tabId: 77, action: 'watch' });
    assert.equal(bgCtx.__leases.hasHold(77, 'dialog'), true);
    const evalTimeoutPromise = bgCtx.__exec('eval', { tabId: 77, expression: 'new Promise(()=>{})', timeoutMs: 500 });
    await assert.rejects(
      () => bgCtx.__exec('eval', { tabId: 77, expression: '1+1', timeoutMs: 500 }),
      /EVAL_BUSY/
    );
    await assert.rejects(
      () => evalTimeoutPromise,
      /EVAL_TIMEOUT.*executionState="unknown".*retrySafe=false/
    );
    assert.equal(detachCalls, 0, 'eval timeout MUST NOT detach shared debugger lease while dialog hold is active');
    assert.equal(bgCtx.__leases.hasHold(77, 'dialog'), true, 'dialog hold MUST remain intact after eval timeout');
    assert.ok(!sentCdpMethods.includes('Runtime.terminateExecution'), 'Must NOT call unconditional Runtime.terminateExecution');
    // Settle the hanging mock eval promise to clear activeEvalByTab cleanly
    resolveHangingEval?.({ result: { type: 'undefined' } });
    await new Promise((r) => setTimeout(r, 20));

    // 3b. P0-04: allFrames:true timeout degrades monotonically to main frame with attemptSeq=1 & partialFrames=true
    const fbSnap = await bgCtx.__exec('snapshot', {
      tabId: 77,
      allFrames: true,
      allFramesTimeoutMs: 500,
      snapshotSeq: 42,
      hubSessionId: 'hub-vm',
      hubSessionEpoch: 5000,
    });
    assert.equal(allFramesCallCount, 1);
    assert.equal(fbSnap.partialFrames, true);
    assert.equal(fbSnap.requestedAllFrames, true);
    assert.equal(fbSnap.effectiveAllFrames, false);
    assert.equal(fbSnap.framesFallbackReason, 'allFrames_timeout_500ms');
    assert.equal(fbSnap._attemptSeq, 1, 'Main-frame fallback MUST use attemptSeq=1');
    assert.equal(fbSnap.frameCount, 1);
    assert.deepEqual(Object.keys(fbSnap.frameDocs), ['0']);

    // 3c. P0-05: click_point rejects drifted expectedState with ZERO Input.dispatchMouseEvent calls
    const beforeMouseCount = sentCdpMethods.filter((m) => m === 'Input.dispatchMouseEvent').length;
    liveVp = { ...liveVp, docId: 'doc_navigated_2' };
    await assert.rejects(
      () => bgCtx.__exec('interact', {
        tabId: 77,
        action: 'click_point',
        x: 50,
        y: 50,
        expectedState: { docId: 'doc_1', url: 'https://a.test/', scrollX: 0, scrollY: 0, width: 1280, height: 800, dpr: 2, deadlineEpochMs: Date.now() + 5000 },
      }),
      /OCR_TARGET_CHANGED/
    );
    await assert.rejects(
      () => bgCtx.__exec('interact', {
        tabId: 77,
        action: 'click_point',
        x: 50,
        y: 50,
        expectedState: { docId: 'doc_navigated_2', url: 'https://a.test/', scrollX: 0, scrollY: 0, width: 1280, height: 800, dpr: 2, deadlineEpochMs: Date.now() - 10 },
      }),
      /OCR_CLICK_DEADLINE_EXCEEDED/
    );
    const afterMouseCount = sentCdpMethods.filter((m) => m === 'Input.dispatchMouseEvent').length;
    assert.equal(afterMouseCount, beforeMouseCount, 'Rejected expectedState MUST dispatch ZERO mouse events');

    // 3d. v1.0.2 + v1.0.3: activate_tab defaults to focusWindow:false (zero foreground hijack) and warns when focusWindow:true is passed
    const silentAct = await bgCtx.__exec('activate_tab', { tabId: 77 });
    assert.equal(silentAct.focusedWindow, false);
    assert.equal(silentAct.foregroundWarning, undefined);
    assert.equal(tabUpdateCalls.length, 1);
    assert.equal(windowUpdateCalls.length, 0, 'activate_tab default MUST NOT call chrome.windows.update(focused:true)');

    const loudAct = await bgCtx.__exec('activate_tab', { tabId: 77, focusWindow: true });
    assert.equal(loudAct.focusedWindow, true);
    assert.match(String(loudAct.foregroundWarning || ''), /focusWindow:true pulled Chrome/);
    assert.equal(windowUpdateCalls.length, 1);
    assert.equal(windowUpdateCalls[0].wid, 9);
    assert.equal(windowUpdateCalls[0].opts?.focused, true);

    // 3e. v1.0.3: chrome_eval auto-fallback to chrome.scripting MAIN world when another extension blocks chrome.debugger.attach
    const origAttach = bgCtx.chrome.debugger.attach;
    bgCtx.chrome.debugger.attach = async () => {
      throw new Error('Cannot access a chrome-extension:// URL of different extension');
    };
    // Without localEvalMainWorldFn: preserves original DEBUGGER_BLOCKED_BY_OTHER_EXTENSION
    delete bgCtx.__bridgeConfig.localEvalMainWorldFn;
    await assert.rejects(
      () => bgCtx.__exec('eval', { tabId: 88, expression: '1 + 2', timeoutMs: 2000 }),
      /DEBUGGER_BLOCKED_BY_OTHER_EXTENSION/
    );
    // With localEvalMainWorldFn: recovers transparently via scripting_main_fallback
    bgCtx.__bridgeConfig.localEvalMainWorldFn = async (expr) => {
      if (expr === '__SIMULATE_CSP__') {
        return { ok: false, cspBlocked: true, error: "Refused to evaluate a string as JavaScript ('unsafe-eval')" };
      }
      return { ok: true, value: { sum: 3, expr }, type: 'object' };
    };
    const fbEval = await bgCtx.__exec('eval', { tabId: 88, expression: '1 + 2', timeoutMs: 2000 });
    assert.equal(fbEval.executionBackend, 'scripting_main_fallback');
    assert.equal(fbEval.value?.sum, 3);
    assert.match(String(fbEval.warning || ''), /chrome\.scripting fallback/);

    // When page CSP also blocks unsafe-eval: surfaces combined DEBUGGER_BLOCKED_BY_OTHER_EXTENSION + CSP message without double-wrapping
    await assert.rejects(
      () => bgCtx.__exec('eval', { tabId: 88, expression: '__SIMULATE_CSP__', timeoutMs: 2000 }),
      (err) => {
        const msg = String(err?.message || err);
        assert.match(msg, /DEBUGGER_BLOCKED_BY_OTHER_EXTENSION[\s\S]*blocked by page CSP/);
        assert.equal(msg.split('DEBUGGER_BLOCKED_BY_OTHER_EXTENSION:').length - 1, 1, `Must not double-wrap error: ${msg}`);
        return true;
      }
    );
    bgCtx.chrome.debugger.attach = origAttach;

    // 3f. v1.0.5: daily_telemetry_audit.mjs cleanly separates NullG tool_fault vs page_or_caller noise
    const faultTimeout = detectToolError(
      { status: 'ERROR', content: 'Encountered error in step execution: Extension action "interact" timed out after 20000ms on prof-1.' },
      'chrome_interact'
    );
    assert.equal(faultTimeout.code, 'EXTENSION_ACTION_TIMEOUT');
    assert.equal(faultTimeout.classification, 'tool_fault');

    const faultMismatch = detectToolError(
      { status: 'ERROR', content: 'Encountered error in step execution: FOREGROUND_MISMATCH: failed to flash-focus target app' },
      'desktop_mouse'
    );
    assert.equal(faultMismatch.code, 'FOREGROUND_MISMATCH');
    assert.equal(faultMismatch.classification, 'tool_fault');

    const sigWait = detectToolError(
      { status: 'ERROR', content: 'Encountered error in step execution: Timed out after 15000ms waiting for Demo (present)' },
      'chrome_interact'
    );
    assert.equal(sigWait.code, 'WAIT_FOR_TIMEOUT');
    assert.equal(sigWait.classification, 'page_or_caller');

    const sigRoot = detectToolError(
      { status: 'DONE', content: '{"tabId": 1, "elements": [], "error": "Root selector not found: main"}' },
      'chrome_snapshot'
    );
    assert.equal(sigRoot.code, 'ROOT_SELECTOR_NOT_FOUND');
    assert.equal(sigRoot.classification, 'page_or_caller');

    const sigCspEval = detectToolError(
      { status: 'ERROR', content: 'Encountered error in step execution: DEBUGGER_BLOCKED_BY_OTHER_EXTENSION: ... (MAIN-world chrome.scripting fallback was also blocked by page CSP: unsafe-eval)' },
      'chrome_eval'
    );
    assert.equal(sigCspEval.code, 'CSP_AND_OTHER_EXT_EVAL_BLOCK');
    assert.equal(sigCspEval.classification, 'page_or_caller');

    const sigCallerJs = detectToolError(
      { status: 'ERROR', content: "Encountered error in step execution: TypeError: Cannot read properties of undefined (reading 'includes') at <anonymous>:5:10" },
      'chrome_eval'
    );
    assert.equal(sigCallerJs.code, 'CALLER_EVAL_EXCEPTION');
    assert.equal(sigCallerJs.classification, 'page_or_caller');
  }

  // ===========================================================================
  // 4. P0-05 + P1-04: ocr_client.mjs queue cap, generation isolation, abort, shutdown, env validation
  // ===========================================================================
  if (process.platform === 'darwin') {
    const mockWorkerPath = path.join(tempRoot, 'mock_ocr_worker.sh');
    fs.writeFileSync(
      mockWorkerPath,
      [
        '#!/usr/bin/env node',
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.cmd === "quit") process.exit(0);',
        '  const delayMs = req.query === "SLOW" ? 400 : 10;',
        '  setTimeout(() => {',
        '    process.stdout.write(JSON.stringify({ ok: true, items: [{ text: req.query || "OK", centerX: 50, centerY: 50, confidence: 0.99 }], ocrMs: delayMs, revision: 2, workerPid: process.pid }) + "\\n");',
        '  }, delayMs);',
        '});',
      ].join('\n'),
      { mode: 0o755 }
    );
    const prevWorkerBin = process.env.NULLG_OCR_WORKER_BIN;
    const prevOcrTo = process.env.NULLG_OCR_TIMEOUT_MS;
    process.env.NULLG_OCR_WORKER_BIN = mockWorkerPath;
    delete process.env.NULLG_OCR_TIMEOUT_MS;
    const client = createLocalOcrClient({ maxQueue: 2 });
    try {
      const dummyPng = Buffer.from([137, 80, 78, 71]);
      // 4a. Cold start -> warm reuse
      const rCold = await client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'A' });
      assert.equal(rCold.workerReused, false);
      const rWarm = await client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'B' });
      assert.equal(rWarm.workerReused, true);
      assert.equal(rWarm.workerPid, rCold.workerPid);

      // 4b. Queue depth cap (maxQueue=2 -> 3rd concurrent request fails immediately with OCR_BUSY)
      const p1 = client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'SLOW' });
      const p2 = client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'B' });
      await assert.rejects(
        () => client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'OVERFLOW' }),
        /OCR_BUSY/
      );
      await Promise.all([p1, p2]);

      // 4c. Abort mid-OCR kills old worker & next call spawns fresh generation cleanly (old exit never kills new gen)
      const ac = new AbortController();
      const pAbort = client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'SLOW', signal: ac.signal });
      setTimeout(() => ac.abort(), 50);
      await assert.rejects(() => pAbort, /CANCELLED/);
      const rAfterAbort = await client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'FRESH' });
      assert.equal(rAfterAbort.ok, true);
      assert.equal(rAfterAbort.workerReused, false, 'Fresh worker generation must spawn after abort teardown');

      // 4d. Strict env validation for NULLG_OCR_TIMEOUT_MS
      process.env.NULLG_OCR_TIMEOUT_MS = '500';
      await assert.rejects(
        () => client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'X' }),
        /INVALID_ENV/
      );
      process.env.NULLG_OCR_TIMEOUT_MS = 'notanumber';
      await assert.rejects(
        () => client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'X' }),
        /INVALID_ENV/
      );
      delete process.env.NULLG_OCR_TIMEOUT_MS;

      // 4e. shutdown() prevents respawn
      client.shutdown();
      await assert.rejects(
        () => client.runOcrOnBuffer(dummyPng, { logicalW: 100, logicalH: 100, query: 'AFTER' }),
        /OCR_CLIENT_SHUTDOWN/
      );
    } finally {
      client.shutdown();
      if (prevWorkerBin === undefined) delete process.env.NULLG_OCR_WORKER_BIN;
      else process.env.NULLG_OCR_WORKER_BIN = prevWorkerBin;
      if (prevOcrTo === undefined) delete process.env.NULLG_OCR_TIMEOUT_MS;
      else process.env.NULLG_OCR_TIMEOUT_MS = prevOcrTo;
    }
  }

  // ===========================================================================
  // 5. Hub E2E: partialFrames diff safety, observe budget exhaustion, storeBuild eval block, zero-late-click ocr_click
  // ===========================================================================
  {
    const tokV101 = `tok-v101-hardening-${'0'.repeat(48)}`;
    const hub = createBridgeHub({ port: 0, secret: { port: 0, token: tokV101 } });
    const startedPort = await hub.start();
    const clickCommandsReceived = [];
    const focusCommandsReceived = [];
    let snapCallNum = 0;
    const connectMockExt = async (port, token, { browserId, tabs, storeBuild = false, onCommand }) => {
      const ws = await connectMaskedWsClient({
        port,
        headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`welcome timeout for ${browserId}`)), 3000);
        ws.onMessage(async (raw) => {
          const msg = JSON.parse(raw);
          if (msg.type === 'welcome') {
            clearTimeout(timer);
            resolve();
            return;
          }
          if (msg.type === 'command') {
            try {
              const result = await onCommand(msg);
              ws.sendJson({ type: 'response', reqId: msg.reqId, ok: true, result });
            } catch (err) {
              ws.sendJson({ type: 'response', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
            }
          }
        });
        ws.sendJson({
          type: 'hello',
          token,
          browserId,
          storeBuild,
          tabs,
          capabilities: ['cancel_batch_ack'],
        });
      });
      return ws;
    };
    const ext = await connectMockExt(startedPort, tokV101, {
      browserId: 'prof-v101',
      tabs: [{ id: 10, title: 'Test', url: 'https://v101.test/', active: true }],
      onCommand: async (msg) => {
        if (msg.action === 'snapshot') {
          snapCallNum += 1;
          if (snapCallNum === 1) {
            return {
              tabId: 10,
              snapshotId: 'cs_partial_1',
              documentId: 'doc_v101',
              title: 'Test',
              url: 'https://v101.test/',
              viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 1000 },
              allFrames: false,
              requestedAllFrames: true,
              effectiveAllFrames: false,
              partialFrames: true,
              framesFallbackReason: 'allFrames_timeout_12000ms',
              frameCount: 1,
              frames: [{ frameId: 0, documentId: 'doc_v101', url: 'https://v101.test/', title: 'Test', elementCount: 1, isTopFrame: true }],
              frameDocs: { '0': { documentId: 'doc_v101' } },
              elementCount: 1,
              elements: [{ ref: '@cs_partial_1:e1', tag: 'button', label: 'Save' }],
              text: 'Main Only',
            };
          }
          return {
            tabId: 10,
            snapshotId: `cs_full_${snapCallNum}`,
            documentId: 'doc_v101',
            title: 'Test',
            url: 'https://v101.test/',
            viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 1000 },
            allFrames: true,
            frameCount: 1,
            frames: [{ frameId: 0, documentId: 'doc_v101', url: 'https://v101.test/', title: 'Test', elementCount: 1, isTopFrame: true }],
            frameDocs: { '0': { documentId: 'doc_v101' } },
            elementCount: 1,
            elements: [{ ref: `@cs_full_${snapCallNum}:e1`, tag: 'button', label: 'Save' }],
            text: 'Main Only',
          };
        }
        if (msg.action === 'interact') {
          if (msg.params?.action === 'click_point') {
            clickCommandsReceived.push(msg.params);
          }
          if (msg.params?.action === 'wait_for' && msg.params?.value === '__DELAY_5200__') {
            // Verify Hub gives wait_for >5s headroom (old rawTimeout+5000 would expire at 5300ms for timeoutMs=300)
            await new Promise((r) => setTimeout(r, 5600));
            return { ok: true, action: 'wait_for', state: 'present', delayedHeadroomVerified: true };
          }
          return { ok: true, action: msg.params?.action };
        }
        if (msg.action === 'batch') {
          return { ok: true, maxDurationMs: msg.params?.maxDurationMs, steps: msg.params?.steps?.length || 0 };
        }
        if (msg.action === 'activate_tab' || msg.action === 'open_tab') {
          focusCommandsReceived.push({ action: msg.action, params: msg.params });
          return { ok: true, tabId: 10, focusedWindow: Boolean(msg.params?.focusWindow) };
        }
        if (msg.action === 'ocr_capture') {
          return {
            tabId: 10,
            dataBase64: Buffer.from([137, 80, 78, 71]).toString('base64'),
            format: 'png',
            clipOriginCss: { x: 0, y: 0 },
            clipWidthCss: 100,
            clipHeightCss: 100,
            cropped: false,
            captureState: { url: 'https://v101.test/', docId: 'doc_v101', scrollX: 0, scrollY: 0, width: 1280, height: 800, dpr: 2 },
          };
        }
        return { ok: true };
      },
    });
    const storeExt = await connectMockExt(startedPort, tokV101, {
      browserId: 'prof-store-v101',
      storeBuild: true,
      tabs: [{ id: 20, title: 'Store', url: 'https://store.test/', active: true }],
      onCommand: async () => ({ ok: true }),
    });
    const rpc = async (method, params, signal = undefined) => {
      const res = await fetch(`http://127.0.0.1:${startedPort}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Token': tokV101 },
        body: JSON.stringify({ method, params }),
        signal,
      });
      return await res.json();
    };
    try {
      // 5a. partialFrames snapshot fails closed on since:"latest" AND never becomes a baseline for next snapshot
      const pSnap = await rpc('snapshot', { browser: 'prof-v101', tabId: 10, allFrames: true, since: 'latest' });
      assert.equal(pSnap.ok, true);
      assert.equal(pSnap.result.partialFrames, true);
      assert.equal(pSnap.result.diff?.mode, 'full_fallback');
      assert.equal(pSnap.result.diff?.reason, 'partial_frames_fallback');

      // Ref from partialFrames snapshot MUST still be registered and usable
      const usePartialRef = await rpc('interact', { browser: 'prof-v101', tabId: 10, action: 'click', ref: '@cs_partial_1:e1' });
      assert.equal(usePartialRef.ok, true);

      // Subsequent snapshot with since:"latest" MUST also fall back cleanly (never diff against partial baseline!)
      const nextSnap = await rpc('snapshot', { browser: 'prof-v101', tabId: 10, allFrames: true, since: 'latest' });
      assert.equal(nextSnap.ok, true);
      assert.equal(nextSnap.result.diff?.mode, 'full_fallback');
      assert.equal(nextSnap.result.diff?.reason, 'partial_frames_fallback');

      // 5b. Store build MUST reject eval even when explicit timeoutMs is passed
      const storeEval = await rpc('eval', { browser: 'prof-store-v101', tabId: 20, expression: '1+1', timeoutMs: 5000 });
      assert.equal(storeEval.ok, false);
      assert.match(String(storeEval.error || ''), /EVAL_DISABLED_IN_STORE_BUILD/);

      // 5c. Invalid eval timeoutMs rejected cleanly with INVALID_PARAMS
      const badEvalTo = await rpc('eval', { browser: 'prof-v101', tabId: 10, expression: '1+1', timeoutMs: 100 });
      assert.equal(badEvalTo.ok, false);
      assert.match(String(badEvalTo.error || ''), /INVALID_PARAMS/);

      // 5d. P0-05: ocr_click aborted mid-OCR MUST dispatch ZERO click_point commands to extension!
      if (process.platform === 'darwin') {
        const slowOcrBin = path.join(tempRoot, 'mock_slow_ocr_e2e.sh');
        fs.writeFileSync(
          slowOcrBin,
          [
            '#!/usr/bin/env node',
            'const readline = require("node:readline");',
            'const rl = readline.createInterface({ input: process.stdin });',
            'rl.on("line", (line) => {',
            '  const req = JSON.parse(line);',
            '  if (req.cmd === "quit") process.exit(0);',
            '  setTimeout(() => {',
            '    process.stdout.write(JSON.stringify({ ok: true, items: [{ text: "Pay", centerX: 50, centerY: 50, confidence: 0.99 }], ocrMs: 500, revision: 2, workerPid: process.pid }) + "\\n");',
            '  }, 500);',
            '});',
          ].join('\n'),
          { mode: 0o755 }
        );
        const prevBin = process.env.NULLG_OCR_WORKER_BIN;
        process.env.NULLG_OCR_WORKER_BIN = slowOcrBin;
        try {
          const acOcr = new AbortController();
          const ocrPromise = rpc('interact', {
            browser: 'prof-v101',
            tabId: 10,
            action: 'ocr_click',
            query: 'Pay',
          }, acOcr.signal);
          setTimeout(() => acOcr.abort(), 120);
          await assert.rejects(() => ocrPromise);
          await new Promise((r) => setTimeout(r, 600));
          assert.equal(clickCommandsReceived.length, 0, 'Aborted ocr_click MUST dispatch ZERO late click_point commands');
        } finally {
          if (prevBin === undefined) delete process.env.NULLG_OCR_WORKER_BIN;
          else process.env.NULLG_OCR_WORKER_BIN = prevBin;
        }
      }
      // 5e. v1.0.4: persistent policy.json + env precedence + Hub /health.blockWindowFocus + Hub suppression
      {
        const prevCfgDir = process.env.AGY_CHROME_BRIDGE_CONFIG_DIR;
        const prevNullgCfgDir = process.env.NULLG_CHROME_BRIDGE_CONFIG_DIR;
        const prevBlock = process.env.NULLG_BLOCK_WINDOW_FOCUS;
        const prevLegacyBlock = process.env.AGY_BLOCK_WINDOW_FOCUS;
        const polCfgDir = path.join(tempRoot, 'v104-focus-policy-cfg');
        fs.mkdirSync(polCfgDir, { recursive: true });
        try {
          delete process.env.NULLG_CHROME_BRIDGE_CONFIG_DIR;
          process.env.AGY_CHROME_BRIDGE_CONFIG_DIR = polCfgDir;
          delete process.env.NULLG_BLOCK_WINDOW_FOCUS;
          delete process.env.AGY_BLOCK_WINDOW_FOCUS;

          // Default without policy.json: false
          assert.equal(loadChromePolicy().blockWindowFocus, false);
          assert.equal(isWindowFocusBlocked(), false);
          let h = await (await fetch(`http://127.0.0.1:${startedPort}/health`)).json();
          assert.equal(h.blockWindowFocus, false);

          // Enable via policy.json -> Hub enforces dynamically without restart
          const polFile = path.join(polCfgDir, 'policy.json');
          fs.writeFileSync(polFile, JSON.stringify({ blockWindowFocus: true }), { mode: 0o600 });
          assert.equal(isWindowFocusBlocked(), true);
          h = await (await fetch(`http://127.0.0.1:${startedPort}/health`)).json();
          assert.equal(h.blockWindowFocus, true);

          focusCommandsReceived.length = 0;
          const actSup = await rpc('activate_tab', { browser: 'prof-v101', tabId: 10, focusWindow: true });
          assert.equal(actSup.ok, true);
          assert.equal(actSup.result.focusWindowSuppressed, true);
          assert.equal(focusCommandsReceived.at(-1)?.action, 'activate_tab');
          assert.equal(focusCommandsReceived.at(-1)?.params?.focusWindow, false, 'Hub policy.json MUST rewrite activate_tab focusWindow:true -> false');

          const openSup = await rpc('open_tab', { browser: 'prof-v101', url: 'https://v101.test/', focusWindow: true });
          assert.equal(openSup.ok, true);
          assert.equal(openSup.result.focusWindowSuppressed, true);
          assert.equal(focusCommandsReceived.at(-1)?.action, 'open_tab');
          assert.equal(focusCommandsReceived.at(-1)?.params?.focusWindow, false, 'Hub policy.json MUST rewrite open_tab focusWindow:true -> false');

          // Corrupt policy.json MUST fail closed to blockWindowFocus:true
          fs.writeFileSync(polFile, '{corrupt-json', { mode: 0o600 });
          assert.equal(loadChromePolicy().blockWindowFocus, true);
          assert.equal(isWindowFocusBlocked(), true);

          // Explicit env NULLG_BLOCK_WINDOW_FOCUS=0 overrides policy.json
          process.env.NULLG_BLOCK_WINDOW_FOCUS = '0';
          assert.equal(isWindowFocusBlocked(), false);

          // 5f. v1.0.4: mcp_server.mjs client-side defense-in-depth when Hub has blockWindowFocus=false
          fs.writeFileSync(polFile, JSON.stringify({ blockWindowFocus: false }), { mode: 0o600 });
          fs.writeFileSync(
            path.join(polCfgDir, 'secret.json'),
            JSON.stringify({ port: startedPort, token: tokV101, createdAt: new Date().toISOString() }),
            { mode: 0o600 }
          );
          const chromeMcpScript = path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'mcp_server.mjs');
          const clientMcp = spawnMcpClient(process.execPath, [chromeMcpScript], {
            AGY_CHROME_BRIDGE_CONFIG_DIR: polCfgDir,
            AGY_CHROME_BRIDGE_NO_WARMUP: '1',
            NULLG_BLOCK_WINDOW_FOCUS: '1',
          });
          try {
            await clientMcp.request('initialize', { protocolVersion: '2024-11-05' });
            focusCommandsReceived.length = 0;
            const mcpAct = await clientMcp.request('tools/call', {
              name: 'chrome_activate_tab',
              arguments: { browser: 'prof-v101', tabId: 10, focusWindow: true },
            });
            assert.ok(!mcpAct.isError, `chrome_activate_tab failed: ${mcpAct.content?.[0]?.text}`);
            const mcpActJson = JSON.parse(mcpAct.content[0].text);
            assert.equal(mcpActJson.focusWindowSuppressed, true);
            assert.equal(focusCommandsReceived.at(-1)?.params?.focusWindow, false, 'mcp_server.mjs MUST enforce NULLG_BLOCK_WINDOW_FOCUS=1 even against unblocked Hub');

            const mcpOpen = await clientMcp.request('tools/call', {
              name: 'chrome_open_tab',
              arguments: { browser: 'prof-v101', url: 'https://v101.test/', focusWindow: true },
            });
            assert.ok(!mcpOpen.isError, `chrome_open_tab failed: ${mcpOpen.content?.[0]?.text}`);
            const mcpOpenJson = JSON.parse(mcpOpen.content[0].text);
            assert.equal(mcpOpenJson.focusWindowSuppressed, true);
            assert.equal(focusCommandsReceived.at(-1)?.params?.focusWindow, false, 'mcp_server.mjs MUST enforce NULLG_BLOCK_WINDOW_FOCUS=1 on chrome_open_tab');
          } finally {
            clientMcp.close();
          }
        } finally {
          if (prevCfgDir === undefined) delete process.env.AGY_CHROME_BRIDGE_CONFIG_DIR;
          else process.env.AGY_CHROME_BRIDGE_CONFIG_DIR = prevCfgDir;
          if (prevNullgCfgDir === undefined) delete process.env.NULLG_CHROME_BRIDGE_CONFIG_DIR;
          else process.env.NULLG_CHROME_BRIDGE_CONFIG_DIR = prevNullgCfgDir;
          if (prevBlock === undefined) delete process.env.NULLG_BLOCK_WINDOW_FOCUS;
          else process.env.NULLG_BLOCK_WINDOW_FOCUS = prevBlock;
          if (prevLegacyBlock === undefined) delete process.env.AGY_BLOCK_WINDOW_FOCUS;
          else process.env.AGY_BLOCK_WINDOW_FOCUS = prevLegacyBlock;
        }
      }
      // 5g. v1.0.5: Hub timeout headroom for batch (requested maxDurationMs preserved + 6s margin) & wait_for (>5s margin)
      {
        const batchHeadroom = await rpc('batch', {
          browser: 'prof-v101',
          tabId: 10,
          timeoutMs: 1200,
          steps: [{ action: 'sleep', ms: 10 }],
        });
        assert.equal(batchHeadroom.ok, true);
        assert.equal(batchHeadroom.result.maxDurationMs, 1200, 'Hub batch maxDurationMs must honor requested timeoutMs without inflating or starving');

        const waitHeadroom = await rpc('interact', {
          browser: 'prof-v101',
          tabId: 10,
          action: 'wait_for',
          value: '__DELAY_5200__',
          timeoutMs: 300,
        });
        assert.equal(waitHeadroom.ok, true, `Hub wait_for headroom failed: ${waitHeadroom.error}`);
        assert.equal(waitHeadroom.result.delayedHeadroomVerified, true);
      }
    } finally {
      ext.close();
      storeExt.close();
      await hub.stop();
    }
  }

  // ===========================================================================
  // 6. P0-01 + P0-02 + P0-07 + P1-07: Native Swift MCP binary verification
  // ===========================================================================
  {
    const swiftCfg = path.join(tempRoot, 'v101-swift-cfg');
    fs.mkdirSync(swiftCfg, { recursive: true });
    const mcp = spawnMcpClient(cuBin, [], {
      AGY_COMPUTER_USE_CONFIG_DIR: swiftCfg,
      AGY_OCR_REVISION: '2',
    });
    try {
      await mcp.request('initialize', { protocolVersion: '2024-11-05' });

      // 6a. desktop_mouse / desktop_keyboard / desktop_ax_batch schemas expose v1.0.1 + v1.0.2 params
      const listed = await mcp.request('tools/list', {});
      const mouseSchema = listed.tools.find((t) => t.name === 'desktop_mouse')?.inputSchema?.properties || {};
      for (const k of ['repeatCount', 'intervalMs', 'steps', 'stepDelayMs', 'holdStartMs', 'holdEndMs', 'observe', 'restoreFocus']) {
        assert.ok(mouseSchema[k], `desktop_mouse schema must expose '${k}'`);
      }
      const keySchema = listed.tools.find((t) => t.name === 'desktop_keyboard')?.inputSchema?.properties || {};
      for (const k of ['observe', 'restoreFocus']) {
        assert.ok(keySchema[k], `desktop_keyboard schema must expose '${k}'`);
      }
      const batchTool = listed.tools.find((t) => t.name === 'desktop_ax_batch')?.inputSchema?.properties || {};
      assert.ok(batchTool.restoreFocus, 'desktop_ax_batch must expose restoreFocus');
      assert.ok(batchTool.observe?.properties?.waitMs, 'desktop_ax_batch observe must expose waitMs');
      const batchStepProps = batchTool.steps?.items?.properties || {};
      assert.ok((batchStepProps.action?.enum || []).includes('drag'), 'desktop_ax_batch steps must include drag action');
      for (const k of ['toX', 'toY', 'dragSteps', 'stepDelayMs', 'holdStartMs', 'holdEndMs', 'repeatCount', 'intervalMs']) {
        assert.ok(batchStepProps[k], `desktop_ax_batch step schema must expose '${k}'`);
      }

      // 6b. desktop_ax_tree strict identity validation: empty app -> INVALID_PARAM; bogus windowId -> WINDOW_NOT_FOUND
      const emptyApp = await mcp.request('tools/call', { name: 'desktop_ax_tree', arguments: { app: '   ' } });
      assert.equal(emptyApp.isError, true);
      assert.match(emptyApp.content[0].text, /INVALID_PARAM/);

      const bogusWid = await mcp.request('tools/call', { name: 'desktop_ax_tree', arguments: { windowId: 999999999 } });
      assert.equal(bogusWid.isError, true);
      assert.match(bogusWid.content[0].text, /WINDOW_NOT_FOUND/);

      // 6c. Cross-locale Apple first-party alias ('访达' -> com.apple.finder) resolves Finder cleanly
      const cnFinder = await mcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: '访达', skeleton: true, maxNodes: 10 },
      });
      assert.ok(!cnFinder.isError, `Chinese alias '访达' failed: ${cnFinder.content[0].text}`);
      const cnData = JSON.parse(cnFinder.content[0].text);
      assert.ok(Number.isInteger(cnData.pid) && cnData.pid > 0);

      // 6d. app + mismatched pid (using another real GUI app PID) -> TARGET_MISMATCH
      const appList = JSON.parse((await mcp.request('tools/call', { name: 'desktop_app', arguments: { action: 'list' } })).content[0].text);
      const otherGuiApp = (appList.apps || []).find((a) => Number.isInteger(a.pid) && a.pid > 0 && a.pid !== cnData.pid);
      if (otherGuiApp) {
        const mismatchPid = await mcp.request('tools/call', {
          name: 'desktop_ax_tree',
          arguments: { app: 'Finder', pid: otherGuiApp.pid },
        });
        assert.equal(mismatchPid.isError, true);
        assert.match(mismatchPid.content[0].text, /TARGET_MISMATCH/);
      }

      // 6e. windowId-only desktop_ax_tree auto-resolves owning app from real on-screen window list
      const winList = JSON.parse((await mcp.request('tools/call', { name: 'desktop_list_windows', arguments: {} })).content[0].text);
      const safeWin = (winList.windows || []).find(
        (w) => Number.isInteger(w.windowId) && w.windowId > 0 && w.pid > 0 && !/password|keychain/i.test(String(w.appName || ''))
      );
      if (safeWin) {
        const byWid = await mcp.request('tools/call', {
          name: 'desktop_ax_tree',
          arguments: { windowId: safeWin.windowId, skeleton: true, maxNodes: 10 },
        });
        assert.ok(!byWid.isError, `windowId-only desktop_ax_tree failed: ${byWid.content[0].text}`);
        const byWidJson = JSON.parse(byWid.content[0].text);
        assert.equal(byWidJson.pid, safeWin.pid, 'windowId-only desktop_ax_tree MUST resolve owning app PID');
      }

      // 6f. desktop_window_control(focus) fails closed BEFORE activation on nonexistent windowId/windowTitle
      const badFocusWid = await mcp.request('tools/call', {
        name: 'desktop_window_control',
        arguments: { action: 'focus', windowId: 999999999 },
      });
      assert.equal(badFocusWid.isError, true);
      assert.match(badFocusWid.content[0].text, /WINDOW_NOT_FOUND/);

      const badFocusTitle = await mcp.request('tools/call', {
        name: 'desktop_window_control',
        arguments: { action: 'focus', app: 'Finder', windowTitle: '__NULLG_NONEXISTENT_WINDOW_9999__' },
      });
      assert.equal(badFocusTitle.isError, true);
      assert.match(badFocusTitle.content[0].text, /WINDOW_NOT_FOUND/);

      // 6g. desktop_mouse rejects out-of-range & >5000ms duration cap BEFORE posting any events
      const badRepeat = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'scroll', x: 100, y: 100, repeatCount: 31 },
      });
      assert.equal(badRepeat.isError, true);
      assert.match(badRepeat.content[0].text, /INVALID_PARAM/);

      const boolRepeat = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'scroll', x: 100, y: 100, repeatCount: true },
      });
      assert.equal(boolRepeat.isError, true);
      assert.match(boolRepeat.content[0].text, /INVALID_PARAM/);

      const overScrollCap = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'scroll', x: 100, y: 100, repeatCount: 30, intervalMs: 200 },
      });
      assert.equal(overScrollCap.isError, true);
      assert.match(overScrollCap.content[0].text, /INVALID_PARAM.*5000ms/);

      const overDragCap = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'drag', x: 100, y: 100, toX: 200, toY: 200, steps: 60, stepDelayMs: 100 },
      });
      assert.equal(overDragCap.isError, true);
      assert.match(overDragCap.content[0].text, /INVALID_PARAM.*5000ms/);

      // 6h. v1.0.2: desktop_mouse invalid observe rejects with INVALID_PARAM, targeted default deliveryMode is background, and one-step observe returns inline image
      const badObsType = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'move', x: 50, y: 50, observe: 'yes' },
      });
      assert.equal(badObsType.isError, true);
      assert.match(badObsType.content[0].text, /INVALID_PARAM/);

      const badObsWait = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'move', x: 50, y: 50, observe: { waitMs: 5000 } },
      });
      assert.equal(badObsWait.isError, true);
      assert.match(badObsWait.content[0].text, /INVALID_PARAM/);

      // Targeted desktop_mouse without deliveryMode MUST default to background (zero foreground hijack)
      const defaultBgMove = await mcp.request('tools/call', {
        name: 'desktop_mouse',
        arguments: { action: 'move', x: 50, y: 50, app: 'Finder' },
      });
      assert.ok(!defaultBgMove.isError, `default background move failed: ${defaultBgMove.content[0].text}`);
      const defaultBgJson = JSON.parse(defaultBgMove.content[0].text);
      assert.equal(defaultBgJson.deliveryMode, 'background', 'Targeted desktop_mouse without deliveryMode MUST default to background');

      // One-step observe on desktop_mouse returns JSON + inline MCP image block in a single call
      if (safeWin) {
        const obsMove = await mcp.request('tools/call', {
          name: 'desktop_mouse',
          arguments: {
            action: 'move',
            x: 20,
            y: 20,
            windowId: safeWin.windowId,
            observe: { waitMs: 0, grid: true, gridStep: 100 },
          },
        });
        assert.ok(!obsMove.isError, `desktop_mouse observe failed: ${obsMove.content[0].text}`);
        const obsJson = JSON.parse(obsMove.content[0].text);
        assert.equal(obsJson.deliveryMode, 'background');
        assert.equal(obsJson.observation?.screenshot?.grid?.enabled, true, 'observe screenshot must include grid metadata');
        const imgBlock = (obsMove.content || []).find((c) => c.type === 'image');
        assert.ok(imgBlock && typeof imgBlock.data === 'string' && imgBlock.data.length > 100, 'desktop_mouse observe MUST attach inline MCP image block');
      }

      // 6i. v1.0.2: desktop_ax_batch drag step validation (>5000ms cap) + non-AX batch observe.waitMs/grid
      if (safeWin) {
        const badBatchDrag = await mcp.request('tools/call', {
          name: 'desktop_ax_batch',
          arguments: {
            windowId: safeWin.windowId,
            steps: [{ action: 'drag', x: 10, y: 10, toX: 50, toY: 50, dragSteps: 60, stepDelayMs: 100 }],
          },
        });
        assert.ok(!badBatchDrag.isError, `badBatchDrag unexpected top-level error: ${badBatchDrag.content[0].text}`);
        const badBatchDragPayload = JSON.parse(badBatchDrag.content[0].text);
        assert.equal(badBatchDragPayload.ok, false);
        assert.match(String(badBatchDragPayload.results?.[0]?.error || ''), /INVALID_PARAM.*5000ms/);

        const nonAxBatchObs = await mcp.request('tools/call', {
          name: 'desktop_ax_batch',
          arguments: {
            windowId: safeWin.windowId,
            steps: [{ action: 'sleep', delayMs: 15 }],
            observe: { includeTree: false, includeScreenshot: true, grid: true, waitMs: 20 },
          },
        });
        assert.ok(!nonAxBatchObs.isError, `nonAxBatchObs failed: ${nonAxBatchObs.content[0].text}`);
        const nonAxJson = JSON.parse(nonAxBatchObs.content[0].text);
        assert.equal(nonAxJson.ok, true);
        assert.equal(nonAxJson.observation?.screenshot?.grid?.enabled, true);
        const batchImg = (nonAxBatchObs.content || []).find((c) => c.type === 'image');
        assert.ok(batchImg && typeof batchImg.data === 'string' && batchImg.data.length > 100, 'desktop_ax_batch observe MUST return inline MCP image');
      }
    } finally {
      mcp.close();
    }
  }

  console.log('  PASS: NullG v1.0.1 + v1.0.2 + v1.0.3 + v1.0.4 + v1.0.5 hardening & zero-hijack speedup suite verified.');
}
