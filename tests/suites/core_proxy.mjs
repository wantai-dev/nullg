import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import vm from 'node:vm';
import { REPO_ROOT, spawnMcpClient } from './helpers.mjs';

export async function runCoreProxySuite({ tempRoot, cuBin, cancelBin, stubHelper, ocrSampleImg, effectiveTestOcrRev }) {
    // Verify v1.5.1 thin core proxy with fully isolated Chrome config + scrubbed AGY_PROXY_* + state-machine stub regressions
    const proxyScript = path.join(REPO_ROOT, 'packages', 'core-proxy', 'mcp_proxy.mjs');
    const isoChromeCfg = path.join(tempRoot, 'proxy-chrome-cfg');
    fs.mkdirSync(isoChromeCfg, { recursive: true });
    const baseProxyEnv = {
      AGY_CHROME_BRIDGE_CONFIG_DIR: isoChromeCfg,
      AGY_CHROME_BRIDGE_NO_WARMUP: '1',
      AGY_COMPUTER_USE_CONFIG_DIR: path.join(tempRoot, 'cancel-cfg'),
      AGY_OCR_REVISION: '2',
      AGY_PROXY_CHROME_SCRIPT: undefined,
      AGY_PROXY_CU_BIN: cancelBin,
      AGY_PROXY_CUA_BIN: undefined,
      AGY_PROXY_DISABLE_CUA: '1',
      AGY_PROXY_EXTRA_TOOLS: undefined,
      AGY_PROXY_INIT_TIMEOUT_MS: undefined,
      AGY_PROXY_CALL_TIMEOUT_MS: undefined,
    };
    const proxyGpidFile = path.join(tempRoot, 'proxy-gpid.txt');
    fs.writeFileSync(stubHelper, `#!/bin/sh\nsleep 20 &\necho $! > "${proxyGpidFile}"\nwait\n`, { mode: 0o755 });
    const proxyDegraded = spawnMcpClient(process.execPath, [proxyScript], baseProxyEnv);
    try {
      const pInit = await proxyDegraded.request('initialize', { protocolVersion: '2024-11-05' });
      assert.equal(pInit.serverInfo.name, 'agy-computer-use-core');
      const pList = await proxyDegraded.request('tools/list', {});
      assert.equal(pList.tools.length, 24, `Expected 24 tools with cua disabled, got ${pList.tools.length}`);
      assert.ok(pList.tools.some((t) => t.name === 'chrome_navigate'), 'Core 24 must expose chrome_navigate');
      assert.ok(pList.tools.some((t) => t.name === 'chrome_close_tab'), 'Core 24 must expose chrome_close_tab');
      await assert.rejects(
        () => proxyDegraded.request('tools/call', { name: 'desktop_focus_app', arguments: { app: 'Finder' } }),
        /not exposed in core profile/
      );
      const pWin = await proxyDegraded.request('tools/call', { name: 'desktop_list_windows', arguments: { app: 'Finder' } });
      assert.ok(!pWin.isError);
      assert.equal(JSON.parse(pWin.content[0].text).contentSecurity?.trust, 'untrusted_external');
      const { id: pcId, promise: pcP } = proxyDegraded.requestWithId('tools/call', {
        name: 'desktop_ocr',
        arguments: { imagePath: ocrSampleImg },
      });
      for (let i = 0; i < 40 && !fs.existsSync(proxyGpidFile); i++) await new Promise((r) => setTimeout(r, 25));
      proxyDegraded.notify('notifications/cancelled', { requestId: pcId, reason: 'proxy_cancel_test' });
      const pcOut = await pcP;
      assert.equal(pcOut.isError, true);
      assert.match(pcOut.content[0].text, /CANCELLED/);
      if (fs.existsSync(proxyGpidFile)) {
        const gpid = Number(fs.readFileSync(proxyGpidFile, 'utf8').trim());
        await new Promise((r) => setTimeout(r, 120));
        let alive = true;
        try { process.kill(gpid, 0); } catch { alive = false; }
        assert.equal(alive, false, `Proxy cancel leaked grandchild pid ${gpid}`);
      }
    } finally {
      proxyDegraded.close();
    }

    // Proxy state-machine stub test: same-batch pre-boot cancel, JSON null line, duplicate ID, namespaced extra tool,
    // pagination nextCursor, upstream crash tool withdrawal, and graceful EOF shutdown child reaping.
    const stubUpLog = path.join(tempRoot, 'stub-up.log');
    const stubUpScript = path.join(tempRoot, 'stub_upstream.mjs');
    const stubUpPidFile = path.join(tempRoot, 'stub-up.pid');
    fs.writeFileSync(
      stubUpScript,
      `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      fs.writeFileSync(${JSON.stringify(stubUpPidFile)}, String(process.pid));
      const rl = readline.createInterface({ input: process.stdin });
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        if (m.id === undefined) return;
        if (m.method === 'initialize') {
          setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stub-cu', version: '1.0.0' } } }), 60);
        } else if (m.method === 'tools/list') {
          if (!m.params?.cursor) {
            send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'desktop_list_windows', description: 'p1', inputSchema: { type: 'object' } }], nextCursor: 'page2' } });
          } else {
            send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'desktop_ocr', description: 'p2', inputSchema: { type: 'object' } }, { name: 'desktop_focus_app', description: 'extra', inputSchema: { type: 'object' } }] } });
          }
        } else if (m.method === 'tools/call') {
          fs.appendFileSync(${JSON.stringify(stubUpLog)}, m.params.name + '\\n');
          if (m.params.name === 'desktop_list_windows') {
            setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }), 120);
          } else {
            send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } });
          }
        }
      });
      rl.on('close', () => process.exit(0));
      `,
      { mode: 0o755 }
    );
    const rawProxy = spawn(process.execPath, [proxyScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...baseProxyEnv,
        AGY_PROXY_CU_BIN: stubUpScript,
        AGY_PROXY_EXTRA_TOOLS: 'agy-computer-use:desktop_focus_app',
      },
    });
    const rpLines = [];
    const rpRl = readline.createInterface({ input: rawProxy.stdout });
    const waitMsg = (pred, timeoutMs = 6000) => new Promise((resolve, reject) => {
      const idx = rpLines.findIndex(pred);
      if (idx >= 0) return resolve(rpLines.splice(idx, 1)[0]);
      const timer = setTimeout(() => reject(new Error('waitMsg timeout')), timeoutMs);
      const onLine = (line) => {
        const parsed = JSON.parse(line);
        if (pred(parsed)) {
          clearTimeout(timer);
          rpRl.off('line', onLine);
          resolve(parsed);
        } else {
          rpLines.push(parsed);
        }
      };
      rpRl.on('line', onLine);
    });
    try {
      // Send JSON null + same-batch tools/call(id:10) + notifications/cancelled(id:10) BEFORE boot resolves!
      rawProxy.stdin.write(
        `null\n`
        + `${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'desktop_ocr', arguments: {} } })}\n`
        + `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10, reason: 'same_batch' } })}\n`
      );
      const nullErr = await waitMsg((m) => m.id === null && m.error?.code === -32600);
      assert.equal(nullErr.error.code, -32600);
      const preCancelRes = await waitMsg((m) => m.id === 10);
      assert.equal(preCancelRes.result?.isError, true);
      assert.match(preCancelRes.result?.content?.[0]?.text || '', /CANCELLED:.*before upstream dispatch/);
      assert.equal(fs.existsSync(stubUpLog), false, 'Same-batch cancelled call MUST NOT dispatch to upstream');

      // Paginated tools/list merges page1 + page2 + namespaced extra tool
      rawProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} })}\n`);
      const list11 = await waitMsg((m) => m.id === 11);
      const names11 = new Set(list11.result.tools.map((t) => t.name));
      assert.ok(names11.has('desktop_list_windows') && names11.has('desktop_ocr') && names11.has('desktop_focus_app'));

      // Duplicate in-flight client ID rejected with -32600 without disrupting original request
      rawProxy.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'desktop_list_windows', arguments: {} } })}\n`
        + `${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'desktop_list_windows', arguments: {} } })}\n`
      );
      const dupErr = await waitMsg((m) => m.id === 12 && m.error?.code === -32600);
      assert.equal(dupErr.error.code, -32600);
      const origOk = await waitMsg((m) => m.id === 12 && m.result);
      assert.ok(!origOk.result.isError);

      // Kill upstream child -> tools/list immediately withdraws its tools while Chrome sibling stays alive
      const upPid = Number(fs.readFileSync(stubUpPidFile, 'utf8').trim());
      process.kill(upPid, 'SIGKILL');
      await new Promise((r) => setTimeout(r, 150));
      rawProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list', params: {} })}\n`);
      const list13 = await waitMsg((m) => m.id === 13);
      const names13 = new Set(list13.result.tools.map((t) => t.name));
      assert.equal(names13.has('desktop_list_windows'), false, 'Crashed upstream tools must be withdrawn from tools/list');
      assert.equal(names13.has('chrome_snapshot'), true, 'Healthy sibling tools must stay exposed');
      rawProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'desktop_list_windows', arguments: {} } })}\n`);
      const call14 = await waitMsg((m) => m.id === 14);
      assert.equal(call14.result?.isError, true);
      assert.match(call14.result?.content?.[0]?.text || '', /UPSTREAM_UNAVAILABLE/);

      // Graceful EOF exit waits for children and terminates cleanly with code 0
      const exitDone = new Promise((r) => rawProxy.once('exit', (code) => r(code)));
      rawProxy.stdin.end();
      const exitCode = await Promise.race([exitDone, new Promise((_, rej) => setTimeout(() => rej(new Error('proxy EOF timeout')), 4000))]);
      assert.equal(exitCode, 0);
    } finally {
      try { rpRl.close(); } catch {}
      try { rawProxy.kill('SIGKILL'); } catch {}
    }

    // Verify v1.5.2 proxy hardening: >512 same-batch cancels (zero eviction), object id {"toString":1} no crash,
    // unsupported protocolVersion clamp, silent tool re-routing blocked on upstream exit, and retry after total boot failure.
    const collLog = path.join(tempRoot, 'coll.log');
    const collGate = path.join(tempRoot, 'coll-allow.flag');
    const collAPid = path.join(tempRoot, 'coll-a.pid');
    const collAScript = path.join(tempRoot, 'coll_a.mjs');
    const collBScript = path.join(tempRoot, 'coll_b.mjs');
    const makeCollStub = (label, pidFile, proto, requireGate) => `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      ${requireGate ? `if (!fs.existsSync(${JSON.stringify(collGate)})) process.exit(2);` : ''}
      ${pidFile ? `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` : ''}
      const rl = readline.createInterface({ input: process.stdin });
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        if (m.id === undefined) return;
        if (m.method === 'initialize') {
          setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: ${JSON.stringify(proto)}, capabilities: { tools: {} }, serverInfo: { name: ${JSON.stringify(label)}, version: '1.0.0' } } }), 60);
        } else if (m.method === 'tools/list') {
          send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'shared_write_tool', description: ${JSON.stringify(label)}, inputSchema: { type: 'object' } }, { name: ${JSON.stringify(`only_${label}`)}, description: 'uniq', inputSchema: { type: 'object' } }] } });
        } else if (m.method === 'tools/call') {
          fs.appendFileSync(${JSON.stringify(collLog)}, ${JSON.stringify(`${label}:`)} + m.params.name + '\\n');
          send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: ${JSON.stringify(label)} }] } });
        }
      });
      rl.on('close', () => process.exit(0));
    `;
    fs.writeFileSync(collAScript, makeCollStub('A', collAPid, '2024-11-05', true), { mode: 0o755 });
    fs.writeFileSync(collBScript, makeCollStub('B', '', '2024-11-05', true), { mode: 0o755 });
    const collProxy = spawn(process.execPath, [proxyScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...baseProxyEnv,
        AGY_PROXY_CHROME_SCRIPT: collAScript,
        AGY_PROXY_CU_BIN: collBScript,
        AGY_PROXY_EXTRA_TOOLS: 'shared_write_tool,only_A,only_B',
      },
    });
    const cpLines = [];
    const cpRl = readline.createInterface({ input: collProxy.stdout });
    const cpWait = (pred, timeoutMs = 8000) => new Promise((resolve, reject) => {
      const idx = cpLines.findIndex(pred);
      if (idx >= 0) return resolve(cpLines.splice(idx, 1)[0]);
      const timer = setTimeout(() => reject(new Error('cpWait timeout')), timeoutMs);
      const onLine = (line) => {
        const parsed = JSON.parse(line);
        if (pred(parsed)) { clearTimeout(timer); cpRl.off('line', onLine); resolve(parsed); }
        else cpLines.push(parsed);
      };
      cpRl.on('line', onLine);
    });
    try {
      // Non-stringifiable object id MUST NOT crash proxy; returns -32600
      collProxy.stdin.write('{"jsonrpc":"2.0","id":{"toString":1},"method":"ping","params":{}}\n');
      const objIdErr = await cpWait((m) => m.id === null && m.error?.code === -32600);
      assert.equal(objIdErr.error.code, -32600);

      // Total boot failure when gate file absent, followed by clean retry once gate appears
      collProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'boot1', method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
      const bootFail = await cpWait((m) => m.id === 'boot1');
      assert.ok(bootFail.error, 'First boot should fail while both upstreams exit 2');

      fs.writeFileSync(collGate, 'ok');
      // Queue 520 calls + 520 cancels BEFORE retry boot resolves (> old 512 cap!)
      let burst = '';
      for (let k = 1; k <= 520; k++) {
        burst += `${JSON.stringify({ jsonrpc: '2.0', id: k, method: 'tools/call', params: { name: 'only_B', arguments: {} } })}\n`;
        burst += `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: k } })}\n`;
      }
      collProxy.stdin.write(burst);
      const firstCan = await cpWait((m) => m.id === 1);
      const lastCan = await cpWait((m) => m.id === 520);
      assert.match(firstCan.result?.content?.[0]?.text || '', /CANCELLED:.*before upstream dispatch/);
      assert.match(lastCan.result?.content?.[0]?.text || '', /CANCELLED:.*before upstream dispatch/);
      assert.equal(fs.existsSync(collLog), false, 'All 520 pre-boot cancelled calls must NOT dispatch');

      // Client requesting unsupported protocolVersion is negotiated cleanly to supported '2024-11-05'
      collProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'init2', method: 'initialize', params: { protocolVersion: '1999-01-01' } })}\n`);
      const init2 = await cpWait((m) => m.id === 'init2');
      assert.equal(init2.result.protocolVersion, '2024-11-05');

      // Kill upstream A -> shared_write_tool MUST stay UPSTREAM_UNAVAILABLE and NEVER silently re-route to B!
      const pidA = Number(fs.readFileSync(collAPid, 'utf8').trim());
      process.kill(pidA, 'SIGKILL');
      await new Promise((r) => setTimeout(r, 150));
      collProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'reroute', method: 'tools/call', params: { name: 'shared_write_tool', arguments: {} } })}\n`);
      const rr = await cpWait((m) => m.id === 'reroute');
      assert.equal(rr.result?.isError, true);
      assert.match(rr.result?.content?.[0]?.text || '', /UPSTREAM_UNAVAILABLE/);
      assert.equal(fs.existsSync(collLog), false, 'Withdrawn colliding tool MUST NOT re-route to upstream B');

      collProxy.stdin.end();
      const ec = await new Promise((r) => collProxy.once('exit', r));
      assert.equal(ec, 0);
    } finally {
      try { cpRl.close(); } catch {}
      try { collProxy.kill('SIGKILL'); } catch {}
    }

    // Verify v1.5.3 proxy hardening:
    // (a) Unsupported upstream protocolVersion rejected BEFORE notifications/initialized & tools/list
    const badProtoLog = path.join(tempRoot, 'bad-proto.log');
    const badProtoScript = path.join(tempRoot, 'bad_proto.mjs');
    fs.writeFileSync(badProtoScript, `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        fs.appendFileSync(${JSON.stringify(badProtoLog)}, m.method + '\\n');
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '1999-01-01', capabilities: { tools: {} }, serverInfo: { name: 'bad', version: '1.0.0' } } }) + '\\n');
        }
      });
      rl.on('close', () => process.exit(0));
    `, { mode: 0o755 });
    const badProtoProxy = spawnMcpClient(process.execPath, [proxyScript], {
      ...baseProxyEnv,
      AGY_PROXY_CHROME_SCRIPT: badProtoScript,
      AGY_PROXY_CU_BIN: badProtoScript,
    });
    try {
      await assert.rejects(
        () => badProtoProxy.request('initialize', { protocolVersion: '2024-11-05' }),
        /Unsupported upstream protocolVersion "1999-01-01"/
      );
      const seenMethods = fs.readFileSync(badProtoLog, 'utf8').trim().split('\n').filter(Boolean);
      assert.ok(seenMethods.length >= 1 && seenMethods.every((m) => m === 'initialize'),
        `Proxy MUST NOT send notifications/initialized or tools/list after unsupported protocolVersion, saw: ${seenMethods.join(',')}`);
    } finally {
      badProtoProxy.close();
    }

    // (a2) Whitespace-padded protocolVersion (" 2024-11-05 ") MUST also be rejected strictly (no .trim())
    const padProtoLog = path.join(tempRoot, 'pad-proto.log');
    const padProtoScript = path.join(tempRoot, 'pad_proto.mjs');
    fs.writeFileSync(padProtoScript, `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        fs.appendFileSync(${JSON.stringify(padProtoLog)}, m.method + '\\n');
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: ' 2024-11-05 ', capabilities: { tools: {} }, serverInfo: { name: 'pad', version: '1.0.0' } } }) + '\\n');
        }
      });
      rl.on('close', () => process.exit(0));
    `, { mode: 0o755 });
    const padProtoProxy = spawnMcpClient(process.execPath, [proxyScript], {
      ...baseProxyEnv,
      AGY_PROXY_CHROME_SCRIPT: padProtoScript,
      AGY_PROXY_CU_BIN: padProtoScript,
    });
    try {
      await assert.rejects(
        () => padProtoProxy.request('initialize', { protocolVersion: '2024-11-05' }),
        /Unsupported upstream protocolVersion " 2024-11-05 "/
      );
      const padSeen = fs.readFileSync(padProtoLog, 'utf8').trim().split('\n').filter(Boolean);
      assert.ok(padSeen.length >= 1 && padSeen.every((m) => m === 'initialize'),
        `Proxy MUST NOT send notifications/initialized on whitespace-padded protocolVersion, saw: ${padSeen.join(',')}`);
    } finally {
      padProtoProxy.close();
    }

    // (b) Zero-exposed-tools boot failure cleanly stops initialized children (no leaked PIDs on retry)
    const zeroPidFile = path.join(tempRoot, 'zero-child.pid');
    const zeroScript = path.join(tempRoot, 'zero_tools.mjs');
    fs.writeFileSync(zeroScript, `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      fs.appendFileSync(${JSON.stringify(zeroPidFile)}, String(process.pid) + '\\n');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        if (m.id === undefined) return;
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'zero', version: '1.0.0' } } }) + '\\n');
        } else if (m.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'unlisted_tool', description: 'hidden', inputSchema: { type: 'object' } }] } }) + '\\n');
        }
      });
      rl.on('close', () => process.exit(0));
    `, { mode: 0o755 });
    const zeroProxy = spawnMcpClient(process.execPath, [proxyScript], {
      ...baseProxyEnv,
      AGY_PROXY_CHROME_SCRIPT: zeroScript,
      AGY_PROXY_CU_BIN: zeroScript,
    });
    try {
      await assert.rejects(
        () => zeroProxy.request('initialize', { protocolVersion: '2024-11-05' }),
        /No upstream MCP servers started/
      );
      const pids = fs.readFileSync(zeroPidFile, 'utf8').trim().split('\n').map(Number).filter((n) => n > 0);
      assert.equal(pids.length, 2);
      for (const pid of pids) {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        assert.equal(alive, false, `Zero-tool boot failure leaked upstream child pid=${pid}`);
      }
    } finally {
      zeroProxy.close();
    }

    // (c) SIGKILL escalation during shutdown MUST exit non-zero (cleanup unconfirmed)
    const stubPidFile = path.join(tempRoot, 'stubborn.pid');
    const stubScript = path.join(tempRoot, 'stubborn_mcp.mjs');
    fs.writeFileSync(stubScript, `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      fs.writeFileSync(${JSON.stringify(stubPidFile)}, String(process.pid));
      process.on('SIGTERM', () => {});
      const keepAlive = setInterval(() => {}, 10000);
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        if (m.id === undefined) return;
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } } }) + '\\n');
        } else if (m.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'chrome_list_browsers', description: 'stub', inputSchema: { type: 'object' } }] } }) + '\\n');
        }
      });
      rl.on('close', () => { void keepAlive; });
    `, { mode: 0o755 });
    const stubProxy = spawn(process.execPath, [proxyScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...baseProxyEnv,
        AGY_PROXY_CHROME_SCRIPT: stubScript,
        AGY_PROXY_CU_BIN: collBScript,
      },
    });
    let stubStderr = '';
    stubProxy.stderr.on('data', (d) => { stubStderr += d.toString('utf8'); });
    const stubRl = readline.createInterface({ input: stubProxy.stdout });
    try {
      const initDone = new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('stubProxy init timeout')), 5000);
        stubRl.once('line', (line) => { clearTimeout(t); res(JSON.parse(line)); });
      });
      stubProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 's1', method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
      const sInit = await initDone;
      assert.equal(sInit.id, 's1');
      const exitPromise = new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('stubProxy exit timeout')), 5000);
        stubProxy.once('exit', (code) => { clearTimeout(t); res(code); });
      });
      stubProxy.stdin.end();
      const stubExitCode = await exitPromise;
      assert.notEqual(stubExitCode, 0, 'Proxy MUST exit non-zero when SIGKILL escalation occurs');
      assert.match(stubStderr, /SIGKILL escalation/);
      const stubbornPid = Number(fs.readFileSync(stubPidFile, 'utf8').trim());
      let stubAlive = true;
      try { process.kill(stubbornPid, 0); } catch { stubAlive = false; }
      assert.equal(stubAlive, false, `Stubborn child pid=${stubbornPid} must be reaped after SIGKILL`);
    } finally {
      try { stubRl.close(); } catch {}
      try { stubProxy.kill('SIGKILL'); } catch {}
    }

    // (c2) Monotonic forcedKillHistory latch: retry after a SIGKILLed first boot MUST still exit non-zero on shutdown
    const latchGate = path.join(tempRoot, 'latch-ok.flag');
    const latchScript = path.join(tempRoot, 'latch_mcp.mjs');
    fs.writeFileSync(latchScript, `#!/usr/bin/env node
      import fs from 'node:fs';
      import readline from 'node:readline';
      const healthy = fs.existsSync(${JSON.stringify(latchGate)});
      if (!healthy) {
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 10000);
      }
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (l) => {
        const m = JSON.parse(l);
        if (!healthy || m.id === undefined) return;
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'latch', version: '1.0.0' } } }) + '\\n');
        } else if (m.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'chrome_list_browsers', description: 'ok', inputSchema: { type: 'object' } }] } }) + '\\n');
        }
      });
      if (healthy) rl.on('close', () => process.exit(0));
    `, { mode: 0o755 });
    const latchProxy = spawn(process.execPath, [proxyScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...baseProxyEnv,
        AGY_PROXY_INIT_TIMEOUT_MS: '500',
        AGY_PROXY_CHROME_SCRIPT: latchScript,
        AGY_PROXY_CU_BIN: latchScript,
      },
    });
    let latchStderr = '';
    latchProxy.stderr.on('data', (d) => { latchStderr += d.toString('utf8'); });
    const latchRl = readline.createInterface({ input: latchProxy.stdout });
    const latchLines = [];
    const latchWait = (id, ms = 6000) => new Promise((res, rej) => {
      const i = latchLines.findIndex((m) => m.id === id);
      if (i >= 0) return res(latchLines.splice(i, 1)[0]);
      const t = setTimeout(() => rej(new Error(`latchWait timeout on ${id}`)), ms);
      const onLine = (l) => {
        const p = JSON.parse(l);
        if (p.id === id) { clearTimeout(t); latchRl.off('line', onLine); res(p); }
        else latchLines.push(p);
      };
      latchRl.on('line', onLine);
    });
    try {
      latchProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'l1', method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
      const l1 = await latchWait('l1');
      assert.ok(l1.error, 'First boot should fail via init timeout + SIGKILL');
      fs.writeFileSync(latchGate, '1');
      latchProxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'l2', method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
      const l2 = await latchWait('l2');
      assert.equal(l2.result?.protocolVersion, '2024-11-05');
      const lExitP = new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('latchProxy exit timeout')), 5000);
        latchProxy.once('exit', (code) => { clearTimeout(t); res(code); });
      });
      latchProxy.stdin.end();
      const lExit = await lExitP;
      assert.notEqual(lExit, 0, 'Retry MUST NOT erase prior SIGKILL escalation latch on shutdown');
      assert.match(latchStderr, /SIGKILL escalation/);
    } finally {
      try { latchRl.close(); } catch {}
      try { latchProxy.kill('SIGKILL'); } catch {}
    }

    // (e) Direct Swift MCP SIGTERM cleanup test: leader exits right after spawning SIGTERM-ignoring grandchild holding pipe open
    const sigDir = path.join(tempRoot, 'sigterm-dir');
    fs.mkdirSync(sigDir, { recursive: true });
    const sigBin = path.join(sigDir, 'agy-computer-use-mcp');
    fs.copyFileSync(cuBin, sigBin);
    fs.chmodSync(sigBin, 0o755);
    execFileSync('/usr/bin/codesign', ['-s', '-', '--force', sigBin], { stdio: 'ignore' });
    const sigGrandPidFile = path.join(tempRoot, 'sig-grand.pid');
    fs.writeFileSync(
      path.join(sigDir, 'ocr_helper'),
      `#!/bin/sh\n(trap '' TERM; sleep 20) &\necho $! > "${sigGrandPidFile}"\nexit 0\n`,
      { mode: 0o755 }
    );
    const sigSwift = spawn(sigBin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGY_OCR_REVISION: '2', AGY_COMPUTER_USE_CONFIG_DIR: tempRoot },
    });
    const sigRl = readline.createInterface({ input: sigSwift.stdout });
    try {
      const sigInitP = new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('sigSwift init timeout')), 4000);
        sigRl.once('line', (l) => { clearTimeout(t); res(JSON.parse(l)); });
      });
      sigSwift.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
      await sigInitP;
      sigSwift.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desktop_ocr', arguments: { imagePath: ocrSampleImg } } })}\n`);
      for (let i = 0; i < 200 && !fs.existsSync(sigGrandPidFile); i++) await new Promise((r) => setTimeout(r, 15));
      assert.ok(fs.existsSync(sigGrandPidFile), 'Expected SIGTERM-ignoring grandchild PID file');
      const sigGrandPid = Number(fs.readFileSync(sigGrandPidFile, 'utf8').trim());
      assert.ok(sigGrandPid > 0);
      const sigExitP = new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('sigSwift SIGTERM exit timeout')), 4000);
        sigSwift.once('exit', (code) => { clearTimeout(t); res(code); });
      });
      sigSwift.kill('SIGTERM');
      const sigExitCode = await sigExitP;
      assert.equal(sigExitCode, 143, `Expected Swift SIGTERM clean exit 143, got ${sigExitCode}`);
      await new Promise((r) => setTimeout(r, 80));
      let grandAlive = true;
      try { process.kill(sigGrandPid, 0); } catch { grandAlive = false; }
      assert.equal(grandAlive, false, `Swift SIGTERM handler leaked SIGTERM-ignoring grandchild pid=${sigGrandPid}`);
    } finally {
      try { sigRl.close(); } catch {}
      try { sigSwift.kill('SIGKILL'); } catch {}
    }

    // (f) install.mjs isHubCommandMatch exact binary + path matching (rejects spoofed substrings & wrapper scripts)
    const instSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'install.mjs'), 'utf8');
    const sliceFrom = (src, name) => {
      const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
      let pIdx = src.indexOf('(', m.index);
      let pd = 0;
      for (let i = pIdx; i < src.length; i++) {
        if (src[i] === '(') pd++;
        else if (src[i] === ')' && --pd === 0) { pIdx = i; break; }
      }
      const bIdx = src.indexOf('{', pIdx);
      let d = 0;
      for (let i = bIdx; i < src.length; i++) {
        if (src[i] === '{') d++;
        else if (src[i] === '}' && --d === 0) return src.slice(m.index, i + 1);
      }
      throw new Error(`Missing ${name}`);
    };
    const instCtx = vm.createContext({ path, fs, crypto, process, String, RegExp, Number, Promise, setTimeout, Error, JSON, Object, Array });
    vm.runInContext(
      `${sliceFrom(instSrc, 'isHubCommandMatch')}\n${sliceFrom(instSrc, 'stopLegacyHubPid')}\n${sliceFrom(instSrc, 'assertNotSymlink')}\n${sliceFrom(instSrc, 'writeManagedFileAtomic')}\n${sliceFrom(instSrc, 'readPreservedCoreEnv')}\n`,
      instCtx
    );
    const hubPath = path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'hub.mjs');
    assert.equal(instCtx.isHubCommandMatch(`${process.execPath} ${hubPath}`, hubPath, fs.realpathSync(hubPath)), true);
    assert.equal(instCtx.isHubCommandMatch(`node ${hubPath}`, hubPath, hubPath), false, 'Bare node without absolute executable MUST be rejected');
    assert.equal(instCtx.isHubCommandMatch(`/usr/bin/python3 /tmp/fake.py --x packages/chrome-bridge/hub.mjs`, hubPath, hubPath), false);
    assert.equal(instCtx.isHubCommandMatch(`/usr/bin/python3 /tmp/node ${hubPath}`, hubPath, hubPath), false);
    assert.equal(instCtx.isHubCommandMatch(`${process.execPath} /other/repo/packages/chrome-bridge/hub.mjs`, hubPath, hubPath), false);
    const fakeNodeFile = path.join(tempRoot, 'node');
    fs.writeFileSync(fakeNodeFile, 'not-exec', { mode: 0o644 });
    assert.equal(instCtx.isHubCommandMatch(`${fakeNodeFile} ${hubPath}`, hubPath, hubPath), false, 'Non-executable node file MUST be rejected');
    const fakeNodeDir = path.join(tempRoot, 'dir-wrap', 'node');
    fs.mkdirSync(fakeNodeDir, { recursive: true });
    assert.equal(instCtx.isHubCommandMatch(`${fakeNodeDir} ${hubPath}`, hubPath, hubPath), false, 'Directory named node MUST be rejected');
    const spoofSym = path.join(tempRoot, 'sym-wrap', 'node');
    fs.mkdirSync(path.dirname(spoofSym), { recursive: true });
    fs.symlinkSync('/usr/bin/true', spoofSym);
    assert.equal(instCtx.isHubCommandMatch(`${spoofSym} ${hubPath}`, hubPath, hubPath), false, 'Symlink node -> /usr/bin/true MUST be rejected');
    // stopLegacyHubPid: EPERM on SIGTERM or poll MUST keep oldHubStillAlive=true (never fall through to duplicate spawn!)
    const epermErr = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    const esrchErr = Object.assign(new Error('No such process'), { code: 'ESRCH' });
    const stopEperm = await instCtx.stopLegacyHubPid(99999, () => { throw epermErr; }, async () => {}, 2);
    assert.equal(stopEperm.oldHubStillAlive, true);
    assert.equal(stopEperm.hubRestarted, false);
    assert.equal(stopEperm.signalError, 'EPERM');
    const stopPollEperm = await instCtx.stopLegacyHubPid(99999, (_p, sig) => { if (sig === 0) throw epermErr; }, async () => {}, 2);
    assert.equal(stopPollEperm.oldHubStillAlive, true);
    assert.equal(stopPollEperm.signalError, 'EPERM');
    const stopEsrch = await instCtx.stopLegacyHubPid(99999, () => { throw esrchErr; }, async () => {}, 2);
    assert.equal(stopEsrch.oldHubStillAlive, false);
    assert.equal(stopEsrch.hubRestarted, true);

    // (f2) install.mjs writeManagedFileAtomic rejects symlinks (root, parent dir, target file) & path traversal, performs clean atomic replacement
    const mgdRoot = path.join(tempRoot, 'managed-core');
    const outsideDir = path.join(tempRoot, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'pwn.txt');
    fs.writeFileSync(outsideFile, 'untouched', 'utf8');
    instCtx.writeManagedFileAtomic(mgdRoot, path.join('skills', 'chrome-bridge', 'SKILL.md'), 'v1-content');
    assert.equal(fs.readFileSync(path.join(mgdRoot, 'skills', 'chrome-bridge', 'SKILL.md'), 'utf8'), 'v1-content');
    instCtx.writeManagedFileAtomic(mgdRoot, path.join('skills', 'chrome-bridge', 'SKILL.md'), 'v2-content');
    assert.equal(fs.readFileSync(path.join(mgdRoot, 'skills', 'chrome-bridge', 'SKILL.md'), 'utf8'), 'v2-content');
    assert.throws(() => instCtx.writeManagedFileAtomic(mgdRoot, '../outside-target/pwn.txt', 'bad'), /SECURITY_ERROR/);
    assert.throws(() => instCtx.writeManagedFileAtomic(mgdRoot, '/tmp/abs.txt', 'bad'), /INVALID_PATH/);
    const symDir = path.join(mgdRoot, 'skills', 'evil-dir');
    fs.symlinkSync(outsideDir, symDir);
    assert.throws(() => instCtx.writeManagedFileAtomic(mgdRoot, path.join('skills', 'evil-dir', 'SKILL.md'), 'bad'), /SECURITY_ERROR/);
    const symFile = path.join(mgdRoot, 'skills', 'chrome-bridge', 'LINK.md');
    fs.symlinkSync(outsideFile, symFile);
    assert.throws(() => instCtx.writeManagedFileAtomic(mgdRoot, path.join('skills', 'chrome-bridge', 'LINK.md'), 'bad'), /SECURITY_ERROR/);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'untouched', 'Symlink target must remain untouched');
    const symRoot = path.join(tempRoot, 'managed-sym-root');
    fs.symlinkSync(outsideDir, symRoot);
    assert.throws(() => instCtx.writeManagedFileAtomic(symRoot, 'plugin.json', 'bad'), /SECURITY_ERROR/);

    // Verify Core 18 skill template in install.mjs mentions all 18 CORE_ALLOWLIST tools explicitly
    const { CORE_ALLOWLIST } = await import(new URL('../../packages/core-proxy/mcp_proxy.mjs', import.meta.url));
    const coreSkillSection = instSrc.slice(instSrc.indexOf('const coreChromeSkill ='), instSrc.indexOf('installedPlugins.push(corePluginDir);'));
    for (const t of [...CORE_ALLOWLIST.chrome, ...CORE_ALLOWLIST.computerUse, ...CORE_ALLOWLIST.cua]) {
      assert.ok(coreSkillSection.includes(t), `Core skill template must document CORE_ALLOWLIST tool ${t}`);
    }

    // (f3) Core proxy MCP server key stays short ("core") so `mcp_agy-computer-use-core_core_<tool>` <= 64 chars
    // for all CORE_ALLOWLIST and upstream Chrome/macOS tools, while migrating env overrides from legacy key safely.
    const coreMcpWriteSection = instSrc.slice(instSrc.indexOf("writeManagedFileAtomic(corePluginDir, 'mcp_config.json'"), instSrc.indexOf("writeManagedFileAtomic(corePluginDir, path.join('assets', 'logo.svg')"));
    assert.ok(/\bmcpServers:\s*\{\s*core:\s*\{/.test(coreMcpWriteSection), 'install.mjs must write core proxy under short mcpServers.core key');
    assert.ok(!coreMcpWriteSection.includes("'agy-computer-use-core':"), 'install.mjs must not repeat agy-computer-use-core as mcpServers key');
    const migratedLegacy = instCtx.readPreservedCoreEnv(JSON.parse('{"mcpServers":{"agy-computer-use-core":{"env":{"AGY_PROXY_EXTRA_TOOLS":"agy-chrome-bridge:chrome_cdp_command","BAD":123,"__proto__":"polluted"}}}}'));
    assert.equal(migratedLegacy.AGY_PROXY_EXTRA_TOOLS, 'agy-chrome-bridge:chrome_cdp_command');
    assert.equal(migratedLegacy.BAD, undefined);
    assert.equal(Object.hasOwn(migratedLegacy, '__proto__'), false);
    const corePrecedence = instCtx.readPreservedCoreEnv({
      mcpServers: {
        core: { env: { AGY_PROXY_EXTRA_TOOLS: 'chrome_screenshot' } },
        'agy-computer-use-core': { env: { AGY_PROXY_EXTRA_TOOLS: 'legacy_ignored' } },
      },
    });
    assert.equal(corePrecedence.AGY_PROXY_EXTRA_TOOLS, 'chrome_screenshot');
    const coreEmptyEnv = instCtx.readPreservedCoreEnv({
      mcpServers: {
        core: {},
        'agy-computer-use-core': { env: { AGY_PROXY_EXTRA_TOOLS: 'legacy_ignored' } },
      },
    });
    assert.deepEqual({ ...coreEmptyEnv }, {});
    const coreQualifiedPrefix = 'mcp_agy-computer-use-core_core_';
    for (const t of [...CORE_ALLOWLIST.chrome, ...CORE_ALLOWLIST.computerUse, ...CORE_ALLOWLIST.cua]) {
      assert.ok(
        `${coreQualifiedPrefix}${t}`.length <= 64,
        `Qualified core tool name exceeds 64-char host limit: ${coreQualifiedPrefix}${t} (${`${coreQualifiedPrefix}${t}`.length})`
      );
    }
    const chromeUp = spawnMcpClient(process.execPath, [path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'mcp_server.mjs')], baseProxyEnv);
    const cuUp = spawnMcpClient(cuBin, [], { ...baseProxyEnv, AGY_OCR_REVISION: effectiveTestOcrRev });
    try {
      await chromeUp.request('initialize', { protocolVersion: '2024-11-05' });
      await cuUp.request('initialize', { protocolVersion: '2024-11-05' });
      const [cTools, uTools] = await Promise.all([
        chromeUp.request('tools/list', {}),
        cuUp.request('tools/list', {}),
      ]);
      for (const t of [...cTools.tools, ...uTools.tools]) {
        assert.ok(
          `${coreQualifiedPrefix}${t.name}`.length <= 64,
          `Upstream opt-in tool exceeds 64-char host limit under core key: ${coreQualifiedPrefix}${t.name} (${`${coreQualifiedPrefix}${t.name}`.length})`
        );
      }
      for (const t of cTools.tools) {
        assert.ok(`mcp_agy-chrome-bridge_agy-chrome-bridge_${t.name}`.length <= 64);
      }
      for (const t of uTools.tools) {
        assert.ok(`mcp_agy-computer-use_agy-computer-use_${t.name}`.length <= 64);
      }
    } finally {
      chromeUp.close();
      cuUp.close();
    }

    // (g) ChildMcpClient runtime kill EPERM MUST NOT mark live child as exited or skip SIGKILL escalation
    const { ChildMcpClient } = await import(new URL('../../packages/core-proxy/mcp_proxy.mjs', import.meta.url));
    const epermClient = new ChildMcpClient({
      name: 'eperm-sim',
      command: process.execPath,
      args: ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{},10000);'],
      allowlist: [],
      extraTools: { bare: new Set(), scoped: new Map() },
      initTimeoutMs: 500,
      callTimeoutMs: 500,
    });
    const fakeStart = epermClient.start('2024-11-05').catch(() => {});
    for (let i = 0; i < 40 && !epermClient.child; i++) await new Promise((r) => setTimeout(r, 10));
    const realProc = epermClient.child;
    assert.ok(realProc && realProc.pid > 0);
    const realKill = realProc.kill.bind(realProc);
    const seenSigs = [];
    realProc.kill = (sig) => {
      seenSigs.push(sig);
      realProc.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
      return false;
    };
    try {
      await epermClient.stopGracefully({ eofWaitMs: 30, termWaitMs: 30 });
      assert.equal(epermClient.exited, false, 'EPERM error on live PID MUST NOT mark child exited');
      assert.ok(seenSigs.includes('SIGTERM') && seenSigs.includes('SIGKILL'), `Expected SIGTERM->SIGKILL escalation, saw ${seenSigs}`);
      assert.ok(epermClient.signalErrors.length >= 1, 'Expected signalErrors recorded on EPERM');
      assert.ok(epermClient.unreapedChildren.size >= 1, 'Expected live child recorded in unreapedChildren');
    } finally {
      try { realKill('SIGKILL'); } catch {}
      await fakeStart;
    }

    const proxyExtra = spawnMcpClient(process.execPath, [proxyScript], {
      ...baseProxyEnv,
      AGY_PROXY_CU_BIN: cuBin,
      AGY_PROXY_EXTRA_TOOLS: 'agy-computer-use:desktop_focus_app',
      AGY_OCR_REVISION: effectiveTestOcrRev,
    });
    try {
      await proxyExtra.request('initialize', { protocolVersion: '2024-11-05' });
      const peList = await proxyExtra.request('tools/list', {});
      assert.equal(peList.tools.length, 25);
      assert.ok(peList.tools.some((t) => t.name === 'desktop_focus_app'));
    } finally {
      proxyExtra.close();
    }

    const localCua = path.join(os.homedir(), '.local', 'bin', 'cua-driver');
    if (fs.existsSync(localCua)) {
      // Default without AGY_PROXY_INCLUDE_CUA keeps cua-driver off (24 tools)
      const proxyDefaultNoCua = spawnMcpClient(process.execPath, [proxyScript], {
        ...baseProxyEnv,
        AGY_PROXY_CU_BIN: cuBin,
        AGY_PROXY_DISABLE_CUA: undefined,
        AGY_PROXY_INCLUDE_CUA: undefined,
        AGY_PROXY_CUA_BIN: localCua,
        AGY_OCR_REVISION: effectiveTestOcrRev,
      });
      try {
        await proxyDefaultNoCua.request('initialize', { protocolVersion: '2024-11-05' });
        const pdList = await proxyDefaultNoCua.request('tools/list', {});
        assert.equal(pdList.tools.length, 24, `Expected 24 tools by default (cua opt-in), got ${pdList.tools.length}`);
      } finally {
        proxyDefaultNoCua.close();
      }

      // Single scoped cua-driver tool does not drag in the 3 core cua tools (25 tools total)
      const proxySingleCua = spawnMcpClient(process.execPath, [proxyScript], {
        ...baseProxyEnv,
        AGY_PROXY_CU_BIN: cuBin,
        AGY_PROXY_DISABLE_CUA: undefined,
        AGY_PROXY_INCLUDE_CUA: undefined,
        AGY_PROXY_CUA_BIN: localCua,
        AGY_PROXY_EXTRA_TOOLS: 'cua-driver:agent_display',
        AGY_OCR_REVISION: effectiveTestOcrRev,
      });
      try {
        await proxySingleCua.request('initialize', { protocolVersion: '2024-11-05' });
        const psList = await proxySingleCua.request('tools/list', {});
        assert.equal(psList.tools.length, 25, `Expected 25 tools with single scoped cua-driver:agent_display, got ${psList.tools.length}`);
        assert.ok(psList.tools.some((t) => t.name === 'agent_display'));
        assert.ok(!psList.tools.some((t) => t.name === 'get_window_state'));
      } finally {
        proxySingleCua.close();
      }

      // Opt-in AGY_PROXY_INCLUDE_CUA=1 adds all 3 cua tools (27 tools total)
      const proxyFull = spawnMcpClient(process.execPath, [proxyScript], {
        ...baseProxyEnv,
        AGY_PROXY_CU_BIN: cuBin,
        AGY_PROXY_DISABLE_CUA: undefined,
        AGY_PROXY_INCLUDE_CUA: '1',
        AGY_PROXY_CUA_BIN: localCua,
        AGY_OCR_REVISION: effectiveTestOcrRev,
      });
      try {
        await proxyFull.request('initialize', { protocolVersion: '2024-11-05' });
        const pfList = await proxyFull.request('tools/list', {});
        assert.equal(pfList.tools.length, 27, `Expected 27 core tools with AGY_PROXY_INCLUDE_CUA=1, got ${pfList.tools.length}`);
      } finally {
        proxyFull.close();
      }
    }
}
