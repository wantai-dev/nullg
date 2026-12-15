import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_TARGETS = Object.freeze(['antigravity', 'codex', 'claude']);

export function parseInstallTargets(argv = process.argv.slice(2)) {
  const collected = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('INVALID_TARGET: --target requires a value (antigravity, codex, claude, or all).');
      }
      collected.push(...next.split(','));
      i += 1;
    } else if (arg.startsWith('--target=')) {
      collected.push(...arg.slice('--target='.length).split(','));
    }
  }
  if (collected.length === 0) {
    return ['antigravity'];
  }
  const out = [];
  const seen = new Set();
  for (const raw of collected) {
    const t = String(raw || '').trim().toLowerCase();
    if (!t) continue;
    if (t === 'all') {
      for (const v of VALID_TARGETS) {
        if (!seen.has(v)) {
          seen.add(v);
          out.push(v);
        }
      }
      continue;
    }
    if (!VALID_TARGETS.includes(t)) {
      throw new Error(`INVALID_TARGET: unsupported target "${t}". Allowed: antigravity, codex, claude, all.`);
    }
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  if (out.length === 0) {
    throw new Error('INVALID_TARGET: --target did not contain any valid target names.');
  }
  return out;
}

function tomlEscapeString(val) {
  return JSON.stringify(String(val));
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlEscapeString(key);
}

function parseTomlTableHeader(line) {
  let i = 0;
  const n = line.length;
  while (i < n && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i >= n || line[i] !== '[') return null;
  const isArray = line[i + 1] === '[';
  i += isArray ? 2 : 1;
  const segments = [];
  while (true) {
    while (i < n && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i >= n) return null;
    if (line[i] === '"') {
      i += 1;
      let val = '';
      let closed = false;
      while (i < n) {
        const ch = line[i];
        if (ch === '\\') {
          if (i + 1 >= n) return null;
          val += line[i + 1];
          i += 2;
        } else if (ch === '"') {
          closed = true;
          i += 1;
          break;
        } else {
          val += ch;
          i += 1;
        }
      }
      if (!closed) return null;
      segments.push(val);
    } else if (line[i] === '\'') {
      i += 1;
      const end = line.indexOf('\'', i);
      if (end < 0) return null;
      segments.push(line.slice(i, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < n && /[A-Za-z0-9_-]/.test(line[i])) i += 1;
      if (i === start) return null;
      segments.push(line.slice(start, i));
    }
    while (i < n && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i < n && line[i] === '.') {
      i += 1;
      continue;
    }
    if (isArray) {
      if (line[i] !== ']' || line[i + 1] !== ']') return null;
      i += 2;
    } else {
      if (line[i] !== ']') return null;
      i += 1;
    }
    break;
  }
  while (i < n && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i < n && line[i] !== '#') return null;
  return segments.length > 0 ? { isArray, segments } : null;
}

function advanceTomlLexState(line, state) {
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (state.multilineDelim) {
      const d = state.multilineDelim;
      if (d === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(d, i)) {
        state.multilineDelim = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith('"""', i)) {
      state.multilineDelim = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith('\'\'\'', i)) {
      state.multilineDelim = '\'\'\'';
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (line[i] === '\\') {
          i += 2;
        } else if (line[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === '\'') {
      const end = line.indexOf('\'', i + 1);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '[') {
      state.bracketDepth += 1;
    } else if (ch === ']' && state.bracketDepth > 0) {
      state.bracketDepth -= 1;
    }
    i += 1;
  }
}

/**
 * Idempotently upsert [mcp_servers.<serverName>] (and optional .env table) inside a Codex CLI config.toml
 * without disturbing unrelated sections (including [[array_of_tables]], quoted keys with ']', or multiline values).
 */
export function upsertCodexMcpToml(existingToml, { serverName = 'agy_cu', command, args = [], env = {} }) {
  if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
    throw new Error(`INVALID_SERVER_NAME: "${serverName}" must match [A-Za-z0-9_-]+.`);
  }
  const src = String(existingToml || '');
  const lines = src ? src.split(/\r?\n/) : [];

  const kept = [];
  let skipping = false;
  const lexState = { multilineDelim: null, bracketDepth: 0 };
  for (const line of lines) {
    if (lexState.multilineDelim === null && lexState.bracketDepth === 0) {
      const hdr = parseTomlTableHeader(line);
      if (hdr) {
        const isTargetSection = hdr.segments.length >= 2
          && hdr.segments[0] === 'mcp_servers'
          && hdr.segments[1] === serverName;
        if (isTargetSection) {
          skipping = true;
          continue;
        }
        if (skipping) {
          skipping = false;
        }
        kept.push(line);
        continue;
      }
    }
    advanceTomlLexState(line, lexState);
    if (!skipping) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') {
    kept.pop();
  }

  const block = [
    `[mcp_servers.${serverName}]`,
    `command = ${tomlEscapeString(command)}`,
    `args = [${args.map(tomlEscapeString).join(', ')}]`,
  ];
  const envEntries = Object.entries(env || {}).filter(([, v]) => typeof v === 'string');
  if (envEntries.length > 0) {
    block.push('');
    block.push(`[mcp_servers.${serverName}.env]`);
    for (const [k, v] of envEntries.sort(([a], [b]) => a.localeCompare(b))) {
      block.push(`${formatTomlKey(k)} = ${tomlEscapeString(v)}`);
    }
  }

  const prefix = kept.length > 0 ? `${kept.join('\n')}\n\n` : '';
  return `${prefix}${block.join('\n')}\n`;
}

/**
 * Idempotently upsert mcpServers[serverName] inside Claude Code ~/.claude.json without modifying other keys.
 */
export function upsertClaudeMcpJson(existingObj, { serverName = 'agy_cu', command, args = [], env = {} }) {
  if (typeof serverName !== 'string' || !/^[A-Za-z0-9_-]+$/.test(serverName)
      || serverName === '__proto__' || serverName === 'constructor' || serverName === 'prototype') {
    throw new Error(`INVALID_SERVER_NAME: "${serverName}" is not a valid server key.`);
  }
  if (!existingObj || typeof existingObj !== 'object' || Array.isArray(existingObj)) {
    throw new Error('INVALID_CLAUDE_CONFIG: expected a top-level JSON object.');
  }
  const next = { ...existingObj };
  const prevServers = (next.mcpServers && typeof next.mcpServers === 'object' && !Array.isArray(next.mcpServers))
    ? { ...next.mcpServers }
    : {};
  const cleanEnv = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v === 'string' && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
      cleanEnv[k] = v;
    }
  }
  prevServers[serverName] = {
    type: 'stdio',
    command: String(command),
    args: args.map(String),
    ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
  };
  next.mcpServers = prevServers;
  return next;
}

