// 🔥 Giữ chuỗi TikTok — bản chạy trên VPS: web + API + lịch giữ chuỗi trong 1 tiến trình Node chạy liên tục.
// (Trên Vercel thì api/app.js + api/schedule.js chạy dưới dạng function; file này không dùng ở đó.)
//   node --env-file=.env server.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as app from './api/app.js';
import { runSchedule } from './api/schedule.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const hasBody = !['GET', 'HEAD'].includes(req.method);
      const request = new Request(url, { method: req.method, headers: req.headers, body: hasBody ? Readable.toWeb(req) : undefined, duplex: 'half', signal: ac.signal });
      const handler = app[req.method];
      const r = handler ? await handler(request) : new Response('Method not allowed', { status: 405 });
      const headers = Object.fromEntries([...r.headers].filter(([k]) => k !== 'set-cookie'));
      if (r.headers.getSetCookie().length) headers['set-cookie'] = r.headers.getSetCookie();
      res.writeHead(r.status, headers);
      if (r.body) Readable.fromWeb(r.body).on('error', () => res.end()).pipe(res); else res.end();
      return;
    }
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(PUBLIC, rel);
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Không có'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end('Lỗi máy chủ');
  }
});
server.listen(PORT, HOST, () => console.log(`Giữ chuỗi TikTok chạy ở http://${HOST}:${PORT}`));

// Lịch giữ chuỗi: chạy mỗi phút (không chạy chồng lượt) → gửi đúng giờ người dùng đặt
let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    const r = await runSchedule(Number(process.env.SCHEDULE_BUDGET_MS || 10 * 60_000));
    if (r.users || r.touched) console.log(new Date().toISOString(), 'lịch:', JSON.stringify(r));
  } catch (e) {
    console.error('lịch:', e.message);
  } finally {
    busy = false;
  }
}, 60_000);

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); setTimeout(() => process.exit(0), 3000).unref(); });
