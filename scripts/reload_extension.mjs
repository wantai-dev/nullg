#!/usr/bin/env node
/**
 * Fast NullG Chrome Bridge extension reload via Hub loopback RPC (`chrome.runtime.reload()`).
 * Reads ~/.config/{nullg,agy}-chrome-bridge/secret.json strictly read-only in memory,
 * validates token syntax before sending, disables HTTP redirects, and redacts any secret on stdout/stderr.
 *
 * Usage:
 *   node ./scripts/reload_extension.mjs [--browser <alias|browserId|email> | --all] [--wait-ms 0..15000 | --no-wait] [--delay-ms 20..1000]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USAGE = [
  'Usage: npm run reload-extension -- [--browser <alias|id> | --all] [--wait-ms 0..15000 | --no-wait] [--delay-ms 20..1000]',
  'Note: When upgrading across a reload-proof protocol boundary (e.g. pre-1.5.14 -> 1.5.14+), pass --no-wait to get the accepted receipt, then verify extensionVersion & capabilities via chrome_list_browsers for the same browserId.',
].join('\n');
const KNOWN_FLAGS = new Set(['--all', '--no-wait', '--browser', '--wait-ms', '--delay-ms', '-h', '--help']);
const VALID_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;
const STRICT_UINT_RE = /^\d+$/;
const MAX_WAIT_MS = 15000;
const MIN_DELAY_MS = 20;
const MAX_DELAY_MS = 1000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

class CliError extends Error {
  constructor(message, httpStatus = undefined) {
    super(message);
    this.name = 'CliError';
    this.httpStatus = httpStatus;
  }
}

const sensitiveStrings = new Set();

function registerSensitive(val) {
  if (typeof val !== 'string' || val.length === 0) return;
  const variants = [val, val.trim()];
  try {
    variants.push(JSON.stringify(val).slice(1, -1));
  } catch {
    // Ignore non-serializable strings
  }
  try {
    variants.push(encodeURIComponent(val));
  } catch {
    // Ignore lone surrogate strings
  }
  for (const v of variants) {
    if (typeof v === 'string' && v.length >= 4) {
      sensitiveStrings.add(v);
    }
  }
}

function redactText(text) {
  let out = String(text);
  if (sensitiveStrings.size === 0) return out;
  const ordered = Array.from(sensitiveStrings).sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function writeJsonStdout(obj) {
  process.stdout.write(`${redactText(JSON.stringify(obj, null, 2))}\n`);
}

function writeJsonStderr(obj) {
  process.stderr.write(`${redactText(JSON.stringify(obj, null, 2))}\n`);
}

function parseStrictIntOption(flag, raw, min, max) {
  if (raw === undefined || KNOWN_FLAGS.has(raw) || raw.startsWith('--')) {
    throw new CliError(`Missing value for ${flag}.`);
  }
  if (!STRICT_UINT_RE.test(raw)) {
    throw new CliError(`Invalid ${flag} value: must be an integer between ${min} and ${max}.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new CliError(`Invalid ${flag} value: must be an integer between ${min} and ${max}.`);
  }
  return n;
}

function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) {
    return { help: true };
  }
  const opts = {
    help: false,
    all: false,
    browser: undefined,
    waitForReconnect: true,
    waitMs: 6000,
    delayMs: undefined,
  };
  const seen = new Set();

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      throw new CliError(`${a} cannot be combined with other arguments.`);
    }
    if (!KNOWN_FLAGS.has(a)) {
      throw new CliError(`Unknown argument: ${a}`);
    }
    if (seen.has(a)) {
      throw new CliError(`Duplicate argument: ${a}`);
    }
    seen.add(a);

    if (a === '--all') {
      opts.all = true;
    } else if (a === '--no-wait') {
      opts.waitForReconnect = false;
    } else if (a === '--browser') {
      const next = argv[i + 1];
      if (next === undefined || KNOWN_FLAGS.has(next) || next.startsWith('--')) {
        throw new CliError('Missing value for --browser.');
      }
      i += 1;
      const trimmed = next.trim();
      if (!trimmed) {
        throw new CliError('--browser must be a non-empty string.');
      }
      opts.browser = trimmed;
    } else if (a === '--wait-ms') {
      opts.waitMs = parseStrictIntOption('--wait-ms', argv[i + 1], 0, MAX_WAIT_MS);
      i += 1;
    } else if (a === '--delay-ms') {
      opts.delayMs = parseStrictIntOption('--delay-ms', argv[i + 1], MIN_DELAY_MS, MAX_DELAY_MS);
      i += 1;
    }
  }

  if (seen.has('--all') && seen.has('--browser')) {
    throw new CliError('Conflicting arguments: --all and --browser cannot be combined.');
  }
  if (seen.has('--no-wait') && seen.has('--wait-ms')) {
    throw new CliError('Conflicting arguments: --no-wait and --wait-ms cannot be combined.');
  }
  return opts;
}

function readSecretReadOnly() {
  const nullgDir = path.join(os.homedir(), '.config', 'nullg-chrome-bridge');
  const legacyDir = path.join(os.homedir(), '.config', 'agy-chrome-bridge');
  const defaultDir = fs.existsSync(nullgDir) ? nullgDir : (fs.existsSync(legacyDir) ? legacyDir : nullgDir);
  const cfgDir = (process.env.NULLG_CHROME_BRIDGE_CONFIG_DIR || '').trim()
    || (process.env.AGY_CHROME_BRIDGE_CONFIG_DIR || '').trim()
    || defaultDir;
  const secretPath = path.join(cfgDir, 'secret.json');
  let raw;
  try {
    raw = fs.readFileSync(secretPath, 'utf8');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'READ_ERROR';
    if (code === 'ENOENT') {
      throw new CliError(`Bridge secret not found at ${secretPath}. Run "npm run install-plugins" first.`);
    }
    throw new CliError(`Unable to read bridge secret at ${secretPath} (${code}).`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const tokenHint = raw.match(/"token"\s*:\s*"([^"]*)"/);
    if (tokenHint?.[1]) registerSensitive(tokenHint[1]);
    throw new CliError(`Malformed JSON in bridge secret at ${secretPath}.`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliError(`Malformed bridge secret object at ${secretPath}.`);
  }
  if (typeof parsed.token === 'string') {
    registerSensitive(parsed.token);
  }
  if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
    throw new CliError(`Invalid bridge port in ${secretPath}.`);
  }
  if (typeof parsed.token !== 'string' || !VALID_TOKEN_RE.test(parsed.token)) {
    throw new CliError(`Invalid bridge token format in ${secretPath}.`);
  }
  return { port: parsed.port, token: parsed.token };
}

async function readBoundedResponseText(res) {
  const contentLen = Number(res.headers.get('content-length'));
  if (Number.isFinite(contentLen) && contentLen > MAX_RESPONSE_BYTES) {
    throw new CliError(`Hub response exceeded ${MAX_RESPONSE_BYTES} bytes (HTTP ${res.status}).`, res.status);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new CliError(`Hub response exceeded ${MAX_RESPONSE_BYTES} bytes (HTTP ${res.status}).`, res.status);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new CliError(`Hub response exceeded ${MAX_RESPONSE_BYTES} bytes (HTTP ${res.status}).`, res.status);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function classifyFetchError(err, timedOut, rpcTimeoutMs) {
  if (timedOut) {
    return `Hub RPC request timed out after ${rpcTimeoutMs}ms.`;
  }
  const msg = err instanceof Error ? err.message : '';
  const causeMsg = err?.cause instanceof Error ? err.cause.message : '';
  const causeCode = typeof err?.cause?.code === 'string'
    ? err.cause.code
    : (typeof err?.code === 'string' ? err.code : '');
  if (/redirect/i.test(msg) || /redirect/i.test(causeMsg) || /redirect/i.test(causeCode)) {
    return 'Hub RPC request rejected HTTP redirect (redirects are disabled).';
  }
  return causeCode
    ? `Hub RPC network error (${causeCode}).`
    : 'Hub RPC request failed.';
}

function validateReloadResult(result, opts) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { valid: false, reason: 'Malformed reload_extension response payload from Hub.' };
  }
  if (typeof result.ok !== 'boolean' || !Array.isArray(result.results) || result.results.length === 0) {
    return { valid: false, reason: 'Malformed reload_extension results array from Hub.' };
  }
  if (!Number.isInteger(result.count) || result.count !== result.results.length) {
    return { valid: false, reason: 'Malformed reload_extension count field from Hub.' };
  }
  if (!opts.all && result.results.length !== 1) {
    return { valid: false, reason: 'Unexpected multiple results for single-profile reload_extension request.' };
  }
  for (const item of result.results) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, reason: 'Malformed reload_extension item in Hub response.' };
    }
    if (typeof item.ok !== 'boolean' || typeof item.browserId !== 'string' || item.browserId.length === 0) {
      return { valid: false, reason: 'Missing required browserId/ok fields in reload_extension item.' };
    }
  }
  const computedOk = result.results.every((item) => item.ok === true);
  if (result.ok !== computedOk) {
    return { valid: false, reason: 'Contradictory reload_extension response: result.ok disagrees with results[].' };
  }
  for (const item of result.results) {
    if (item.ok === true) {
      if (opts.waitForReconnect) {
        if (
          item.status !== 'reconnected'
          || item.accepted !== true
          || item.reloaded !== true
          || item.reconnected !== true
          || item.reloadVerified !== true
        ) {
          return { valid: false, reason: 'Incomplete or contradictory reload_extension item state for wait-for-reconnect request.' };
        }
      } else if (
        item.status !== 'accepted'
        || item.accepted !== true
        || item.reloaded !== false
        || item.reconnected !== false
        || (item.reloadVerified !== undefined && item.reloadVerified !== false)
      ) {
        return { valid: false, reason: 'Invalid or contradictory reload_extension item state for --no-wait request.' };
      }
    } else if (item.status === 'reconnected' || item.status === 'accepted') {
      return { valid: false, reason: 'Contradictory reload_extension item: ok=false with success status.' };
    }
  }
  return { valid: true, allOk: computedOk };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const secret = readSecretReadOnly();
  const ctrl = new AbortController();
  const rpcTimeoutMs = (opts.waitForReconnect ? opts.waitMs : 0) + (opts.delayMs ?? 60) + 5000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, rpcTimeoutMs);

  const rpcParams = {
    ...(opts.all ? { all: true } : {}),
    ...(opts.browser !== undefined ? { browser: opts.browser } : {}),
    waitForReconnect: opts.waitForReconnect,
    ...(opts.waitForReconnect ? { waitMs: opts.waitMs } : {}),
    ...(opts.delayMs !== undefined ? { delayMs: opts.delayMs } : {}),
  };

  try {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${secret.port}/rpc`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Agy-Bridge-Token': secret.token,
        },
        body: JSON.stringify({
          method: 'reload_extension',
          params: rpcParams,
        }),
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new CliError(classifyFetchError(err, timedOut, rpcTimeoutMs));
    }

    if (res.status >= 300 && res.status < 400) {
      throw new CliError(`Hub RPC request rejected HTTP redirect (HTTP ${res.status}).`, res.status);
    }

    let rawBody;
    try {
      rawBody = await readBoundedResponseText(res);
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`Failed to read Hub response body (HTTP ${res.status}).`, res.status);
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new CliError(`Hub returned non-JSON response (HTTP ${res.status}).`, res.status);
    }

    if (!res.ok || !payload || typeof payload !== 'object' || Array.isArray(payload) || payload.ok !== true) {
      const errMsg = typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error
        : `Hub HTTP ${res.status}`;
      writeJsonStderr({ ok: false, httpStatus: res.status, error: errMsg });
      process.exitCode = 1;
      return;
    }

    const result = payload.result;
    const check = validateReloadResult(result, opts);
    if (!check.valid) {
      writeJsonStderr({ ok: false, httpStatus: res.status, error: check.reason, result });
      process.exitCode = 1;
      return;
    }

    writeJsonStdout(result);
    if (!check.allOk) {
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(timer);
  }
}

main().catch((err) => {
  if (err instanceof CliError) {
    writeJsonStderr({
      ok: false,
      ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
      error: err.message,
    });
  } else {
    const name = err instanceof Error && err.name ? err.name : 'Error';
    writeJsonStderr({ ok: false, error: `Unexpected CLI failure (${name}).` });
  }
  process.exit(1);
});
