import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readCompatEnv } from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

let cachedMacBuild = null;
function getMacBuildVersion() {
  if (cachedMacBuild !== null) return cachedMacBuild;
  if (process.platform !== 'darwin') {
    cachedMacBuild = '';
    return '';
  }
  try {
    cachedMacBuild = execFileSync('/usr/bin/sw_vers', ['-buildVersion'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    cachedMacBuild = '';
  }
  return cachedMacBuild;
}

export function resolveOcrWorkerBinary() {
  if (process.platform !== 'darwin') return null;
  const override = readCompatEnv('NULLG_OCR_WORKER_BIN', 'AGY_OCR_WORKER_BIN');
  if (override && fs.existsSync(override)) return override;
  const candidates = [
    path.join(os.homedir(), '.config', 'nullg-computer-use', 'bin', 'ocr_worker'),
    path.join(os.homedir(), '.config', 'agy-computer-use', 'bin', 'ocr_worker'),
    path.join(REPO_ROOT, 'packages', 'computer-use', 'bin', 'ocr_worker'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function resolveEffectiveOcrRevision() {
  const raw = readCompatEnv('NULLG_OCR_REVISION', 'AGY_OCR_REVISION').trim();
  if (raw && !['2', '3', 'auto'].includes(raw)) {
    throw new Error(`INVALID_ENV: OCR revision '${raw}' is unsupported (expected '2', '3', or 'auto').`);
  }
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  if (raw === 'auto') return null;
  // Auto-pin Vision Revision 2 on macOS 27.2 Build 26B123 to avoid ANECompilerService.xpc stalls
  if (getMacBuildVersion() === '26B123') return 2;
  return null;
}

function parseEnvOcrTimeoutMs(defaultWarmMs = 8000) {
  const raw = readCompatEnv('NULLG_OCR_TIMEOUT_MS', 'AGY_OCR_TIMEOUT_MS').trim();
  if (!raw) return { explicit: false, ms: defaultWarmMs };
  if (!/^\d+$/.test(raw)) {
    throw new Error(`INVALID_ENV: NULLG_OCR_TIMEOUT_MS/AGY_OCR_TIMEOUT_MS must be an integer between 1000 and 30000, got '${raw}'.`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > 30000) {
    throw new Error(`INVALID_ENV: NULLG_OCR_TIMEOUT_MS/AGY_OCR_TIMEOUT_MS must be an integer between 1000 and 30000, got '${raw}'.`);
  }
  return { explicit: true, ms: n };
}

/**
 * Persistent, auto-recycling NDJSON client to the native macOS Apple Vision `ocr_worker` binary.
 * Serializes requests safely with bounded queue depth, generation-bound worker events, cold-start
 * vs warm timeout budgets, AbortSignal cancellation, and clean shutdown().
 */
export function createLocalOcrClient(options = {}) {
  const maxQueue = Number.isInteger(options.maxQueue) && options.maxQueue >= 1 ? options.maxQueue : 4;
  let child = null;
  let rl = null;
  let workerGeneration = 0;
  let isShutdown = false;
  let queuedCount = 0;
  let queue = Promise.resolve();
  let pendingResolve = null;
  let pendingReject = null;
  let pendingTimer = null;
  let pendingGeneration = 0;

  function teardownWorker(reason, expectedGeneration = null) {
    if (expectedGeneration !== null && expectedGeneration !== workerGeneration) {
      return;
    }
    const tearingGen = workerGeneration;
    // Advance generation before tearing down so late exit/error/line events from this child are ignored.
    workerGeneration += 1;
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    const rej = (pendingGeneration === tearingGen || expectedGeneration === null) ? pendingReject : null;
    if (pendingGeneration === tearingGen || expectedGeneration === null) {
      pendingResolve = null;
      pendingReject = null;
      pendingGeneration = 0;
    }
    if (rl) {
      try { rl.close(); } catch { /* ignore */ }
      rl = null;
    }
    if (child) {
      const c = child;
      child = null;
      try { c.stdin.end(); } catch { /* ignore */ }
      try { c.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (rej) rej(new Error(reason || 'OCR_WORKER_EXITED'));
  }

  function ensureWorker(binPath) {
    if (isShutdown) {
      throw new Error('OCR_CLIENT_SHUTDOWN: local OCR client has been shut down.');
    }
    if (child && !child.killed && child.exitCode === null) {
      return { child, reused: true, generation: workerGeneration };
    }
    workerGeneration += 1;
    const myGen = workerGeneration;
    const c = spawn(binPath, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env },
    });
    child = c;
    const lineReader = readline.createInterface({ input: c.stdout, crlfDelay: Infinity });
    rl = lineReader;
    lineReader.on('line', (line) => {
      if (myGen !== workerGeneration) return;
      const t = line.trim();
      if (!t || !pendingResolve || pendingGeneration !== myGen) return;
      const res = pendingResolve;
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      pendingGeneration = 0;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      try {
        res(JSON.parse(t));
      } catch (err) {
        rej?.(new Error(`OCR_WORKER_BAD_JSON: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    c.on('exit', () => {
      if (myGen === workerGeneration && child === c) {
        teardownWorker('OCR_WORKER_EXITED', myGen);
      }
    });
    c.on('error', (err) => {
      if (myGen === workerGeneration && child === c) {
        teardownWorker(`OCR_WORKER_SPAWN_ERROR: ${err.message}`, myGen);
      }
    });
    return { child: c, reused: false, generation: myGen };
  }

  async function runOcrOnBuffer(pngBuffer, {
    logicalW,
    logicalH,
    query = '',
    level = 'accurate',
    languages = null,
    timeoutMs = undefined,
    maxDimension = 1600,
    signal = null,
    deadlineEpochMs = null,
  }) {
    if (isShutdown) {
      throw new Error('OCR_CLIENT_SHUTDOWN: local OCR client has been shut down.');
    }
    if (signal?.aborted) {
      throw new Error('CANCELLED: OCR request aborted before queue entry.');
    }
    if (Number.isFinite(deadlineEpochMs) && Date.now() >= deadlineEpochMs) {
      throw new Error('OCR_DEADLINE_EXCEEDED: OCR request exceeded end-to-end deadline before queue entry.');
    }
    const binPath = resolveOcrWorkerBinary();
    if (!binPath) {
      throw new Error(
        'OCR_BACKEND_UNAVAILABLE: local Apple Vision ocr_worker binary is unavailable on this platform. '
        + 'Use chrome_snapshot({ includeScreenshot: true, grid: true }) + chrome_interact({ action: "click_point" }) instead.'
      );
    }
    const revision = resolveEffectiveOcrRevision();
    const envTimeout = parseEnvOcrTimeoutMs(8000);
    if (queuedCount >= maxQueue) {
      throw new Error(`OCR_BUSY: local Vision OCR queue is full (${queuedCount}/${maxQueue} pending). Wait briefly and retry.`);
    }
    queuedCount += 1;
    const runTask = async () => {
      try {
        if (isShutdown) {
          throw new Error('OCR_CLIENT_SHUTDOWN: local OCR client shut down while queued.');
        }
        if (signal?.aborted) {
          throw new Error('CANCELLED: OCR request aborted while waiting in queue.');
        }
        if (Number.isFinite(deadlineEpochMs) && (deadlineEpochMs - Date.now()) <= 200) {
          throw new Error('OCR_DEADLINE_EXCEEDED: insufficient budget remaining after OCR queue wait.');
        }
        const tmpDir = path.join(os.tmpdir(), `nullg-ocr-${process.pid}`);
        fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
        const tmpImg = path.join(tmpDir, `f-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
        fs.writeFileSync(tmpImg, pngBuffer, { mode: 0o600 });
        try {
          const { child: w, reused, generation } = ensureWorker(binPath);
          let effectiveTimeoutMs;
          if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
            effectiveTimeoutMs = Math.round(timeoutMs);
          } else if (envTimeout.explicit) {
            effectiveTimeoutMs = envTimeout.ms;
          } else {
            effectiveTimeoutMs = reused ? 8000 : 14000;
          }
          if (Number.isFinite(deadlineEpochMs)) {
            const remainMs = deadlineEpochMs - Date.now();
            if (remainMs <= 200) {
              throw new Error('OCR_DEADLINE_EXCEEDED: insufficient budget remaining for OCR execution.');
            }
            effectiveTimeoutMs = Math.min(effectiveTimeoutMs, remainMs);
          }
          const payload = {
            imagePath: tmpImg,
            originX: 0,
            originY: 0,
            logicalW,
            logicalH,
            query,
            level: level === 'fast' ? 'fast' : 'accurate',
            maxDimension,
            ...(revision !== null ? { revision } : {}),
            ...(Array.isArray(languages) && languages.length > 0 ? { languages } : {}),
          };
          const resp = await new Promise((resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error('CANCELLED: OCR request aborted before worker dispatch.'));
              return;
            }
            let settled = false;
            const onAbort = () => {
              if (settled) return;
              teardownWorker('CANCELLED: OCR request aborted while worker was running.', generation);
              if (!settled) {
                finishReject(new Error('CANCELLED: OCR request aborted while worker was running.'));
              }
            };
            const finishResolve = (val) => {
              if (settled) return;
              settled = true;
              if (signal && typeof signal.removeEventListener === 'function') {
                signal.removeEventListener('abort', onAbort);
              }
              resolve(val);
            };
            const finishReject = (err) => {
              if (settled) return;
              settled = true;
              if (signal && typeof signal.removeEventListener === 'function') {
                signal.removeEventListener('abort', onAbort);
              }
              reject(err);
            };
            pendingResolve = finishResolve;
            pendingReject = finishReject;
            pendingGeneration = generation;
            if (signal && typeof signal.addEventListener === 'function') {
              signal.addEventListener('abort', onAbort, { once: true });
            }
            pendingTimer = setTimeout(() => {
              teardownWorker(
                `OCR_WORKER_TIMEOUT (${effectiveTimeoutMs}ms, workerReused=${reused})`,
                generation
              );
            }, effectiveTimeoutMs);
            pendingTimer.unref?.();
            try {
              w.stdin.write(`${JSON.stringify(payload)}\n`);
            } catch (err) {
              teardownWorker(`OCR_WORKER_WRITE_FAILED: ${err instanceof Error ? err.message : String(err)}`, generation);
            }
          });
          if (!resp?.ok) {
            throw new Error(`OCR_FAILED: ${resp?.error || 'unknown error'}`);
          }
          return {
            ...resp,
            workerReused: reused,
            ocrTimeoutMs: effectiveTimeoutMs,
          };
        } finally {
          try { fs.unlinkSync(tmpImg); } catch { /* ignore */ }
        }
      } finally {
        queuedCount = Math.max(0, queuedCount - 1);
      }
    };
    const next = queue.then(runTask, runTask);
    queue = next.catch(() => {});
    return await next;
  }

  function shutdown() {
    isShutdown = true;
    if (child && child.exitCode === null) {
      try { child.stdin.write('{"cmd":"quit"}\n'); } catch { /* ignore */ }
    }
    teardownWorker('OCR_CLIENT_SHUTDOWN');
  }

  return { runOcrOnBuffer, shutdown };
}
