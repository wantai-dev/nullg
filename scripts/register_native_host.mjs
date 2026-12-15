#!/usr/bin/env node
/**
 * Register, verify, or uninstall the cross-platform Chrome Native Messaging Host
 * (`com.nullg.chrome_bridge`) for NullG Chrome Bridge on macOS, Linux, and Windows.
 *
 * Usage:
 *   node ./scripts/register_native_host.mjs --extension-id <32-char-id> [--browser chrome|chromium|brave|edge|all] [--dir <customDir>] [--verify] [--skip-registry]
 *   node ./scripts/register_native_host.mjs --uninstall [--browser chrome|chromium|brave|edge|all] [--dir <customDir>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getConfigDir } from '../packages/chrome-bridge/config.mjs';
import { NATIVE_HOST_NAME, encodeNativeMessage } from '../packages/chrome-bridge/native_host.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const HOST_SCRIPT = path.join(REPO_ROOT, 'packages', 'chrome-bridge', 'native_host.mjs');
const EXTENSION_ID_RE = /^[a-p]{32}$/;
const UNSAFE_WIN_CMD_CHARS_RE = /[\r\n\0"%!^&|<>]/;

export function quotePosixShellArg(arg) {
  const s = String(arg);
  if (s.includes('\0') || s.includes('\r') || s.includes('\n')) {
    throw new Error('INVALID_PATH: POSIX wrapper path must not contain NUL or newline characters.');
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function validateWindowsCmdPath(arg) {
  const s = String(arg);
  if (!s || UNSAFE_WIN_CMD_CHARS_RE.test(s)) {
    throw new Error(`UNSAFE_WIN_CMD_PATH: path contains unsupported Windows cmd metacharacters (${s}).`);
  }
  return s;
}

export function getWindowsRegistryKeys(browser = 'chrome') {
  const b = String(browser || 'chrome').toLowerCase();
  const map = {
    chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    chromium: `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    brave: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  };
  return b === 'all' ? Object.values(map) : [map[b] || map.chrome];
}

export function getNativeMessagingDirs(platform = process.platform, homeDir = os.homedir(), browser = 'chrome') {
  const b = String(browser || 'chrome').toLowerCase();
  if (platform === 'darwin') {
    const base = path.join(homeDir, 'Library', 'Application Support');
    const map = {
      chrome: path.join(base, 'Google', 'Chrome', 'NativeMessagingHosts'),
      chromium: path.join(base, 'Chromium', 'NativeMessagingHosts'),
      brave: path.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      edge: path.join(base, 'Microsoft Edge', 'NativeMessagingHosts'),
    };
    return b === 'all' ? Object.values(map) : [map[b] || map.chrome];
  }
  if (platform === 'linux') {
    const cfg = path.join(homeDir, '.config');
    const map = {
      chrome: path.join(cfg, 'google-chrome', 'NativeMessagingHosts'),
      chromium: path.join(cfg, 'chromium', 'NativeMessagingHosts'),
      brave: path.join(cfg, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      edge: path.join(cfg, 'microsoft-edge', 'NativeMessagingHosts'),
    };
    return b === 'all' ? Object.values(map) : [map[b] || map.chrome];
  }
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return [path.join(localAppData, 'NullGChromeBridge', 'NativeMessagingHosts')];
  }
  throw new Error(`UNSUPPORTED_PLATFORM: ${platform}`);
}

export function buildNativeHostManifest({ extensionIds, hostExecutablePath }) {
  if (!Array.isArray(extensionIds) || extensionIds.length === 0) {
    throw new Error('INVALID_EXTENSION_ID: provide at least one 32-character Chrome extension ID ([a-p]{32}).');
  }
  const allowedOrigins = extensionIds.map((id) => {
    const clean = String(id || '').trim().toLowerCase();
    if (!EXTENSION_ID_RE.test(clean)) {
      throw new Error(`INVALID_EXTENSION_ID: "${id}" must match /^[a-p]{32}$/.`);
    }
    return `chrome-extension://${clean}/`;
  });
  return {
    name: NATIVE_HOST_NAME,
    description: 'NullG Chrome Bridge Local Native Messaging Host',
    path: String(hostExecutablePath),
    type: 'stdio',
    allowed_origins: allowedOrigins,
  };
}

export function parseWindowsRegQueryValue(output) {
  const lines = String(output || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*\(Default\)\s+REG_SZ\s+(.+?)\s*$/i);
    if (m) return m[1];
  }
  return null;
}

export function registerWindowsRegistryKeys({ manifestPath, browser = 'chrome', regExec = execFileSync }) {
  const keys = getWindowsRegistryKeys(browser);
  const verifiedKeys = [];
  for (const regKey of keys) {
    regExec('reg.exe', ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'pipe' });
    const readback = String(regExec('reg.exe', ['query', regKey, '/ve'], { encoding: 'utf8', stdio: 'pipe' }) || '');
    const actualVal = parseWindowsRegQueryValue(readback);
    if (actualVal !== manifestPath) {
      throw new Error(`WINDOWS_REGISTRY_READBACK_FAILED: ${regKey} returned ${JSON.stringify(actualVal)}, expected ${JSON.stringify(manifestPath)}`);
    }
    verifiedKeys.push(regKey);
  }
  return verifiedKeys;
}

export function verifyNativeHostPing(wrapperPath, { timeoutMs = 5000 } = {}) {
  const reqFrame = encodeNativeMessage({ type: 'ping' });
  const res = spawnSync(wrapperPath, [], {
    input: reqFrame,
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`NATIVE_HOST_VERIFY_FAILED: ${res.error.message}`);
  }
  const out = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
  if (out.length < 4) {
    throw new Error(`NATIVE_HOST_VERIFY_FAILED: short stdout (${out.length} bytes, status=${res.status})`);
  }
  const len = out.readUInt32LE(0);
  if (out.length < 4 + len) {
    throw new Error(`NATIVE_HOST_VERIFY_FAILED: truncated frame (expected ${len}, got ${out.length - 4})`);
  }
  const parsed = JSON.parse(out.subarray(4, 4 + len).toString('utf8'));
  if (!parsed?.ok || parsed.type !== 'pong' || parsed.host !== NATIVE_HOST_NAME) {
    throw new Error(`NATIVE_HOST_VERIFY_FAILED: unexpected pong ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

export function installNativeHost({
  extensionIds,
  targetDirs,
  wrapperDir = path.join(getConfigDir(), 'native-host'),
  nodeBin = process.execPath,
  hostScript = HOST_SCRIPT,
  platform = process.platform,
  browser = 'chrome',
  skipRegistry = false,
  regExec = execFileSync,
  verifyPing = false,
}) {
  if (!path.isAbsolute(String(nodeBin || '')) || !path.isAbsolute(String(hostScript || ''))) {
    throw new Error('INVALID_PATH: nodeBin and hostScript must be absolute paths.');
  }
  fs.mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
  const isWin = platform === 'win32';
  const wrapperPath = path.join(wrapperDir, isWin ? `${NATIVE_HOST_NAME}.cmd` : `${NATIVE_HOST_NAME}.sh`);
  const wrapperContent = isWin
    ? `@echo off\r\n"${validateWindowsCmdPath(nodeBin)}" "${validateWindowsCmdPath(hostScript)}" %*\r\n`
    : `#!/bin/sh\nexec ${quotePosixShellArg(nodeBin)} ${quotePosixShellArg(hostScript)} "$@"\n`;
  fs.writeFileSync(wrapperPath, wrapperContent, { mode: 0o755 });
  if (!isWin) fs.chmodSync(wrapperPath, 0o755);

  const manifest = buildNativeHostManifest({ extensionIds, hostExecutablePath: wrapperPath });
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const written = [];
  for (const dir of targetDirs) {
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    fs.writeFileSync(manifestPath, manifestJson, { mode: 0o644 });
    written.push(manifestPath);
  }

  let registryKeys = [];
  if (isWin && !skipRegistry && written.length > 0) {
    registryKeys = registerWindowsRegistryKeys({
      manifestPath: written[0],
      browser,
      regExec,
    });
  }

  let pingResult = null;
  if (verifyPing) {
    pingResult = verifyNativeHostPing(wrapperPath);
  }

  return {
    wrapperPath,
    manifestPaths: written,
    registryKeys,
    ...(pingResult ? { pingVerified: true, pingResult } : {}),
    manifest,
  };
}

export function uninstallNativeHost({
  targetDirs,
  wrapperDir = path.join(getConfigDir(), 'native-host'),
  platform = process.platform,
  browser = 'chrome',
  skipRegistry = false,
  regExec = execFileSync,
}) {
  const removed = [];
  const fileErrors = [];
  for (const dir of targetDirs) {
    const manifestPath = path.join(dir, `${NATIVE_HOST_NAME}.json`);
    if (fs.existsSync(manifestPath)) {
      try {
        fs.rmSync(manifestPath, { force: true });
        removed.push(manifestPath);
      } catch (err) {
        fileErrors.push({ path: manifestPath, error: String(err?.message || err).trim() });
      }
    }
  }
  for (const ext of ['.sh', '.cmd']) {
    const wp = path.join(wrapperDir, `${NATIVE_HOST_NAME}${ext}`);
    if (fs.existsSync(wp)) {
      try {
        fs.rmSync(wp, { force: true });
        removed.push(wp);
      } catch (err) {
        fileErrors.push({ path: wp, error: String(err?.message || err).trim() });
      }
    }
  }
  const removedRegistryKeys = [];
  const registryErrors = [];
  if (platform === 'win32' && !skipRegistry) {
    for (const regKey of getWindowsRegistryKeys(browser)) {
      try {
        regExec('reg.exe', ['delete', regKey, '/f'], { stdio: 'pipe' });
        removedRegistryKeys.push(regKey);
      } catch (err) {
        const msg = `${err?.stderr || ''} ${err?.stdout || ''} ${err?.message || err}`;
        if (/unable to find the specified registry key or value/i.test(msg)) {
          continue;
        }
        registryErrors.push({ key: regKey, error: String(err?.message || err).trim() });
      }
    }
  }
  return {
    ok: fileErrors.length === 0 && registryErrors.length === 0,
    removed,
    removedRegistryKeys,
    ...(fileErrors.length > 0 ? { fileErrors } : {}),
    ...(registryErrors.length > 0 ? { registryErrors } : {}),
  };
}

function parseCliArgs(argv) {
  const ids = [];
  let browser = 'chrome';
  let customDir = '';
  let uninstall = false;
  let verifyPing = false;
  let skipRegistry = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--extension-id' && argv[i + 1]) {
      ids.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a.startsWith('--extension-id=')) {
      ids.push(...a.slice('--extension-id='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--browser' && argv[i + 1]) {
      browser = argv[++i];
    } else if (a === '--dir' && argv[i + 1]) {
      customDir = argv[++i];
    } else if (a === '--uninstall') {
      uninstall = true;
    } else if (a === '--verify') {
      verifyPing = true;
    } else if (a === '--skip-registry') {
      skipRegistry = true;
    }
  }
  return { ids, browser, customDir, uninstall, verifyPing, skipRegistry };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ids, browser, customDir, uninstall, verifyPing, skipRegistry } = parseCliArgs(process.argv.slice(2));
  const targetDirs = customDir ? [path.resolve(customDir)] : getNativeMessagingDirs(process.platform, os.homedir(), browser);
  if (uninstall) {
    const res = uninstallNativeHost({ targetDirs, browser, skipRegistry });
    console.log(JSON.stringify(res, null, 2));
  } else {
    const res = installNativeHost({ extensionIds: ids, targetDirs, browser, skipRegistry, verifyPing });
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
  }
}
