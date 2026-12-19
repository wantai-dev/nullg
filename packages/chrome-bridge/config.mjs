import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_HUB_PORT = 18923;
export const RESERVED_BROWSER_ID_ALIAS_RE = /^(?:prof|chrome)-(?!.*@)/i;

export function readCompatEnv(nullgKey, agyKey) {
  const primary = process.env[nullgKey];
  if (primary !== undefined && String(primary).trim() !== '') return String(primary);
  const legacy = process.env[agyKey];
  if (legacy !== undefined && String(legacy).trim() !== '') return String(legacy);
  return '';
}

export function getConfigDir() {
  const envOverride = readCompatEnv('NULLG_CHROME_BRIDGE_CONFIG_DIR', 'AGY_CHROME_BRIDGE_CONFIG_DIR');
  if (envOverride) return envOverride;
  const nullgDir = path.join(os.homedir(), '.config', 'nullg-chrome-bridge');
  const legacyDir = path.join(os.homedir(), '.config', 'agy-chrome-bridge');
  if (fs.existsSync(nullgDir)) return nullgDir;
  if (fs.existsSync(legacyDir)) return legacyDir;
  return nullgDir;
}

export const CONFIG_DIR = getConfigDir();
export const SECRET_PATH = path.join(CONFIG_DIR, 'secret.json');
export const PROFILES_PATH = path.join(CONFIG_DIR, 'profiles.json');
export const KNOWN_BROWSERS_PATH = path.join(CONFIG_DIR, 'known_browsers.json');
export const POLICY_PATH = path.join(CONFIG_DIR, 'policy.json');
export const SCREENSHOT_DIR = path.join(CONFIG_DIR, 'screenshots');

export function loadChromePolicy() {
  const policyPath = path.join(getConfigDir(), 'policy.json');
  let st;
  try {
    st = fs.lstatSync(policyPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { blockWindowFocus: false };
    }
    return { blockWindowFocus: true, corrupt: true };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { blockWindowFocus: true, corrupt: true };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { blockWindowFocus: true, corrupt: true };
    }
    return { blockWindowFocus: parsed.blockWindowFocus === true };
  } catch {
    return { blockWindowFocus: true, corrupt: true };
  }
}

export function isWindowFocusBlocked() {
  const envVal = readCompatEnv('NULLG_BLOCK_WINDOW_FOCUS', 'AGY_BLOCK_WINDOW_FOCUS').trim().toLowerCase();
  if (envVal === '1' || envVal === 'true') return true;
  if (envVal === '0' || envVal === 'false') return false;
  return loadChromePolicy().blockWindowFocus === true;
}

export function ensureConfigDir() {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore chmod errors on non-POSIX filesystems
  }
  return dir;
}

