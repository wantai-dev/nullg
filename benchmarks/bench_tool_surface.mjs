#!/usr/bin/env node
/**
 * Real A/B tool-surface measurement (parity-enforced, v1.5.1):
 *   Baseline A: agy-chrome-bridge + agy-computer-use + cua-driver (full raw tools/list)
 *   Slimmed  B: packages/core-proxy/mcp_proxy.mjs (18 curated native-schema core tools)
 *
 * Parity guarantees:
 * - Both baseline and proxy invoke the EXACT SAME repo `agy-computer-use-mcp` binary (SHA-256 recorded).
 * - Isolated temp AGY_CHROME_BRIDGE_CONFIG_DIR + AGY_CHROME_BRIDGE_NO_WARMUP=1 (never touches user hub).
 * - Explicitly scrubs AGY_PROXY_* overrides so shell settings cannot silently skew tool counts.
 * - Asserts `!res.isError` on every timed call (error responses are never counted as valid latency).
 * - Records `gitSha`, `gitDirty`, `macVersion`, `macBuild`, and binary SHA-256 prefix for provenance.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function median(vals) {
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function approxTokens(str) {
  return Math.ceil(Buffer.byteLength(str, 'utf8') / 4);
}

function safeExecStatus(cmd, args) {
  try {
    return {
      ok: true,
      stdout: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(),
    };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function safeExec(cmd, args) {
  return safeExecStatus(cmd, args).stdout;
}

function sha256Prefix(filePath, len = 12) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, len);
}

function spawnClient(command, args, env = {}) {
  const merged = { ...process.env, ...env };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined) delete merged[k];
  }
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: merged });
  child.stdin.on('error', () => {});
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    }
  });
  return {
    request(method, params = {}, timeoutMs = 15000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout on ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    async close() {
      try { rl.close(); } catch {}
      const done = new Promise((r) => child.once('exit', r));
      try { child.stdin.end(); } catch {}
      await Promise.race([done, new Promise((r) => setTimeout(r, 1500))]);
      if (child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch {}
        await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
      }
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    },
  };
}

async function measureServer(name, cmd, args, env) {
  const t0 = performance.now();
  const c = spawnClient(cmd, args, env);
  try {
    const initRes = await c.request('initialize', { protocolVersion: '2024-11-05' });
    const listRes = await c.request('tools/list', {});
    const initMs = Number((performance.now() - t0).toFixed(1));
    const json = JSON.stringify(listRes.tools);
    const bytes = Buffer.byteLength(json, 'utf8');
    return {
      name,
      serverVersion: initRes?.serverInfo?.version || null,
      client: c,
      toolCount: listRes.tools.length,
      bytes,
      estTokens: approxTokens(json),
      initMs,
      tools: listRes.tools.map((t) => t.name),
    };
  } catch (err) {
    await c.close();
    throw err;
  }
}

function probeAneCompilerService() {
  const res = safeExecStatus('/bin/ps', ['-axo', 'pid,stat,%cpu,time,comm']);
  if (!res.ok) {
    return { running: null, pid: null, cpuPct: null, cpuTime: null, probeFailed: true };
  }
  const line = res.stdout.split('\n').find((l) => l.includes('ANECompilerService'));
  if (!line) return { running: false, pid: null, cpuPct: 0, cpuTime: null };
  const parts = line.trim().split(/\s+/);
  return {
    running: true,
    pid: Number(parts[0]) || null,
    cpuPct: Number(parts[2]) || 0,
    cpuTime: parts[3] || null,
  };
}

async function main() {
  const aneBefore = probeAneCompilerService();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-surface-'));
  const cuBin = path.join(REPO_ROOT, 'packages', 'computer-use', 'bin', 'agy-computer-use-mcp');
  const chromeScript = path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'mcp_server.mjs');
  const cuaBin = path.join(os.homedir(), '.local', 'bin', 'cua-driver');
  const hasCua = fs.existsSync(cuaBin);
  assert.ok(fs.existsSync(cuBin), 'Run `npm run install-plugins` before bench:surface.');

  const isolatedChromeCfg = path.join(tempRoot, 'chrome-cfg');
  const isolatedCuCfg = path.join(tempRoot, 'cu-cfg');
  fs.mkdirSync(isolatedChromeCfg, { recursive: true });
  fs.mkdirSync(isolatedCuCfg, { recursive: true });

  const commonCleanEnv = {
    AGY_CHROME_BRIDGE_CONFIG_DIR: isolatedChromeCfg,
    AGY_CHROME_BRIDGE_NO_WARMUP: '1',
    AGY_COMPUTER_USE_CONFIG_DIR: isolatedCuCfg,
    AGY_PROXY_CU_BIN: cuBin,
    AGY_PROXY_CHROME_SCRIPT: chromeScript,
    AGY_PROXY_CUA_BIN: hasCua ? cuaBin : undefined,
    AGY_PROXY_DISABLE_CUA: hasCua ? undefined : '1',
    AGY_PROXY_EXTRA_TOOLS: undefined,
    AGY_PROXY_INIT_TIMEOUT_MS: undefined,
    AGY_PROXY_CALL_TIMEOUT_MS: undefined,
  };

  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  let chromeM = null;
  let cuM = null;
  let cuaM = null;
  let proxyM = null;
  try {
    chromeM = await measureServer('agy-chrome-bridge', process.execPath, [chromeScript], commonCleanEnv);
    cuM = await measureServer('agy-computer-use', cuBin, [], commonCleanEnv);
    assert.equal(chromeM.serverVersion, pkgVersion, `Stale agy-chrome-bridge version=${chromeM.serverVersion}, expected ${pkgVersion}`);
    assert.equal(cuM.serverVersion, pkgVersion, `Stale agy-computer-use binary version=${cuM.serverVersion}, expected ${pkgVersion}`);
    if (hasCua) {
      cuaM = await measureServer('cua-driver', cuaBin, ['mcp'], {});
    }

    // Warm direct desktop_list_windows x10 (strictly asserting !isError)
    const directLat = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await cuM.client.request('tools/call', { name: 'desktop_list_windows', arguments: { app: 'Finder' } });
      directLat.push(performance.now() - t0);
      assert.ok(!res.isError, `direct desktop_list_windows failed: ${res.content?.[0]?.text}`);
      assert.equal(typeof JSON.parse(res.content[0].text).count, 'number');
    }

    await Promise.all([chromeM.client.close(), cuM.client.close(), cuaM?.client.close()]);
    chromeM.client = null;
    cuM.client = null;
    if (cuaM) cuaM.client = null;

    proxyM = await measureServer(
      'agy-computer-use-core',
      process.execPath,
      [path.join(REPO_ROOT, 'packages', 'core-proxy', 'mcp_proxy.mjs')],
      commonCleanEnv
    );
    const expectedProxyCount = 24;
    assert.equal(proxyM.serverVersion, pkgVersion, `Stale agy-computer-use-core proxy version=${proxyM.serverVersion}, expected ${pkgVersion}`);
    assert.equal(proxyM.toolCount, expectedProxyCount, `Expected ${expectedProxyCount} proxy tools, got ${proxyM.toolCount}`);

    const proxyLat = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = await proxyM.client.request('tools/call', { name: 'desktop_list_windows', arguments: { app: 'Finder' } });
      proxyLat.push(performance.now() - t0);
      assert.ok(!res.isError, `proxied desktop_list_windows failed: ${res.content?.[0]?.text}`);
      assert.equal(typeof JSON.parse(res.content[0].text).count, 'number');
    }
    await proxyM.client.close();
    proxyM.client = null;

    const baselineTools = chromeM.toolCount + cuM.toolCount + (cuaM?.toolCount || 0);
    const baselineBytes = chromeM.bytes + cuM.bytes + (cuaM?.bytes || 0);
    const baselineTokens = chromeM.estTokens + cuM.estTokens + (cuaM?.estTokens || 0);
    const directP50 = Number(median(directLat).toFixed(2));
    const proxyP50 = Number(median(proxyLat).toFixed(2));
    const gitStatusRes = safeExecStatus('/usr/bin/git', ['-C', REPO_ROOT, 'status', '--porcelain', '--', ':!benchmarks/results']);
    const gitShaRes = safeExecStatus('/usr/bin/git', ['-C', REPO_ROOT, 'rev-parse', '--short', 'HEAD']);

    const aneAfter = probeAneCompilerService();
    const report = {
      version: pkgVersion,
      timestamp: new Date().toISOString(),
      gitSha: gitShaRes.ok ? gitShaRes.stdout : null,
      gitDirty: gitStatusRes.ok ? gitStatusRes.stdout.length > 0 : null,
      aneCompilerService: {
        before: aneBefore,
        after: aneAfter,
      },
      host: {
        macVersion: safeExec('/usr/bin/sw_vers', ['-productVersion']),
        macBuild: safeExec('/usr/bin/sw_vers', ['-buildVersion']),
        arch: process.arch,
      },
      binaryIdentity: {
        computerUseBin: path.relative(REPO_ROOT, cuBin),
        computerUseSha256: sha256Prefix(cuBin),
        sameBinaryForBaselineAndProxy: true,
      },
      cuaDriverIncluded: hasCua,
      baseline: {
        totalTools: baselineTools,
        totalSchemaBytes: baselineBytes,
        estSchemaTokens: baselineTokens,
        breakdown: [
          { name: chromeM.name, version: chromeM.serverVersion, tools: chromeM.toolCount, bytes: chromeM.bytes, estTokens: chromeM.estTokens, initMs: chromeM.initMs },
          { name: cuM.name, version: cuM.serverVersion, tools: cuM.toolCount, bytes: cuM.bytes, estTokens: cuM.estTokens, initMs: cuM.initMs },
          ...(cuaM ? [{ name: cuaM.name, version: cuaM.serverVersion, tools: cuaM.toolCount, bytes: cuaM.bytes, estTokens: cuaM.estTokens, initMs: cuaM.initMs }] : []),
        ],
      },
      coreProxy: {
        version: proxyM.serverVersion,
        totalTools: proxyM.toolCount,
        totalSchemaBytes: proxyM.bytes,
        estSchemaTokens: proxyM.estTokens,
        initMs: proxyM.initMs,
        tools: proxyM.tools,
      },
      delta: {
        toolCountReductionPct: Number((((baselineTools - proxyM.toolCount) / baselineTools) * 100).toFixed(1)),
        schemaBytesReductionPct: Number((((baselineBytes - proxyM.bytes) / baselineBytes) * 100).toFixed(1)),
        directCallP50Ms: directP50,
        proxyCallP50Ms: proxyP50,
        proxyOverheadMs: Number((proxyP50 - directP50).toFixed(2)),
      },
    };

    const outDir = path.join(REPO_ROOT, 'benchmarks', 'results');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'tool_surface.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await Promise.allSettled([
      chromeM?.client?.close(),
      cuM?.client?.close(),
      cuaM?.client?.close(),
      proxyM?.client?.close(),
    ]);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
