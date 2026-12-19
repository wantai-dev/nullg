import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  computeGrayGridDiffPct,
  createDebuggerEventState,
  createDebuggerLeaseManager,
  findTaggedCdpNode,
  redactSensitiveText,
  tagFileInputInjected,
} from '../../chrome-extension/diagnostics_helpers.js';
import { domBatchInjected, domSnapshotInjected } from '../../chrome-extension/dom_injected.js';
import {
  resolveAllowedUploadDirs,
  sanitizeDiagnosticsPayload,
  sanitizeHeaders,
  sanitizeSensitiveText,
  sanitizeUrl,
  stageStrictUploadFiles,
  validateUploadFiles,
} from '../../packages/chrome-bridge/narrow_tools.mjs';
import { createNativeMessageDecoder, encodeNativeMessage, handleNativeRequest } from '../../packages/chrome-bridge/native_host.mjs';
import { applyExternalClientTargets, parseInstallTargets, upsertClaudeMcpJson, upsertCodexMcpToml } from '../../scripts/client_targets.mjs';
import { buildCwsPackage } from '../../scripts/build_cws_package.mjs';
import { exportOssSnapshot, scanDirForOssLeaks, validateSafeOutDir } from '../../scripts/export_oss_snapshot.mjs';
import {
  buildNativeHostManifest,
  getNativeMessagingDirs,
  installNativeHost,
  quotePosixShellArg,
  uninstallNativeHost,
  validateWindowsCmdPath,
} from '../../scripts/register_native_host.mjs';
import { startRaceServers } from '../../benchmarks/e2e_race/server.mjs';
import { REPO_ROOT, connectMaskedWsClient, inlineExtensionBackgroundSource, spawnMcpClient } from './helpers.mjs';

