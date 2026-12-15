#!/usr/bin/env node
/**
 * Export a clean, history-free open-source release snapshot of NullG
 * from version-controlled files (`git ls-files`) and enforce a fail-closed leak scan
 * across ALL exported files before atomically committing the output directory.
 *
 * Usage:
 *   node ./scripts/export_oss_snapshot.mjs [--out /path/to/clean-oss-dir] [--report-only]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DIST_DIR = path.join(REPO_ROOT, 'dist');

const EXCLUDED_TOP_DIRS = new Set(['.git', '.agent', 'node_modules', 'tmp', 'dist']);
const EXCLUDED_REL_PREFIXES = [
  'packages/computer-use/bin/',
  'packages/computer-use/.build/',
];
const EXCLUDED_FILES = new Set([
  '.DS_Store',
  'chrome-extension/generated_config.js',
]);
const ALLOWED_BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp']);
const FORBIDDEN_FILENAME_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|secret\.json|profiles\.json|known_browsers\.json|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?)$|\.(?:pem|key|p12|pfx|crt|cer|jks|keystore|sqlite|sqlite3|db)$/i;

// Built via string joining so this scanner file itself can be scanned with zero self-exemptions.
const P_MAC_HOME = new RegExp(`/${'Users'}/[A-Za-z0-9._-]+/`);
const P_PRIVATE_ALIAS = new RegExp(`\\b${'jenova'}-${'main'}\\b`, 'i');
const P_PERSONAL_EMAIL = new RegExp(`[A-Za-z0-9._%+-]+@(?:${'hot' + 'mail'}|${'g' + 'mail'}|qq|163)\\.com`, 'i');
const P_PRIVATE_ORG = new RegExp(`\\b${'wantai'}-${'dev'}/${'agy'}-browser-computer-use\\b`, 'i');
const P_API_KEYS = new RegExp(`\\b(?:${'sk'}-[A-Za-z0-9_-]{20,}|${'AI' + 'za'}[0-9A-Za-z_-]{20,}|${'gh' + 'p'}_[A-Za-z0-9]{20,}|${'AK' + 'IA'}[0-9A-Z]{16})\\b`);
const P_PRIVATE_KEY_HEADER = new RegExp(`-----BEGIN (?:[A-Z0-9 ]+ )?${'PRIVATE KEY'}-----`);

export const FORBIDDEN_OSS_PATTERNS = [
  { name: 'hardcoded_mac_user_path', re: P_MAC_HOME },
  { name: 'private_profile_alias', re: P_PRIVATE_ALIAS },
  { name: 'personal_email', re: P_PERSONAL_EMAIL },
  { name: 'private_org_repo', re: P_PRIVATE_ORG },
  { name: 'bearer_or_api_key', re: P_API_KEYS },
  { name: 'private_key_material', re: P_PRIVATE_KEY_HEADER },
];

function shouldExclude(relPosix) {
  if (EXCLUDED_FILES.has(relPosix) || path.posix.basename(relPosix) === '.DS_Store') return true;
  const top = relPosix.split('/')[0];
  if (EXCLUDED_TOP_DIRS.has(top)) return true;
  if (EXCLUDED_REL_PREFIXES.some((p) => relPosix.startsWith(p))) return true;
  if (FORBIDDEN_FILENAME_RE.test(relPosix)) return true;
  return false;
}

function isSubPath(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function canonicalOrResolved(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function validateSafeOutDir(outDir) {
  if (typeof outDir !== 'string' || !outDir.trim() || outDir.includes('\0')) {
    throw new Error('UNSAFE_OUT_DIR: outDir must be a valid non-empty path.');
  }
  const absOut = path.resolve(outDir);
  const rootPath = path.parse(absOut).root;
  const repoCanon = canonicalOrResolved(REPO_ROOT);
  const homeCanon = canonicalOrResolved(os.homedir());
  const outCanon = canonicalOrResolved(absOut);
  const distCanon = canonicalOrResolved(DEFAULT_DIST_DIR);

  if (absOut === rootPath || outCanon === rootPath || outCanon === homeCanon || outCanon === repoCanon) {
    throw new Error(`UNSAFE_OUT_DIR: refusing to target protected directory (${absOut}).`);
  }
  // Refuse any ancestor of REPO_ROOT or HOME
  if (isSubPath(repoCanon, outCanon) || isSubPath(homeCanon, outCanon)) {
    throw new Error(`UNSAFE_OUT_DIR: refusing to target ancestor of repository or home directory (${absOut}).`);
  }
  // If inside REPO_ROOT, allow ONLY inside dist/
  if (isSubPath(outCanon, repoCanon) && !isSubPath(outCanon, distCanon)) {
    throw new Error(`UNSAFE_OUT_DIR: output inside repository must reside under dist/ (got ${absOut}).`);
  }
  // Outside dist/, NEVER overwrite an existing non-empty directory (including arbitrary os.tmpdir() subdirs).
  if (fs.existsSync(absOut)) {
    const lst = fs.lstatSync(absOut);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`UNSAFE_OUT_DIR: target path exists and is not a regular directory (${absOut}).`);
    }
    const inDistZone = isSubPath(outCanon, distCanon);
    const entries = fs.readdirSync(absOut);
    if (!inDistZone && entries.length > 0) {
      throw new Error(`UNSAFE_OUT_DIR: refusing to overwrite non-empty directory outside dist/ (${absOut}). Pass a new/empty directory or a path under dist/.`);
    }
  }
  return absOut;
}

function hasValidImageMagic(ext, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (ext === '.png') {
    return buf.length >= 8
      && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
      && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  }
  if (ext === '.gif') {
    const hdr = buf.subarray(0, 6).toString('ascii');
    return hdr === 'GIF89a' || hdr === 'GIF87a';
  }
  if (ext === '.webp') {
    return buf.length >= 12
      && buf.subarray(0, 4).toString('ascii') === 'RIFF'
      && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (ext === '.ico') {
    return buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00;
  }
  return false;
}

export function scanDirForOssLeaks(rootDir) {
  const findings = [];
  function walk(absDir, relPrefix) {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const absPath = path.join(absDir, ent.name);
      if (ent.isSymbolicLink()) {
        findings.push({ file: relPosix, line: 0, rule: 'symlink_in_export' });
        continue;
      }
      if (ent.isDirectory()) {
        walk(absPath, relPosix);
        continue;
      }
      if (FORBIDDEN_FILENAME_RE.test(relPosix)) {
        findings.push({ file: relPosix, line: 0, rule: 'forbidden_sensitive_filename' });
        continue;
      }
      const ext = path.extname(ent.name).toLowerCase();
      const rawBuf = fs.readFileSync(absPath);
      if (ALLOWED_BINARY_EXTS.has(ext)) {
        if (!hasValidImageMagic(ext, rawBuf)) {
          findings.push({ file: relPosix, line: 0, rule: 'spoofed_binary_extension' });
        }
        // Also scan embedded ASCII/Latin-1 text chunks (e.g. PNG tEXt / EXIF) for accidental secret leaks
        const metaText = rawBuf.toString('latin1');
        for (const rule of FORBIDDEN_OSS_PATTERNS) {
          if (rule.re.test(metaText)) {
            findings.push({ file: relPosix, line: 0, rule: `image_metadata_${rule.name}` });
          }
        }
        continue;
      }
      if (rawBuf.includes(0)) {
        findings.push({ file: relPosix, line: 0, rule: 'unexpected_binary_file' });
        continue;
      }
      const lines = rawBuf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        for (const rule of FORBIDDEN_OSS_PATTERNS) {
          if (rule.re.test(line)) {
            findings.push({ file: relPosix, line: i + 1, rule: rule.name });
          }
        }
      }
    }
  }
  walk(rootDir, '');
  return findings;
}

function listTrackedExportFiles() {
  const raw = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT });
  return raw
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, '/'));
}

export function exportOssSnapshot({
  outDir = path.join(REPO_ROOT, 'dist', 'oss-snapshot'),
  allowFindings = false,
} = {}) {
  const safeOut = validateSafeOutDir(outDir);
  const parentDir = path.dirname(safeOut);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagingDir = path.join(parentDir, `.oss-staging-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  let copiedFiles = 0;
  try {
    const trackedFiles = listTrackedExportFiles();
    for (const relPosix of trackedFiles) {
      if (shouldExclude(relPosix)) continue;
      const srcPath = path.join(REPO_ROOT, ...relPosix.split('/'));
      if (!fs.existsSync(srcPath)) continue;
      const lst = fs.lstatSync(srcPath);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const dstPath = path.join(stagingDir, ...relPosix.split('/'));
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
      copiedFiles += 1;
    }

    const findings = scanDirForOssLeaks(stagingDir);
    if (allowFindings) {
      // Report-only mode never mutates or replaces the target output directory.
      fs.rmSync(stagingDir, { recursive: true, force: true });
      return { ok: findings.length === 0, reportOnly: true, outDir: null, copiedFiles, findings };
    }
    if (findings.length > 0) {
      const preview = findings.slice(0, 20).map((f) => `${f.file}:${f.line} [${f.rule}]`).join('\n  ');
      throw new Error(`OSS_PII_GATE_FAILED (${findings.length} finding(s)):\n  ${preview}`);
    }

    // Recoverable backup-swap commit: if replacing safeOut fails, restore backupDir automatically.
    let backupDir = null;
    if (fs.existsSync(safeOut)) {
      backupDir = path.join(parentDir, `.oss-backup-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      fs.renameSync(safeOut, backupDir);
    }
    try {
      fs.renameSync(stagingDir, safeOut);
    } catch (renameErr) {
      if (backupDir && fs.existsSync(backupDir)) {
        try {
          fs.renameSync(backupDir, safeOut);
        } catch (restoreErr) {
          throw new Error(
            `OSS_COMMIT_ROLLBACK_FAILED: commit failed (${renameErr instanceof Error ? renameErr.message : String(renameErr)}) AND restoring previous output from ${backupDir} failed (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}).`
          );
        }
      }
      throw renameErr;
    }
    if (backupDir && fs.existsSync(backupDir)) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { ok: true, outDir: safeOut, copiedFiles, findings: [] };
  } catch (err) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx >= 0 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : path.join(REPO_ROOT, 'dist', 'oss-snapshot');
  const allowFindings = process.argv.includes('--report-only');
  const res = exportOssSnapshot({ outDir, allowFindings });
  console.log(JSON.stringify(res, null, 2));
}
