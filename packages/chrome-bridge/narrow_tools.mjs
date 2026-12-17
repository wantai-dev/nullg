import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigDir, readCompatEnv } from './config.mjs';

const SAFE_DIAG_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'access-control-allow-origin',
  'cache-control', 'content-encoding', 'content-length', 'content-type',
  'date', 'etag', 'host', 'last-modified', 'origin', 'pragma', 'server',
  'status', 'user-agent', 'vary', 'x-correlation-id', 'x-request-id', 'x-trace-id',
]);
const MAX_STRICT_STAGE_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB per staged file safety cap

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'x-authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-session-token',
  'x-secret',
]);

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
  'password',
  'passwd',
  'pwd',
  'auth',
  'session',
  'session_id',
  'sid',
  'sig',
  'signature',
  'jwt',
  'code',
  'x-amz-security-token',
  'x-amz-signature',
  'x-amz-credential',
]);

function expandHome(rawPath) {
  const s = String(rawPath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function resolveAllowedUploadDirs(
  envValue = readCompatEnv('NULLG_UPLOAD_ALLOWED_DIRS', 'AGY_UPLOAD_ALLOWED_DIRS'),
  {
    sessionDirsEnv = readCompatEnv('NULLG_UPLOAD_SESSION_DIRS', 'AGY_UPLOAD_SESSION_DIRS'),
    strictSession = readCompatEnv('NULLG_UPLOAD_STRICT_SESSION', 'AGY_UPLOAD_STRICT_SESSION') === '1',
  } = {}
) {
  const sessionList = (sessionDirsEnv && sessionDirsEnv.trim())
    ? sessionDirsEnv.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const baseList = strictSession
    ? []
    : ((envValue && envValue.trim())
      ? envValue.split(',').map((s) => s.trim()).filter(Boolean)
      : [
        path.join(os.homedir(), 'Downloads'),
        path.join(os.homedir(), 'Desktop'),
        '/tmp',
        '/private/tmp',
      ]);
  const rawList = [...sessionList, ...baseList];
  const resolved = [];
  const seen = new Set();
  for (const item of rawList) {
    const abs = path.resolve(expandHome(item));
    let canonical = abs;
    try {
      canonical = fs.realpathSync(abs);
    } catch {
      // Keep normalized path even if e.g. ~/Desktop does not exist yet
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      resolved.push(canonical);
    }
  }
  return resolved;
}

function isInsideDir(candidatePath, allowedDir) {
  const rel = path.relative(allowedDir, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Strictly validate local files for chrome_upload_files:
 * - Rejects relative paths, empty arrays, >20 files, NUL bytes
 * - Rejects symbolic links (lstat) and non-regular files (directories, FIFOs, sockets, devices)
 * - Resolves parent directory via realpathSync to prevent ../ and parent-symlink directory escapes
 * - Enforces AGY_UPLOAD_ALLOWED_DIRS allowlist (defaults: ~/Downloads, ~/Desktop, /tmp)
 * - Returns both realPaths (for internal CDP DOM.setFileInputFiles) and redacted summaries (basename + size only)
 */
export function validateUploadFiles(files, { allowedDirs } = {}) {
  if (!Array.isArray(files) || files.length === 0 || files.length > 20) {
    throw new Error('INVALID_PARAMS: files must be a non-empty array of 1..20 absolute local file paths.');
  }
  const dirs = allowedDirs || resolveAllowedUploadDirs();
  if (dirs.length === 0) {
    throw new Error('UPLOAD_BLOCKED: no allowed upload directories configured (NULLG_UPLOAD_ALLOWED_DIRS / AGY_UPLOAD_ALLOWED_DIRS).');
  }
  const realPaths = [];
  const identities = [];
  const summaries = [];
  for (let i = 0; i < files.length; i++) {
    const raw = files[i];
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
      throw new Error(`INVALID_PARAMS: files[${i}] must be a non-empty file path string without NUL bytes.`);
    }
    const expanded = expandHome(raw);
    if (!path.isAbsolute(expanded)) {
      throw new Error(`INVALID_PARAMS: files[${i}] must be an absolute path.`);
    }
    const normalized = path.normalize(expanded);
    const baseName = path.basename(normalized);
    // Check directory allowlist BEFORE probing leaf file metadata to avoid existence/type oracles outside allowed dirs.
    let parentReal;
    try {
      parentReal = fs.realpathSync(path.dirname(normalized));
    } catch {
      const lexicalPermitted = dirs.some((dir) => isInsideDir(path.resolve(normalized), dir));
      if (!lexicalPermitted) {
        throw new Error(
          `UPLOAD_DIR_DENIED: files[${i}] (${baseName}) is outside allowed upload directories. Configure NULLG_UPLOAD_ALLOWED_DIRS (or AGY_UPLOAD_ALLOWED_DIRS) to permit additional directories.`
        );
      }
      throw new Error(`FILE_NOT_FOUND: parent directory for files[${i}] is inaccessible.`);
    }
    const canonicalFile = path.join(parentReal, baseName);
    if (dirs.includes(canonicalFile)) {
      throw new Error(`INVALID_FILE: files[${i}] (${baseName}) must be a regular file.`);
    }
    const permitted = dirs.some((dir) => isInsideDir(canonicalFile, dir));
    if (!permitted) {
      throw new Error(
        `UPLOAD_DIR_DENIED: files[${i}] (${baseName}) is outside allowed upload directories. Configure NULLG_UPLOAD_ALLOWED_DIRS (or AGY_UPLOAD_ALLOWED_DIRS) to permit additional directories.`
      );
    }
    let lst;
    try {
      lst = fs.lstatSync(canonicalFile);
    } catch {
      throw new Error(`FILE_NOT_FOUND: files[${i}] (${baseName}) does not exist.`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`SYMLINK_REJECTED: files[${i}] (${baseName}) must not be a symbolic link.`);
    }
    if (!lst.isFile()) {
      throw new Error(`INVALID_FILE: files[${i}] (${baseName}) must be a regular file.`);
    }
    realPaths.push(canonicalFile);
    identities.push({ dev: lst.dev, ino: lst.ino, size: lst.size });
    summaries.push({
      name: path.basename(canonicalFile),
      sizeBytes: lst.size,
    });
  }
  return { realPaths, identities, summaries };
}

/**
 * Mitigate check-to-use (TOCTOU) symlink/file swap in strict session mode by opening each validated
 * file with O_NOFOLLOW, verifying fstat().isFile() + (dev, ino) identity match, enforcing cumulative
 * byte cap + exact size stability + complete write loop, into a 0700 per-call staging dir.
 */
export function stageStrictUploadFiles(realPaths, { stageBaseDir, expectedIdentities = null } = {}) {
  const base = stageBaseDir || path.join(getConfigDir(), 'upload-stage');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const callDir = path.join(base, `u-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(callDir, { recursive: true, mode: 0o700 });
  const stagedPaths = [];
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  try {
    for (let i = 0; i < realPaths.length; i += 1) {
      const srcPath = realPaths[i];
      const baseName = path.basename(srcPath).replace(/[^A-Za-z0-9._-]/g, '_') || `file-${i}`;
      const dstPath = path.join(callDir, `${i}-${baseName}`);
      const fd = fs.openSync(srcPath, fs.constants.O_RDONLY | noFollowFlag);
      try {
        const fst = fs.fstatSync(fd);
        if (!fst.isFile()) {
          throw new Error(`INVALID_FILE: files[${i}] (${baseName}) changed to non-regular file before staging.`);
        }
        const exp = Array.isArray(expectedIdentities) ? expectedIdentities[i] : null;
        if (exp && (fst.dev !== exp.dev || fst.ino !== exp.ino || fst.size !== exp.size)) {
          throw new Error(`UPLOAD_IDENTITY_CHANGED: files[${i}] (${baseName}) changed identity or size between validation and open.`);
        }
        if (fst.size > MAX_STRICT_STAGE_FILE_BYTES) {
          throw new Error(`UPLOAD_TOO_LARGE: files[${i}] (${baseName}) exceeds ${MAX_STRICT_STAGE_FILE_BYTES} bytes strict staging cap.`);
        }
        const outFd = fs.openSync(dstPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
          const chunk = Buffer.allocUnsafe(Math.min(Math.max(fst.size, 1), 1024 * 1024));
          let totalRead = 0;
          while (true) {
            const n = fs.readSync(fd, chunk, 0, chunk.length, totalRead);
            if (n <= 0) break;
            totalRead += n;
            if (totalRead > MAX_STRICT_STAGE_FILE_BYTES) {
              throw new Error(`UPLOAD_TOO_LARGE: files[${i}] (${baseName}) grew past ${MAX_STRICT_STAGE_FILE_BYTES} bytes during staging.`);
            }
            let written = 0;
            while (written < n) {
              const w = fs.writeSync(outFd, chunk, written, n - written);
              if (w <= 0) throw new Error(`UPLOAD_STAGE_WRITE_FAILED: short write on files[${i}] (${baseName}).`);
              written += w;
            }
          }
          const postFst = fs.fstatSync(fd);
          if (totalRead !== fst.size || postFst.size !== fst.size || postFst.mtimeMs !== fst.mtimeMs) {
            throw new Error(`UPLOAD_CONCURRENT_MODIFICATION: files[${i}] (${baseName}) changed during staging (${fst.size} -> ${totalRead}/${postFst.size}).`);
          }
        } finally {
          fs.closeSync(outFd);
        }
      } finally {
        fs.closeSync(fd);
      }
      stagedPaths.push(dstPath);
    }
    return {
      stagedPaths,
      cleanup() {
        try { fs.rmSync(callDir, { recursive: true, force: true }); } catch { /* ignore */ }
      },
    };
  } catch (err) {
    try { fs.rmSync(callDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

const SENSITIVE_KV_RE = /((?:^|[?&#])(?:token|access_token|refresh_token|id_token|api_key|apikey|key|secret|client_secret|password|passwd|pwd|auth|session|session_id|sid|sig|signature|jwt|code|x-amz-security-token|x-amz-signature|x-amz-credential)=)[^&#]*/gi;
const SENSITIVE_JSON_KEY_RE = /^(?:token|auth|jwt|key|apikey|api_?key|sig|signature|password|passwd|pwd|secret|client_?secret|access_?token|refresh_?token|id_?token|authorization|cookie|set-cookie|session_?id|private_?key|x-amz-security-token|x-amz-signature|x-amz-credential)$/i;
const SENSITIVE_JSON_KV_RE = /(["']?(?:token|auth|jwt|key|apikey|api_?key|sig|signature|password|passwd|pwd|secret|client_secret|access_?token|refresh_?token|id_?token|authorization|cookie|session_?id|private_?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"',\s}]+)/gi;

function redactPlainTextSensitive(rawText) {
  let out = rawText;
  for (const [re, rep] of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(re, rep);
  }
  out = out.replace(SENSITIVE_KV_RE, '$1[REDACTED]');
  out = out.replace(SENSITIVE_JSON_KV_RE, '$1"[REDACTED]"');
  return out;
}

function redactParsedJsonRecursive(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactPlainTextSensitive(val);
  if (typeof val !== 'object') return val;
  if (depth >= 8) return '[REDACTED_DEPTH_LIMIT]';
  if (Array.isArray(val)) return val.map((item) => redactParsedJsonRecursive(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (SENSITIVE_JSON_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactParsedJsonRecursive(v, depth + 1);
    }
  }
  return out;
}

export function sanitizeUrl(rawUrl, maxLen = 512) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  let out = rawUrl;
  try {
    const u = new URL(rawUrl);
    let changed = false;
    if (u.username || u.password) {
      u.username = u.username ? 'REDACTED' : '';
      u.password = u.password ? 'REDACTED' : '';
      changed = true;
    }
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        u.searchParams.set(key, '[REDACTED]');
        changed = true;
      }
    }
    // Strip URL fragment completely to prevent OAuth/SPA secret leaks
    if (u.hash) {
      u.hash = '';
      changed = true;
    }
    out = changed || rawUrl.includes('@') ? u.toString() : rawUrl;
  } catch {
    // Fallback regex redaction for malformed/relative URLs (userinfo + query + fragment)
    out = rawUrl
      .replace(/#.*$/, '')
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1REDACTED@')
      .replace(SENSITIVE_KV_RE, '$1[REDACTED]');
  }
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

export function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  const clean = {};
  let count = 0;
  for (const [k, v] of Object.entries(headers)) {
    if (count >= 40) break;
    const keyLower = String(k).toLowerCase();
    if (SENSITIVE_HEADER_KEYS.has(keyLower) || keyLower.includes('secret') || keyLower.includes('token') || keyLower.includes('cookie') || keyLower.includes('auth')) {
      clean[k] = '[REDACTED]';
    } else if (keyLower === 'referer' || keyLower === 'referrer' || keyLower === 'location') {
      clean[k] = sanitizeUrl(String(v ?? ''), 256);
    } else if (SAFE_DIAG_HEADERS.has(keyLower)) {
      clean[k] = sanitizeSensitiveText(String(v ?? ''), 256);
    } else {
      clean[k] = '[REDACTED]';
    }
    count += 1;
  }
  return clean;
}

const SENSITIVE_TEXT_PATTERNS = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]'],
  [/\b(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]'],
];

export function sanitizeSensitiveText(rawText, maxLen = 1024) {
  if (typeof rawText !== 'string' || !rawText) return '';
  const trimmed = rawText.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const sanitizedJson = JSON.stringify(redactParsedJsonRecursive(JSON.parse(trimmed)));
      return sanitizedJson.length > maxLen ? `${sanitizedJson.slice(0, maxLen)}…` : sanitizedJson;
    } catch {
      // Fall through to plain-text redaction
    }
  }
  const out = redactPlainTextSensitive(rawText);
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

export function sanitizeDiagnosticsPayload(payload, { includeHeaders = true } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const out = { ...payload };
  if (Array.isArray(out.console)) {
    out.console = out.console.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const e = { ...entry };
      if (typeof e.text === 'string') {
        e.text = sanitizeSensitiveText(e.text, 1024);
      }
      if (typeof e.url === 'string') {
        e.url = sanitizeUrl(e.url);
      }
      return e;
    });
  }
  if (Array.isArray(out.network)) {
    out.network = out.network.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const e = { ...entry };
      if (typeof e.url === 'string') e.url = sanitizeUrl(e.url);
      if (includeHeaders) {
        if (e.requestHeaders) e.requestHeaders = sanitizeHeaders(e.requestHeaders);
        if (e.responseHeaders) e.responseHeaders = sanitizeHeaders(e.responseHeaders);
      } else {
        delete e.requestHeaders;
        delete e.responseHeaders;
      }
      return e;
    });
  }
  return out;
}

const MAX_CLIPBOARD_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CLIPBOARD_TEXT_BYTES = 512 * 1024;
const EXT_TO_IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

/**
 * Read local system clipboard (image or UTF-8 text) strictly in the background without stealing OS focus.
 * Any file:// URL on the pasteboard is validated through validateUploadFiles (allowlist + symlink + regular file).
 */
export function readLocalClipboardForPaste({
  prefer = 'auto',
  maxImageBytes = MAX_CLIPBOARD_IMAGE_BYTES,
  maxTextBytes = MAX_CLIPBOARD_TEXT_BYTES,
  allowedDirs,
} = {}) {
  const mode = String(prefer || 'auto').trim().toLowerCase();
  if (!['auto', 'image', 'text'].includes(mode)) {
    throw new Error(`INVALID_PARAMS: paste_clipboard prefer must be 'auto', 'image', or 'text' (got '${prefer}').`);
  }

  if (process.platform === 'darwin') {
    const jxa = `
      ObjC.import('AppKit');
      const pb = $.NSPasteboard.generalPasteboard;
      const prefer = ${JSON.stringify(mode)};
      const maxImg = ${Math.floor(maxImageBytes)};
      function out(o) { return JSON.stringify(o); }
      function tryImage() {
        const pngData = pb.dataForType($('public.png'));
        if (pngData && !pngData.isNil() && pngData.length > 0) {
          if (pngData.length > maxImg) return out({ error: 'CLIPBOARD_TOO_LARGE', byteLength: Number(pngData.length) });
          return out({ kind: 'image', mimeType: 'image/png', fileName: 'clipboard.png', base64: ObjC.unwrap(pngData.base64EncodedStringWithOptions(0)), byteLength: Number(pngData.length) });
        }
        const jpgData = pb.dataForType($('public.jpeg'));
        if (jpgData && !jpgData.isNil() && jpgData.length > 0) {
          if (jpgData.length > maxImg) return out({ error: 'CLIPBOARD_TOO_LARGE', byteLength: Number(jpgData.length) });
          return out({ kind: 'image', mimeType: 'image/jpeg', fileName: 'clipboard.jpg', base64: ObjC.unwrap(jpgData.base64EncodedStringWithOptions(0)), byteLength: Number(jpgData.length) });
        }
        const tiffData = pb.dataForType($('public.tiff'));
        if (tiffData && !tiffData.isNil() && tiffData.length > 0) {
          const rep = $.NSBitmapImageRep.imageRepWithData(tiffData);
          if (rep && !rep.isNil()) {
            const conv = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
            if (conv && !conv.isNil() && conv.length > 0) {
              if (conv.length > maxImg) return out({ error: 'CLIPBOARD_TOO_LARGE', byteLength: Number(conv.length) });
              return out({ kind: 'image', mimeType: 'image/png', fileName: 'clipboard.png', base64: ObjC.unwrap(conv.base64EncodedStringWithOptions(0)), byteLength: Number(conv.length) });
            }
          }
        }
        const fileUrlStr = pb.stringForType($('public.file-url'));
        if (fileUrlStr && !fileUrlStr.isNil()) {
          const rawUrl = ObjC.unwrap(fileUrlStr);
          const nsUrl = $.NSURL.URLWithString($(rawUrl));
          if (nsUrl && !nsUrl.isNil() && nsUrl.isFileURL) {
            const fpUrl = nsUrl.filePathURL;
            const resolvedUrl = (fpUrl && !fpUrl.isNil()) ? fpUrl : nsUrl;
            const p = ObjC.unwrap(resolvedUrl.path);
            if (p) return out({ kind: 'file_url', filePath: p });
          }
        }
        return null;
      }
      function tryText() {
        const s = pb.stringForType($('public.utf8-plain-text'));
        if (s && !s.isNil()) {
          const str = ObjC.unwrap(s);
          if (str && str.length > 0) return out({ kind: 'text', text: str });
        }
        return null;
      }
      let res = null;
      if (prefer === 'image') {
        res = tryImage();
      } else if (prefer === 'text') {
        res = tryText();
      } else {
        res = tryImage() || tryText();
      }
      res || out({ error: 'CLIPBOARD_EMPTY' });
    `;
    let stdout;
    try {
      stdout = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch (err) {
      throw new Error(`CLIPBOARD_READ_FAILED: failed to read macOS pasteboard (${err?.message || err}).`);
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error('CLIPBOARD_READ_FAILED: malformed response from macOS pasteboard helper.');
    }
    if (parsed.error === 'CLIPBOARD_TOO_LARGE') {
      throw new Error(`CLIPBOARD_TOO_LARGE: clipboard image (${parsed.byteLength} bytes) exceeds ${maxImageBytes}-byte limit.`);
    }
    if (parsed.error === 'CLIPBOARD_EMPTY' || !parsed.kind) {
      throw new Error(`CLIPBOARD_EMPTY: system clipboard does not contain ${mode === 'auto' ? 'an image or text' : mode}.`);
    }
    if (parsed.kind === 'file_url') {
      const validated = validateUploadFiles([parsed.filePath], { allowedDirs });
      const realPath = validated.realPaths[0];
      const ext = path.extname(realPath).toLowerCase();
      const mimeType = EXT_TO_IMAGE_MIME[ext];
      if (!mimeType) {
        throw new Error(`CLIPBOARD_UNSUPPORTED_FILE: clipboard file "${path.basename(realPath)}" is not a supported image (use chrome_upload_files for arbitrary files).`);
      }
      const stat = fs.statSync(realPath);
      if (stat.size > maxImageBytes) {
        throw new Error(`CLIPBOARD_TOO_LARGE: clipboard file "${path.basename(realPath)}" (${stat.size} bytes) exceeds ${maxImageBytes}-byte limit.`);
      }
      const buf = fs.readFileSync(realPath);
      return {
        kind: 'image',
        mimeType,
        fileName: path.basename(realPath),
        base64: buf.toString('base64'),
        byteLength: buf.length,
      };
    }
    if (parsed.kind === 'text') {
      const byteLength = Buffer.byteLength(parsed.text, 'utf8');
      if (byteLength > maxTextBytes) {
        throw new Error(`CLIPBOARD_TOO_LARGE: clipboard text (${byteLength} bytes) exceeds ${maxTextBytes}-byte limit.`);
      }
      return { kind: 'text', text: parsed.text, byteLength };
    }
    return parsed;
  }

  if (mode === 'image') {
    throw new Error('CLIPBOARD_IMAGE_UNSUPPORTED: background image paste from clipboard is currently supported on macOS; use chrome_upload_files on Linux/Windows.');
  }
  const cmds = process.platform === 'win32'
    ? [['powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']]]
    : [['wl-paste', ['--no-newline']], ['xclip', ['-o', '-selection', 'clipboard']]];
  for (const [bin, args] of cmds) {
    try {
      const text = execFileSync(bin, args, { encoding: 'utf8', timeout: 2000, maxBuffer: maxTextBytes * 2, stdio: ['ignore', 'pipe', 'ignore'] });
      if (text && text.length > 0) {
        const byteLength = Buffer.byteLength(text, 'utf8');
        if (byteLength > maxTextBytes) {
          throw new Error(`CLIPBOARD_TOO_LARGE: clipboard text (${byteLength} bytes) exceeds ${maxTextBytes}-byte limit.`);
        }
        return { kind: 'text', text, byteLength };
      }
    } catch (err) {
      if (String(err?.message || '').startsWith('CLIPBOARD_TOO_LARGE')) throw err;
    }
  }
  throw new Error('CLIPBOARD_EMPTY: unable to read non-empty text from local clipboard.');
}
