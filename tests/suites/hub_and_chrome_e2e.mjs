import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import vm from 'node:vm';
import { REPO_ROOT, connectMaskedWsClient, spawnMcpClient } from './helpers.mjs';

export async function runHubAndChromeE2ESuite({ tempRoot, createBridgeHub }) {
  console.log('[2/5] Bridge Hub security gates & RFC 6455 >64KB/fragmented frame tests...');
  const testSecret = {
    token: crypto.randomBytes(32).toString('hex'),
    port: 0,
  };
  const prevBridgeCfgDir = process.env.AGY_CHROME_BRIDGE_CONFIG_DIR;
  const bridgeCfgDir = path.join(tempRoot, 'bridge-cfg');
  process.env.AGY_CHROME_BRIDGE_CONFIG_DIR = bridgeCfgDir;
  fs.mkdirSync(bridgeCfgDir, { recursive: true });

  const hub = createBridgeHub({ secret: testSecret, port: 0 });
  const boundPort = await hub.start();
  testSecret.port = boundPort;
  fs.writeFileSync(
    path.join(process.env.AGY_CHROME_BRIDGE_CONFIG_DIR, 'secret.json'),
    JSON.stringify(testSecret, null, 2),
    { mode: 0o600 }
  );

  try {
    // 2a. Reject web page Origin (CSRF / DNS rebinding defense)
    await assert.rejects(
      () => connectMaskedWsClient({
        port: boundPort,
        headers: { Origin: 'https://malicious.example.com' },
      }),
      /403/
    );

    // 2b. Reject unauthorized HTTP /rpc
    const badRpc = await fetch(`http://127.0.0.1:${boundPort}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agy-Bridge-Token': 'wrong-token' },
      body: JSON.stringify({ method: 'list_browsers', params: {} }),
    });
    assert.equal(badRpc.status, 401);

    // 2c. Reject valid extension origin with wrong hello secret
    const rogueExt = await connectMaskedWsClient({
      port: boundPort,
      headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    });
    const closedPromise = new Promise((r) => rogueExt.onClose(r));
    rogueExt.sendJson({ type: 'hello', token: 'bad', browserId: 'prof-rogue' });
    await closedPromise;
    assert.equal(hub.browsers.size, 0);

    // 2d. Survive abrupt TCP RST (ECONNRESET) when Chrome reloads extension Service Worker
    const rstExt = await connectMaskedWsClient({
      port: boundPort,
      headers: { Origin: 'chrome-extension://dddddddddddddddddddddddddddddddd' },
    });
    rstExt.reset();
    await new Promise((r) => setTimeout(r, 80));
    const healthAfterRst = await fetch(`http://127.0.0.1:${boundPort}/health`);
    assert.equal(healthAfterRst.status, 200);
    console.log('  PASS: Unauthorized Origin, HTTP RPC, invalid token rejected, and TCP RST survived.');

    console.log('[3/5] Multi-profile Chrome isolation & full MCP Stdio E2E loop...');
    // Connect two simulated Chrome profiles with overlapping tabId=101
    const onePxPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    // Pad payload > 70KB to exercise 64-bit WebSocket payload length (len=127)
    const largeTextPad = 'A'.repeat(75_000);

    const extUltra = await connectMaskedWsClient({
      port: boundPort,
      headers: { Origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    });
    extUltra.sendFragmentedWithInterleavedPing({
      type: 'hello',
      token: testSecret.token,
      browserId: 'prof-ultra001',
      profileEmail: 'ultra-pro@example.com',
      tabs: [
        { id: 101, windowId: 1, active: true, windowFocused: true, title: 'ChatGPT Pro 5.5', url: 'https://chatgpt.com/' },
        { id: 102, windowId: 1, active: false, windowFocused: true, title: 'Colab G4', url: 'https://colab.research.google.com/' },
      ],
    });

    extUltra.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'command') {
        if (msg.action === 'get_tabs') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: {
              tabs: [
                { id: 101, windowId: 1, active: true, windowFocused: true, title: 'ChatGPT Pro 5.5', url: 'https://chatgpt.com/' },
                { id: 102, windowId: 1, active: false, windowFocused: true, title: 'Colab G4', url: 'https://colab.research.google.com/' },
              ],
            },
          });
        } else if (msg.action === 'snapshot') {
          // Support delayed snapshot to verify out-of-order response rejection in Hub
          const snapId = `cs_ultra_${msg.reqId}`;
          const sendSnap = () => extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: {
              tabId: msg.params.tabId,
              snapshotId: snapId,
              documentId: 'd_ultra_doc1',
              title: 'ChatGPT Pro 5.5',
              url: 'https://chatgpt.com/',
              elementCount: 1,
              elements: [{ ref: `@${snapId}:e1`, tag: 'div', role: 'textbox', label: 'Ask anything' }],
              text: msg.params.selector === '#slow' ? 'slow' : largeTextPad,
            },
          });
          if (msg.params.selector === '#slow') {
            setTimeout(sendSnap, 120);
          } else {
            sendSnap();
          }
        } else if (msg.action === 'navigate') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: { ok: true, tabId: msg.params.tabId, url: msg.params.url },
          });
        } else if (msg.action === 'cdp') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: { ok: true, method: msg.params.method },
          });
        } else if (msg.action === 'batch') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: {
              ok: true,
              totalSteps: msg.params.steps.length,
              completedSteps: msg.params.steps.length,
              results: msg.params.steps.map((s, i) => ({ index: i, action: s.action, ok: true, documentId: s.documentId || null })),
            },
          });
        } else if (msg.action === 'interact') {
          if (msg.params.action === 'click_point') {
            const dpr = msg.params.coordSpace === 'screenshot' ? 1.6 : 1;
            extUltra.sendJson({
              type: 'response',
              reqId: msg.reqId,
              ok: true,
              result: {
                ok: true,
                action: 'click_point',
                coordSpace: msg.params.coordSpace || 'css',
                ...(msg.params.coordSpace === 'screenshot' ? { devicePixelRatio: dpr } : {}),
                inputCoords: { x: msg.params.x, y: msg.params.y },
                cssCoords: { x: Math.round((msg.params.x / dpr) * 10) / 10, y: Math.round((msg.params.y / dpr) * 10) / 10 },
                ...(msg.params.verifyVisualChange ? { visualDiff: { changed: true, changedPct: 12.5, meanAbsDelta: 18.2, thresholdPct: 0.5, sampleSize: '64x64' } } : {}),
              },
            });
          } else {
            extUltra.sendJson({
              type: 'response',
              reqId: msg.reqId,
              ok: true,
              result: {
                ok: true,
                action: msg.params.action,
                documentId: msg.params.documentId || null,
                valueLength: (msg.params.value || '').length,
              },
            });
          }
        } else if (msg.action === 'upload_files') {
          if (msg.params.selector === '#fail-echo') {
            extUltra.sendJson({
              type: 'response',
              reqId: msg.reqId,
              ok: false,
              error: `CDP_ERR: failed to set ${msg.params.files[0]}`,
            });
          } else {
            extUltra.sendJson({
              type: 'response',
              reqId: msg.reqId,
              ok: true,
              result: {
                ok: true,
                tabId: msg.params.tabId,
                frameId: msg.params.frameId || 0,
                uploadedCount: msg.params.files.length,
                documentId: msg.params.documentId || null,
              },
            });
          }
        } else if (msg.action === 'dialog') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: {
              ok: true,
              tabId: msg.params.tabId,
              action: msg.params.action,
              pending: msg.params.action === 'inspect'
                ? { type: 'prompt', message: 'Enter code', url: 'https://a.test/cb?token=secret99#access_token=frag88' }
                : null,
              ...(msg.params.action === 'unwatch' ? { watching: false, detached: true } : {}),
            },
          });
        } else if (msg.action === 'diagnostics') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: {
              ok: true,
              tabId: msg.params.tabId,
              capturing: true,
              console: [{ level: 'error', text: 'Failed Bearer supersecrettoken123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456' }],
              network: [{
                method: 'POST',
                url: 'https://api.test/v1?token=qtok99#id_token=ftok88',
                status: 500,
                failed: true,
                requestHeaders: { Authorization: 'Bearer htok77', 'Content-Type': 'application/json', 'X-Custom': 'ok' },
                responseHeaders: { 'Set-Cookie': 'sid=cookie66' },
              }],
            },
          });
        } else if (msg.action === 'screenshot') {
          extUltra.sendJson({
            type: 'response',
            reqId: msg.reqId,
            ok: true,
            result: {
              tabId: msg.params.tabId,
              dataUrl: `data:image/png;base64,${onePxPngBase64}`,
              viewport: { width: 1440, height: 900 },
              ...(msg.params.fullPage ? { devicePixelRatio: 0 } : { devicePixelRatio: 1.6 }),
            },
          });
        }
      }
    });

    const extFree = await connectMaskedWsClient({
      port: boundPort,
      headers: { Origin: 'chrome-extension://cccccccccccccccccccccccccccccccc' },
    });
    extFree.sendJson({
      type: 'hello',
      token: testSecret.token,
      browserId: 'prof-free0002',
      profileEmail: 'free-tier@example.com',
      tabs: [
        { id: 101, windowId: 2, active: true, windowFocused: false, title: 'ChatGPT Free', url: 'https://chatgpt.com/' },
      ],
    });
    extFree.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'command' && msg.action === 'get_tabs') {
        extFree.sendJson({
          type: 'response',
          reqId: msg.reqId,
          ok: true,
          result: {
            tabs: [{ id: 101, windowId: 2, active: true, windowFocused: false, title: 'ChatGPT Free', url: 'https://chatgpt.com/' }],
          },
        });
      }
    });

    // Wait for both profiles to finish handshake
    for (let i = 0; i < 20 && hub.browsers.size < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(hub.browsers.size, 2);

    const bridgeMcp = spawnMcpClient(
      process.execPath,
      [path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'mcp_server.mjs')],
      { AGY_CHROME_BRIDGE_CONFIG_DIR: process.env.AGY_CHROME_BRIDGE_CONFIG_DIR }
    );

    try {
      const initRes = await bridgeMcp.request('initialize', { protocolVersion: '2024-11-05' });
      assert.equal(initRes.serverInfo.name, 'agy-chrome-bridge');

      const toolsRes = await bridgeMcp.request('tools/list');
      assert.equal(toolsRes.tools.length, 16);

      // Ambiguous tabId=101 across two profiles MUST return isError instead of acting on the wrong account
      const ambigCall = await bridgeMcp.request('tools/call', {
        name: 'chrome_snapshot',
        arguments: { tabId: 101 },
      });
      assert.equal(ambigCall.isError, true);
      assert.match(ambigCall.content[0].text, /Multiple Chrome profiles have a tab with id=101/);

      // Name the Ultra profile and target it explicitly
      await bridgeMcp.request('tools/call', {
        name: 'chrome_name_profile',
        arguments: { browser: 'prof-ultra001', alias: 'ultra-main' },
      });

      const snapCall = await bridgeMcp.request('tools/call', {
        name: 'chrome_snapshot',
        arguments: { browser: 'ultra-main', tabId: 101 },
      });
      assert.ok(!snapCall.isError);
      const snapData = JSON.parse(snapCall.content[0].text);
      assert.equal(snapData.browserId, 'prof-ultra001');
      assert.equal(snapData.alias, 'ultra-main');
      assert.equal(snapData.text.length, 75_000);
      assert.ok(snapData.snapshotId, 'snapshotId must be present');
      const boundRef = snapData.elements[0].ref;
      assert.match(boundRef, /^@cs_ultra_.*:e1$/);

      // Valid bound ref forwards documentId automatically
      const okInteract = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: boundRef },
      });
      assert.ok(!okInteract.isError);
      assert.equal(JSON.parse(okInteract.content[0].text).documentId, 'd_ultra_doc1');

      // Cross-tab ref MUST fail fast at Hub with TARGET_MISMATCH
      const wrongTab = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 102, action: 'click', ref: boundRef },
      });
      assert.equal(wrongTab.isError, true);
      assert.match(wrongTab.content[0].text, /TARGET_MISMATCH/);

      // Cross-profile ref MUST fail fast at Hub with TARGET_MISMATCH
      const wrongProf = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'prof-free0002', tabId: 101, action: 'click', ref: boundRef },
      });
      assert.equal(wrongProf.isError, true);
      assert.match(wrongProf.content[0].text, /TARGET_MISMATCH/);

      // Bare ref MUST fail fast with INVALID_REF
      const bareRef = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: 'e1' },
      });
      assert.equal(bareRef.isError, true);
      assert.match(bareRef.content[0].text, /INVALID_REF/);

      // Unknown snapshot ref MUST fail closed at Hub with STALE_REF
      const unknownSnap = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: '@cs_unknown_999:e1' },
      });
      assert.equal(unknownSnap.isError, true);
      assert.match(unknownSnap.content[0].text, /STALE_REF/);

      // chrome_batch succeeds and forwards documentId per step
      const batchOk = await bridgeMcp.request('tools/call', {
        name: 'chrome_batch',
        arguments: {
          browser: 'ultra-main',
          tabId: 101,
          steps: [
            { action: 'fill', ref: boundRef, value: 'hello' },
            { action: 'click', ref: boundRef },
          ],
        },
      });
      assert.ok(!batchOk.isError);
      const batchData = JSON.parse(batchOk.content[0].text);
      assert.equal(batchData.completedSteps, 2);
      assert.equal(batchData.results[0].documentId, 'd_ultra_doc1');

      // Navigating the tab invalidates the prior snapshot ref -> STALE_REF
      await bridgeMcp.request('tools/call', {
        name: 'chrome_navigate',
        arguments: { browser: 'ultra-main', tabId: 101, url: 'https://chatgpt.com/new' },
      });
      const staleInteract = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: boundRef },
      });
      assert.equal(staleInteract.isError, true);
      assert.match(staleInteract.content[0].text, /STALE_REF/);

      // Out-of-order concurrent snapshots: slow earlier request MUST NOT overwrite newer snapshot
      const slowSnapP = bridgeMcp.request('tools/call', {
        name: 'chrome_snapshot',
        arguments: { browser: 'ultra-main', tabId: 101, selector: '#slow' },
      });
      await new Promise((r) => setTimeout(r, 20));
      const fastSnapP = bridgeMcp.request('tools/call', {
        name: 'chrome_snapshot',
        arguments: { browser: 'ultra-main', tabId: 101 },
      });
      const [slowSnapRes, fastSnapRes] = await Promise.all([slowSnapP, fastSnapP]);
      const slowSnap = JSON.parse(slowSnapRes.content[0].text);
      const fastSnap = JSON.parse(fastSnapRes.content[0].text);
      assert.equal(slowSnap.staleOutOfOrder, true, 'late older snapshot must be flagged staleOutOfOrder');
      const lateRefTry = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: slowSnap.elements[0].ref },
      });
      assert.equal(lateRefTry.isError, true);
      assert.match(lateRefTry.content[0].text, /out_of_order/);
      const freshRefTry = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: fastSnap.elements[0].ref },
      });
      assert.ok(!freshRefTry.isError, 'newer snapshot ref must remain valid');

      // CDP Page.navigate invalidates snapshot
      await bridgeMcp.request('tools/call', {
        name: 'chrome_cdp_command',
        arguments: { browser: 'ultra-main', tabId: 101, method: 'Page.navigate', commandParams: { url: 'https://example.com' } },
      });
      const afterCdpNav = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: fastSnap.elements[0].ref },
      });
      assert.equal(afterCdpNav.isError, true);
      assert.match(afterCdpNav.content[0].text, /STALE_REF/);

      const shotCall = await bridgeMcp.request('tools/call', {
        name: 'chrome_screenshot',
        arguments: { browser: 'ultra-main', tabId: 101 },
      });
      const shotData = JSON.parse(shotCall.content[0].text);
      assert.ok(fs.existsSync(shotData.filePath));
      assert.ok(shotData.byteLength > 0);
      assert.equal(shotData.devicePixelRatio, 1.6);

      // Non-positive devicePixelRatio from an extension must normalize safely to null
      const badDprShot = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_screenshot',
        arguments: { browser: 'ultra-main', tabId: 101, fullPage: true },
      })).content[0].text);
      assert.equal(badDprShot.devicePixelRatio, null);

      // End-to-end tools/call coverage for click_point, upload_files, dialog, and diagnostics
      const cpCall = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click_point', x: 528, y: 304, coordSpace: 'screenshot', verifyVisualChange: true },
      })).content[0].text);
      assert.equal(cpCall.ok, true);
      assert.equal(cpCall.cssCoords.x, 330);
      assert.equal(cpCall.cssCoords.y, 190);
      assert.equal(cpCall.visualDiff.changed, true);

      const badCp = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click_point', x: -5, y: 10 },
      });
      assert.equal(badCp.isError, true);
      assert.match(badCp.content[0].text, /INVALID_PARAMS/);

      const upTmpFile = path.join('/tmp', `agy-e2e-upload-${process.pid}.txt`);
      fs.writeFileSync(upTmpFile, 'hello-upload');
      try {
        const upOk = JSON.parse((await bridgeMcp.request('tools/call', {
          name: 'chrome_upload_files',
          arguments: { browser: 'ultra-main', tabId: 101, selector: '#up', documentId: 'doc_sel_1', files: [upTmpFile] },
        })).content[0].text);
        assert.equal(upOk.ok, true);
        assert.equal(upOk.documentId, 'doc_sel_1');
        assert.equal(upOk.files[0].name, path.basename(upTmpFile));
        assert.ok(!JSON.stringify(upOk).includes('/private/tmp') && !JSON.stringify(upOk).includes('/tmp/agy-e2e-upload'));

        // Extension error echoing realPath must be redacted by hub to basename only
        const upErr = await bridgeMcp.request('tools/call', {
          name: 'chrome_upload_files',
          arguments: { browser: 'ultra-main', tabId: 101, selector: '#fail-echo', files: [upTmpFile] },
        });
        assert.equal(upErr.isError, true);
        assert.ok(upErr.content[0].text.includes(path.basename(upTmpFile)));
        assert.ok(!upErr.content[0].text.includes('/private/tmp'));
      } finally {
        fs.rmSync(upTmpFile, { force: true });
      }

      const dlgInspect = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_dialog',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'inspect' },
      })).content[0].text);
      assert.ok(!dlgInspect.pending.url.includes('secret99') && !dlgInspect.pending.url.includes('frag88'));
      const dlgUnwatch = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_dialog',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'unwatch' },
      })).content[0].text);
      assert.equal(dlgUnwatch.detached, true);

      // chrome_diagnostics default includeHeaders=false omits headers + redacts Bearer/JWT in console.text
      const diagMin = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_diagnostics',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'read' },
      })).content[0].text);
      assert.equal(diagMin.network[0].requestHeaders, undefined);
      assert.equal(diagMin.network[0].responseHeaders, undefined);
      assert.ok(!JSON.stringify(diagMin).includes('supersecrettoken123') && !JSON.stringify(diagMin).includes('sig123456'));
      assert.ok(!JSON.stringify(diagMin).includes('qtok99') && !JSON.stringify(diagMin).includes('ftok88'));

      // includeHeaders=true returns redacted headers
      const diagHdrs = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_diagnostics',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'read', includeHeaders: true },
      })).content[0].text);
      assert.equal(diagHdrs.network[0].requestHeaders.Authorization, '[REDACTED]');
      assert.equal(diagHdrs.network[0].responseHeaders['Set-Cookie'], '[REDACTED]');
      assert.equal(diagHdrs.network[0].requestHeaders['Content-Type'], 'application/json');
      assert.equal(diagHdrs.network[0].requestHeaders['X-Custom'], '[REDACTED]');

      // Snapshot before disconnect/reconnect must be invalidated on reconnect
      const preDiscSnap = JSON.parse((await bridgeMcp.request('tools/call', {
        name: 'chrome_snapshot',
        arguments: { browser: 'ultra-main', tabId: 101 },
      })).content[0].text);
      extUltra.reset();
      await new Promise((r) => setTimeout(r, 80));
      const extUltra2 = await connectMaskedWsClient({
        port: boundPort,
        headers: { Origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      });
      extUltra2.sendJson({
        type: 'hello',
        token: testSecret.token,
        browserId: 'prof-ultra001',
        profileEmail: 'ultra-pro@example.com',
        tabs: [{ id: 101, windowId: 1, active: true, windowFocused: true, title: 'Reconnected', url: 'https://chatgpt.com/' }],
      });
      for (let i = 0; i < 20 && hub.browsers.size < 2; i++) await new Promise((r) => setTimeout(r, 40));
      const afterDiscTry = await bridgeMcp.request('tools/call', {
        name: 'chrome_interact',
        arguments: { browser: 'ultra-main', tabId: 101, action: 'click', ref: preDiscSnap.elements[0].ref },
      });
      assert.equal(afterDiscTry.isError, true);
      assert.match(afterDiscTry.content[0].text, /STALE_REF/);
      extUltra2.close();

      // Direct unit verification of injected ISOLATED-world functions from chrome-extension/background.js
      const domSrc = fs.readFileSync(path.join(REPO_ROOT, 'chrome-extension', 'dom_injected.js'), 'utf8')
        .replace(/^export\s+/gm, '');
      assert.ok(domSrc.includes('function domSnapshotInjected('));
      const listeners = {};
      const mkEl = (tag, role, text) => {
        const attrs = role ? { role } : {};
        return {
          tagName: tag.toUpperCase(),
          isConnected: true,
          value: '',
          innerText: text,
          textContent: text,
          disabled: false,
          isContentEditable: false,
          id: '',
          attrs,
          setAttribute(k, v) { attrs[k] = String(v); },
          getAttribute(k) { return attrs[k] ?? null; },
          matches() { return true; },
          querySelectorAll() { return []; },
          getBoundingClientRect() { return { left: 10, top: 20, width: 100, height: 30 }; },
          scrollIntoView() {},
          focus() {},
          click() { this.clicked = (this.clicked || 0) + 1; },
          dispatchEvent() { return true; },
        };
      };
      const fakeInput = mkEl('input', 'textbox', '');
      const fakeBtn = mkEl('button', 'button', 'Submit');
      const fakeBody = {
        innerText: 'Submit',
        matches() { return false; },
        querySelectorAll() { return [fakeInput, fakeBtn]; },
      };
      const fakeWin = {
        innerWidth: 1280,
        innerHeight: 720,
        scrollX: 0,
        scrollY: 0,
        scrollBy() {},
        getComputedStyle() { return { display: 'block', visibility: 'visible', opacity: '1' }; },
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      };
      const fakeEditable = {
        ...mkEl('div', 'textbox', 'readonly-editor'),
        isContentEditable: true,
        get innerText() { return 'locked-content'; },
      };
      const sandbox = {
        window: fakeWin,
        document: {
          title: 'Test',
          body: fakeBody,
          documentElement: { scrollHeight: 720, dataset: {} },
          querySelector(sel) { return sel === '[contenteditable]' ? fakeEditable : null; },
        },
        location: { href: 'https://example.test/form' },
        getComputedStyle: fakeWin.getComputedStyle,
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        HTMLSelectElement: class {},
        PointerEvent: class { constructor(t, o) { this.t = t; this.o = o; } },
        MouseEvent: class { constructor(t, o) { this.t = t; this.o = o; } },
        InputEvent: class { constructor(t, o) { this.t = t; this.o = o; } },
        KeyboardEvent: class { constructor(t, o) { this.t = t; this.o = o; } },
        Event: class { constructor(t, o) { this.t = t; this.o = o; } },
        CSS: { escape: (s) => s },
        Date, Math, Map, Set, Array, String, Number, Boolean, Object, Promise, setTimeout,
      };
      vm.runInNewContext(`${domSrc}\nthis.__fns = { domSnapshotInjected, domInteractInjected, domBatchInjected };`, sandbox);
      const { domSnapshotInjected, domInteractInjected, domBatchInjected } = sandbox.__fns;

      const s1 = domSnapshotInjected({ includeText: false });
      assert.equal(s1.elements.length, 2);
      // Must NOT leak data-agy-* attributes into DOM (prevents page-script spoofing)
      assert.equal(fakeInput.attrs['data-agy-ref'], undefined, 'must not write data-agy-ref to DOM');
      assert.equal(fakeBtn.attrs['data-agy-snap'], undefined, 'must not write data-agy-snap to DOM');

      // Run a 2-step batch (fill + click) and verify read-back
      const bRes = await domBatchInjected({
        documentId: s1.documentId,
        steps: [
          { action: 'fill', ref: s1.elements[0].ref, value: 'alice', requireVerify: true },
          { action: 'click', ref: s1.elements[1].ref },
        ],
      });
      assert.equal(bRes.ok, true);
      assert.equal(bRes.completedSteps, 2);
      assert.equal(bRes.results[0].verified, true);
      assert.equal(fakeBtn.clicked, 1);

      // Re-rendering (role mutation) MUST fail with TARGET_CHANGED
      fakeBtn.setAttribute('role', 'link');
      const driftRes = await domInteractInjected({ action: 'click', ref: s1.elements[1].ref, documentId: s1.documentId });
      assert.match(driftRes.error || '', /TARGET_CHANGED/);
      fakeBtn.setAttribute('role', 'button');

      // New snapshot supersedes s1 (with monotonic snapshotSeq=2); late seq=1 MUST NOT overwrite ISOLATED Map
      const s2 = domSnapshotInjected({ includeText: false, snapshotSeq: 2 });
      const sLate = domSnapshotInjected({ includeText: false, snapshotSeq: 1 });
      assert.equal(sLate.staleOutOfOrder, true);
      assert.equal(fakeWin.__agySnapState.activeSnapId, s2.snapshotId, 'late snapshot must not clobber activeSnapId');

      // wait_for(state:'hidden') on stale s1 ref MUST return STALE_REF, NOT ok:true!
      const hiddenStale = await domInteractInjected({
        action: 'wait_for',
        state: 'hidden',
        timeoutMs: 200,
        ref: s1.elements[1].ref,
        documentId: s1.documentId,
      });
      assert.match(hiddenStale.error || '', /STALE_REF/, 'wait_for(hidden) must reject stale ref instead of reporting hidden');

      // wait_for(state:'hidden') on nonexistent ref inside ACTIVE snapshot MUST return INVALID_REF (single + batch)
      const missingRef = `@${s2.snapshotId}:e999`;
      const hiddenMissingSingle = await domInteractInjected({
        action: 'wait_for',
        state: 'hidden',
        timeoutMs: 100,
        ref: missingRef,
        documentId: s2.documentId,
      });
      assert.match(hiddenMissingSingle.error || '', /INVALID_REF/);
      const hiddenMissingBatch = await domBatchInjected({
        documentId: s2.documentId,
        steps: [{ action: 'wait_for', state: 'hidden', timeoutMs: 100, ref: missingRef }],
      });
      assert.equal(hiddenMissingBatch.ok, false);
      assert.match(hiddenMissingBatch.results[0].error || '', /INVALID_REF/);

      // contentEditable fill MUST honor requireVerify: true (including rollback whose old text still contains substring!)
      const badCeFill = await domBatchInjected({
        documentId: s2.documentId,
        steps: [{ action: 'fill', selector: '[contenteditable]', value: 'locked', requireVerify: true }],
      });
      assert.equal(badCeFill.ok, false);
      assert.match(badCeFill.results[0].error || '', /FILL_UNVERIFIED/);

      // Already-expired absolute deadlineEpochMs (simulated SW injection queue delay) MUST stop before step 0
      const clicksBeforeAbs = fakeBtn.clicked;
      const bExpired = await domBatchInjected({
        documentId: s2.documentId,
        maxDurationMs: 5000,
        deadlineEpochMs: Date.now() - 10,
        steps: [{ action: 'click', ref: s2.elements[1].ref }],
      });
      assert.equal(bExpired.ok, false);
      assert.equal(bExpired.completedSteps, 0);
      assert.match(bExpired.results[0].error || '', /BATCH_TIMEOUT/);
      assert.equal(fakeBtn.clicked, clicksBeforeAbs, 'expired deadlineEpochMs must block step 0');

      // New hubSessionId resets activeHubSeq watermark cleanly (simulates Hub daemon restart)
      const sNewHub = domSnapshotInjected({ includeText: false, snapshotSeq: 1, hubSessionId: 'hub-session-2' });
      assert.notEqual(sNewHub.staleOutOfOrder, true);
      assert.equal(fakeWin.__agySnapState.activeSnapId, sNewHub.snapshotId);
      // Restore s2 watermark check with seq=2 on same session
      const s2Restored = domSnapshotInjected({ includeText: false, snapshotSeq: 2, hubSessionId: 'hub-session-2' });
      assert.equal(fakeWin.__agySnapState.activeSnapId, s2Restored.snapshotId);
      // Update s2 alias via detach & bfcache checks using s2Restored below
      s2.snapshotId = s2Restored.snapshotId;
      s2.documentId = s2Restored.documentId;
      s2.elements = s2Restored.elements;

      // Batch maxDurationMs deadline stops execution BEFORE later write step fires
      const clicksBeforeTimeout = fakeBtn.clicked;
      const bTimedOut = await domBatchInjected({
        documentId: s2.documentId,
        maxDurationMs: 60,
        steps: [
          { action: 'wait_for', value: 'NEVER_APPEARS', timeoutMs: 5000 },
          { action: 'click', ref: s2.elements[1].ref },
        ],
      });
      assert.equal(bTimedOut.ok, false);
      assert.equal(bTimedOut.completedSteps, 0);
      assert.match(bTimedOut.results[0].error || '', /BATCH_TIMEOUT/);
      assert.equal(fakeBtn.clicked, clicksBeforeTimeout, 'step after BATCH_TIMEOUT must not execute');

      // Batch stops cleanly if an element detaches mid-sequence (simulated re-render)
      const bDetach = await domBatchInjected({
        documentId: s2.documentId,
        steps: [
          { action: 'click', ref: s2.elements[1].ref },
          { action: 'fill', ref: s2.elements[0].ref, value: 'after' },
        ],
      });
      assert.equal(bDetach.ok, true);
      fakeInput.isConnected = false;
      const bDetach2 = await domBatchInjected({
        documentId: s2.documentId,
        steps: [
          { action: 'click', ref: s2.elements[1].ref },
          { action: 'fill', ref: s2.elements[0].ref, value: 'gone' },
        ],
      });
      assert.equal(bDetach2.ok, false);
      assert.equal(bDetach2.completedSteps, 1);
      assert.equal(bDetach2.failedStepIndex, 1);
      assert.match(bDetach2.results[1].error, /detached/);
      fakeInput.isConnected = true;

      // Test iframe ref formatting (@snap:f<id>:e<N>) and frame-context defense-in-depth in ISOLATED world
      const iframeRef = `@${s2.snapshotId}:f7:e1`;
      const wrongTopRes = await domInteractInjected({ action: 'click', ref: iframeRef, documentId: s2.documentId });
      assert.match(wrongTopRes.error || '', /TARGET_MISMATCH/, 'subframe ref executed in top frame must fail TARGET_MISMATCH');
      fakeWin.top = {}; // simulate subframe context
      const subOk = await domInteractInjected({ action: 'click', ref: `@${s2.snapshotId}:f7:e2`, documentId: s2.documentId });
      assert.equal(subOk.ok, true);
      const subBatchOk = await domBatchInjected({
        documentId: s2.documentId,
        steps: [{ action: 'fill', ref: iframeRef, value: 'batch-iframe', requireVerify: true }],
      });
      assert.equal(subBatchOk.ok, true);
      assert.equal(subBatchOk.results[0].verified, true);
      const wrongSubRes = await domInteractInjected({ action: 'click', ref: `@${s2.snapshotId}:f0:e1`, documentId: s2.documentId });
      assert.match(wrongSubRes.error || '', /TARGET_MISMATCH/, 'f0 ref executed in subframe must fail TARGET_MISMATCH');
      fakeWin.top = fakeWin;

      // Non-string / null / empty / falsy ref MUST be rejected with INVALID_REF (never fall back to selector or window scroll)
      for (const badRef of [null, '', '  ', false, 0, [iframeRef], 123]) {
        const badSingle = await domInteractInjected({ action: 'scroll', ref: badRef, selector: '[contenteditable]', documentId: s2.documentId });
        assert.match(badSingle.error || '', /INVALID_REF/, `expected INVALID_REF for single ref=${JSON.stringify(badRef)}`);
        const badBatch = await domBatchInjected({ documentId: s2.documentId, steps: [{ action: 'scroll', ref: badRef, selector: '[contenteditable]' }] });
        assert.equal(badBatch.ok, false);
        assert.match(badBatch.results[0].error || '', /INVALID_REF/, `expected INVALID_REF for batch ref=${JSON.stringify(badRef)}`);
      }
      const staleSel = await domInteractInjected({ action: 'click', selector: '[contenteditable]', documentId: 'doc_old_gone' });
      assert.match(staleSel.error || '', /STALE_REF/);

      // bfcache restore (pageshow persisted=true) invalidates active snapshot & docId
      for (const fn of listeners.pageshow || []) fn({ persisted: true });
      const afterBfcache = await domInteractInjected({ action: 'click', ref: s2.elements[1].ref, documentId: s2.documentId });
      assert.match(afterBfcache.error || '', /STALE_REF/);

      console.log('  PASS: Multi-profile isolation, fail-closed refs, out-of-order/reconnect/CDP/bfcache invalidation, ISOLATED Map, and chrome_batch verified.');
    } finally {
      bridgeMcp.close();
      extUltra.close();
      extFree.close();
    }
  } finally {
    await hub.stop();
    if (prevBridgeCfgDir === undefined) delete process.env.AGY_CHROME_BRIDGE_CONFIG_DIR;
    else process.env.AGY_CHROME_BRIDGE_CONFIG_DIR = prevBridgeCfgDir;
  }
}
