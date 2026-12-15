#!/usr/bin/env node
/**
 * Build a Chrome Web Store (CWS) compliant Manifest V3 extension package:
 * - Zero hardcoded local secrets/tokens (uses chrome.runtime.sendNativeMessage handshake)
 * - Disables arbitrary string JS eval (allowArbitraryEval: false) for MV3 policy compliance
 * - Includes popup.html / popup.js user control panel (Pause + Stop & Detach All)
 * - Includes 16/48/128 PNG icons & nativeMessaging permission
 * - Runs static CWS compliance audit before zipping to dist/nullg-chrome-bridge-cws.zip
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const EXT_SRC_DIR = path.join(REPO_ROOT, 'chrome-extension');

const STORE_ALLOWED_FILES = [
  'background.js',
  'dom_injected.js',
  'diagnostics_helpers.js',
  'reload_storage.js',
  'snapshot_frames.js',
  'offscreen.html',
  'offscreen.js',
  'popup.html',
  'popup.js',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png',
];

export function auditCwsStagingDir(stagingDir) {
  const issues = [];
  const manifestPath = path.join(stagingDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    issues.push('Missing manifest.json');
    return issues;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.manifest_version !== 3) issues.push('manifest_version must be 3');
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('nativeMessaging')) {
    issues.push('Store manifest must declare nativeMessaging permission');
  }
  if (Array.isArray(manifest.permissions) && manifest.permissions.includes('identity')) {
    issues.push('Store manifest must NOT request unused identity permission');
  }
  if (!manifest.action?.default_popup) {
    issues.push('Store manifest must declare action.default_popup for visible user control');
  }
  for (const sz of ['16', '48', '128']) {
    const rel = manifest.icons?.[sz];
    if (!rel || !fs.existsSync(path.join(stagingDir, rel))) {
      issues.push(`Missing icon ${sz}px (${rel || 'unset'})`);
    }
  }
  const genCfg = fs.readFileSync(path.join(stagingDir, 'generated_config.js'), 'utf8');
  if (!genCfg.includes('storeBuild: true')
      || !genCfg.includes('allowArbitraryEval: false')
      || !genCfg.includes('allowRawCdp: false')) {
    issues.push('generated_config.js must enforce storeBuild: true, allowArbitraryEval: false, and allowRawCdp: false');
  }
  if (/token\s*:\s*['"][^'"]+['"]/.test(genCfg)) {
    issues.push('generated_config.js must NOT embed a non-empty static token in the CWS package');
  }
  const bgSrc = fs.readFileSync(path.join(stagingDir, 'background.js'), 'utf8');
  if (!bgSrc.includes('EVAL_DISABLED_IN_STORE_BUILD')) {
    issues.push('background.js must enforce EVAL_DISABLED_IN_STORE_BUILD');
  }
  if (!bgSrc.includes('RAW_CDP_DISABLED_IN_STORE_BUILD')) {
    issues.push('background.js must enforce RAW_CDP_DISABLED_IN_STORE_BUILD');
  }
  if (!bgSrc.includes('hydratePauseState')) {
    issues.push('background.js must hydrate persisted agyAgentPaused state on Service Worker boot');
  }
  const checkFiles = fs.readdirSync(stagingDir).filter((f) => f.endsWith('.js') || f.endsWith('.html'));
  for (const f of checkFiles) {
    const src = fs.readFileSync(path.join(stagingDir, f), 'utf8');
    if (/\beval\s*\(/.test(src) || /\bnew\s+Function\s*\(/.test(src)) {
      issues.push(`${f} contains forbidden eval() or new Function()`);
    }
    if (f.endsWith('.html') && /<script[^>]+src\s*=\s*['"]https?:\/\//i.test(src)) {
      issues.push(`${f} references remotely hosted script`);
    }
  }
  return issues;
}

export function buildCwsPackage({
  outDir = path.join(REPO_ROOT, 'dist', 'cws-extension'),
  zipPath = path.join(REPO_ROOT, 'dist', 'nullg-chrome-bridge-cws.zip'),
  createZip = true,
} = {}) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  for (const rel of STORE_ALLOWED_FILES) {
    const src = path.join(EXT_SRC_DIR, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`MISSING_EXT_ASSET: ${rel} not found under chrome-extension/`);
    }
    const dst = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  // Zero-secret CWS store config (credentials fetched dynamically via Chrome Native Messaging;
  // both arbitrary JS eval and raw CDP passthrough are disabled for MV3 store compliance).
  const storeConfig = [
    '// Chrome Web Store build configuration (zero bundled secrets; arbitrary JS eval and raw CDP disabled).',
    'export const BRIDGE_CONFIG = Object.freeze({',
    '  storeBuild: true,',
    '  allowArbitraryEval: false,',
    '  allowRawCdp: false,',
    '  nativeHostName: \'com.nullg.chrome_bridge\',',
    '  port: 0,',
    '  token: \'\',',
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'generated_config.js'), storeConfig, 'utf8');

  // Build CWS-compliant manifest.json (remove unused identity permission, add nativeMessaging)
  const baseManifest = JSON.parse(fs.readFileSync(path.join(EXT_SRC_DIR, 'manifest.json'), 'utf8'));
  const perms = new Set(Array.isArray(baseManifest.permissions) ? baseManifest.permissions : []);
  perms.delete('identity');
  perms.add('nativeMessaging');
  const storeManifest = {
    ...baseManifest,
    permissions: [...perms],
    icons: {
      '16': 'icons/icon16.png',
      '48': 'icons/icon48.png',
      '128': 'icons/icon128.png',
    },
    action: {
      ...(baseManifest.action || {}),
      default_popup: 'popup.html',
      default_icon: {
        '16': 'icons/icon16.png',
        '48': 'icons/icon48.png',
      },
    },
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(storeManifest, null, 2)}\n`, 'utf8');

  const issues = auditCwsStagingDir(outDir);
  if (issues.length > 0) {
    throw new Error(`CWS_COMPLIANCE_FAILED:\n- ${issues.join('\n- ')}`);
  }

  let zipSha256 = null;
  let zipBytes = 0;
  if (createZip) {
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fs.rmSync(zipPath, { force: true });
    if (process.platform === 'win32') {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `Compress-Archive -Path '${outDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`],
        { cwd: outDir }
      );
    } else {
      const zipBin = fs.existsSync('/usr/bin/zip') ? '/usr/bin/zip' : 'zip';
      execFileSync(zipBin, ['-r', '-q', zipPath, '.'], { cwd: outDir });
    }
    const zbuf = fs.readFileSync(zipPath);
    zipBytes = zbuf.length;
    zipSha256 = crypto.createHash('sha256').update(zbuf).digest('hex');
  }

  return {
    ok: true,
    version: storeManifest.version,
    outDir,
    zipPath: createZip ? zipPath : null,
    zipBytes,
    zipSha256,
    fileCount: STORE_ALLOWED_FILES.length + 2, // + manifest.json + generated_config.js
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = buildCwsPackage();
  console.log(JSON.stringify(res, null, 2));
}
