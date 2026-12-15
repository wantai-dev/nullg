#!/usr/bin/env node
/**
 * Cross-platform Chrome Native Messaging Host for NullG Chrome Bridge.
 *
 * Implements standard 32-bit little-endian length-prefixed JSON framing over stdio.
 * Used by the Chrome Web Store extension build (zero bundled secrets) to securely
 * handshake with the local loopback hub and retrieve the per-machine { port, token }.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const NATIVE_HOST_NAME = 'com.nullg.chrome_bridge';
export const MAX_NATIVE_MSG_BYTES = 1024 * 1024; // Chrome Native Messaging 1 MiB limit

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_SCRIPT = path.join(__dirname, 'hub.mjs');

export function encodeNativeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length > MAX_NATIVE_MSG_BYTES) {
    throw new Error(`NATIVE_MSG_TOO_LARGE: encoded payload (${body.length} B) exceeds 1 MiB limit.`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createNativeMessageDecoder(onMessage, onError) {
  let buf = Buffer.alloc(0);
  return function push(chunk) {
    buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len === 0 || len > MAX_NATIVE_MSG_BYTES) {
        const err = new Error(`INVALID_NATIVE_FRAME_LEN: ${len}`);
        buf = Buffer.alloc(0);
        if (onError) onError(err);
        else throw err;
        return;
      }
      if (buf.length < 4 + len) return;
      const slice = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      try {
        const parsed = JSON.parse(slice);
        onMessage(parsed);
      } catch (err) {
        if (onError) onError(err);
        else throw err;
      }
    }
  };
}

async function isHubHealthy(port) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 700);
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok && data?.service === 'agy-chrome-bridge-hub');
  } catch {
    return false;
  }
}

async function ensureLocalHub(secret) {
  if (await isHubHealthy(secret.port)) return true;
  if (!fs.existsSync(HUB_SCRIPT)) return false;
  const child = spawn(process.execPath, [HUB_SCRIPT], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env },
  });
  child.unref();
  for (let i = 0; i < 15; i += 1) {
    await new Promise((r) => setTimeout(r, 120));
    if (await isHubHealthy(secret.port)) return true;
  }
  return false;
}

export async function handleNativeRequest(msg) {
  const type = String(msg?.type || '');
  if (type === 'ping') {
    return { ok: true, type: 'pong', host: NATIVE_HOST_NAME, pid: process.pid };
  }
  if (type === 'handshake') {
    const { loadOrCreateSecret } = await import('./config.mjs');
    const secret = loadOrCreateSecret();
    const hubReady = await ensureLocalHub(secret);
    if (!hubReady) {
      return {
        ok: false,
        type: 'handshake_error',
        host: NATIVE_HOST_NAME,
        port: secret.port,
        hubReady: false,
        error: 'HUB_START_FAILED: local NullG Chrome Bridge hub did not become healthy.',
      };
    }
    return {
      ok: true,
      type: 'handshake_ack',
      host: NATIVE_HOST_NAME,
      port: secret.port,
      token: secret.token,
      hubReady: true,
    };
  }
  return { ok: false, error: `UNKNOWN_NATIVE_MESSAGE: "${type}"` };
}

function runStdioLoop() {
  let inFlight = 0;
  let stdinEnded = false;
  let fatalError = false;

  const maybeExit = (code = 0) => {
    if (fatalError) {
      process.stdout.write('', () => process.exit(1));
      return;
    }
    if (stdinEnded && inFlight === 0) {
      process.stdout.write('', () => process.exit(code));
    }
  };

  process.stdout.on('error', () => {
    process.exit(0);
  });

  const writeReply = (payload, onFlushed) => {
    try {
      const frame = encodeNativeMessage(payload);
      process.stdout.write(frame, () => {
        if (onFlushed) onFlushed();
      });
    } catch {
      if (onFlushed) onFlushed();
    }
  };

  const decode = createNativeMessageDecoder(
    (msg) => {
      inFlight += 1;
      void handleNativeRequest(msg)
        .then((reply) => {
          writeReply(reply, () => {
            inFlight = Math.max(0, inFlight - 1);
            maybeExit(0);
          });
        })
        .catch((err) => {
          writeReply({ ok: false, error: err instanceof Error ? err.message : String(err) }, () => {
            inFlight = Math.max(0, inFlight - 1);
            maybeExit(0);
          });
        });
    },
    (err) => {
      fatalError = true;
      writeReply({ ok: false, error: err instanceof Error ? err.message : String(err) }, () => {
        process.exit(1);
      });
    }
  );
  process.stdin.on('data', decode);
  process.stdin.on('end', () => {
    stdinEnded = true;
    maybeExit(0);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStdioLoop();
}
