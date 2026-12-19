#!/usr/bin/env node
/**
 * Read-only local NullG health & telemetry audit probe for daily self-healing.
 * - Zero external dependencies (Node >= 20 built-ins only)
 * - Strictly read-only: never modifies files, restarts processes, or prints user/page content
 * - Redacts personal paths, emails, URLs, and arbitrary strings before emitting JSON
 *
 * Usage:
 *   node ./scripts/daily_telemetry_audit.mjs [--hours 24] [--exclude-conv <id1,id2>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const HOME = os.homedir();

const NULLG_SERVERS = new Set([
  'agy-computer-use-core_core',
  'agy-computer-use-core',
  'agy-chrome-bridge',
  'agy-computer-use',
  'nullg',
]);

function parseArgs(argv) {
  let hours = 24;
  let sinceMs = null;
  const excludeConvs = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--hours' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n >= 1 && n <= 720) hours = n;
      i += 1;
    } else if (argv[i] === '--since-iso' && argv[i + 1]) {
      const t = Date.parse(argv[i + 1]);
      if (Number.isFinite(t)) sinceMs = t;
      i += 1;
    } else if (argv[i] === '--exclude-conv' && argv[i + 1]) {
      for (const raw of String(argv[i + 1]).split(',')) {
        const s = raw.trim();
        if (s) excludeConvs.add(s);
      }
      i += 1;
    }
  }
  return { hours, sinceMs, excludeConvs };
}

function readRepoVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function readHubPort() {
  const candidates = [
    path.join(HOME, '.config', 'nullg', 'secret.json'),
    path.join(HOME, '.config', 'agy-chrome-bridge', 'secret.json'),
  ];
  for (const fp of candidates) {
    try {
      if (!fs.existsSync(fp)) continue;
      const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (Number.isInteger(obj?.port) && obj.port > 0) return obj.port;
    } catch {
      // ignore
    }
  }
  return 18923;
}

async function fetchHubHealth(port) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      reachable: true,
      httpStatus: res.status,
      ok: Boolean(json?.ok),
      version: typeof json?.version === 'string' ? json.version : null,
      connectedBrowsers: Number.isInteger(json?.connectedBrowsers) ? json.connectedBrowsers : null,
      pid: Number.isInteger(json?.pid) ? json.pid : null,
      blockWindowFocus: typeof json?.blockWindowFocus === 'boolean' ? json.blockWindowFocus : null,
      capabilities: Array.isArray(json?.capabilities) ? json.capabilities : [],
    };
  } catch (err) {
    return {
      reachable: false,
      httpStatus: null,
      ok: false,
      version: null,
      connectedBrowsers: null,
      pid: null,
      capabilities: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function inspectProcesses() {
  if (process.platform === 'win32') {
    return { supported: false, counts: {}, totalRssMb: 0 };
  }
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid,ppid,etime,rss,command'], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    const counts = { hub: 0, coreProxy: 0, chromeMcp: 0, desktopMcp: 0 };
    let totalRssKb = 0;
    const pids = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const rssKb = Number(m[4]);
      const cmd = m[5];
      let role = null;
      if (cmd.includes('chrome-bridge/hub.mjs')) role = 'hub';
      else if (cmd.includes('core-proxy/mcp_proxy.mjs')) role = 'coreProxy';
      else if (cmd.includes('chrome-bridge/mcp_server.mjs')) role = 'chromeMcp';
      else if (cmd.includes('agy-computer-use-mcp')) role = 'desktopMcp';
      if (!role) continue;
      counts[role] += 1;
      totalRssKb += rssKb;
      pids.push({ role, pid, etime: m[3], rssMb: Math.round((rssKb / 1024) * 10) / 10 });
    }
    return {
      supported: true,
      counts,
      totalRssMb: Math.round((totalRssKb / 1024) * 10) / 10,
      processes: pids,
    };
  } catch (err) {
    return {
      supported: false,
      counts: {},
      totalRssMb: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function inspectMcpSchemaCache() {
  const dir = path.join(HOME, '.gemini', 'antigravity', 'mcp', 'agy-computer-use-core_core');
  if (!fs.existsSync(dir)) {
    return { present: false, checks: {} };
  }
  const readTxt = (name) => {
    const fp = path.join(dir, name);
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  };
  const dm = readTxt('desktop_mouse.json');
  const dab = readTxt('desktop_ax_batch.json');
  const ci = readTxt('chrome_interact.json');
  const cb = readTxt('chrome_batch.json');
  const cat = readTxt('chrome_activate_tab.json');
  const checks = {
    desktopMouseObserve: dm.includes('"observe"') && dm.includes('"restoreFocus"'),
    desktopBatchDrag: dab.includes('"drag"') && dab.includes('"restoreFocus"'),
    chromePasteClipboard: ci.includes('paste_clipboard'),
    chromeBatchSleep: cb.includes('"sleep"'),
    chromeActivateTabZeroHijack: cat.includes('"default":false') || cat.includes('"default": false') || cat.includes('defaults to false'),
  };
  return {
    present: true,
    allFresh: Object.values(checks).every(Boolean),
    checks,
  };
}

function inspectIsolation() {
  const targets = [
    { name: 'codex', file: path.join(HOME, '.codex', 'config.toml') },
    { name: 'claude', file: path.join(HOME, '.claude.json') },
  ];
  const re = /agy-computer-use|agy-chrome-bridge|agy-browser-computer-use|\bnullg\b/i;
  const details = {};
  let clean = true;
  for (const t of targets) {
    if (!fs.existsSync(t.file)) {
      details[t.name] = { exists: false, hits: 0 };
      continue;
    }
    const raw = fs.readFileSync(t.file, 'utf8');
    const hits = raw.split(/\r?\n/).filter((l) => re.test(l)).length;
    details[t.name] = { exists: true, hits };
    if (hits > 0) clean = false;
  }
  return { clean, details };
}

function redactTechnicalSnippet(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/https?:\/\/[^\s"'<>)]+/gi, '<url>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/(?:\/Users|\/home)\/[^/\s"'<>)]+/g, '<home>')
    .trim()
    .slice(0, 180);
}

function parseJsonArg(val) {
  if (val && typeof val === 'object') return val;
  if (typeof val !== 'string') return val;
  try {
    const first = JSON.parse(val);
    if (typeof first === 'string') {
      try {
        return JSON.parse(first);
      } catch {
        return first;
      }
    }
    return first;
  } catch {
    return val;
  }
}

function parseIsoMs(ts) {
  if (!ts || typeof ts !== 'string') return null;
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : null;
}

export const PAGE_OR_CALLER_SIGNAL_CODES = new Set([
  'ELEMENT_NOT_FOUND',
  'ROOT_SELECTOR_NOT_FOUND',
  'OCR_TEXT_NOT_FOUND',
  'WAIT_FOR_TIMEOUT',
  'STALE_REF',
  'TAB_NOT_FOUND',
  'WINDOW_NOT_FOUND',
  'SCREEN_LOCKED',
  'APPROVAL_REQUIRED',
  'CALLER_EVAL_EXCEPTION',
  'CSP_AND_OTHER_EXT_EVAL_BLOCK',
]);

export function detectToolError(outObj, toolName = '') {
  if (!outObj) return { isErr: false, code: null, snippet: null, classification: null };
  const status = outObj.status;
  const content = String(outObj.content || '');
  const hasExplicitErrPrefix = /Encountered error in step execution:|MCP error|Tool call failed|"isError"\s*:\s*true/i.test(content);
  const codeMatch = content.match(
    /\b(FOREGROUND_MISMATCH|DEBUGGER_BLOCKED_BY_OTHER_EXTENSION|EVAL_TIMEOUT|EVAL_BUSY|EVAL_DISABLED_IN_STORE_BUILD|RAW_CDP_DISABLED_IN_STORE_BUILD|INVALID_PARAMS|STALE_REF|INVALID_REF|TARGET_MISMATCH|WINDOW_UNKNOWN|WINDOW_NOT_FOUND|BATCH_TIMEOUT|CANCELLED|IFRAME_FOCUS_TARGET_REQUIRED|NO_CONNECTED_BROWSER|OCR_CLICK_DEADLINE_EXCEEDED|OCR_TEXT_NOT_FOUND|OCR_WORKER_TIMEOUT|TARGET_UNAVAILABLE|TARGET_APP_NOT_RUNNING|APPROVAL_REQUIRED|POLICY_BLOCKED|SCREENSHOT_BUDGET_EXHAUSTED)\b/
  );
  const unknownBatch = content.match(/Unknown batch action:\s*([^\n"'}]{1,60})/);
  const batchStepsErr = content.includes('batch requires a non-empty steps array');
  const elemNotFound = content.includes('Element not found for ');
  const rootSelectorNotFound = content.includes('Root selector not found:');
  const waitForTimeout = /Timed out after \d+ms waiting for /.test(content);
  const extActionTimeout = /Extension action "[^"]+" timed out after \d+ms/.test(content);
  const tabNotFound = /No tab with id:\s*\d+/i.test(content);
  const screenLocked = content.includes('CGSSessionScreenIsLocked=1');
  const callerJsException = toolName === 'chrome_eval'
    && /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError):[^\n]*(?:at <anonymous>|is not a function|Cannot read properties|is not defined)/i.test(content);

  const classify = (code) => (PAGE_OR_CALLER_SIGNAL_CODES.has(code) ? 'page_or_caller' : 'tool_fault');

  const isStatusErr = Boolean(status && status !== 'DONE');
  const isErr = isStatusErr || hasExplicitErrPrefix || Boolean(unknownBatch) || batchStepsErr;
  if (!isErr) {
    // Also detect JSON top-level {"error": "..."} (without misclassifying chrome_eval page return values inside "value": {...})
    const strippedValueIdx = content.indexOf('"value"');
    const errKeyIdx = content.indexOf('"error"');
    if (errKeyIdx >= 0 && (strippedValueIdx < 0 || errKeyIdx < strippedValueIdx)) {
      const m = content.match(/"error"\s*:\s*"((?:\\.|[^"\\]){1,180})"/);
      if (m) {
        const snippet = redactTechnicalSnippet(m[1].replace(/\\"/g, '"'));
        const resolvedCode = codeMatch
          ? codeMatch[1]
          : (rootSelectorNotFound
            ? 'ROOT_SELECTOR_NOT_FOUND'
            : (unknownBatch ? 'UNKNOWN_BATCH_ACTION' : 'TOOL_ERROR'));
        return {
          isErr: true,
          code: resolvedCode,
          snippet,
          classification: classify(resolvedCode),
        };
      }
    }
    return { isErr: false, code: null, snippet: null, classification: null };
  }

  let code = null;
  if (codeMatch) {
    code = codeMatch[1];
    if (code === 'DEBUGGER_BLOCKED_BY_OTHER_EXTENSION' && /blocked by page CSP/i.test(content)) {
      code = 'CSP_AND_OTHER_EXT_EVAL_BLOCK';
    }
  } else if (extActionTimeout) {
    code = 'EXTENSION_ACTION_TIMEOUT';
  } else if (screenLocked) {
    code = 'SCREEN_LOCKED';
  } else if (waitForTimeout) {
    code = 'WAIT_FOR_TIMEOUT';
  } else if (rootSelectorNotFound) {
    code = 'ROOT_SELECTOR_NOT_FOUND';
  } else if (tabNotFound) {
    code = 'TAB_NOT_FOUND';
  } else if (unknownBatch) {
    code = 'UNKNOWN_BATCH_ACTION';
  } else if (batchStepsErr) {
    code = 'INVALID_BATCH_STEPS';
  } else if (elemNotFound) {
    code = 'ELEMENT_NOT_FOUND';
  } else if (callerJsException) {
    code = 'CALLER_EVAL_EXCEPTION';
  } else {
    code = isStatusErr ? `STATUS_${status}` : 'TOOL_ERROR';
  }
  const body = content
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith('Created At:') && !l.startsWith('Completed At:'))
    .slice(0, 2)
    .join(' ');
  return { isErr: true, code, snippet: redactTechnicalSnippet(body), classification: classify(code) };
}

function scanTranscripts(windowHours, excludeConvs, sinceMs = null) {
  const brainDir = path.join(HOME, '.gemini', 'antigravity', 'brain');
  const cutoffMs = sinceMs !== null ? sinceMs : (Date.now() - windowHours * 3600 * 1000);
  const empty = {
    windowHours,
    scannedFiles: 0,
    activeConversations: 0,
    totalCalls: 0,
    errorCalls: 0,
    errorRatePct: 0,
    toolFaultCalls: 0,
    toolFaultRatePct: 0,
    pageOrCallerSignalCalls: 0,
    durationMs: { p50: null, p95: null, max: null, slowCount10s: 0 },
    byTool: {},
    topToolFaults: [],
    topPageOrCallerSignals: [],
    topErrors: [],
    focusSignals: { total: 0, byType: {} },
    fallbackSignals: { evalScriptingMainFallback: 0, desktopMouseWithoutObserveFollowedByShot: 0 },
  };
  if (!fs.existsSync(brainDir)) return empty;

  let dirs = [];
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return empty;
  }

  const byTool = new Map();
  const durations = [];
  const errorGroups = new Map();
  const focusByType = new Map();
  const activeConvSet = new Set();
  let scannedFiles = 0;
  let totalCalls = 0;
  let errorCalls = 0;
  let toolFaultCalls = 0;
  let pageOrCallerSignalCalls = 0;
  let slowCount10s = 0;
  let evalFallbackCount = 0;
  let missedObserveCount = 0;

  for (const d of dirs) {
    const convId = d.name;
    if (excludeConvs.has(convId) || excludeConvs.has(convId.slice(0, 8))) continue;
    const tf = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = fs.statSync(tf);
    } catch {
      continue;
    }
    if (st.mtimeMs < cutoffMs) continue;

    scannedFiles += 1;
    let raw;
    try {
      raw = fs.readFileSync(tf, 'utf8');
    } catch {
      continue;
    }
    if (!raw.includes('agy-computer-use') && !raw.includes('chrome_') && !raw.includes('desktop_')) {
      continue;
    }

    const lines = raw.split(/\r?\n/);
    const objs = [];
    for (const line of lines) {
      if (!line) continue;
      try {
        objs.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }

    let lastDesktopNoObserveMs = null;

    for (let pos = 0; pos < objs.length; pos += 1) {
      const obj = objs[pos];
      const tcs = Array.isArray(obj?.tool_calls) ? obj.tool_calls : [];
      if (tcs.length === 0) continue;
      const callMs = parseIsoMs(obj.created_at);
      if (callMs === null || callMs < cutoffMs) continue;

      const matched = [];
      for (let tcIdx = 0; tcIdx < tcs.length; tcIdx += 1) {
        const tc = tcs[tcIdx];
        if (tc?.name !== 'call_mcp_tool') continue;
        const args = tc.args || {};
        const srv = parseJsonArg(args.ServerName);
        const tname = parseJsonArg(args.ToolName);
        if (NULLG_SERVERS.has(srv) || (typeof tname === 'string' && (tname.startsWith('chrome_') || tname.startsWith('desktop_')))) {
          const targs = parseJsonArg(args.Arguments);
          matched.push({ tcIdx, tname, targs: (targs && typeof targs === 'object') ? targs : {} });
        }
      }
      if (matched.length === 0) continue;

      const outs = [];
      for (let k = pos + 1; k < Math.min(pos + 1 + tcs.length + 6, objs.length); k += 1) {
        const nxt = objs[k];
        if (nxt?.type === 'PLANNER_RESPONSE' || nxt?.type === 'USER_INPUT') break;
        if (nxt?.type === 'GENERIC') outs.push(nxt);
      }

      activeConvSet.add(convId.slice(0, 8));

      for (let mi = 0; mi < matched.length; mi += 1) {
        const { tcIdx, tname, targs } = matched[mi];
        const outObj = outs[tcIdx] || outs[mi] || null;
        const outContent = String(outObj?.content || '');

        totalCalls += 1;
        byTool.set(tname, (byTool.get(tname) || 0) + 1);

        const mCa = outContent.match(/Created At:\s*([^\n]+)/);
        const mCo = outContent.match(/Completed At:\s*([^\n]+)/);
        if (mCa && mCo) {
          const d1 = parseIsoMs(mCa[1].trim());
          const d2 = parseIsoMs(mCo[1].trim());
          if (d1 !== null && d2 !== null && d2 >= d1) {
            const dur = d2 - d1;
            durations.push(dur);
            if (dur >= 10000) slowCount10s += 1;
          }
        }

        if (outContent.includes('scripting_main_fallback')) {
          evalFallbackCount += 1;
        }

        if (tname === 'desktop_mouse' || tname === 'desktop_keyboard') {
          if (!targs.observe) lastDesktopNoObserveMs = callMs;
          else lastDesktopNoObserveMs = null;
        } else if (tname === 'desktop_screenshot' && lastDesktopNoObserveMs !== null && (callMs - lastDesktopNoObserveMs) <= 30000) {
          missedObserveCount += 1;
          lastDesktopNoObserveMs = null;
        }

        // Focus-stealing telemetry
        const bumpFocus = (key) => focusByType.set(key, (focusByType.get(key) || 0) + 1);
        if ((tname === 'chrome_activate_tab' || tname === 'chrome_open_tab') && targs.focusWindow === true && !outContent.includes('"focusWindowSuppressed":true') && !outContent.includes('"focusWindowSuppressed": true')) {
          bumpFocus(`${tname}:focusWindow_true`);
        }
        if (tname === 'desktop_window_control' && targs.action === 'focus') {
          bumpFocus('desktop_window_control:focus');
        }
        if (tname === 'desktop_app' && targs.action === 'activate') {
          bumpFocus('desktop_app:activate');
        }
        if ((tname === 'desktop_mouse' || tname === 'desktop_keyboard' || tname === 'desktop_ax_batch')
            && targs.deliveryMode === 'hid'
            && targs.restoreFocus === false) {
          bumpFocus(`${tname}:hid_no_restore`);
        }

        const errInfo = detectToolError(outObj, tname);
        if (errInfo.isErr) {
          errorCalls += 1;
          if (errInfo.classification === 'page_or_caller') pageOrCallerSignalCalls += 1;
          else toolFaultCalls += 1;
          const gKey = `${tname}::${errInfo.code}`;
          const prev = errorGroups.get(gKey) || {
            tool: tname,
            code: errInfo.code,
            classification: errInfo.classification,
            count: 0,
            convs: new Set(),
            lastSeenIso: null,
            lastSeenMs: 0,
            sampleSnippet: errInfo.snippet,
          };
          prev.count += 1;
          prev.convs.add(convId.slice(0, 8));
          if (callMs >= prev.lastSeenMs) {
            prev.lastSeenMs = callMs;
            prev.lastSeenIso = new Date(callMs).toISOString();
            prev.sampleSnippet = errInfo.snippet || prev.sampleSnippet;
          }
          errorGroups.set(gKey, prev);
        }
      }
    }
  }

  durations.sort((a, b) => a - b);
  const pct = (p) => (durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] : null);

  const formatErr = (e) => ({
    tool: e.tool,
    code: e.code,
    classification: e.classification,
    count: e.count,
    affectedConvs: e.convs.size,
    lastSeenIso: e.lastSeenIso,
    sampleSnippet: e.sampleSnippet,
  });

  const sortedAll = [...errorGroups.values()].sort((a, b) => b.count - a.count);
  const topToolFaults = sortedAll.filter((e) => e.classification !== 'page_or_caller').slice(0, 10).map(formatErr);
  const topPageOrCallerSignals = sortedAll.filter((e) => e.classification === 'page_or_caller').slice(0, 10).map(formatErr);
  const topErrors = sortedAll.slice(0, 10).map(formatErr);

  const focusTotal = [...focusByType.values()].reduce((s, v) => s + v, 0);

  return {
    windowHours,
    scannedFiles,
    activeConversations: activeConvSet.size,
    totalCalls,
    errorCalls,
    errorRatePct: totalCalls > 0 ? Math.round((errorCalls / totalCalls) * 1000) / 10 : 0,
    toolFaultCalls,
    toolFaultRatePct: totalCalls > 0 ? Math.round((toolFaultCalls / totalCalls) * 1000) / 10 : 0,
    pageOrCallerSignalCalls,
    durationMs: {
      p50: pct(0.5),
      p95: pct(0.95),
      max: durations.length ? durations[durations.length - 1] : null,
      slowCount10s,
    },
    byTool: Object.fromEntries([...byTool.entries()].sort((a, b) => b[1] - a[1])),
    topToolFaults,
    topPageOrCallerSignals,
    topErrors,
    focusSignals: {
      total: focusTotal,
      byType: Object.fromEntries([...focusByType.entries()].sort((a, b) => b[1] - a[1])),
    },
    fallbackSignals: {
      evalScriptingMainFallback: evalFallbackCount,
      desktopMouseWithoutObserveFollowedByShot: missedObserveCount,
    },
  };
}

async function main() {
  const { hours, sinceMs, excludeConvs } = parseArgs(process.argv.slice(2));
  const repoVersion = readRepoVersion();
  const port = readHubPort();
  const [hub, processes, mcpSchemaCache, isolation] = await Promise.all([
    fetchHubHealth(port),
    Promise.resolve(inspectProcesses()),
    Promise.resolve(inspectMcpSchemaCache()),
    Promise.resolve(inspectIsolation()),
  ]);
  const usage = scanTranscripts(hours, excludeConvs, sinceMs);

  const actionableReasons = [];
  if (!hub.reachable || !hub.ok) {
    actionableReasons.push({
      category: 'ops',
      code: 'HUB_UNHEALTHY',
      detail: `NullG Hub on 127.0.0.1:${port} is unreachable or unhealthy (${hub.error || hub.httpStatus}).`,
    });
  } else if (hub.version && repoVersion !== 'unknown' && hub.version !== repoVersion) {
    actionableReasons.push({
      category: 'ops',
      code: 'HUB_VERSION_DRIFT',
      detail: `Running Hub version (${hub.version}) lags behind repo version (${repoVersion}).`,
    });
  }
  if (processes.supported && processes.counts.hub > 1) {
    actionableReasons.push({
      category: 'ops',
      code: 'DUPLICATE_HUB_PROCESS',
      detail: `Detected ${processes.counts.hub} hub.mjs processes running simultaneously.`,
    });
  }
  if (mcpSchemaCache.present && !mcpSchemaCache.allFresh) {
    actionableReasons.push({
      category: 'ops',
      code: 'STALE_MCP_SCHEMA_CACHE',
      detail: `Antigravity MCP schema cache is missing latest fields: ${JSON.stringify(mcpSchemaCache.checks)}.`,
    });
  }
  if (!isolation.clean) {
    actionableReasons.push({
      category: 'security',
      code: 'EXTERNAL_CLIENT_ISOLATION_BREACH',
      detail: `Unexpected NullG/AGY config hits found in Codex/Claude config: ${JSON.stringify(isolation.details)}.`,
    });
  }
  for (const err of usage.topToolFaults) {
    if (err.count >= 2) {
      actionableReasons.push({
        category: 'code_or_runtime',
        code: `REPEATED_${err.code}`,
        detail: `${err.tool} hit ${err.code} ${err.count} times across ${err.affectedConvs} conversation(s).`,
      });
    }
  }
  if (usage.totalCalls >= 10 && usage.toolFaultRatePct >= 3) {
    actionableReasons.push({
      category: 'code_or_runtime',
      code: 'ELEVATED_TOOL_FAULT_RATE',
      detail: `NullG tool fault rate reached ${usage.toolFaultRatePct}% (${usage.toolFaultCalls}/${usage.totalCalls}; total including page/caller signals: ${usage.errorCalls}) in window.`,
    });
  }
  if (usage.focusSignals.total >= 2) {
    actionableReasons.push({
      category: 'ux_focus',
      code: 'FOREGROUND_FOCUS_STEALS',
      detail: `Detected ${usage.focusSignals.total} foreground-stealing signals in the last ${hours}h: ${JSON.stringify(usage.focusSignals.byType)}.`,
    });
  }

  const report = {
    checkedAtIso: new Date().toISOString(),
    repoVersion,
    overall_status: actionableReasons.length === 0 ? 'HEALTHY' : 'NEEDS_ATTENTION',
    actionable_reasons: actionableReasons,
    runtime_health: {
      hubPort: port,
      hub,
      processes,
      mcpSchemaCache,
    },
    isolation_check: isolation,
    usage_audit: usage,
  };

  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
