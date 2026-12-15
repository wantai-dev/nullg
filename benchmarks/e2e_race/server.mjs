#!/usr/bin/env node
/**
 * Local loopback fixture server for the 6-task privacy-safe E2E race protocol
 * (T3 multi-profile tab, T4 cross-origin iframe, T5 15 MB upload, T6 no-AX Canvas CJK buttons,
 * plus bonus /t7-diagnostics for console/network redaction & JS prompt dialog checks).
 *
 * Binds strictly to 127.0.0.1 on ephemeral (or configured) ports. Zero external traffic.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function startRaceServers({ mainPort = 0, iframePort = 0 } = {}) {
  const iframeServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/t4-iframe') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>T4 Cross-Origin Child Frame</title></head>
<body style="font-family:system-ui;padding:12px;background:#f4f6fb">
  <h3>Cross-Origin Order Form</h3>
  <form id="f">
    <label>Name <input id="name" name="name" placeholder="Full Name" /></label><br/><br/>
    <label>Email <input id="email" name="email" placeholder="name@example.com" /></label><br/><br/>
    <label>Note <input id="note" name="note" placeholder="Order note" /></label><br/><br/>
    <button id="submit" type="submit">Submit Order</button>
  </form>
  <pre id="result" style="margin-top:10px;color:#0a6"></pre>
  <script>
    document.getElementById('f').addEventListener('submit', (e) => {
      e.preventDefault();
      const data = {
        name: document.getElementById('name').value,
        email: document.getElementById('email').value,
        note: document.getElementById('note').value,
      };
      document.getElementById('result').textContent = 'SUBMITTED:' + JSON.stringify(data);
      window.parent?.postMessage({ kind: 't4_submitted', data }, '*');
    });
  </script>
</body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => iframeServer.listen(iframePort, '127.0.0.1', resolve));
  const actualIframePort = iframeServer.address().port;

  let lastUploadBytes = 0;
  let lastUploadSha256 = '';

  const mainServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>AGY E2E Race Fixtures</title></head>
<body style="font-family:system-ui;padding:24px">
  <h1>AGY 6-Task Privacy-Safe E2E Race</h1>
  <ul>
    <li><a href="/t3-profile?label=alpha">T3: Multi-profile target tab (alpha)</a></li>
    <li><a href="/t4-host">T4: Cross-origin iframe form</a></li>
    <li><a href="/t5-upload">T5: 15 MB local file silent upload</a></li>
    <li><a href="/t6-canvas">T6: No-AX pure Canvas Chinese buttons</a></li>
    <li><a href="/t7-diagnostics">T7 (Bonus): Console / Network error & JS dialog</a></li>
  </ul>
</body></html>`);
      return;
    }
    if (url.pathname === '/t3-profile') {
      const label = escHtml(url.searchParams.get('label') || 'default');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>RACE-PROFILE-${label}</title></head>
<body style="font-family:system-ui;padding:24px"><h1 id="badge">Profile Marker: ${label}</h1></body></html>`);
      return;
    }
    if (url.pathname === '/t4-host') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>T4 Cross-Origin Host</title></head>
<body style="font-family:system-ui;padding:20px">
  <h2>T4 Host Page</h2>
  <iframe id="child" src="http://127.0.0.1:${actualIframePort}/t4-iframe" width="460" height="280" style="border:2px solid #335"></iframe>
  <pre id="host-status">WAITING</pre>
  <script>
    window.addEventListener('message', (ev) => {
      if (ev.data?.kind === 't4_submitted') {
        document.getElementById('host-status').textContent = 'HOST_ACK:' + JSON.stringify(ev.data.data);
      }
    });
  </script>
</body></html>`);
      return;
    }
    if (url.pathname === '/t5-upload' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>T5 15MB Upload</title></head>
<body style="font-family:system-ui;padding:24px">
  <h2>T5 15 MB Silent Upload</h2>
  <input id="file-input" type="file" />
  <button id="send-btn" type="button">Upload Now</button>
  <pre id="upload-status">IDLE</pre>
  <script>
    const inp = document.getElementById('file-input');
    const st = document.getElementById('upload-status');
    inp.addEventListener('change', () => {
      const f = inp.files?.[0];
      st.textContent = f ? ('SELECTED:' + f.name + ':' + f.size) : 'IDLE';
    });
    document.getElementById('send-btn').addEventListener('click', async () => {
      const f = inp.files?.[0];
      if (!f) { st.textContent = 'NO_FILE'; return; }
      const resp = await fetch('/api/upload', { method: 'POST', body: f });
      const json = await resp.json();
      st.textContent = 'UPLOADED:' + JSON.stringify(json);
    });
  </script>
</body></html>`);
      return;
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      const hash = crypto.createHash('sha256');
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        hash.update(chunk);
      });
      req.on('end', () => {
        lastUploadBytes = total;
        lastUploadSha256 = hash.digest('hex').slice(0, 16);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bytes: lastUploadBytes, sha256Prefix: lastUploadSha256, over10MB: total > 10 * 1024 * 1024 }));
      });
      return;
    }
    if (url.pathname === '/t6-canvas') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>T6 Canvas CJK Buttons</title></head>
<body style="font-family:system-ui;padding:24px">
  <h2>T6 No-AX Canvas Buttons</h2>
  <canvas id="c" width="600" height="180" style="border:1px solid #888;cursor:pointer"></canvas>
  <pre id="clicked">NONE</pre>
  <script>
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('2d');
    const btns = [
      { label: '取消操作', x: 30, y: 55, w: 150, h: 64, bg: '#555' },
      { label: '导出报表', x: 225, y: 55, w: 150, h: 64, bg: '#1d6ce0' },
      { label: '确认提交', x: 420, y: 55, w: 150, h: 64, bg: '#168a4d' },
    ];
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const b of btns) {
      ctx.fillStyle = b.bg;
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 24px -apple-system, PingFang SC, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2);
    }
    canvas.addEventListener('click', (ev) => {
      const r = canvas.getBoundingClientRect();
      const x = ev.clientX - r.left;
      const y = ev.clientY - r.top;
      const hit = btns.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
      document.getElementById('clicked').textContent = hit ? ('CLICKED:' + hit.label) : ('MISS:' + Math.round(x) + ',' + Math.round(y));
    });
  </script>
</body></html>`);
      return;
    }
    if (url.pathname === '/t7-diagnostics') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>T7 Diagnostics & Dialog</title></head>
<body style="font-family:system-ui;padding:24px">
  <button id="err-btn" onclick="console.error('RACE_ERR_MARKER'); fetch('/api/fail-500?token=secret123', { headers: { Authorization: 'Bearer topsecret' } });">Trigger Error</button>
  <button id="dlg-btn" onclick="document.getElementById('dlg-out').textContent = String(prompt('Enter code:', 'default'))">Open Prompt</button>
  <pre id="dlg-out">NONE</pre>
</body></html>`);
      return;
    }
    if (url.pathname === '/api/fail-500') {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=do-not-leak; HttpOnly' });
      res.end(JSON.stringify({ ok: false, error: 'intentional_race_500' }));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => mainServer.listen(mainPort, '127.0.0.1', resolve));
  const actualMainPort = mainServer.address().port;

  return {
    mainPort: actualMainPort,
    iframePort: actualIframePort,
    baseUrl: `http://127.0.0.1:${actualMainPort}`,
    getLastUpload: () => ({ bytes: lastUploadBytes, sha256Prefix: lastUploadSha256 }),
    close: async () => {
      mainServer.closeAllConnections?.();
      iframeServer.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => mainServer.close(r)),
        new Promise((r) => iframeServer.close(r)),
      ]);
    },
  };
}

export function ensure15MbFixture(filePath = path.join('/tmp', 'agy-race-15mb.bin')) {
  const targetBytes = 15 * 1024 * 1024;
  if (fs.existsSync(filePath) && fs.statSync(filePath).size === targetBytes) {
    return filePath;
  }
  const chunk = Buffer.alloc(1024 * 1024, 0x41);
  const fd = fs.openSync(filePath, 'w', 0o600);
  try {
    for (let i = 0; i < 15; i++) fs.writeSync(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  const srv = await startRaceServers({
    mainPort: Number(process.env.RACE_PORT || 18991),
    iframePort: Number(process.env.RACE_IFRAME_PORT || 18992),
  });
  const fixture = ensure15MbFixture();
  console.log(JSON.stringify({
    ok: true,
    baseUrl: srv.baseUrl,
    iframeOrigin: `http://127.0.0.1:${srv.iframePort}`,
    uploadFixture15MB: fixture,
    routes: ['/t3-profile?label=alpha', '/t4-host', '/t5-upload', '/t6-canvas', '/t7-diagnostics'],
  }, null, 2));
}
