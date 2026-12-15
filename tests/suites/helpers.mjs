import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function extractFunctionSource(fileSrc, fnName) {
  const m = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${fnName}\\s*\\(`).exec(fileSrc);
  if (!m) throw new Error(`Missing function ${fnName}`);
  let parenIdx = fileSrc.indexOf('(', m.index);
  let pd = 0;
  for (let i = parenIdx; i < fileSrc.length; i++) {
    if (fileSrc[i] === '(') pd += 1;
    else if (fileSrc[i] === ')' && --pd === 0) { parenIdx = i; break; }
  }
  const idx = fileSrc.indexOf('{', parenIdx);
  let d = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = idx; i < fileSrc.length; i++) {
    const ch = fileSrc[i];
    const next = fileSrc[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i += 1; }
      continue;
    }
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i += 1; continue; }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') d += 1;
    else if (ch === '}' && --d === 0) {
      return fileSrc.slice(m.index, i + 1).replace(/^export\s+/, '');
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

/**
 * Inline chrome-extension/background.js and its sibling ES modules into a single
 * classic script string for isolated vm.createContext execution in unit tests.
 */
export function inlineExtensionBackgroundSource(extDir = path.join(REPO_ROOT, 'chrome-extension')) {
  const bgSrc = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8');
  const inlined = bgSrc
    .replace(/^import\s+\{\s*BRIDGE_CONFIG\s*\}\s+from\s+['"]\.\/generated_config\.js['"];?\s*$/m, 'const BRIDGE_CONFIG = { port: 18923, token: "t" };')
    .replace(/^import\s+[\s\S]*?from\s+['"]\.\/([^'"]+\.js)['"];?\s*$/gm, (_full, relFile) => {
      const modSrc = fs.readFileSync(path.join(extDir, relFile), 'utf8');
      return modSrc.replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/gm, '');
    })
    .replace(/ensureOffscreenKeepalive\(\);\s*connectBridge\(\);\s*$/, '');
  return inlined;
}

/**
 * Minimal RFC 6455 masked client helper for testing server framing (including 64-bit & fragmented frames)
 */
export function connectMaskedWsClient({ port, pathName = '/extension', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const wsKey = crypto.randomBytes(16).toString('base64');
      const reqLines = [
        `GET ${pathName} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '\r\n',
      ];
      socket.write(reqLines.join('\r\n'));
    });

    let upgraded = false;
    let buf = Buffer.alloc(0);
    const messageListeners = [];
    const closeListeners = [];

    function maskFrame(opcode, payloadBuf, fin = true) {
      const mask = crypto.randomBytes(4);
      const len = payloadBuf.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[0] = (fin ? 0x80 : 0x00) | opcode;
        header[1] = 0x80 | len;
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = (fin ? 0x80 : 0x00) | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = (fin ? 0x80 : 0x00) | opcode;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) {
        masked[i] = payloadBuf[i] ^ mask[i & 3];
      }
      return Buffer.concat([header, mask, masked]);
    }

    function parseServerFrames() {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 0x1) {
          const str = payload.toString('utf8');
          for (const fn of messageListeners) fn(str);
        } else if (opcode === 0x8) {
          socket.end();
        } else if (opcode === 0x9) {
          socket.write(maskFrame(0xA, payload, true));
        }
      }
    }

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const headerStr = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        const statusLine = headerStr.split('\r\n')[0];
        if (!statusLine.includes('101')) {
          socket.destroy();
          reject(new Error(`Upgrade rejected: ${statusLine}`));
          return;
        }
        upgraded = true;
        resolve({
          sendJson(obj) {
            socket.write(maskFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), true));
          },
          sendFragmentedWithInterleavedPing(obj) {
            const raw = Buffer.from(JSON.stringify(obj), 'utf8');
            const mid = Math.floor(raw.length / 2);
            socket.write(maskFrame(0x1, raw.subarray(0, mid), false)); // first fragment FIN=0
            socket.write(maskFrame(0x9, Buffer.from('ping-mid'), true)); // interleaved control frame
            socket.write(maskFrame(0x0, raw.subarray(mid), true)); // final continuation FIN=1
          },
          onMessage(fn) {
            messageListeners.push(fn);
          },
          onClose(fn) {
            closeListeners.push(fn);
          },
          close() {
            socket.end();
          },
          reset() {
            socket.resetAndDestroy();
          },
        });
      }
      if (upgraded) {
        parseServerFrames();
      }
    });

    socket.on('close', () => {
      for (const fn of closeListeners) fn();
    });
    socket.on('error', (err) => {
      if (!upgraded) reject(err);
    });
  });
}

export function spawnMcpClient(command, args, env = {}) {
  const mergedEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(mergedEnv)) {
    if (v === undefined) delete mergedEnv[k];
  }
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: mergedEnv,
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;
  let closedIntentionally = false;

  child.on('exit', (code, signal) => {
    if (closedIntentionally) return;
    for (const [, p] of pending) {
      p.reject(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal})`));
    }
    pending.clear();
  });

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        resolve(msg.result);
      }
    }
  });

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request ${method} timed out`));
        }, 22000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    requestWithId(method, params = {}) {
      const id = nextId++;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP request ${method} timed out`));
        }, 22000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
      return { id, promise };
    },
    close() {
      closedIntentionally = true;
      child.stdin.end();
      child.kill('SIGTERM');
    },
  };
}
