// Chạy thử ở máy, giống trên Vercel: public/ là trang tĩnh, /api/* → api/app.js (hàm Web Request/Response).
// npm run dev  →  http://localhost:3100
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as app from './api/app.js';

const PORT = Number(process.env.PORT || 3100);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) {
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const request = new Request(url, { method: req.method, headers: req.headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: 'half', signal: ac.signal });
    const handler = app[req.method];
    const r = handler ? await handler(request) : new Response('Method not allowed', { status: 405 });
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => k !== 'set-cookie').concat(r.headers.getSetCookie().length ? [['set-cookie', r.headers.getSetCookie()]] : [])));
    if (r.body) Readable.fromWeb(r.body).on('error', () => res.end()).pipe(res); else res.end();
    return;
  }
  const file = path.join('public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith('public') || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Không có'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`Chạy thử: http://localhost:${PORT}`));