export function loadOrCreateSecret() {
  const secretPath = path.join(ensureConfigDir(), 'secret.json');
  if (fs.existsSync(secretPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
      if (
        parsed
        && typeof parsed.token === 'string'
        && parsed.token.length >= 64
        && Number.isInteger(parsed.port)
      ) {
        return parsed;
      }
    } catch {
      // Regenerate below if corrupted
    }
  }
  const secret = {
    token: crypto.randomBytes(32).toString('hex'),
    port: Number(readCompatEnv('NULLG_CHROME_BRIDGE_PORT', 'AGY_CHROME_BRIDGE_PORT') || DEFAULT_HUB_PORT),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(secretPath, `${JSON.stringify(secret, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(secretPath, 0o600);
  } catch {
    // Ignore
  }
  return secret;
}

export function timingSafeTokenEqual(expected, candidate) {
  if (typeof expected !== 'string' || typeof candidate !== 'string') {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function getOwnProfileAlias(aliases, browserId) {
  if (!aliases || typeof aliases !== 'object' || typeof browserId !== 'string' || !browserId) {
    return '';
  }
  if (!Object.prototype.hasOwnProperty.call(aliases, browserId)) {
    return '';
  }
  const val = aliases[browserId];
  return typeof val === 'string' && val.trim() ? val : '';
}

export function loadProfileAliases() {
  const profilesPath = path.join(ensureConfigDir(), 'profiles.json');
  const out = Object.create(null);
  if (!fs.existsSync(profilesPath)) {
    return out;
  }
  try {
    const data = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return out;
    }
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return out;
  }
}

/**
 * Preserve the exact raw browserId string whenever non-blank so two distinct legacy
 * profiles differing only by leading/trailing whitespace (e.g. "prof-same" vs "prof-same ")
 * are NEVER collapsed into one identity or alias bucket.
 */
export function toRawBrowserId(browserId) {
  if (typeof browserId !== 'string' && typeof browserId !== 'number') return '';
  const raw = String(browserId);
  return raw.trim().length > 0 ? raw : '';
}

export function loadKnownBrowserIds() {
  const knownBrowsersPath = path.join(getConfigDir(), 'known_browsers.json');
  if (!fs.existsSync(knownBrowsersPath)) {
    return [];
  }
  try {
    const data = JSON.parse(fs.readFileSync(knownBrowsersPath, 'utf8'));
    if (!Array.isArray(data)) return [];
    const seen = new Set();
    const out = [];
    for (const item of data) {
      if (typeof item !== 'string') continue;
      const raw = toRawBrowserId(item);
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      out.push(raw);
    }
    return out;
  } catch {
    return [];
  }
}

export function recordKnownBrowserId(browserId) {
  const raw = toRawBrowserId(browserId);
  if (!raw) return loadKnownBrowserIds();
  const knownBrowsersPath = path.join(getConfigDir(), 'known_browsers.json');
  let existing = [];
  if (fs.existsSync(knownBrowsersPath)) {
    let rawText;
    try {
      rawText = fs.readFileSync(knownBrowsersPath, 'utf8');
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
      rawText = null;
    }
    if (rawText !== null) {
      try {
        const parsed = JSON.parse(rawText);
        if (Array.isArray(parsed)) {
          const seen = new Set();
          for (const item of parsed) {
            if (typeof item !== 'string') continue;
            const entry = toRawBrowserId(item);
            if (!entry || seen.has(entry)) continue;
            seen.add(entry);
            existing.push(entry);
          }
        }
      } catch {
        existing = [];
      }
    }
  }
  if (existing.includes(raw)) {
    return existing;
  }
  const next = [...existing, raw];
  const cfgDir = ensureConfigDir();
  const targetKnownPath = path.join(cfgDir, 'known_browsers.json');
  const tmpPath = `${targetKnownPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
    fs.renameSync(tmpPath, targetKnownPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
  return next;
}

export function saveProfileAlias(browserId, alias, knownBrowserIds = []) {
  const rawId = toRawBrowserId(browserId);
  if (!rawId) {
    throw new Error('INVALID_PARAMS: browserId must be a non-empty string.');
  }
  const aliases = loadProfileAliases();
  const persistedKnownIds = loadKnownBrowserIds();
  if (!alias || !alias.trim()) {
    delete aliases[rawId];
  } else {
    const trimmed = alias.trim();
    const targetLower = trimmed.toLowerCase();
    if (RESERVED_BROWSER_ID_ALIAS_RE.test(trimmed)) {
      throw new Error(`INVALID_ALIAS: alias "${trimmed}" conflicts with reserved browserId namespace (prof-*/chrome-*).`);
    }
    const allKnownIds = new Set(persistedKnownIds);
    for (const rawKey of Object.keys(aliases)) {
      const entry = toRawBrowserId(rawKey);
      if (entry) allKnownIds.add(entry);
    }
    if (Array.isArray(knownBrowserIds) || knownBrowserIds instanceof Set) {
      for (const kid of knownBrowserIds) {
        const entry = toRawBrowserId(kid);
        if (entry) allKnownIds.add(entry);
      }
    }
    for (const otherId of allKnownIds) {
      if (otherId !== rawId && rawId === rawId.trim() && otherId.trim() === rawId) {
        throw new Error(
          `AMBIGUOUS_BROWSER_ID: cannot assign alias "${trimmed}" to trimmed browserId "${rawId}" while whitespace-differing profile "${otherId}" is registered; remove or migrate the colliding entry first.`
        );
      }
      if (otherId !== rawId && otherId.trim().toLowerCase() === targetLower) {
        throw new Error(`DUPLICATE_ALIAS: alias "${trimmed}" conflicts with Chrome profile browserId "${otherId}".`);
      }
    }
    for (const [otherRawId, otherAlias] of Object.entries(aliases)) {
      if (otherRawId !== rawId && typeof otherAlias === 'string' && otherAlias.trim().toLowerCase() === targetLower) {
        throw new Error(`DUPLICATE_ALIAS: alias "${trimmed}" is already assigned to Chrome profile ${otherRawId}.`);
      }
    }
    aliases[rawId] = trimmed;
  }
  // Persist exact browserId BEFORE mutating profiles.json so clearing an alias on ENOSPC never drops the ID record.
  recordKnownBrowserId(rawId);
  const profilesPath = path.join(ensureConfigDir(), 'profiles.json');
  fs.writeFileSync(profilesPath, `${JSON.stringify(aliases, null, 2)}\n`, { mode: 0o600 });
  return aliases;
}

/**
 * Enforce strict local disk hygiene: keep at most maxFiles recent auto-screenshots.
 */
export function saveScreenshotWithRetention(buffer, ext = 'jpg', customOutputPath = '') {
  if (customOutputPath) {
    const resolved = path.resolve(customOutputPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, buffer);
    return resolved;
  }
  const screenshotDir = path.join(getConfigDir(), 'screenshots');
  fs.mkdirSync(screenshotDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(screenshotDir, `chrome-${stamp}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
  fs.writeFileSync(filePath, buffer);
  pruneOldScreenshots(screenshotDir, 3);
  return filePath;
}

function pruneOldScreenshots(dir, maxFiles) {
  try {
    const entries = fs.readdirSync(dir)
      .filter((name) => /^chrome-.*\.(jpg|jpeg|png|webp)$/i.test(name))
      .map((name) => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return { full, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const stalePaths = entries.slice(maxFiles).map((s) => s.full);
    if (stalePaths.length > 0) {
      if (process.platform === 'darwin' && fs.existsSync('/usr/bin/trash')) {
        execFileSync('/usr/bin/trash', stalePaths, { stdio: 'ignore' });
      } else {
        for (const full of stalePaths) fs.unlinkSync(full);
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}