function assertNotSymlinkPath(filePath) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`SYMLINK_REJECTED: refusing to read or overwrite symlinked config ${filePath}.`);
  }
  return lst;
}

function writeAtomicPrivate(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, content, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
}

export function backupFilePrivate(filePath, stamp) {
  const lst = assertNotSymlinkPath(filePath);
  if (!lst) return null;
  const tag = stamp || `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const backupPath = `${filePath}.bak-agy-${tag}`;
  const raw = fs.readFileSync(filePath);
  // Create backup atomically with mode 0600 (no world-readable window even if source was 0644).
  fs.writeFileSync(backupPath, raw, { flag: 'wx', mode: 0o600 });
  fs.chmodSync(backupPath, 0o600);
  return backupPath;
}

export function applyExternalClientTargets({
  targets,
  nodeBin,
  proxyScript,
  env = {},
  serverName = 'agy_cu',
  codexConfigPath = path.join(os.homedir(), '.codex', 'config.toml'),
  claudeConfigPath = path.join(os.homedir(), '.claude.json'),
  dryRun = false,
}) {
  const results = [];
  for (const target of targets) {
    if (target === 'codex') {
      const lst = assertNotSymlinkPath(codexConfigPath);
      const existing = lst ? fs.readFileSync(codexConfigPath, 'utf8') : '';
      const updated = upsertCodexMcpToml(existing, {
        serverName,
        command: nodeBin,
        args: [proxyScript],
        env,
      });
      let backupPath = null;
      if (!dryRun) {
        backupPath = backupFilePrivate(codexConfigPath);
        writeAtomicPrivate(codexConfigPath, updated);
      }
      results.push({ target: 'codex', configPath: codexConfigPath, backupPath, serverName, written: !dryRun });
    } else if (target === 'claude') {
      const lst = assertNotSymlinkPath(claudeConfigPath);
      let existingObj = {};
      if (lst) {
        existingObj = JSON.parse(fs.readFileSync(claudeConfigPath, 'utf8'));
      }
      const updatedObj = upsertClaudeMcpJson(existingObj, {
        serverName,
        command: nodeBin,
        args: [proxyScript],
        env,
      });
      let backupPath = null;
      if (!dryRun) {
        backupPath = backupFilePrivate(claudeConfigPath);
        writeAtomicPrivate(claudeConfigPath, `${JSON.stringify(updatedObj, null, 2)}\n`);
      }
      results.push({ target: 'claude', configPath: claudeConfigPath, backupPath, serverName, written: !dryRun });
    }
  }
  return results;
}