export async function runV180ParitySuite({ tempRoot, createBridgeHub, cuBin, ocrSampleImg, effectiveTestOcrRev }) {
  // 1. Auto-recycling ocr_worker PID reuse, level/languages tuning, fallback, and clean EOF reap
  const workerCfg = path.join(tempRoot, 'v180-worker-cfg');
  fs.mkdirSync(workerCfg, { recursive: true });
  const wMcp = spawnMcpClient(cuBin, [], {
    AGY_COMPUTER_USE_CONFIG_DIR: workerCfg,
    AGY_OCR_REVISION: '2',
  });
  let workerPid = null;
  try {
    await wMcp.request('initialize', { protocolVersion: '2024-11-05' });
    const r1 = await wMcp.request('tools/call', {
      name: 'desktop_ocr',
      arguments: { imagePath: ocrSampleImg, level: 'accurate' },
    });
    assert.ok(!r1.isError, `ocr_worker call 1 failed: ${r1.content[0].text}`);
    const d1 = JSON.parse(r1.content[0].text);
    assert.equal(d1.ocrBackend, 'worker_rev2_pinned');
    assert.ok(Number.isInteger(d1.workerPid) && d1.workerPid > 0, `Expected workerPid, got ${d1.workerPid}`);
    workerPid = d1.workerPid;

    const r2 = await wMcp.request('tools/call', {
      name: 'desktop_ocr',
      arguments: { imagePath: ocrSampleImg, level: 'fast', languages: ['zh-Hans', 'en-US'] },
    });
    assert.ok(!r2.isError, `ocr_worker call 2 failed: ${r2.content[0].text}`);
    const d2 = JSON.parse(r2.content[0].text);
    assert.equal(d2.ocrBackend, 'worker_rev2_pinned');
    assert.equal(d2.level, 'fast');
    assert.equal(d2.workerPid, workerPid, 'Warm ocr_worker must reuse same PID across calls');

    // Invalid level rejected up front
    const badLvl = await wMcp.request('tools/call', {
      name: 'desktop_ocr',
      arguments: { imagePath: ocrSampleImg, level: 'turbo' },
    });
    assert.equal(badLvl.isError, true);
    assert.match(badLvl.content[0].text, /INVALID_PARAM/);

    // 2. desktop_list_windows includeOffscreen
    const offRes = await wMcp.request('tools/call', {
      name: 'desktop_list_windows',
      arguments: { includeOffscreen: true },
    });
    assert.ok(!offRes.isError, offRes.content[0].text);
    const offData = JSON.parse(offRes.content[0].text);
    assert.equal(offData.includeOffscreen, true);
    if (offData.windows.length > 0) {
      assert.equal(typeof offData.windows[0].onScreen, 'boolean');
      assert.equal(typeof offData.windows[0].layer, 'number');
    }

    // 3. desktop_app list (+includeInstalled) & kill confirmSensitive gate
    const appListRes = await wMcp.request('tools/call', {
      name: 'desktop_app',
      arguments: { action: 'list', includeInstalled: true, query: 'Finder' },
    });
    assert.ok(!appListRes.isError, appListRes.content[0].text);
    const appList = JSON.parse(appListRes.content[0].text);
    assert.ok(appList.apps.some((a) => a.bundleId === 'com.apple.finder' && a.running === true));

    const killDenied = await wMcp.request('tools/call', {
      name: 'desktop_app',
      arguments: { action: 'kill', bundleId: 'com.apple.finder' },
    });
    assert.equal(killDenied.isError, true);
    assert.match(killDenied.content[0].text, /APPROVAL_REQUIRED/);

    // 4. desktop_ax_tree compact format + fail-closed since incremental diff (Finder read-only)
    const permRes = await wMcp.request('tools/call', { name: 'desktop_check_permissions', arguments: {} });
    const perm = JSON.parse(permRes.content[0].text);
    if (perm.accessibilityGranted && !perm.screenLocked) {
      const f1 = await wMcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: 'Finder', skeleton: true, format: 'compact', since: 'latest' },
      });
      assert.ok(!f1.isError, f1.content[0].text);
      const fd1 = JSON.parse(f1.content[0].text);
      assert.equal(fd1.format, 'compact');
      assert.equal(typeof fd1.tree, 'string');
      assert.equal(fd1.diffMode, 'full_fallback');
      assert.equal(fd1.diffFallbackReason, 'no_baseline');

      const f2 = await wMcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: 'Finder', skeleton: true, format: 'compact', since: 'latest' },
      });
      assert.ok(!f2.isError, f2.content[0].text);
      const fd2 = JSON.parse(f2.content[0].text);
      assert.ok(fd2.contentSecurity?.trust === 'untrusted_external');
      if (fd2.diffMode === 'incremental') {
        assert.ok(fd2.diffBytes < fd2.fullBytes, 'Incremental AX diff must satisfy strict byte gate');
        assert.equal(fd2.baseSnapshotId, fd1.snapshotId);
      } else {
        // Small 1-2 line compact skeleton may legitimately trip diff_not_smaller; verify explicit reason
        assert.equal(fd2.diffMode, 'full_fallback');
        assert.ok(['diff_not_smaller', 'ambiguous_node_identity'].includes(fd2.diffFallbackReason));
      }

      // Cross-scope since MUST fail closed with scope_mismatch
      const fScope = await wMcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: 'Finder', skeleton: true, format: 'json', since: fd1.snapshotId },
      });
      assert.ok(!fScope.isError, fScope.content[0].text);
      const fdScope = JSON.parse(fScope.content[0].text);
      assert.equal(fdScope.diffMode, 'full_fallback');
      assert.equal(fdScope.diffFallbackReason, 'scope_mismatch');

      // Unknown since snapshotId MUST fail closed with baseline_not_found
      const fUnknown = await wMcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: 'Finder', skeleton: true, since: 's99999999' },
      });
      const fdUnknown = JSON.parse(fUnknown.content[0].text);
      assert.equal(fdUnknown.diffMode, 'full_fallback');
      assert.equal(fdUnknown.diffFallbackReason, 'baseline_not_found');

      // Full JSON non-skeleton Finder/System test for non-empty batched IPC
      const fFull = await wMcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: 'Finder', maxDepth: 3, maxNodes: 30 },
      });
      assert.ok(!fFull.isError, fFull.content[0].text);
      assert.equal(Array.isArray(JSON.parse(fFull.content[0].text).nodes), true);

      // desktop_invoke_menu missing segment fails closed
      const badMenu = await wMcp.request('tools/call', {
        name: 'desktop_invoke_menu',
        arguments: { app: 'Finder', path: ['__NoSuchTopMenu_9911__'] },
      });
      assert.equal(badMenu.isError, true);
      assert.match(badMenu.content[0].text, /MENU_ITEM_NOT_FOUND|MENU_BAR_UNAVAILABLE/);
    }

    // 5. desktop_mouse / desktop_keyboard background target validation
    const bgMouseErr = await wMcp.request('tools/call', {
      name: 'desktop_mouse',
      arguments: { action: 'left_click', x: 10, y: 10, deliveryMode: 'background' },
    });
    assert.equal(bgMouseErr.isError, true);
    assert.match(bgMouseErr.content[0].text, /INVALID_PARAM/);

    const bgKeyErr = await wMcp.request('tools/call', {
      name: 'desktop_keyboard',
      arguments: { text: 'hi', deliveryMode: 'background' },
    });
    assert.equal(bgKeyErr.isError, true);
    assert.match(bgKeyErr.content[0].text, /INVALID_PARAM/);

    // P1-1: pid <= 0, boolean, and > Int32.max must NEVER fall back to frontmost app
    for (const badPid of [0, -1, false, true, 4294967296, 1.5]) {
      const qErr = await wMcp.request('tools/call', {
        name: 'desktop_app',
        arguments: { action: 'quit', pid: badPid },
      });
      assert.equal(qErr.isError, true, `desktop_app quit must reject pid=${JSON.stringify(badPid)}`);
      assert.match(qErr.content[0].text, /INVALID_PID/);
    }
    const bgBadPid = await wMcp.request('tools/call', {
      name: 'desktop_mouse',
      arguments: { action: 'left_click', x: 10, y: 10, deliveryMode: 'background', pid: 0 },
    });
    assert.equal(bgBadPid.isError, true);
    assert.match(bgBadPid.content[0].text, /INVALID_PID/);
    const bigCoord = await wMcp.request('tools/call', {
      name: 'desktop_mouse',
      arguments: { action: 'move', x: 1e25, y: 10 },
    });
    assert.equal(bigCoord.isError, true);

    // P1-3: verify(predicate:"gone") must fail closed on invalid/stale ref instead of returning ok:true
    const badVerify = await wMcp.request('tools/call', {
      name: 'desktop_ax_batch',
      arguments: {
        app: 'Finder',
        steps: [{ action: 'verify', predicate: 'gone', ref: 'badref' }],
      },
    });
    if (!badVerify.isError) {
      const bv = JSON.parse(badVerify.content[0].text);
      assert.equal(bv.ok, false, 'verify gone with badref must fail closed');
      assert.match(String(bv.results?.[0]?.error || ''), /INVALID_REF|locked|Accessibility/);
    } else {
      assert.match(badVerify.content[0].text, /INVALID_REF|locked|Accessibility/);
    }

    // 6. desktop_screenshot invalid zoom rejected up front
    const badZoom = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: { zoom: { x1: 100, y1: 100, x2: 50, y2: 120 } },
    });
    assert.equal(badZoom.isError, true);
    assert.match(badZoom.content[0].text, /INVALID_ZOOM/);

    // 7. Rich desktop_clipboard symlink & mutual exclusion checks (read types only without clobbering user clipboard!)
    const cbTypes = await wMcp.request('tools/call', {
      name: 'desktop_clipboard',
      arguments: { action: 'read', includeText: false },
    });
    assert.ok(!cbTypes.isError, cbTypes.content[0].text);
    const cbTypesJson = JSON.parse(cbTypes.content[0].text);
    assert.ok(Array.isArray(cbTypesJson.types));
    assert.equal(cbTypesJson.contentSecurity?.sourceKind, 'desktop_clipboard');

    // v1.9.0: desktop_ax_batch ocr_click validation (empty query & invalid deliveryMode fail closed)
    const badOcrClick = await wMcp.request('tools/call', {
      name: 'desktop_ax_batch',
      arguments: { app: 'Finder', steps: [{ action: 'ocr_click', query: '' }] },
    });
    if (!badOcrClick.isError) {
      const boc = JSON.parse(badOcrClick.content[0].text);
      assert.equal(boc.ok, false);
    }
    // v1.9.0: desktop_mouse verifyVisualChange without windowId skips gracefully on move
    const mvSkip = await wMcp.request('tools/call', {
      name: 'desktop_mouse',
      arguments: { action: 'move', x: 50, y: 50, verifyVisualChange: true },
    });
    if (!mvSkip.isError) {
      const mvp = JSON.parse(mvSkip.content[0].text);
      assert.ok(typeof mvp.visualDiffSkipped === 'string');
    }

    // v1.9.5: Zero-dependency native macOS ImageIO animated GIF export + symlink/count guardrails
    const gifOutPath = path.join(tempRoot, 'replay-test.gif');
    const gifRes = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: {
        exportGifFrames: [ocrSampleImg, ocrSampleImg],
        outputPath: gifOutPath,
        gifDelayMs: 300,
        gifMaxWidth: 320,
      },
    });
    assert.ok(!gifRes.isError, `GIF export failed: ${gifRes.content[0].text}`);
    const gifJson = JSON.parse(gifRes.content[0].text);
    assert.equal(gifJson.mode, 'gif_export');
    assert.equal(gifJson.frameCount, 2);
    assert.equal(gifJson.mimeType, 'image/gif');
    assert.ok(gifJson.width <= 320 && gifJson.byteLength > 100);
    const gifHeader = fs.readFileSync(gifOutPath).subarray(0, 6).toString('ascii');
    assert.ok(gifHeader === 'GIF89a' || gifHeader === 'GIF87a', `Expected GIF header, got ${gifHeader}`);

    const gifTooFew = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: { exportGifFrames: [ocrSampleImg] },
    });
    assert.equal(gifTooFew.isError, true);
    assert.match(gifTooFew.content[0].text, /INVALID_PARAM/);

    const gifSym = path.join(tempRoot, 'gif-sym.png');
    fs.symlinkSync(ocrSampleImg, gifSym);
    const gifSymErr = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: { exportGifFrames: [ocrSampleImg, gifSym] },
    });
    assert.equal(gifSymErr.isError, true);
    assert.match(gifSymErr.content[0].text, /SYMLINK_REJECTED/);

    // P0-06: GIF outputPath must reject arbitrary paths outside managed/temp dirs, non-.gif, and overwriting existing files
    const gifOutsideErr = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: { exportGifFrames: [ocrSampleImg, ocrSampleImg], outputPath: path.join(os.homedir(), 'should-not-write.gif') },
    });
    assert.equal(gifOutsideErr.isError, true);
    assert.match(gifOutsideErr.content[0].text, /OUTPUT_DIR_DENIED/);

    const gifNonExtErr = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: { exportGifFrames: [ocrSampleImg, ocrSampleImg], outputPath: path.join(tempRoot, 'bad.txt') },
    });
    assert.equal(gifNonExtErr.isError, true);
    assert.match(gifNonExtErr.content[0].text, /INVALID_PARAM/);

    const gifOverwriteErr = await wMcp.request('tools/call', {
      name: 'desktop_screenshot',
      arguments: { exportGifFrames: [ocrSampleImg, ocrSampleImg], outputPath: gifOutPath },
    });
    assert.equal(gifOverwriteErr.isError, true);
    assert.match(gifOverwriteErr.content[0].text, /FILE_EXISTS/);

    // v1.9.5: desktop_ax_batch extract & nested loop_until validation
    const nestedLoopErr = await wMcp.request('tools/call', {
      name: 'desktop_ax_batch',
      arguments: {
        app: 'Finder',
        steps: [{
          action: 'loop_until',
          until: { title: 'Never' },
          steps: [{ action: 'loop_until', until: { title: 'Inner' }, steps: [{ action: 'press', title: 'X' }] }],
        }],
      },
    });
    if (!nestedLoopErr.isError) {
      const nl = JSON.parse(nestedLoopErr.content[0].text);
      assert.equal(nl.ok, false);
      assert.match(String(nl.results?.[0]?.error || ''), /INVALID_PARAM|nested/);
    } else {
      assert.match(nestedLoopErr.content[0].text, /INVALID_PARAM|WINDOW_|AMBIGUOUS_WINDOW|locked|Accessibility/);
    }

    // v1.0.1: desktop_ax_batch click/scroll/type_text/key_combo/sleep + observe.includeScreenshot/grid validation
    const badBatchClick = await wMcp.request('tools/call', {
      name: 'desktop_ax_batch',
      arguments: { app: 'Finder', steps: [{ action: 'click' }] },
    });
    if (!badBatchClick.isError) {
      const bbc = JSON.parse(badBatchClick.content[0].text);
      assert.equal(bbc.ok, false);
      assert.match(String(bbc.results?.[0]?.error || ''), /INVALID_PARAM|finite numeric/);
    } else {
      assert.match(badBatchClick.content[0].text, /INVALID_PARAM|WINDOW_|AMBIGUOUS_WINDOW|locked|Accessibility/);
    }
    const badBatchType = await wMcp.request('tools/call', {
      name: 'desktop_ax_batch',
      arguments: { app: 'Finder', steps: [{ action: 'type_text', text: '' }] },
    });
    if (!badBatchType.isError) {
      const bbt = JSON.parse(badBatchType.content[0].text);
      assert.equal(bbt.ok, false);
      assert.match(String(bbt.results?.[0]?.error || ''), /requires non-empty/);
    } else {
      assert.match(badBatchType.content[0].text, /WINDOW_|AMBIGUOUS_WINDOW|locked|Accessibility/);
    }
    const badObsBool = await wMcp.request('tools/call', {
      name: 'desktop_ax_batch',
      arguments: { app: 'Finder', steps: [{ action: 'sleep', delayMs: 20 }], observe: { includeScreenshot: 'yes' } },
    });
    assert.equal(badObsBool.isError, true);
    assert.match(badObsBool.content[0].text, /INVALID_PARAM|includeScreenshot|locked|Accessibility/);

    const winListForBatch = await wMcp.request('tools/call', {
      name: 'desktop_list_windows',
      arguments: {},
    });
    if (!winListForBatch.isError) {
      const wl = JSON.parse(winListForBatch.content[0].text);
      const safeWin = (wl.windows || []).find((w) => w.pid > 0 && w.windowId > 0 && !/1password|keychain|passwords|system settings/i.test(`${w.appName || ''} ${w.title || ''}`));
      if (safeWin) {
        const sleepObsRes = await wMcp.request('tools/call', {
          name: 'desktop_ax_batch',
          arguments: {
            pid: safeWin.pid,
            windowId: safeWin.windowId,
            steps: [{ action: 'sleep', delayMs: 25 }],
            observe: { includeTree: false, includeScreenshot: true, grid: true, gridStep: 100 },
          },
        });
        if (!sleepObsRes.isError) {
          const so = JSON.parse(sleepObsRes.content[0].text);
          assert.equal(so.ok, true);
          assert.equal(so.results?.[0]?.action, 'sleep');
          assert.equal(so.observation?.nodes, undefined, 'includeTree:false must omit AX nodes');
          if (so.observation?.screenshot) {
            assert.equal(so.observation.screenshot.grid?.enabled, true);
            assert.equal(sleepObsRes.content.length, 2, 'observe.includeScreenshot must return inline image block');
            assert.equal(sleepObsRes.content[1].type, 'image');
          }
        }
      }
    }

    const cbBoth = await wMcp.request('tools/call', {
      name: 'desktop_clipboard',
      arguments: { action: 'write', text: 'a', filePath: ocrSampleImg },
    });
    assert.equal(cbBoth.isError, true);
    assert.match(cbBoth.content[0].text, /INVALID_PARAM/);

    // Missing payload or non-string path must reject instead of silently clearing clipboard
    const cbEmpty = await wMcp.request('tools/call', {
      name: 'desktop_clipboard',
      arguments: { action: 'write' },
    });
    assert.equal(cbEmpty.isError, true);
    assert.match(cbEmpty.content[0].text, /INVALID_PARAM/);
    const cbBadType = await wMcp.request('tools/call', {
      name: 'desktop_clipboard',
      arguments: { action: 'write', filePath: 12345 },
    });
    assert.equal(cbBadType.isError, true);
    assert.match(cbBadType.content[0].text, /INVALID_PARAM/);

    const cbSym = path.join(tempRoot, 'cb-sym.png');
    fs.symlinkSync(ocrSampleImg, cbSym);
    const cbSymErr = await wMcp.request('tools/call', {
      name: 'desktop_clipboard',
      arguments: { action: 'write', imagePath: cbSym },
    });
    assert.equal(cbSymErr.isError, true);
    assert.match(cbSymErr.content[0].text, /SYMLINK_REJECTED/);

    // 8. Tiered WritePolicy (blocked / view_only / click_only)
    fs.writeFileSync(
      path.join(workerCfg, 'policy.json'),
      JSON.stringify({
        appModes: {
          'com.apple.finder': 'view_only',
        },
      })
    );
    const voRead = await wMcp.request('tools/call', {
      name: 'desktop_ax_tree',
      arguments: { app: 'Finder', skeleton: true, maxNodes: 5 },
    });
    assert.ok(!voRead.isError, `view_only should allow reads: ${voRead.content[0].text}`);
    const voWrite = await wMcp.request('tools/call', {
      name: 'desktop_ax_press',
      arguments: { app: 'Finder', title: 'Anything' },
    });
    assert.equal(voWrite.isError, true);
    assert.match(voWrite.content[0].text, /POLICY_VIEW_ONLY|locked|Accessibility/);

    fs.writeFileSync(
      path.join(workerCfg, 'policy.json'),
      JSON.stringify({ appModes: { 'com.apple.finder': 'click_only' } })
    );
    const coKey = await wMcp.request('tools/call', {
      name: 'desktop_keyboard',
      arguments: { text: 'x', deliveryMode: 'background', app: 'Finder' },
    });
    assert.equal(coKey.isError, true);
    assert.match(coKey.content[0].text, /POLICY_CLICK_ONLY/);

    fs.writeFileSync(
      path.join(workerCfg, 'policy.json'),
      JSON.stringify({ appModes: { 'com.apple.finder': 'blocked' } })
    );
    const blkRead = await wMcp.request('tools/call', {
      name: 'desktop_ax_tree',
      arguments: { app: 'Finder', skeleton: true },
    });
    assert.equal(blkRead.isError, true);
    assert.match(blkRead.content[0].text, /POLICY_BLOCKED/);

    // P1-2: blocked policy must also reject desktop_focus_app, background scroll, and window-scoped screenshot/OCR
    const blkFocus = await wMcp.request('tools/call', {
      name: 'desktop_focus_app',
      arguments: { app: 'Finder' },
    });
    assert.equal(blkFocus.isError, true);
    assert.match(blkFocus.content[0].text, /POLICY_BLOCKED/);

    const blkScroll = await wMcp.request('tools/call', {
      name: 'desktop_mouse',
      arguments: { action: 'scroll', x: 50, y: 50, deliveryMode: 'background', app: 'Finder' },
    });
    assert.equal(blkScroll.isError, true);
    assert.match(blkScroll.content[0].text, /POLICY_BLOCKED/);

    const finderWins = JSON.parse((await wMcp.request('tools/call', {
      name: 'desktop_list_windows',
      arguments: { app: 'Finder', includeOffscreen: true },
    })).content[0].text);
    const firstFinderWid = finderWins.windows?.[0]?.windowId;
    if (Number.isInteger(firstFinderWid) && firstFinderWid > 0) {
      const blkShot = await wMcp.request('tools/call', {
        name: 'desktop_screenshot',
        arguments: { windowId: firstFinderWid, inline: false },
      });
      assert.equal(blkShot.isError, true);
      assert.match(blkShot.content[0].text, /POLICY_BLOCKED/);
      const blkOcr = await wMcp.request('tools/call', {
        name: 'desktop_ocr',
        arguments: { windowId: firstFinderWid },
      });
      assert.equal(blkOcr.isError, true);
      assert.match(blkOcr.content[0].text, /POLICY_BLOCKED/);
    }

    // Unknown appModes string must fail closed to blocked (not full)
    fs.writeFileSync(
      path.join(workerCfg, 'policy.json'),
      JSON.stringify({ appModes: { 'com.apple.finder': 'read_only_typo' } })
    );
    const typoBlk = await wMcp.request('tools/call', {
      name: 'desktop_ax_tree',
      arguments: { app: 'Finder', skeleton: true },
    });
    assert.equal(typoBlk.isError, true);
    assert.match(typoBlk.content[0].text, /POLICY_BLOCKED/);

    // Corrupt policy.json must fail closed to blocked (never silently revert to full)
    fs.writeFileSync(path.join(workerCfg, 'policy.json'), '{not-valid-json');
    const corruptBlk = await wMcp.request('tools/call', {
      name: 'desktop_ax_tree',
      arguments: { app: 'Finder', skeleton: true },
    });
    assert.equal(corruptBlk.isError, true);
    assert.match(corruptBlk.content[0].text, /POLICY_BLOCKED/);
  } finally {
    wMcp.close();
  }
  // Confirm ocr_worker reaped cleanly after EOF
  if (workerPid) {
    let alive = true;
    for (let i = 0; i < 30; i++) {
      try { process.kill(workerPid, 0); } catch { alive = false; break; }
      await new Promise((r) => setTimeout(r, 35));
    }
    assert.equal(alive, false, `ocr_worker pid=${workerPid} leaked after MCP EOF`);
  }

  // Verify AGY_DISABLE_OCR_WORKER=1 falls back to binary_rev2_pinned
  const noWMcp = spawnMcpClient(cuBin, [], {
    AGY_COMPUTER_USE_CONFIG_DIR: path.join(tempRoot, 'v180-noworker-cfg'),
    AGY_OCR_REVISION: effectiveTestOcrRev || '2',
    AGY_DISABLE_OCR_WORKER: '1',
  });
  try {
    await noWMcp.request('initialize', { protocolVersion: '2024-11-05' });
    const fbRes = await noWMcp.request('tools/call', {
      name: 'desktop_ocr',
      arguments: { imagePath: ocrSampleImg },
    });
    assert.ok(!fbRes.isError, fbRes.content[0].text);
    assert.equal(JSON.parse(fbRes.content[0].text).ocrBackend, 'binary_rev2_pinned');
  } finally {
    noWMcp.close();
  }

  // 9. chrome_upload_files validation (symlink, dir, relative, outside allowlist, parent-symlink escape, no raw paths in summary)
  const allowDir = path.join(tempRoot, 'upload-allowed');
  const denyDir = path.join(tempRoot, 'upload-denied');
  fs.mkdirSync(allowDir, { recursive: true });
  fs.mkdirSync(denyDir, { recursive: true });
  const goodFile = path.join(allowDir, 'photo.jpg');
  const secretFile = path.join(denyDir, 'secret.txt');
  fs.writeFileSync(goodFile, 'hello-world');
  fs.writeFileSync(secretFile, 'top-secret');
  const symInAllow = path.join(allowDir, 'link.txt');
  fs.symlinkSync(secretFile, symInAllow);
  const symSubDir = path.join(allowDir, 'escape-dir');
  fs.symlinkSync(denyDir, symSubDir);

  const okUp = validateUploadFiles([goodFile], { allowedDirs: [fs.realpathSync(allowDir)] });
  assert.equal(okUp.summaries.length, 1);
  assert.deepEqual(okUp.summaries[0], { name: 'photo.jpg', sizeBytes: 11 });
  assert.ok(!JSON.stringify(okUp.summaries).includes(allowDir), 'Upload summary must never echo full local path');
  assert.throws(() => validateUploadFiles([symInAllow], { allowedDirs: [fs.realpathSync(allowDir)] }), /SYMLINK_REJECTED/);
  assert.throws(() => validateUploadFiles([path.join(symSubDir, 'secret.txt')], { allowedDirs: [fs.realpathSync(allowDir)] }), /UPLOAD_DIR_DENIED/);
  assert.throws(() => validateUploadFiles([secretFile], { allowedDirs: [fs.realpathSync(allowDir)] }), /UPLOAD_DIR_DENIED/);
  // Non-existent path outside allowlist must return UPLOAD_DIR_DENIED (no existence oracle)
  assert.throws(() => validateUploadFiles([path.join(tempRoot, 'upload-denied', 'does-not-exist-999.bin')], { allowedDirs: [fs.realpathSync(allowDir)] }), /UPLOAD_DIR_DENIED/);
  assert.throws(() => validateUploadFiles([path.join(tempRoot, 'no-such-dir-999', 'x.bin')], { allowedDirs: [fs.realpathSync(allowDir)] }), /UPLOAD_DIR_DENIED/);
  assert.throws(() => validateUploadFiles([path.join(allowDir, '..', 'upload-denied', 'secret.txt')], { allowedDirs: [fs.realpathSync(allowDir)] }), /UPLOAD_DIR_DENIED/);
  assert.throws(() => validateUploadFiles([allowDir], { allowedDirs: [fs.realpathSync(allowDir)] }), /INVALID_FILE/);
  assert.throws(() => validateUploadFiles(['relative/file.txt'], { allowedDirs: [fs.realpathSync(allowDir)] }), /INVALID_PARAMS/);
  assert.throws(() => validateUploadFiles([`${goodFile}\0.png`], { allowedDirs: [fs.realpathSync(allowDir)] }), /INVALID_PARAMS/);

  // 10. chrome_diagnostics & chrome_dialog redaction + ring buffer + tagged CDP walker
  assert.equal(sanitizeUrl('https://user:pass@example.com/api?token=abc&ok=1&api_key=xyz'), 'https://REDACTED:REDACTED@example.com/api?token=%5BREDACTED%5D&ok=1&api_key=%5BREDACTED%5D');
  const fragSan = sanitizeUrl('https://example.com/cb#access_token=oauth99&state=ok&id_token=jwt88');
  assert.equal(fragSan, 'https://example.com/cb');
  const hdrs = sanitizeHeaders({
    Authorization: 'Bearer 123',
    'X-Goog-Api-Key': 'gk',
    Cookie: 'a=b',
    'Set-Cookie': 's=1',
    'X-Api-Key': 'k',
    'X-Unknown-Secret-Header': 'custom123',
    Referer: 'https://ref.test/p?token=reftok#id_token=refid',
    'Content-Type': 'application/json',
  });
  assert.equal(hdrs.Authorization, '[REDACTED]');
  assert.equal(hdrs['X-Goog-Api-Key'], '[REDACTED]');
  assert.equal(hdrs.Cookie, '[REDACTED]');
  assert.equal(hdrs['Set-Cookie'], '[REDACTED]');
  assert.equal(hdrs['X-Api-Key'], '[REDACTED]');
  assert.equal(hdrs['X-Unknown-Secret-Header'], '[REDACTED]');
  assert.ok(!hdrs.Referer.includes('reftok') && !hdrs.Referer.includes('refid'));
  assert.equal(hdrs['Content-Type'], 'application/json');
  assert.ok(!sanitizeSensitiveText('{"password":"mypass999","ok":true}').includes('mypass999'));
  const complexJson = '{"token":"TEST_ONLY","nested":{"password":"a \\"quoted\\", secret987","api_key":"k999"},"safe":"visible"}';
  const deepNestedJson = JSON.stringify({ l1: { l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: { private_key: 'deepSecret777' } } } } } } } } } });
  for (const fn of [sanitizeSensitiveText, redactSensitiveText]) {
    const cleanJ = fn(complexJson);
    const parsedClean = JSON.parse(cleanJ);
    assert.equal(parsedClean.token, '[REDACTED]');
    assert.equal(parsedClean.nested.password, '[REDACTED]');
    assert.equal(parsedClean.nested.api_key, '[REDACTED]');
    assert.equal(parsedClean.safe, 'visible');
    const cleanDeep = fn(deepNestedJson);
    assert.ok(!cleanDeep.includes('deepSecret777'), 'deeply nested secret beyond depth limit must be redacted');
    assert.ok(cleanDeep.includes('[REDACTED_DEPTH_LIMIT]'));
    assert.doesNotThrow(() => JSON.parse(cleanDeep), 'deeply nested redacted output must remain valid JSON');
  }

  // v1.9.0: sanitizeSensitiveText & redactSensitiveText strip Bearer, JWT, API keys & inline tokens
  const fakeSk = `${'sk'}-${'proj1234567890abcdef'}`;
  const fakeG = `${'AIza'}${'SyDummyKeyValue1234567890'}`;
  const dirtyLog = `Auth Bearer mySuperSecret999 jwt=eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYSJ9.sig987654 key=${fakeSk} g=${fakeG}`;
  for (const fn of [sanitizeSensitiveText, redactSensitiveText]) {
    const clean = fn(dirtyLog);
    assert.ok(!clean.includes('mySuperSecret999'), 'must redact Bearer token');
    assert.ok(!clean.includes('sig987654'), 'must redact JWT');
    assert.ok(!clean.includes(fakeSk), 'must redact sk- key');
    assert.ok(!clean.includes(fakeG), 'must redact AIza key');
  }

  // v1.9.0: 64x64 grayscale frame diff algorithm unit check
  const flatA = new Uint8Array(64 * 64).fill(100);
  const flatB = new Uint8Array(64 * 64).fill(102); // below pixelThreshold=8 noise floor
  assert.equal(computeGrayGridDiffPct(flatA, flatB).changed, false);
  const flatBlink = new Uint8Array(64 * 64).fill(100);
  flatBlink[0] = 200; // 1 cell (~0.02%) < 0.05% cursor-blink tolerance
  assert.equal(computeGrayGridDiffPct(flatA, flatBlink).changed, false);
  const flatSubtle = new Uint8Array(64 * 64).fill(100);
  for (let i = 0; i < 4; i += 1) flatSubtle[i] = 160; // 4 cells (~0.1%) subtle checkbox/status text change
  assert.equal(computeGrayGridDiffPct(flatA, flatSubtle).changed, true);
  const flatC = new Uint8Array(64 * 64).fill(100);
  for (let i = 0; i < 100; i += 1) flatC[i] = 200; // ~2.44% changed >= 0.05%
  const diffAC = computeGrayGridDiffPct(flatA, flatC);
  assert.equal(diffAC.changed, true);
  assert.ok(diffAC.changedPct > 2.0 && diffAC.sampleSize === '64x64');

  const dbg = createDebuggerEventState();
  dbg.handleEvent({ tabId: 7 }, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Code?', defaultPrompt: '123', url: 'https://a.test/?token=secret' });
  assert.equal(dbg.pendingDialogs.get(7)?.type, 'prompt');
  assert.ok(!dbg.pendingDialogs.get(7)?.url.includes('secret'));
  dbg.handleEvent({ tabId: 7 }, 'Page.javascriptDialogClosed', {});
  assert.equal(dbg.pendingDialogs.has(7), false);

  const st = dbg.ensureDiag(7);
  st.capturing = true;
  for (let i = 0; i < 250; i++) {
    dbg.handleEvent({ tabId: 7 }, 'Runtime.consoleAPICalled', { type: i === 249 ? 'error' : 'log', args: [{ value: `msg-${i}` }] });
  }
  assert.equal(st.console.length, 200, 'Console ring buffer must cap at 200');
  assert.equal(st.console[199].text, 'msg-249');

  dbg.handleEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'r1',
    request: { method: 'POST', url: 'https://api.test/x?access_token=tok99', headers: { Authorization: 'Bearer xyz' } },
  });
  dbg.handleEvent({ tabId: 7 }, 'Network.responseReceived', {
    requestId: 'r1',
    response: { url: 'https://api.test/x?access_token=tok99', status: 500, headers: { 'Set-Cookie': 'sid=99' } },
  });
  const sanitized = sanitizeDiagnosticsPayload({ console: st.console.slice(-2), network: st.network });
  assert.ok(!JSON.stringify(sanitized).includes('tok99'));
  assert.ok(!JSON.stringify(sanitized).includes('Bearer xyz'));
  assert.ok(!JSON.stringify(sanitized).includes('sid=99'));
  assert.equal(sanitized.network[0].failed, true);

  const hitNode = findTaggedCdpNode({
    nodeId: 1,
    nodeName: 'HTML',
    children: [{ nodeId: 2, nodeName: 'DIV', shadowRoots: [{ nodeId: 3, nodeName: '#document-fragment', children: [{ nodeId: 42, backendNodeId: 99, nodeName: 'INPUT', attributes: ['type', 'file', 'data-agy-upload-tmp', 'tok-abc'] }] }] }],
  }, 'tok-abc');
  assert.deepEqual(hitNode, { nodeId: 42, backendNodeId: 99 });

  // Non-INPUT or non-file nodes must be ignored, and duplicate tagged inputs must throw AMBIGUOUS_UPLOAD_TARGET
  assert.equal(findTaggedCdpNode({ nodeId: 5, nodeName: 'DIV', attributes: ['data-agy-upload-tmp', 'tok-div'] }, 'tok-div'), null);
  assert.equal(findTaggedCdpNode({ nodeId: 6, nodeName: 'INPUT', attributes: ['type', 'text', 'data-agy-upload-tmp', 'tok-txt'] }, 'tok-txt'), null);
  assert.throws(() => findTaggedCdpNode({
    nodeId: 1,
    nodeName: 'DIV',
    children: [
      { nodeId: 10, nodeName: 'INPUT', attributes: ['type', 'file', 'data-agy-upload-tmp', 'tok-dup'] },
      { nodeId: 11, nodeName: 'INPUT', attributes: ['type', 'file', 'data-agy-upload-tmp', 'tok-dup'] },
    ],
  }, 'tok-dup'), /AMBIGUOUS_UPLOAD_TARGET/);

  // Debugger lease manager: refcounting, no leak on failed enable, independent dialog/diagnostics holds
  {
    let attaches = 0;
    let detaches = 0;
    const mgr = createDebuggerLeaseManager({
      attach: async () => { attaches += 1; await new Promise((r) => setTimeout(r, 15)); },
      detach: async () => { detaches += 1; },
    });
    // Failed enable with holdKey must detach immediately and NOT leak hold
    await assert.rejects(
      () => mgr.run(7, { holdKey: 'diagnostics' }, async () => { throw new Error('enable_failed'); }),
      /enable_failed/
    );
    assert.equal(attaches, 1);
    assert.equal(detaches, 1);
    assert.equal(mgr.isAttached(7), false);

    // Concurrent non-persistent operations share one attach and detach only once after both complete
    let releaseFirst;
    const p1 = mgr.run(8, {}, async () => new Promise((r) => { releaseFirst = () => r('one'); }));
    const p2 = mgr.run(8, {}, async () => 'two');
    assert.equal(await p2, 'two');
    assert.equal(detaches, 1, 'must NOT detach while sibling operation is still active');
    releaseFirst();
    assert.equal(await p1, 'one');
    assert.equal(attaches, 2);
    assert.equal(detaches, 2);

    // Independent holds: diagnostics stop must NOT detach active dialog watch; unwatch detaches
    await mgr.run(9, { holdKey: 'dialog' }, async () => {});
    await mgr.run(9, { holdKey: 'diagnostics' }, async () => {});
    assert.equal(attaches, 3);
    const stopDiag = await mgr.releaseHold(9, 'diagnostics');
    assert.equal(stopDiag.detached, false);
    assert.equal(mgr.hasHold(9, 'dialog'), true);
    assert.equal(detaches, 2);
    const stopDlg = await mgr.releaseHold(9, 'dialog');
    assert.equal(stopDlg.detached, true);
    assert.equal(mgr.isAttached(9), false);
    assert.equal(detaches, 3);

    // dialog accept with releaseKeys:['dialog'] cleanly detaches when no other hold exists
    await mgr.run(10, { holdKey: 'dialog' }, async () => {});
    await mgr.run(10, { releaseKeys: ['dialog'] }, async () => {});
    assert.equal(mgr.isAttached(10), false);
  }

  // Verify tagFileInputInjected matches dom_injected.js window.__agySnapState shape (activeSnapId/docId/refs)
  {
    const prevW = globalThis.window;
    const attrs = new Map();
    const fakeInput = {
      tagName: 'INPUT',
      type: 'file',
      disabled: false,
      multiple: false,
      accept: '.png',
      isConnected: true,
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
    };
    globalThis.window = {
      __agySnapState: {
        activeSnapId: 'cs_1_test',
        docId: 'd_doc1',
        refs: new Map([['e1', { el: fakeInput, tag: 'input', role: '' }]]),
      },
    };
    try {
      const tagged = tagFileInputInjected({ ref: '@cs_1_test:e1', documentId: 'd_doc1', token: 'tok-1', fileCount: 1, removeOnly: false });
      assert.equal(tagged.ok, true);
      assert.equal(attrs.get('data-agy-upload-tmp'), 'tok-1');
      const multiErr = tagFileInputInjected({ ref: '@cs_1_test:e1', documentId: 'd_doc1', token: 'tok-2', fileCount: 2, removeOnly: false });
      assert.match(multiErr.error, /multiple/);
      const docErr = tagFileInputInjected({ ref: '@cs_1_test:e1', documentId: 'd_other', token: 'tok-3', fileCount: 1, removeOnly: false });
      assert.match(docErr.error, /STALE_REF/);
      // Selector path must also enforce documentId and report INVALID_SELECTOR cleanly
      const prevD = globalThis.document;
      globalThis.document = {
        querySelector: (sel) => {
          if (sel === '::bad[[') throw new SyntaxError('bad sel');
          return sel === '#up' ? fakeInput : null;
        },
        querySelectorAll: () => [],
      };
      try {
        const selDocErr = tagFileInputInjected({ selector: '#up', documentId: 'd_other', token: 'tok-4', fileCount: 1, removeOnly: false });
        assert.match(selDocErr.error, /STALE_REF/);
        const badSelErr = tagFileInputInjected({ selector: '::bad[[', token: 'tok-5', fileCount: 1, removeOnly: false });
        assert.match(badSelErr.error, /INVALID_SELECTOR/);
        const okSel = tagFileInputInjected({ selector: '#up', documentId: 'd_doc1', token: 'tok-6', fileCount: 1, removeOnly: false });
        assert.equal(okSel.ok, true);
      } finally {
        globalThis.document = prevD;
      }
    } finally {
      globalThis.window = prevW;
    }
  }

  // 11. domBatchInjected ifExists & retry semantics (lightweight fake DOM)
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevPtr = globalThis.PointerEvent;
  const prevMouse = globalThis.MouseEvent;
  let queryCalls = 0;
  const fakeBtn = {
    tagName: 'BUTTON',
    isConnected: true,
    focus() {},
    click() {},
    scrollIntoView() {},
    dispatchEvent() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 20 }),
  };
  globalThis.window = {};
  globalThis.PointerEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
  globalThis.MouseEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
  globalThis.document = {
    querySelector(sel) {
      if (sel === '#missing') return null;
      if (sel === '#flaky') {
        queryCalls += 1;
        return queryCalls >= 2 ? fakeBtn : null;
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  try {
    const bOut = await domBatchInjected({
      steps: [
        { action: 'click', selector: '#missing', ifExists: true },
        { action: 'click', selector: '#flaky', retry: { attempts: 3, delayMs: 50 } },
      ],
    });
    assert.equal(bOut.ok, true);
    assert.equal(bOut.results[0].skipped, true);
    assert.equal(bOut.results[1].ok, true);
    assert.equal(bOut.results[1].attemptsUsed, 2);

    // STALE_REF must NOT be swallowed by ifExists or retried
    const sOut = await domBatchInjected({
      steps: [{ action: 'click', ref: '@cs_dead:e1', ifExists: true, retry: { attempts: 3, delayMs: 50 } }],
    });
    assert.equal(sOut.ok, false);
    assert.match(sOut.results[0].error, /STALE_REF/);
    assert.equal(sOut.results[0].attemptsUsed, undefined);

    // v1.9.5: domBatchInjected extract + {{var}} interpolation + if_text + bounded loop_until
    const prevInputEvt = globalThis.InputEvent;
    const prevEvt = globalThis.Event;
    const prevHTMLInput = globalThis.HTMLInputElement;
    const prevHTMLTextArea = globalThis.HTMLTextAreaElement;
    globalThis.InputEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
    globalThis.Event = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
    globalThis.HTMLInputElement = class {};
    globalThis.HTMLTextAreaElement = class {};
    let pageNum = 1;
    const fakeBadge = {
      tagName: 'SPAN',
      isConnected: true,
      get innerText() { return `ORDER-${pageNum}`; },
      getAttribute: (a) => (a === 'data-code' ? 'SKU-42' : null),
    };
    const fakeField = {
      tagName: 'INPUT',
      isConnected: true,
      isContentEditable: false,
      value: '',
      focus() {},
      scrollIntoView() {},
      dispatchEvent() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 24 }),
    };
    const fakeNextBtn = {
      tagName: 'BUTTON',
      isConnected: true,
      focus() {},
      click() { pageNum += 1; },
      scrollIntoView() {},
      dispatchEvent() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 20 }),
    };
    globalThis.document = {
      body: { get innerText() { return `Current page ${pageNum}`; } },
      querySelector(sel) {
        if (sel === '#badge') return fakeBadge;
        if (sel === '#field') return fakeField;
        if (sel === '#next') return fakeNextBtn;
        return null;
      },
      querySelectorAll: () => [],
    };
    try {
      const flowOut = await domBatchInjected({
        steps: [
          {
            action: 'loop_until',
            until: { selector: '#badge', textContains: 'ORDER-3' },
            steps: [{ action: 'click', selector: '#next' }],
            maxIterations: 5,
            delayMs: 50,
          },
          { action: 'extract', selector: '#badge', saveAs: 'ord' },
          { action: 'extract', selector: '#badge', attr: 'data-code', saveAs: 'sku' },
          {
            action: 'if_text',
            selector: '#badge',
            contains: 'ORDER-3',
            thenSteps: [{ action: 'fill', selector: '#field', value: '{{ord}}:{{sku}}', requireVerify: true }],
          },
        ],
      });
      assert.equal(flowOut.ok, true, JSON.stringify(flowOut));
      assert.equal(flowOut.results[0].iterations, 2);
      assert.equal(flowOut.vars.ord, 'ORDER-3');
      assert.equal(flowOut.vars.sku, 'SKU-42');
      assert.equal(fakeField.value, 'ORDER-3:SKU-42');

      // loop_until hits LOOP_LIMIT_REACHED when never satisfied
      const limOut = await domBatchInjected({
        steps: [{
          action: 'loop_until',
          until: { selector: '#badge', textContains: 'NEVER-999' },
          steps: [{ action: 'click', selector: '#next' }],
          maxIterations: 2,
          delayMs: 50,
        }],
      });
      assert.equal(limOut.ok, false);
      assert.match(limOut.results[0].error, /LOOP_LIMIT_REACHED/);
    } finally {
      globalThis.InputEvent = prevInputEvt;
      globalThis.Event = prevEvt;
      globalThis.HTMLInputElement = prevHTMLInput;
      globalThis.HTMLTextAreaElement = prevHTMLTextArea;
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.PointerEvent = prevPtr;
    globalThis.MouseEvent = prevMouse;
  }

  // 12. Multi-target installer helpers (isolated tempRoot ONLY — never touches real ~/.codex or ~/.claude)
  assert.deepEqual(parseInstallTargets([]), ['antigravity']);
  assert.deepEqual(parseInstallTargets(['--target', 'codex,claude']), ['codex', 'claude']);
  assert.deepEqual(parseInstallTargets(['--target=all']), ['antigravity', 'codex', 'claude']);
  assert.throws(() => parseInstallTargets(['--target', 'unknown']), /INVALID_TARGET/);

  const baseToml = '# keep comment\nmodel = "gpt-6"\n\n[mcp_servers.other]\ncommand = "echo"\n';
  const toml1 = upsertCodexMcpToml(baseToml, { serverName: 'agy_cu', command: '/usr/local/bin/node', args: ['/p/mcp_proxy.mjs'], env: { AGY_OCR_REVISION: '2' } });
  const toml2 = upsertCodexMcpToml(toml1, { serverName: 'agy_cu', command: '/usr/local/bin/node', args: ['/p/mcp_proxy.mjs'], env: { AGY_OCR_REVISION: '2' } });
  assert.equal(toml1, toml2, 'Codex TOML upsert must be idempotent');
  assert.ok(toml1.includes('# keep comment') && toml1.includes('[mcp_servers.other]') && toml1.includes('AGY_OCR_REVISION = "2"'));

  // P1-4: preserve [[array_of_tables]], quoted keys with ']', and handle multiline arrays & quoted/sub-tables
  const trickyToml = [
    '[mcp_servers."agy_cu"]',
    'command = "old"',
    'args = [',
    '  ["nested"]',
    ']',
    '[mcp_servers.agy_cu.extra]',
    'flag = true',
    '',
    '[[profiles]]',
    'name = "keep-array-table"',
    '',
    '[projects."/tmp/[bracket]"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');
  const trickyUp = upsertCodexMcpToml(trickyToml, { serverName: 'agy_cu', command: '/usr/local/bin/node', args: ['/p/mcp_proxy.mjs'], env: {} });
  assert.ok(trickyUp.includes('[[profiles]]') && trickyUp.includes('name = "keep-array-table"'), 'must preserve [[array_of_tables]]');
  assert.ok(trickyUp.includes('[projects."/tmp/[bracket]"]') && trickyUp.includes('trust_level = "trusted"'), 'must preserve quoted key with brackets');
  assert.ok(!trickyUp.includes('command = "old"') && !trickyUp.includes('["nested"]') && !trickyUp.includes('[mcp_servers.agy_cu.extra]'), 'must cleanly strip old server & sub-table');

  assert.throws(() => upsertClaudeMcpJson({}, { serverName: '__proto__', command: 'x' }), /INVALID_SERVER_NAME/);

  const cJson = upsertClaudeMcpJson({ userID: 'keep', mcpServers: { existing: { command: 'x' } } }, {
    serverName: 'agy_cu', command: '/usr/local/bin/node', args: ['/p/mcp_proxy.mjs'], env: { AGY_OCR_REVISION: '2' },
  });
  assert.equal(cJson.userID, 'keep');
  assert.deepEqual(cJson.mcpServers.existing, { command: 'x' });
  assert.equal(cJson.mcpServers.agy_cu.type, 'stdio');

  const isoCodex = path.join(tempRoot, 'iso-codex', 'config.toml');
  const isoClaude = path.join(tempRoot, 'iso-claude.json');
  fs.mkdirSync(path.dirname(isoCodex), { recursive: true });
  fs.writeFileSync(isoCodex, baseToml, { mode: 0o600 });
  fs.writeFileSync(isoClaude, JSON.stringify({ keep: true }), { mode: 0o600 });
  const applied = applyExternalClientTargets({
    targets: ['codex', 'claude'],
    nodeBin: process.execPath,
    proxyScript: path.join(REPO_ROOT, 'packages', 'core-proxy', 'mcp_proxy.mjs'),
    env: { AGY_OCR_REVISION: '2' },
    codexConfigPath: isoCodex,
    claudeConfigPath: isoClaude,
  });
  assert.equal(applied.length, 2);
  assert.ok(applied[0].backupPath && fs.existsSync(applied[0].backupPath));
  assert.ok(applied[1].backupPath && fs.existsSync(applied[1].backupPath));
  assert.equal(fs.statSync(applied[0].backupPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(applied[1].backupPath).mode & 0o777, 0o600);

  const symCfg = path.join(tempRoot, 'sym-claude.json');
  fs.symlinkSync(isoClaude, symCfg);
  assert.throws(() => applyExternalClientTargets({
    targets: ['claude'],
    nodeBin: process.execPath,
    proxyScript: '/p/mcp_proxy.mjs',
    claudeConfigPath: symCfg,
  }), /SYMLINK_REJECTED/);

  // Dangling symlink must also be rejected even with dryRun: true
  const danglingSym = path.join(tempRoot, 'dangling-codex.toml');
  fs.symlinkSync(path.join(tempRoot, 'nonexistent-target.toml'), danglingSym);
  assert.throws(() => applyExternalClientTargets({
    targets: ['codex'],
    nodeBin: process.execPath,
    proxyScript: '/p/mcp_proxy.mjs',
    codexConfigPath: danglingSym,
    dryRun: true,
  }), /SYMLINK_REJECTED/);

  // 13. 6-task loopback E2E race fixture server smoke test
  const race = await startRaceServers();
  try {
    const t4 = await (await fetch(`${race.baseUrl}/t4-host`)).text();
    assert.ok(t4.includes(`127.0.0.1:${race.iframePort}/t4-iframe`));
    const t6 = await (await fetch(`${race.baseUrl}/t6-canvas`)).text();
    assert.ok(t6.includes('导出报表'));
    const t7 = await fetch(`${race.baseUrl}/api/fail-500`);
    assert.equal(t7.status, 500);
    const upBuf = Buffer.alloc(11 * 1024 * 1024, 0x42);
    const upResp = await (await fetch(`${race.baseUrl}/api/upload`, { method: 'POST', body: upBuf })).json();
    assert.equal(upResp.ok, true);
    assert.equal(upResp.over10MB, true);
    assert.equal(upResp.bytes, 11 * 1024 * 1024);
  } finally {
    await race.close();
  }

  // 14. v2.0.0 CWS store build, Native Messaging framing/registration, strict session upload dirs, detachAll, and OSS PII scanner
  {
    // Native Messaging 32-bit LE framing (fragmented delivery + >1 MiB rejection + ping handler)
    const frame = encodeNativeMessage({ type: 'ping', n: 42 });
    const decoded = [];
    const dec = createNativeMessageDecoder((m) => decoded.push(m));
    dec(frame.subarray(0, 2));
    dec(frame.subarray(2, 7));
    dec(frame.subarray(7));
    assert.deepEqual(decoded, [{ type: 'ping', n: 42 }]);
    let badLenErr = null;
    const decErr = createNativeMessageDecoder(() => {}, (e) => { badLenErr = e; });
    const overHdr = Buffer.alloc(4);
    overHdr.writeUInt32LE(2 * 1024 * 1024, 0);
    decErr(overHdr);
    assert.match(String(badLenErr?.message || ''), /INVALID_NATIVE_FRAME_LEN/);
    const pingRep = await handleNativeRequest({ type: 'ping' });
    assert.equal(pingRep.ok, true);
    assert.equal(pingRep.type, 'pong');

    // Cross-platform Native Messaging Host registration, quoting, Windows registry, ping verify & uninstall
    assert.ok(getNativeMessagingDirs('darwin', '/tmp/h', 'chrome')[0].includes('Google/Chrome/NativeMessagingHosts'));
    assert.ok(getNativeMessagingDirs('linux', '/tmp/h', 'chrome')[0].includes('google-chrome/NativeMessagingHosts'));
    assert.ok(getNativeMessagingDirs('win32', '/tmp/h', 'chrome')[0].includes('NativeMessagingHosts'));
    assert.equal(quotePosixShellArg(`/a/b'c $(rm)`), `'/a/b'\\''c $(rm)'`);
    assert.throws(() => validateWindowsCmdPath('C:\\bad%PATH%&calc'), /UNSAFE_WIN_CMD_PATH/);
    assert.throws(() => buildNativeHostManifest({ extensionIds: ['bad-id'], hostExecutablePath: '/x' }), /INVALID_EXTENSION_ID/);
    const nhDir = path.join(tempRoot, 'nmh-dir');
    const nhWrap = path.join(tempRoot, 'nmh-wrap');
    const nhOut = installNativeHost({
      extensionIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
      targetDirs: [nhDir],
      wrapperDir: nhWrap,
      verifyPing: true,
    });
    assert.ok(fs.existsSync(nhOut.wrapperPath));
    assert.ok(fs.existsSync(nhOut.manifestPaths[0]));
    assert.equal(nhOut.pingVerified, true);
    const parsedNmh = JSON.parse(fs.readFileSync(nhOut.manifestPaths[0], 'utf8'));
    assert.equal(parsedNmh.name, 'com.nullg.chrome_bridge');
    assert.deepEqual(parsedNmh.allowed_origins, ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/']);

    // Simulated Windows registry install + exact read-back + uninstall error surfacing (R1-09)
    const regCalls = [];
    const winManifestDir = path.join(tempRoot, 'nmh-win');
    const winRes = installNativeHost({
      extensionIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
      targetDirs: [winManifestDir],
      wrapperDir: path.join(tempRoot, 'nmh-win-wrap'),
      platform: 'win32',
      nodeBin: '/usr/local/bin/node',
      hostScript: '/opt/agy/native_host.mjs',
      regExec: (_cmd, args) => {
        regCalls.push(args);
        if (args[0] === 'query') return `    (Default)    REG_SZ    ${path.join(winManifestDir, 'com.nullg.chrome_bridge.json')}\r\n`;
        return '';
      },
    });
    assert.equal(winRes.registryKeys.length, 1);
    assert.ok(winRes.registryKeys[0].endsWith('\\com.nullg.chrome_bridge'));
    assert.equal(regCalls.length, 2);
    assert.throws(() => installNativeHost({
      extensionIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
      targetDirs: [winManifestDir],
      wrapperDir: path.join(tempRoot, 'nmh-win-wrap-bad'),
      platform: 'win32',
      nodeBin: '/usr/local/bin/node',
      hostScript: '/opt/agy/native_host.mjs',
      regExec: (_cmd, args) => (args[0] === 'query' ? `    (Default)    REG_SZ    ${path.join(winManifestDir, 'com.nullg.chrome_bridge.json')}.hijack\r\n` : ''),
    }), /WINDOWS_REGISTRY_READBACK_FAILED/);
    const winUnErr = uninstallNativeHost({
      targetDirs: [winManifestDir],
      wrapperDir: path.join(tempRoot, 'nmh-win-wrap'),
      platform: 'win32',
      regExec: () => { throw new Error('ERROR: Access is denied.'); },
    });
    assert.equal(winUnErr.ok, false);
    assert.equal(winUnErr.registryErrors.length, 1);
    const unRes = uninstallNativeHost({ targetDirs: [nhDir], wrapperDir: nhWrap });
    assert.equal(unRes.ok, true);
    assert.ok(!fs.existsSync(nhOut.manifestPaths[0]));

    // CWS store compliant build & audit: zero bundled token, no identity, allowArbitraryEval:false, allowRawCdp:false
    const cwsStaging = path.join(tempRoot, 'cws-stage');
    const cwsZip = path.join(tempRoot, 'cws-test.zip');
    const cwsRes = buildCwsPackage({ outDir: cwsStaging, zipPath: cwsZip, createZip: true });
    assert.equal(cwsRes.ok, true);
    assert.ok(fs.existsSync(cwsZip) && cwsRes.zipBytes > 2000 && /^[0-9a-f]{64}$/.test(cwsRes.zipSha256));
    const cwsManifest = JSON.parse(fs.readFileSync(path.join(cwsStaging, 'manifest.json'), 'utf8'));
    assert.equal(cwsManifest.name, 'NullG — Chrome Bridge');
    assert.ok(cwsManifest.description.length <= 132, `CWS manifest description must be <= 132 chars (got ${cwsManifest.description.length})`);
    assert.ok(!cwsManifest.permissions.includes('identity'), 'CWS store manifest must omit identity permission');
    const cwsGenCfg = fs.readFileSync(path.join(cwsStaging, 'generated_config.js'), 'utf8');
    assert.ok(
      cwsGenCfg.includes('storeBuild: true')
      && cwsGenCfg.includes('allowArbitraryEval: false')
      && cwsGenCfg.includes('allowRawCdp: false')
      && cwsGenCfg.includes("nativeHostName: 'com.nullg.chrome_bridge'")
    );

    // NULLG_* env var compatibility with AGY_* fallback
    {
      const prevNullg = process.env.NULLG_UPLOAD_ALLOWED_DIRS;
      const prevAgy = process.env.AGY_UPLOAD_ALLOWED_DIRS;
      try {
        const nullgDir = path.join(tempRoot, 'nullg-up-dir');
        const agyDir = path.join(tempRoot, 'agy-up-dir');
        fs.mkdirSync(nullgDir, { recursive: true });
        fs.mkdirSync(agyDir, { recursive: true });
        process.env.AGY_UPLOAD_ALLOWED_DIRS = agyDir;
        delete process.env.NULLG_UPLOAD_ALLOWED_DIRS;
        assert.deepEqual(resolveAllowedUploadDirs(), [fs.realpathSync(agyDir)]);
        process.env.NULLG_UPLOAD_ALLOWED_DIRS = nullgDir;
        assert.deepEqual(resolveAllowedUploadDirs(), [fs.realpathSync(nullgDir)]);
      } finally {
        if (prevNullg === undefined) delete process.env.NULLG_UPLOAD_ALLOWED_DIRS;
        else process.env.NULLG_UPLOAD_ALLOWED_DIRS = prevNullg;
        if (prevAgy === undefined) delete process.env.AGY_UPLOAD_ALLOWED_DIRS;
        else process.env.AGY_UPLOAD_ALLOWED_DIRS = prevAgy;
      }
    }

    // P0-01 & P0-02 runtime VM verification on ACTUAL built CWS staging extension:
    // 1) storeBuild blocks BOTH eval AND raw cdp (Runtime.evaluate cannot bypass!)
    // 2) agyAgentPaused persists across SW boot & blocks reload_extension
    // 3) Unauthorized popup sender is rejected
    {
      const cwsBgSrc = inlineExtensionBackgroundSource(cwsStaging)
        .replace(
          'const BRIDGE_CONFIG = { port: 18923, token: "t" };',
          cwsGenCfg.replace(/^export\s+/m, '')
        );
      let msgHandler = null;
      const fakeStore = { agyAgentPaused: true };
      const ctx = vm.createContext({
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
        crypto: { randomUUID: () => 'u-1', getRandomValues: (a) => a },
        chrome: {
          runtime: {
            id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            getURL: (p) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${p}`,
            getManifest: () => cwsManifest,
            onStartup: { addListener: () => {} },
            onInstalled: { addListener: () => {} },
            onMessage: { addListener: (fn) => { msgHandler = fn; } },
          },
          storage: {
            local: {
              get: async (keys) => {
                const out = {};
                for (const k of (Array.isArray(keys) ? keys : [keys])) {
                  if (k in fakeStore) out[k] = fakeStore[k];
                }
                return out;
              },
              set: async (obj) => { Object.assign(fakeStore, obj); },
            },
          },
          alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
          action: {
            setBadgeText: async () => {},
            setBadgeBackgroundColor: async () => {},
            onClicked: { addListener: () => {} },
          },
          tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} }, query: async () => [] },
          windows: { onFocusChanged: { addListener: () => {} }, onRemoved: { addListener: () => {} }, getAll: async () => [] },
          debugger: {
            attach: async () => {},
            detach: async () => {},
            sendCommand: async () => ({}),
            onEvent: { addListener: () => {} },
            onDetach: { addListener: () => {} },
          },
        },
      });
      vm.runInContext(`${cwsBgSrc}\nglobalThis.__testExec = executeCommand;\nglobalThis.__testHydratePause = hydratePauseState;\nglobalThis.__testGetPaused = () => agentPaused;`, ctx);
      await assert.rejects(() => ctx.__testExec('eval', { tabId: 1, expression: '1+1' }), /EVAL_DISABLED_IN_STORE_BUILD/);
      await assert.rejects(() => ctx.__testExec('cdp', { tabId: 1, method: 'Runtime.evaluate', commandParams: { expression: '1+1' } }), /RAW_CDP_DISABLED_IN_STORE_BUILD/);
      assert.equal(await ctx.__testHydratePause(), true, 'SW boot must hydrate persisted agyAgentPaused=true');
      assert.equal(ctx.__testGetPaused(), true);
      // Unauthorized sender to popup_set_paused must be rejected
      const unauthReply = await new Promise((resolve) => {
        msgHandler({ type: 'popup_set_paused', paused: false }, { id: 'other-ext', url: 'https://evil.test/' }, resolve);
      });
      assert.equal(unauthReply.ok, false);
      assert.equal(unauthReply.error, 'UNAUTHORIZED_POPUP_SENDER');
      // Trusted popup sender resumes and persists
      const okReply = await new Promise((resolve) => {
        msgHandler(
          { type: 'popup_set_paused', paused: false },
          { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html' },
          resolve
        );
      });
      assert.equal(okReply.ok, true);
      assert.equal(okReply.paused, false);
      assert.equal(fakeStore.agyAgentPaused, false);

      // R0-02: slow boot hydration returning paused:false must NEVER overwrite a newer user popup_stop_all
      let resolveSlowGet = null;
      ctx.chrome.storage.local.get = () => new Promise((r) => { resolveSlowGet = r; });
      vm.runInContext('pauseStateHydrated = false; pauseHydratePromise = null;', ctx);
      const slowHydrate = ctx.__testHydratePause();
      const stopReply = await new Promise((resolve) => {
        msgHandler(
          { type: 'popup_stop_all' },
          { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html' },
          resolve
        );
      });
      assert.equal(stopReply.ok, true);
      assert.equal(stopReply.paused, true);
      resolveSlowGet({ agyAgentPaused: false });
      await slowHydrate;
      assert.equal(ctx.__testGetPaused(), true, 'stale hydration must not overwrite newer Stop pause state');

      // click_point background focus-emulation & fast visualDiff capture + guaranteed cleanup on error
      const cdpLog = [];
      let failDispatch = false;
      let shotSeq = 0;
      ctx.chrome.scripting = {
        executeScript: async () => ([{ result: { dpr: 2, scrollX: 0, scrollY: 0, width: 1200, height: 800 } }]),
      };
      ctx.chrome.debugger.attach = async () => {};
      ctx.chrome.debugger.detach = async () => {};
      ctx.chrome.debugger.sendCommand = async (_target, method, params) => {
        cdpLog.push({ method, params });
        if (method === 'Page.captureScreenshot') {
          shotSeq += 1;
          return { data: shotSeq === 1 ? 'AAAA' : 'BBBB' };
        }
        if (method === 'Input.dispatchMouseEvent' && failDispatch) {
          throw new Error('SIMULATED_DISPATCH_ERR');
        }
        return {};
      };
      const clickOk = await ctx.__testExec('interact', {
        tabId: 77,
        action: 'click_point',
        x: 600,
        y: 300,
        coordSpace: 'screenshot',
        verifyVisualChange: true,
      });
      assert.equal(clickOk.ok, true);
      assert.equal(clickOk.cssCoords?.x, 300);
      assert.equal(clickOk.cssCoords?.y, 150);
      assert.equal(clickOk.visualDiff?.changed, true);
      const focusOnIdx = cdpLog.findIndex((c) => c.method === 'Emulation.setFocusEmulationEnabled' && c.params?.enabled === true);
      const moveIdx = cdpLog.findIndex((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseMoved');
      const focusOffIdx = cdpLog.findIndex((c) => c.method === 'Emulation.setFocusEmulationEnabled' && c.params?.enabled === false);
      assert.ok(focusOnIdx >= 0 && moveIdx > focusOnIdx && focusOffIdx > moveIdx, `Expected focus on -> mouseMoved -> focus off, got ${JSON.stringify(cdpLog.map((c) => c.method))}`);
      const shots = cdpLog.filter((c) => c.method === 'Page.captureScreenshot');
      assert.equal(shots.length, 2);
      assert.equal(shots[0].params?.fromSurface, true);
      assert.equal(shots[0].params?.optimizeForSpeed, true);

      cdpLog.length = 0;
      failDispatch = true;
      await assert.rejects(
        () => ctx.__testExec('interact', { tabId: 77, action: 'click_point', x: 100, y: 100 }),
        /SIMULATED_DISPATCH_ERR/
      );
      assert.ok(
        cdpLog.some((c) => c.method === 'Emulation.setFocusEmulationEnabled' && c.params?.enabled === false),
        'click_point must reset Emulation.setFocusEmulationEnabled(false) in finally even when dispatch throws'
      );

      // v2.1.0: chrome_dialog pre-armed autoHandle resolves Page.javascriptDialogOpening immediately & releases hold
      let dbgEventListener = null;
      cdpLog.length = 0;
      failDispatch = false;
      ctx.chrome.debugger.onEvent = { addListener: (fn) => { dbgEventListener = fn; } };
      // Re-register debugger onEvent listener via existing debuggerState.handleEvent
      const watchArmed = await ctx.__testExec('dialog', {
        tabId: 88,
        action: 'watch',
        autoHandle: { action: 'accept', promptText: 'AUTO-210', once: true, unwatchAfter: true },
      });
      assert.equal(watchArmed.ok, true);
      assert.equal(watchArmed.watching, true);
      assert.equal(watchArmed.armed?.action, 'accept');
      assert.equal(watchArmed.armed?.once, true);
      assert.equal(watchArmed.armed?.unwatchAfter, true);
      await assert.rejects(
        () => ctx.__testExec('dialog', { tabId: 88, action: 'watch', autoHandle: { action: 'hack' } }),
        /INVALID_PARAMS/
      );
      vm.runInContext(
        `debuggerState.handleEvent({ tabId: 88 }, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Enter code', url: 'http://127.0.0.1/t7?token=secret123#frag' });`,
        ctx
      );
      await new Promise((r) => setTimeout(r, 30));
      const handleCalls = cdpLog.filter((c) => c.method === 'Page.handleJavaScriptDialog');
      assert.equal(handleCalls.length, 1);
      assert.equal(handleCalls[0].params?.accept, true);
      assert.equal(handleCalls[0].params?.promptText, 'AUTO-210');
      const inspectAfter = await ctx.__testExec('dialog', { tabId: 88, action: 'inspect' });
      assert.equal(inspectAfter.armed, null, 'once:true rule must disarm after firing');
      assert.equal(inspectAfter.watching, false, 'unwatchAfter:true must release dialog hold');
      assert.equal(inspectAfter.lastHandled?.autoHandled, true);
      assert.ok(!String(inspectAfter.lastHandled?.url || '').includes('secret123'), 'autoHandled dialog URL must redact query secrets');

      // v2.1.1: unfocused Chrome window skips captureVisibleTab (prevents macOS occluded CopyOutputRequest stall)
      // and uses debugger Page.captureScreenshot with Emulation.setFocusEmulationEnabled(true)
      let visibleCapCalls = 0;
      let mockWinFocused = false;
      cdpLog.length = 0;
      ctx.chrome.tabs.get = async (tid) => ({ id: tid, active: true, windowId: 501, width: 1200, height: 800 });
      ctx.chrome.tabs.captureVisibleTab = async () => {
        visibleCapCalls += 1;
        return 'data:image/png;base64,VkFS';
      };
      ctx.chrome.windows = {
        get: async () => ({ id: 501, focused: mockWinFocused, state: 'normal' }),
        getAll: async () => ([]),
      };
      const unfocusedCap = await ctx.__testExec('ocr_capture', { tabId: 89 });
      assert.equal(visibleCapCalls, 0, 'unfocused window must skip captureVisibleTab to avoid macOS occluded stall');
      assert.ok(unfocusedCap.dataBase64.length > 0);
      assert.ok(
        cdpLog.some((c) => c.method === 'Emulation.setFocusEmulationEnabled' && c.params?.enabled === true),
        'unfocused ocr_capture debugger fallback must enable focus emulation'
      );

      // v2.1.1: when another extension's chrome-extension:// iframe blocks chrome.debugger.attach:
      // 1) click_point (allowDomFallback default true) dispatches honest ISOLATED synthetic DOM click
      // 2) click_point (allowDomFallback: false) & eval fail closed with DEBUGGER_BLOCKED_BY_OTHER_EXTENSION
      // 3) ocr_capture falls back to bounded captureVisibleTab when debugger attach is blocked
      ctx.chrome.debugger.attach = async () => {
        throw new Error('Cannot access a chrome-extension:// URL of different extension');
      };
      let domFallbackArgs = null;
      ctx.chrome.scripting = {
        executeScript: async ({ func, args }) => {
          if (func?.name === 'dispatchPointClickDomFallback') {
            domFallbackArgs = args?.[0] || null;
            return [{ result: { ok: true, tag: 'canvas' } }];
          }
          return [{ result: { dpr: 1.6, scrollX: 0, scrollY: 0, width: 1200, height: 800 } }];
        },
      };
      const fallbackClick = await ctx.__testExec('interact', {
        tabId: 90,
        action: 'click_point',
        x: 420,
        y: 250,
        coordSpace: 'css',
      });
      assert.equal(fallbackClick.ok, true);
      assert.equal(fallbackClick.dispatchMode, 'dom_fallback_debugger_blocked');
      assert.equal(fallbackClick.isTrusted, false);
      assert.equal(fallbackClick.debuggerBlockedReason, 'third_party_extension_iframe');
      assert.equal(fallbackClick.targetTag, 'canvas');
      assert.equal(domFallbackArgs?.x, 420);
      assert.equal(domFallbackArgs?.y, 250);

      await assert.rejects(
        () => ctx.__testExec('interact', { tabId: 90, action: 'click_point', x: 420, y: 250, allowDomFallback: false }),
        /DEBUGGER_BLOCKED_BY_OTHER_EXTENSION/
      );
      await assert.rejects(
        () => ctx.__testExec('dialog', { tabId: 90, action: 'watch' }),
        /DEBUGGER_BLOCKED_BY_OTHER_EXTENSION/
      );

      visibleCapCalls = 0;
      const blockedOcrCap = await ctx.__testExec('ocr_capture', { tabId: 90 });
      assert.equal(visibleCapCalls, 1, 'ocr_capture must try bounded captureVisibleTab fallback when debugger is blocked by third-party extension');
      assert.equal(blockedOcrCap.dataBase64, 'VkFS');

      // v2.1.1: createDebuggerLeaseManager serializes detach -> re-attach so concurrent attach never reuses dying session
      let releaseDetach = null;
      let leaseAttachCount = 0;
      let leaseDetachCount = 0;
      const raceLeases = createDebuggerLeaseManager({
        attach: async () => { leaseAttachCount += 1; },
        detach: () => {
          leaseDetachCount += 1;
          if (leaseDetachCount === 1) return new Promise((r) => { releaseDetach = r; });
          return Promise.resolve();
        },
      });
      const firstDone = raceLeases.run(91, {}, async () => 'first');
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(typeof releaseDetach, 'function', 'first run must enter detach phase');
      let secondStarted = false;
      const secondDone = raceLeases.run(91, {}, async () => { secondStarted = true; return 'second'; });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(secondStarted, false, 'second run must wait for in-flight detach before executing');
      releaseDetach();
      assert.equal(await firstDone, 'first');
      assert.equal(await secondDone, 'second');
      assert.equal(leaseAttachCount, 2, 'second run must cleanly re-attach after first detach settles');
    }

    // R0-05: DOM snapshot must omit values from OTP/payment/password fields (not only type=password)
    {
      const prevW = globalThis.window;
      const prevD = globalThis.document;
      const prevL = globalThis.location;
      const makeInput = (attrs, val) => ({
        tagName: 'INPUT',
        type: attrs.type || 'text',
        id: attrs.id || '',
        value: val,
        innerText: '',
        textContent: '',
        disabled: false,
        isConnected: true,
        getAttribute: (k) => attrs[k] || '',
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 120, height: 24 }),
        closest: () => null,
      });
      const otpInput = makeInput({ autocomplete: 'one-time-code', name: 'code' }, '987654');
      const cvvInput = makeInput({ name: 'card_cvv', placeholder: 'CVV' }, '432');
      const normalInput = makeInput({ name: 'city', placeholder: 'City' }, 'Tokyo');
      globalThis.location = { href: 'https://checkout.example/' };
      globalThis.window = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: () => {},
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      };
      const qAll = (sel) => (sel.includes('input') ? [otpInput, cvvInput, normalInput] : []);
      globalThis.document = {
        title: 'Checkout',
        body: { innerText: 'City', textContent: 'City', querySelectorAll: qAll },
        querySelectorAll: qAll,
      };
      try {
        const snapRes = domSnapshotInjected({ includeText: false });
        assert.equal(snapRes.elements.length, 3, 'snapshot should include all 3 inputs');
        const byName = Object.fromEntries(snapRes.elements.map((e) => [e.label, e]));
        assert.equal(byName.code?.value, undefined, 'OTP input value must be omitted from snapshot');
        assert.equal(byName.CVV?.value, undefined, 'CVV input value must be omitted from snapshot');
        assert.equal(byName.City?.value, 'Tokyo');
      } finally {
        globalThis.window = prevW;
        globalThis.document = prevD;
        globalThis.location = prevL;
      }
    }

    // P0-05, P1-09, P1-10: DOM extract sensitive field block, undefined {{var}} fail-closed, hidden vs absent loop_until
    {
      const prevW = globalThis.window;
      const prevD = globalThis.document;
      let boxHidden = false;
      const fakePwd = {
        tagName: 'INPUT',
        type: 'password',
        value: 'super-secret-pw',
        isConnected: true,
        getAttribute: (k) => (k === 'type' ? 'password' : ''),
      };
      const fakeBox = {
        tagName: 'DIV',
        innerText: 'Loading...',
        isConnected: true,
        get hidden() { return boxHidden; },
        getAttribute: () => '',
        getBoundingClientRect: () => (boxHidden ? { width: 0, height: 0 } : { width: 100, height: 20 }),
      };
      globalThis.window = {
        getComputedStyle: (el) => ({ display: el.hidden ? 'none' : 'block', visibility: 'visible', opacity: '1' }),
      };
      globalThis.document = {
        querySelector: (sel) => (sel === '#pw' ? fakePwd : (sel === '#box' ? fakeBox : null)),
        querySelectorAll: () => [],
      };
      try {
        const pwOut = await domBatchInjected({ steps: [{ action: 'extract', selector: '#pw', saveAs: 'p' }] });
        assert.equal(pwOut.ok, false);
        assert.match(String(pwOut.results?.[0]?.error || ''), /SENSITIVE_FIELD_BLOCKED/);

        const undefOut = await domBatchInjected({ steps: [{ action: 'fill', selector: '#box', value: '{{never_defined}}' }] });
        assert.equal(undefOut.ok, false);
        assert.match(String(undefOut.results?.[0]?.error || ''), /UNDEFINED_VARIABLE/);

        // state: 'hidden' must NOT pass while element is still visible, even if text changed
        fakeBox.innerText = 'Different text';
        const hidFail = await domBatchInjected({
          steps: [{
            action: 'loop_until',
            maxIterations: 1,
            delayMs: 50,
            until: { selector: '#box', state: 'hidden' },
            steps: [{ action: 'wait_for', selector: '#box', timeoutMs: 25 }],
          }],
        });
        assert.equal(hidFail.ok, false);
        assert.match(String(hidFail.results?.[0]?.error || ''), /LOOP_LIMIT_REACHED/);
        boxHidden = true;
        const hidPass = await domBatchInjected({
          steps: [{
            action: 'loop_until',
            maxIterations: 1,
            delayMs: 50,
            until: { selector: '#box', state: 'hidden' },
            steps: [{ action: 'wait_for', selector: '#box', timeoutMs: 25 }],
          }],
        });
        assert.equal(hidPass.ok, true);
        assert.equal(hidPass.results[0].satisfied, true);

        // R1-08: text-only loop_until rejects state='hidden' (only present|text_not_contains)
        const badTextState = await domBatchInjected({
          steps: [{
            action: 'loop_until',
            maxIterations: 1,
            until: { textContains: 'Loading', state: 'hidden' },
            steps: [{ action: 'wait_for', selector: '#box', timeoutMs: 25 }],
          }],
        });
        assert.equal(badTextState.ok, false);
        assert.match(String(badTextState.results?.[0]?.error || ''), /INVALID_PARAMS/);
      } finally {
        globalThis.window = prevW;
        globalThis.document = prevD;
      }
    }

    // Strict session-only upload allowlist + P1-06 copy-on-validate staging (TOCTOU mitigation)
    const sessDir = path.join(tempRoot, 'session-upload-only');
    fs.mkdirSync(sessDir, { recursive: true });
    const sessFile = path.join(sessDir, 'doc.txt');
    fs.writeFileSync(sessFile, 'session-only');
    const strictDirs = resolveAllowedUploadDirs('', { sessionDirsEnv: sessDir, strictSession: true });
    assert.equal(strictDirs.length, 1);
    const valStrict = validateUploadFiles([sessFile], { allowedDirs: strictDirs });
    assert.equal(valStrict.summaries[0].name, 'doc.txt');
    assert.throws(() => validateUploadFiles([goodFile], { allowedDirs: strictDirs }), /UPLOAD_DIR_DENIED/);
    const staged = stageStrictUploadFiles(valStrict.realPaths, {
      stageBaseDir: path.join(tempRoot, 'stage-base'),
      expectedIdentities: valStrict.identities,
    });
    assert.equal(staged.stagedPaths.length, 1);
    assert.equal(fs.readFileSync(staged.stagedPaths[0], 'utf8'), 'session-only');
    staged.cleanup();
    assert.equal(fs.existsSync(staged.stagedPaths[0]), false);
    assert.throws(() => stageStrictUploadFiles(valStrict.realPaths, {
      stageBaseDir: path.join(tempRoot, 'stage-base'),
      expectedIdentities: [{ dev: -1, ino: -1, size: 12 }],
    }), /UPLOAD_IDENTITY_CHANGED/);

    // R0-01: debuggerLeases.detachAll reports verified counts AND surfaces real detach failures (never fake success)
    let dets = 0;
    const stopMgr = createDebuggerLeaseManager({ attach: async () => {}, detach: async () => { dets += 1; } });
    await stopMgr.run(21, { holdKey: 'dialog' }, async () => {});
    await stopMgr.run(22, { holdKey: 'diagnostics' }, async () => {});
    assert.equal(stopMgr.listAttachedTabIds().length, 2);
    const detOk = await stopMgr.detachAll();
    assert.equal(detOk.ok, true);
    assert.equal(detOk.detachedCount, 2);
    assert.equal(detOk.failedTabIds.length, 0);
    assert.equal(dets, 2);
    assert.equal(stopMgr.listAttachedTabIds().length, 0);

    const failDetachMgr = createDebuggerLeaseManager({
      attach: async () => {},
      detach: async () => { throw new Error('Permission denied detaching debugger'); },
    });
    await failDetachMgr.run(31, { holdKey: 'diagnostics' }, async () => {});
    const detFail = await failDetachMgr.detachAll();
    assert.equal(detFail.ok, false);
    assert.equal(detFail.detachedCount, 0);
    assert.deepEqual(detFail.failedTabIds, [31]);

    // P1-01a: Stop & Detach All while attach() is in flight must abort fn() and detach!
    {
      let releaseAttach = null;
      let fnCalled = false;
      let detachedAfterStop = 0;
      const raceMgr = createDebuggerLeaseManager({
        attach: () => new Promise((r) => { releaseAttach = r; }),
        detach: async () => { detachedAfterStop += 1; },
      });
      const runP = raceMgr.run(40, { holdKey: 'diagnostics' }, async () => {
        fnCalled = true;
        return 'should-not-run';
      });
      // Kick off detachAll BEFORE attach resolves
      const stopP = raceMgr.detachAll();
      releaseAttach();
      await assert.rejects(() => runP, /AGENT_STOPPED_DURING_ATTACH/);
      const stopOut = await stopP;
      assert.equal(fnCalled, false, 'fn() must not execute when Stop fired during in-flight attach');
      assert.equal(stopOut.ok, true);
      assert.equal(detachedAfterStop, 1);
      assert.equal(raceMgr.isAttached(40), false);
    }

    // P1-01b: Real detach error inside maybeDetach must preserve attached=true so subsequent detachAll reports ok:false
    {
      const stickyFailMgr = createDebuggerLeaseManager({
        attach: async () => {},
        detach: async () => { throw new Error('Chrome refused detach'); },
      });
      await stickyFailMgr.run(41, {}, async () => 'done');
      assert.equal(stickyFailMgr.isAttached(41), true);
      const retryStop = await stickyFailMgr.detachAll();
      assert.equal(retryStop.ok, false);
      assert.deepEqual(retryStop.failedTabIds, [41]);
    }

    // R0-03 & R0-04: OSS safe outDir guard (blocks non-empty tmpdir too!), report-only never writes, magic-byte & image metadata scan
    assert.throws(() => validateSafeOutDir(REPO_ROOT), /UNSAFE_OUT_DIR/);
    assert.throws(() => validateSafeOutDir(path.dirname(REPO_ROOT)), /UNSAFE_OUT_DIR/);
    assert.throws(() => validateSafeOutDir(os.homedir()), /UNSAFE_OUT_DIR/);
    assert.throws(() => validateSafeOutDir(path.join(REPO_ROOT, 'scripts')), /UNSAFE_OUT_DIR/);
    const nonEmptyTmpDir = path.join(tempRoot, 'non-empty-user-tmp');
    fs.mkdirSync(nonEmptyTmpDir, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyTmpDir, 'keep.txt'), 'precious');
    assert.throws(() => validateSafeOutDir(nonEmptyTmpDir), /UNSAFE_OUT_DIR/);

    const reportOnlyTarget = path.join(tempRoot, 'report-only-should-not-exist');
    const repOnlyRes = exportOssSnapshot({ outDir: reportOnlyTarget, allowFindings: true });
    assert.equal(repOnlyRes.reportOnly, true);
    assert.equal(fs.existsSync(reportOnlyTarget), false, 'report-only mode must never create/replace target dir');

    const scanDir = path.join(tempRoot, 'oss-scan-test');
    fs.mkdirSync(scanDir, { recursive: true });
    fs.writeFileSync(path.join(scanDir, 'clean.md'), '# Clean open source doc\n');
    assert.equal(scanDirForOssLeaks(scanDir).length, 0);
    const fakeMacPath = `${'/Users'}/${'Alice'}/secret`;
    const fakeAlias = `${'jenova'}-${'main'}`;
    fs.writeFileSync(path.join(scanDir, 'dirty_no_ext'), `path ${fakeMacPath} and ${fakeAlias}\n`);
    fs.writeFileSync(path.join(scanDir, '.env'), 'FOO=bar\n');
    fs.writeFileSync(path.join(scanDir, 'cert.pem'), `-----BEGIN ${'PRIVATE KEY'}-----\nabc\n`);
    fs.writeFileSync(path.join(scanDir, 'spoofed.png'), 'not a real png at all');
    const pngWithSecretMeta = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      Buffer.from(`tEXtComment\0${fakeMacPath}`, 'latin1'),
    ]);
    fs.writeFileSync(path.join(scanDir, 'meta_leak.png'), pngWithSecretMeta);
    const leaks = scanDirForOssLeaks(scanDir);
    assert.ok(leaks.some((l) => l.rule === 'hardcoded_mac_user_path' && l.file === 'dirty_no_ext'));
    assert.ok(leaks.some((l) => l.rule === 'private_profile_alias' && l.file === 'dirty_no_ext'));
    assert.ok(leaks.some((l) => l.rule === 'forbidden_sensitive_filename' && l.file === '.env'));
    assert.ok(leaks.some((l) => l.rule === 'forbidden_sensitive_filename' && l.file === 'cert.pem'));
    assert.ok(leaks.some((l) => l.rule === 'spoofed_binary_extension' && l.file === 'spoofed.png'));
    assert.ok(leaks.some((l) => l.rule === 'image_metadata_hardcoded_mac_user_path' && l.file === 'meta_leak.png'));
  }

  // 15. v2.1.0 Swift cross-locale AX aliases (titles/titleRegex) + ocr_worker downscaling verification
  {
    const v21Cfg = path.join(tempRoot, 'v21-swift-cfg');
    fs.mkdirSync(v21Cfg, { recursive: true });
    const v21Mcp = spawnMcpClient(cuBin, [], {
      NULLG_COMPUTER_USE_CONFIG_DIR: v21Cfg,
      NULLG_OCR_REVISION: '2',
    });
    try {
      const init21 = await v21Mcp.request('initialize', { protocolVersion: '2024-11-05' });
      assert.equal(init21.serverInfo?.version, '1.0.5');
      // desktop_ax_tree with titles OR-filter works cleanly
      const finderTitles = await v21Mcp.request('tools/call', {
        name: 'desktop_ax_tree',
        arguments: { app: 'Finder', titles: ['Applications', '应用程序', 'Finder'], maxNodes: 20 },
      });
      assert.ok(!finderTitles.isError, `desktop_ax_tree(titles) failed: ${finderTitles.content?.[0]?.text}`);
      const ftData = JSON.parse(finderTitles.content[0].text);
      assert.equal(ftData.isSubView, true);
      // Invalid titleRegex and >16 titles must fail closed with INVALID_PARAM
      const badRx = await v21Mcp.request('tools/call', {
        name: 'desktop_ax_press',
        arguments: { app: 'Finder', titleRegex: '[unclosed(' },
      });
      assert.equal(badRx.isError, true);
      assert.match(badRx.content[0].text, /INVALID_PARAM/);
      const tooManyTitles = await v21Mcp.request('tools/call', {
        name: 'desktop_ax_press',
        arguments: { app: 'Finder', titles: Array.from({ length: 17 }, (_, i) => `k${i}`) },
      });
      assert.equal(tooManyTitles.isError, true);
      assert.match(tooManyTitles.content[0].text, /INVALID_PARAM/);
    } finally {
      v21Mcp.close();
    }

    // Verify ocr_worker smart downscaling preserves logical coordinates & text match
    const ocrBin = path.join(path.dirname(cuBin), 'ocr_worker');
    if (fs.existsSync(ocrBin)) {
      const { spawnSync } = await import('node:child_process');
      const reqLine = `${JSON.stringify({
        imagePath: ocrSampleImg,
        originX: 0,
        originY: 0,
        logicalW: 600,
        logicalH: 200,
        query: 'Allow9527',
        revision: 2,
        maxDimension: 200,
      })}\n`;
      const wr = spawnSync(ocrBin, [], { input: reqLine, encoding: 'utf8', timeout: 8000 });
      assert.equal(wr.status, 0, `ocr_worker downscale test failed: ${wr.stderr}`);
      const parsed = JSON.parse(wr.stdout.trim().split('\n')[0]);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.downscaled, true);
      assert.ok(Array.isArray(parsed.items) && parsed.items.length >= 1, 'downscaled ocr_worker must still find Allow9527');
    }

    // Full-stack Hub + MCP Server integration for v2.1.0 observe, includeScreenshot MCP image block, and real ocr_worker ocr_click
    if (typeof createBridgeHub === 'function') {
      const v21HubCfg = path.join(tempRoot, 'v21-hub-cfg');
      fs.mkdirSync(v21HubCfg, { recursive: true });
      const tok = 'v21'.padEnd(64, 'a');
      const v21Hub = createBridgeHub({ secret: { token: tok, port: 0 }, port: 0 });
      const v21Port = await v21Hub.start();
      fs.writeFileSync(path.join(v21HubCfg, 'secret.json'), JSON.stringify({ token: tok, port: v21Port }), { mode: 0o600 });
      const wsExt = await connectMaskedWsClient({
        port: v21Port,
        headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      });
      const samplePngB64 = fs.readFileSync(ocrSampleImg).toString('base64');
      let clickPointReceived = null;
      let snapCounter = 0;
      wsExt.onMessage((raw) => {
        const m = JSON.parse(raw);
        if (m.type !== 'command') return;
        const { reqId, action, params } = m;
        if (action === 'open_tab') {
          wsExt.sendJson({ type: 'response', reqId, ok: true, result: { tabId: 501, tab: { id: 501, url: params.url } } });
        } else if (action === 'snapshot') {
          snapCounter += 1;
          wsExt.sendJson({
            type: 'response',
            reqId,
            ok: true,
            result: {
              tabId: params.tabId,
              snapshotId: `cs_v21_${snapCounter}`,
              documentId: 'doc_v21',
              title: 'V21 Fixture',
              url: 'http://127.0.0.1:18991/t6-canvas',
              text: clickPointReceived ? 'CLICKED:Allow9527' : 'READY',
              elements: [{ ref: `@cs_v21_${snapCounter}:e1`, tag: 'canvas', label: 'Canvas' }],
            },
          });
        } else if (action === 'screenshot') {
          wsExt.sendJson({
            type: 'response',
            reqId,
            ok: true,
            result: {
              tabId: params.tabId,
              dataUrl: `data:image/png;base64,${samplePngB64}`,
              coordOrigin: 'viewport',
              viewport: { width: 600, height: 200 },
              devicePixelRatio: 2,
              gridApplied: Boolean(params.grid),
              gridStep: params.grid ? 100 : null,
            },
          });
        } else if (action === 'ocr_capture') {
          wsExt.sendJson({
            type: 'response',
            reqId,
            ok: true,
            result: {
              tabId: params.tabId,
              dataBase64: samplePngB64,
              format: 'png',
              clipOriginCss: { x: 40, y: 20 },
              clipWidthCss: 600,
              clipHeightCss: 200,
              cropped: Boolean(params.selector),
              devicePixelRatio: 2,
              viewport: { width: 1200, height: 800 },
            },
          });
        } else if (action === 'interact' && params.action === 'click_point') {
          clickPointReceived = { x: params.x, y: params.y, coordSpace: params.coordSpace };
          wsExt.sendJson({
            type: 'response',
            reqId,
            ok: true,
            result: {
              ok: true,
              tabId: params.tabId,
              action: 'click_point',
              coordSpace: params.coordSpace,
              cssCoords: { x: params.x, y: params.y },
              visualDiff: params.verifyVisualChange ? { changed: true, changedPct: 0.5 } : undefined,
            },
          });
        } else {
          wsExt.sendJson({ type: 'response', reqId, ok: true, result: { ok: true } });
        }
      });
      wsExt.sendJson({
        type: 'hello',
        token: tok,
        browserId: 'prof-v21',
        extensionVersion: '1.0.5',
        workerInstanceId: 'w-v21',
        capabilities: ['v21_observe_ocr_dialog'],
        tabs: [{ id: 501, title: 'V21 Fixture', url: 'http://127.0.0.1:18991/t6-canvas', active: true }],
      });
      for (let i = 0; i < 40 && !v21Hub.browsers.has('prof-v21'); i += 1) await new Promise((r) => setTimeout(r, 15));
      const v21ChromeMcp = spawnMcpClient(process.execPath, [path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'mcp_server.mjs')], {
        NULLG_CHROME_BRIDGE_CONFIG_DIR: v21HubCfg,
        NULLG_CHROME_BRIDGE_NO_WARMUP: '1',
        NULLG_OCR_REVISION: '2',
      });
      try {
        await v21ChromeMcp.request('initialize', { protocolVersion: '2024-11-05' });
        // 1) chrome_open_tab(observe: true) returns observation snapshot in one call
        const openObs = await v21ChromeMcp.request('tools/call', {
          name: 'chrome_open_tab',
          arguments: { browser: 'prof-v21', url: 'http://127.0.0.1:18991/t6-canvas', observe: true },
        });
        assert.ok(!openObs.isError, `open_tab(observe) failed: ${openObs.content?.[0]?.text}`);
        const openObsJson = JSON.parse(openObs.content[0].text);
        assert.equal(openObsJson.observation?.snapshotId, 'cs_v21_1');

        // 2) chrome_snapshot(includeScreenshot: true, grid: true) returns BOTH JSON + MCP image content block
        const snapImg = await v21ChromeMcp.request('tools/call', {
          name: 'chrome_snapshot',
          arguments: { browser: 'prof-v21', tabId: 501, includeScreenshot: true, grid: true, screenshotFormat: 'png' },
        });
        assert.ok(!snapImg.isError, `snapshot(includeScreenshot) failed: ${snapImg.content?.[0]?.text}`);
        const snapImgJson = JSON.parse(snapImg.content[0].text);
        assert.equal(snapImgJson.screenshot?.gridApplied, true);
        assert.equal(snapImgJson._inlineImage, undefined, '_inlineImage must be stripped from JSON text');
        const imgBlock = snapImg.content.find((c) => c.type === 'image');
        assert.ok(imgBlock && imgBlock.mimeType === 'image/png' && imgBlock.data.length > 100, 'Expected MCP image content block');

        // 3) chrome_interact(action:"ocr_click", selector:"canvas", query:"Allow9527", verifyVisualChange:true, observe:true)
        const ocrClk = await v21ChromeMcp.request('tools/call', {
          name: 'chrome_interact',
          arguments: {
            browser: 'prof-v21',
            tabId: 501,
            action: 'ocr_click',
            selector: 'canvas',
            query: 'Allow9527',
            verifyVisualChange: true,
            observe: { waitForQuietMs: 0 },
          },
        });
        assert.ok(!ocrClk.isError, `ocr_click failed: ${ocrClk.content?.[0]?.text}`);
        const ocrClkJson = JSON.parse(ocrClk.content[0].text);
        assert.equal(ocrClkJson.action, 'ocr_click');
        assert.equal(ocrClkJson.ocrCropped, true);
        assert.match(ocrClkJson.matchedText || '', /Allow9527/);
        assert.equal(ocrClkJson.visualDiff?.changed, true);
        assert.equal(ocrClkJson.observation?.text, 'CLICKED:Allow9527');
        assert.ok(clickPointReceived && clickPointReceived.coordSpace === 'css' && clickPointReceived.x > 40 && clickPointReceived.y > 20);
      } finally {
        v21ChromeMcp.close();
        wsExt.close();
        await v21Hub.stop();
      }
    }
  }

  console.log('  PASS: NullG v1.0.0 full parity suite verified (ocr_worker downscale, AX aliases, DOM/dialog autoHandle, observe, GIF export, CWS/NativeMessaging/OSS gates, race server).');
}
