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

/**
 * Persistent, auto-recycling NDJSON client to the native macOS Apple Vision `ocr_worker` binary.
 * Serializes requests safely, cleans up ephemeral temp files, and terminates cleanly on shutdown().
 */
export function createLocalOcrClient() {
  let child = null;
  let rl = null;
  let queue = Promise.resolve();
  let pendingResolve = null;
  let pendingReject = null;
  let pendingTimer = null;

  function teardownWorker(reason) {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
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
    if (child && !child.killed && child.exitCode === null) return child;
    const c = spawn(binPath, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env },
    });
    child = c;
    rl = readline.createInterface({ input: c.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const t = line.trim();
      if (!t || !pendingResolve) return;
      const res = pendingResolve;
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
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
      if (child === c) teardownWorker('OCR_WORKER_EXITED');
    });
    c.on('error', (err) => {
      if (child === c) teardownWorker(`OCR_WORKER_SPAWN_ERROR: ${err.message}`);
    });
    return c;
  }

  async function runOcrOnBuffer(pngBuffer, {
    logicalW,
    logicalH,
    query = '',
    level = 'accurate',
    languages = null,
    timeoutMs = 6000,
    maxDimension = 1600,
  }) {
    const binPath = resolveOcrWorkerBinary();
    if (!binPath) {
      throw new Error(
        'OCR_BACKEND_UNAVAILABLE: local Apple Vision ocr_worker binary is unavailable on this platform. '
        + 'Use chrome_snapshot({ includeScreenshot: true, grid: true }) + chrome_interact({ action: "click_point" }) instead.'
      );
    }
    const revision = resolveEffectiveOcrRevision();
    const runTask = async () => {
      const tmpDir = path.join(os.tmpdir(), `nullg-ocr-${process.pid}`);
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      const tmpImg = path.join(tmpDir, `f-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
      fs.writeFileSync(tmpImg, pngBuffer, { mode: 0o600 });
      try {
        const w = ensureWorker(binPath);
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
          pendingResolve = resolve;
          pendingReject = reject;
          pendingTimer = setTimeout(() => {
            teardownWorker(`OCR_WORKER_TIMEOUT (${timeoutMs}ms)`);
          }, timeoutMs);
          try {
            w.stdin.write(`${JSON.stringify(payload)}\n`);
          } catch (err) {
            teardownWorker(`OCR_WORKER_WRITE_FAILED: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
        if (!resp?.ok) {
          throw new Error(`OCR_FAILED: ${resp?.error || 'unknown error'}`);
        }
        return resp;
      } finally {
        try { fs.unlinkSync(tmpImg); } catch { /* ignore */ }
      }
    };
    const next = queue.then(runTask, runTask);
    queue = next.catch(() => {});
    return await next;
  }

  function shutdown() {
    if (child && child.exitCode === null) {
      try { child.stdin.write('{"cmd":"quit"}\n'); } catch { /* ignore */ }
    }
    teardownWorker('OCR_CLIENT_SHUTDOWN');
  }

  return { runOcrOnBuffer, shutdown };
}
