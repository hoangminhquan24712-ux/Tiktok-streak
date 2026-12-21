// 🔥 Giữ chuỗi TikTok — toàn bộ API (1 Vercel Function, Node.js). vercel.json chuyển /api/* về đây.
// Mỗi việc cần TikTok (đăng nhập, tải bạn bè, gửi tin) chạy Chromium ngay trong function, tối đa 5 phút (gói Hobby).
import { q, one } from '../lib/db.js';
import { sha256, randomToken, encryptJson, decryptJson } from '../lib/crypto.js';
import { nowIn, prevDate, ymd, TZ } from '../lib/time.js';
import { waitUntil } from '@vercel/functions';
import { LoginFlow, parseCookies, loginWithCookies } from '../lib/tiktok.js';
import { addLog, lockUser, unlockUser, saveLogin, loadConversations, sendFor } from '../lib/store.js';

const SESSION_DAYS = 180;
// Thời gian tối đa cho 1 lượt đăng nhập / gửi tin. Vercel Hobby: < 300 giây. VPS: đặt LOGIN_BUDGET_MS lớn hơn.
const FN_BUDGET = Number(process.env.LOGIN_BUDGET_MS || 280_000);
// Lịch gửi có thể trễ bao nhiêu phút (Vercel Hobby: lịch 15 phút + lệch 15 phút ≈ 30; VPS chạy mỗi phút ≈ 1)
const SEND_WINDOW_MIN = Number(process.env.SEND_WINDOW_MIN || 30);

// ---------- Tiện ích HTTP ----------
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const bad = (error, status = 400) => json({ ok: false, error }, status);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const body = (req) => req.json().catch(() => ({}));

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function setCookie(req, name, value, maxAge) {
  const https = req.headers.get('x-forwarded-proto') === 'https' || new URL(req.url).protocol === 'https:';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${https ? '; Secure' : ''}`;
}

async function sessionUid(req) {
  const tok = cookies(req).gc_sid;
  if (!tok) return null;
  const s = await one(`update web_sessions set last_seen_at = case when last_seen_at < now() - interval '1 hour' then now() else last_seen_at end
    where token_hash = $1 and last_seen_at > now() - make_interval(days => $2) returning uid`, [sha256(tok), SESSION_DAYS]);
  return s ? s.uid : null;
}
// Đã đăng nhập web VÀ còn phiên TikTok
async function activeUid(req) {
  const uid = await sessionUid(req);
  if (!uid) return null;
  const u = await one('select (cookies_enc is not null) as ok from users where uid = $1', [uid]);
  return u && u.ok ? uid : null;
}

// ---------- Trạng thái ----------
async function state(req) {
  const base = { serverTime: Date.now(), serverTz: TZ, sendWindowMin: SEND_WINDOW_MIN, loginMinutes: Math.round((FN_BUDGET - 15_000) / 60_000) };
  const uid = await sessionUid(req);
  if (!uid) return json({ ...base, loggedIn: false });
  const u = await one(`select uid, unique_id, nickname, avatar, login_method, enabled, send_time, messages, conversations, conversations_at,
      cookies_saved_at, (cookies_enc is not null) as has_cookies, (busy_until > now()) as busy from users where uid = $1`, [uid]);
  if (!u) return json({ ...base, loggedIn: false });
  if (!u.has_cookies) return json({ ...base, loggedIn: false, expired: { uniqueId: u.unique_id, nickName: u.nickname } });
  const { date } = nowIn();
  const [friends, log] = await Promise.all([
    q('select * from friends where uid = $1 order by sort, created_at', [uid]),
    q('select at, type, text from user_log where uid = $1 order by at desc limit 100', [uid]),
  ]);
  return json({
    ...base, loggedIn: true,
    profile: { uid, uniqueId: u.unique_id, nickName: u.nickname, avatar: u.avatar },
    loginMethod: u.login_method, cookiesSavedAt: u.cookies_saved_at,
    enabled: u.enabled, time: u.send_time, messages: u.messages,
    conversations: u.conversations, conversationsAt: u.conversations_at,
    log, today: date, running: u.busy,
    friends: friends.map((f) => {
      const last = ymd(f.last_sent_on);
      return { id: f.conv_id, convId: f.conv_id, name: f.name, avatar: f.avatar, isGroup: f.is_group, enabled: f.enabled,
        lastSent: last, sentToday: last === date, streakDays: last === date || last === prevDate(date) ? f.streak_days : 0, lastError: f.last_error };
    }),
  });
}

// ---------- Đăng nhập: 1 function giữ trình duyệt ≤ 5 phút ----------
// Lượt đăng nhập chạy độc lập với kết nối của trình duyệt người dùng (waitUntil): trên điện thoại, khi chuyển sang
// app TikTok để quét QR, trình duyệt bị tạm dừng và ngắt kết nối — lượt đăng nhập vẫn chạy tiếp. Trạng thái được lưu
// vào bảng logins để trình duyệt hỏi lại (/api/login/status) khi quay về; luồng SSE chỉ để cập nhật nhanh khi đang mở.
async function loginStart(req) {
  const b = await body(req);
  const method = b.method === 'password' ? 'password' : 'qr';
  let creds = null;
  if (method === 'password') {
    const username = String(b.username || '').trim().replace(/^@/, '');
    const password = String(b.password || '');
    if (!username || !password) return bad('Nhập đủ tài khoản và mật khẩu');
    creds = { username, password }; // chỉ nằm trong bộ nhớ của lượt này, không lưu ở đâu
  }
  const token = randomToken();
  const lid = sha256(token);
  const deadline = Date.now() + FN_BUDGET - 15_000;
  await q(`insert into logins (id, method, phase, message, deadline) values ($1, $2, 'starting', 'Đang mở TikTok…', to_timestamp($3 / 1000.0))`,
    [lid, method, deadline]);

  const sinks = new Set();
  const emit = (o) => { for (const s of sinks) s(o); };
  let final = null;
  const flow = new LoginFlow();
  let last = '';

  const work = (async () => {
    try {
      const res = await flow.run({
        method, creds, deadline,
        onUpdate: async () => {
          const st = flow.status();
          const key = JSON.stringify([st.state, st.message, st.qr && st.qr.slice(-80), st.shot && st.shot.slice(-80), st.verify]);
          if (key === last) return;
          last = key;
          emit({ type: 'status', ...st, method, deadline });
          await q('update logins set phase = $2, message = $3, qr = $4, shot = $5, verify = $6, updated_at = now() where id = $1',
            [lid, st.state, st.message, st.qr, st.shot, st.verify ? JSON.stringify(st.verify) : null]).catch(() => {});
        },
        // chỉ huỷ khi người dùng bấm Huỷ — KHÔNG huỷ khi trình duyệt ngắt kết nối
        isCancelled: async () => Boolean((await one('select cancel from logins where id = $1', [lid]))?.cancel),
        nextActions: async () => (await q('select id, action from login_actions where login_id = $1 and done_at is null order by id', [lid]))
          .map((a) => {
            let action = a.action;
            if (action.enc) { try { action = { ...action, secret: decryptJson(action.enc).v }; } catch { action = { ...action, type: 'invalid' }; } delete action.enc; }
            // xong thì xoá mật khẩu đã mã hoá / mã xác minh khỏi database
            return { action, done: (err) => q(`update login_actions set done_at = now(), error = $2,
              action = (action - 'enc' - 'code' - 'secret') || '{"redacted": true}'::jsonb where id = $1`, [a.id, err]) };
          }),
      });
      creds = null;
      const uid = await saveLogin(res, method);
      await q(`update logins set state = 'done', phase = 'done', uid = $2, qr = null, shot = null, verify = null, updated_at = now() where id = $1`, [lid, uid]);
      final = { type: 'done' };
    } catch (e) {
      creds = null;
      await q(`update logins set state = 'error', error = $2, qr = null, shot = null, verify = null, updated_at = now() where id = $1`, [lid, e.message]).catch(() => {});
      final = { type: 'error', message: e.message };
    }
    emit(final);
  })();
  waitUntil(work); // giữ function chạy tới khi lượt đăng nhập xong, kể cả khi trình duyệt đã ngắt kết nối

  const enc = new TextEncoder();
  let sink = null, ping = null;
  const stream = new ReadableStream({
    start(controller) {
      let open = true;
      const finish = () => { if (!open) return; open = false; clearInterval(ping); sinks.delete(sink); try { controller.close(); } catch {} };
      const send = (o) => { if (!open) return; try { controller.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`)); } catch { finish(); } };
      sink = (o) => { send(o); if (o.type === 'done' || o.type === 'error') finish(); };
      send({ type: 'id', id: token, deadline });
      ping = setInterval(() => send({ type: 'ping', deadline }), 10_000);
      sinks.add(sink);
      if (final) sink(final);
    },
    cancel() { clearInterval(ping); sinks.delete(sink); }, // trình duyệt ngắt kết nối → chỉ ngừng gửi, lượt đăng nhập vẫn chạy
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' } });
}

// Trình duyệt quay lại sau khi bị ngắt (vd: vừa quét QR trong app TikTok) → hỏi trạng thái lượt đăng nhập
async function loginStatus(req) {
  const row = await loginRow(await body(req));
  if (!row) return json({ type: 'error', message: 'Lượt đăng nhập không còn — bấm lấy mã QR mới.' });
  if (row.state === 'done' && row.uid) return json({ type: 'done' });
  if (row.state === 'error') return json({ type: 'error', message: row.error || 'Đăng nhập không thành công' });
  const deadline = row.deadline ? new Date(row.deadline).getTime() : 0;
  if (deadline && Date.now() > deadline + 30_000) return json({ type: 'error', message: 'Hết thời gian cho lượt đăng nhập này. Bấm thử lại.' });
  return json({ type: 'status', state: row.phase, method: row.method, message: row.message, qr: row.qr, shot: row.shot, verify: row.verify, deadline });
}

async function loginRow(b) {
  if (!b || typeof b.id !== 'string') return null;
  return one('select * from logins where id = $1', [sha256(b.id)]);
}

// Thao tác trên màn hình TikTok / hộp xác minh → function đăng nhập thực hiện; chờ tối đa 12 giây để báo lỗi
async function loginAction(req, kind) {
  const b = await body(req);
  const row = await loginRow(b);
  if (!row || row.state !== 'starting') return bad('Lượt đăng nhập đã kết thúc');
  const { id, ...action } = b;
  // Mật khẩu (bước "Nhập mật khẩu" của TikTok) KHÔNG lưu dạng chữ thường: mã hoá, giải mã khi dùng rồi xoá
  if (action.type === 'secret') {
    if (typeof action.secret !== 'string' || !action.secret || action.secret.length > 128) return bad('Mật khẩu không hợp lệ');
    action.enc = encryptJson({ v: action.secret });
    delete action.secret;
  }
  const a = await one('insert into login_actions (login_id, action) values ($1, $2) returning id', [row.id, JSON.stringify({ ...action, kind })]);
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const r = await one('select done_at, error from login_actions where id = $1', [a.id]);
    if (r && r.done_at) return r.error ? bad(r.error) : json({ ok: true });
  }
  return json({ ok: true, pending: true });
}

// Đăng nhập xong → trình duyệt đổi mã lượt đăng nhập lấy phiên web (cookie)
async function loginClaim(req) {
  const row = await loginRow(await body(req));
  if (!row || row.state !== 'done' || !row.uid) return bad('Lượt đăng nhập chưa xong hoặc đã hết hạn');
  await q('delete from logins where id = $1', [row.id]);
  const token = randomToken();
  await q('insert into web_sessions (token_hash, uid) values ($1, $2)', [sha256(token), row.uid]);
  return json({ ok: true }, 200, { 'set-cookie': setCookie(req, 'gc_sid', token, SESSION_DAYS * 86400) });
}

// Đăng nhập bằng cookie người dùng tự xuất từ trình duyệt đã đăng nhập TikTok.
// Cookie chỉ dùng để kiểm tra + lưu (mã hoá) — không ghi log, không trả lại cho trình duyệt.
async function loginCookie(req) {
  const b = await body(req);
  let cookies;
  try { cookies = parseCookies(b.cookies); } catch (e) { return bad(e.message); }
  let res;
  try { res = await loginWithCookies(cookies); } catch (e) { return bad(e.message); }
  const uid = await saveLogin(res, 'cookie');
  const token = randomToken();
  await q('insert into web_sessions (token_hash, uid) values ($1, $2)', [sha256(token), uid]);
  return json({ ok: true, uniqueId: res.profile.uniqueId }, 200, { 'set-cookie': setCookie(req, 'gc_sid', token, SESSION_DAYS * 86400) });
}

// ---------- Định tuyến ----------
const routes = [];
const route = (method, pattern, handler, auth = true) => routes.push({ method, re: new RegExp('^' + pattern + '$'), handler, auth });

route('GET', 'state', state, false);
route('POST', 'login/start', loginStart, false);
route('POST', 'login/action', (req) => loginAction(req, 'screen'), false);
route('POST', 'login/verify', (req) => loginAction(req, 'verify'), false);
route('POST', 'login/cancel', async (req) => {
  const row = await loginRow(await body(req));
  if (row) await q('update logins set cancel = true where id = $1', [row.id]);
  return json({ ok: true });
}, false);
route('POST', 'login/claim', loginClaim, false);
route('POST', 'login/status', loginStatus, false);
route('POST', 'login/cookie', loginCookie, false);
route('POST', 'logout', async (req) => {
  // chỉ đăng xuất trình duyệt này — hệ thống vẫn tự giữ chuỗi
  const tok = cookies(req).gc_sid;
  if (tok) await q('delete from web_sessions where token_hash = $1', [sha256(tok)]);
  return json({ ok: true }, 200, { 'set-cookie': setCookie(req, 'gc_sid', '', 0) });
}, false);

route('POST', 'account/stop', async (req, uid) => {
  // ngừng giữ chuỗi: xoá cookie TikTok đã lưu + đăng xuất trình duyệt này
  await q('update users set cookies_enc = null, updated_at = now() where uid = $1', [uid]);
  await addLog(uid, 'ok', 'Đã ngừng giữ chuỗi và xoá phiên TikTok đã lưu');
  await q('delete from web_sessions where token_hash = $1', [sha256(cookies(req).gc_sid)]);
  return json({ ok: true }, 200, { 'set-cookie': setCookie(req, 'gc_sid', '', 0) });
});

route('POST', 'settings', async (req, uid) => {
  const b = await body(req);
  if (typeof b.enabled === 'boolean') await q('update users set enabled = $2, updated_at = now() where uid = $1', [uid, b.enabled]);
  if (typeof b.time === 'string') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) return bad('Giờ không hợp lệ');
    await q('update users set send_time = $2, updated_at = now() where uid = $1', [uid, b.time]);
  }
  if (Array.isArray(b.messages)) {
    const m = b.messages.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 100).map((s) => s.slice(0, 300));
    await q('update users set messages = $2, updated_at = now() where uid = $1', [uid, JSON.stringify(m)]);
  }
  return json({ ok: true });
});

// Việc cần TikTok: khoá người dùng (mỗi lúc 1 việc), chạy, mở khoá
async function withLock(uid, fn) {
  if (!(await lockUser(uid))) return bad('Đang có việc khác với TikTok của bạn (đang gửi hoặc đang tải). Đợi chút rồi thử lại.', 409);
  try { return await fn(); } catch (e) { return bad(e.message, e.loggedOut ? 401 : 500); } finally { await unlockUser(uid); }
}

route('POST', 'conversations/load', (req, uid) => withLock(uid, async () => json({ ok: true, count: await loadConversations(uid) })));

// Lưu lựa chọn: danh sách giữ chuỗi = đúng những hội thoại được tick
route('POST', 'friends/select', async (req, uid) => {
  const b = await body(req);
  const ids = [...new Set((Array.isArray(b.convIds) ? b.convIds : []).map(String))];
  const u = await one('select conversations from users where uid = $1', [uid]);
  const convs = new Map((u.conversations || []).map((x) => [x.convId, x]));
  const before = new Set((await q('select conv_id from friends where uid = $1', [uid])).map((r) => r.conv_id));
  let added = 0;
  for (const [i, id] of ids.entries()) {
    const c = convs.get(id);
    if (before.has(id)) { await q('update friends set sort = $3 where uid = $1 and conv_id = $2', [uid, id, i]); continue; }
    if (!c) continue;
    await q(`insert into friends (uid, conv_id, name, avatar, is_group, sort) values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
      [uid, id, c.name || 'Không tên', c.avatar || '', Boolean(c.isGroup), i]);
    added++;
  }
  const off = await q('delete from friends where uid = $1 and not (conv_id = any($2::text[])) returning conv_id', [uid, ids]);
  const total = (await one('select count(*)::int n from friends where uid = $1', [uid])).n;
  return json({ ok: true, total, added, removed: off.length });
});

route('PATCH', 'friends/(.+)', async (req, uid, [id]) => {
  const b = await body(req);
  const r = await one(`update friends set enabled = coalesce($3, enabled), name = coalesce(nullif($4, ''), name)
    where uid = $1 and conv_id = $2 returning conv_id`, [uid, id, typeof b.enabled === 'boolean' ? b.enabled : null, typeof b.name === 'string' ? b.name.trim() : null]);
  return r ? json({ ok: true }) : bad('Không tìm thấy', 404);
});
route('DELETE', 'friends/(.+)', async (req, uid, [id]) => {
  const r = await one('delete from friends where uid = $1 and conv_id = $2 returning conv_id', [uid, id]);
  return r ? json({ ok: true }) : bad('Không tìm thấy', 404);
});

route('POST', 'send/(.+)', async (req, uid, [id]) => {
  const f = await one('select 1 from friends where uid = $1 and conv_id = $2', [uid, id]);
  if (!f) return bad('Không tìm thấy', 404);
  const b = await body(req);
  const text = typeof b.text === 'string' ? b.text.trim().slice(0, 300) : '';
  return withLock(uid, async () => {
    const r = await sendFor(uid, { convIds: [id], text, trigger: 'manual', deadline: Date.now() + FN_BUDGET });
    return r.sent ? json({ ok: true, ...r }) : bad(r.errors[id] || 'Gửi không thành công', 500);
  });
});
route('POST', 'send-all', (req, uid) => withLock(uid, async () => {
  const r = await sendFor(uid, { trigger: 'manual', deadline: Date.now() + FN_BUDGET });
  if (!r.sent && !r.failed) return bad('Chưa có ai để gửi');
  return json({ ok: true, ...r });
}));
route('DELETE', 'log', async (req, uid) => { await q('delete from user_log where uid = $1', [uid]); return json({ ok: true }); });

async function handle(req) {
  try {
    const url = new URL(req.url);
    const path = (url.searchParams.get('__p') || url.pathname.replace(/^\/api\/?/, '')).replace(/^\/+|\/+$/g, '');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = path.match(r.re);
      if (!m) continue;
      const params = m.slice(1).map((x) => decodeURIComponent(x));
      if (!r.auth) return await r.handler(req, null, params);
      const uid = await activeUid(req);
      if (!uid) return bad('Hãy đăng nhập TikTok trước', 401);
      return await r.handler(req, uid, params);
    }
    return bad('Không có', 404);
  } catch (e) {
    console.error(e);
    return bad(e.message || 'Lỗi máy chủ', 500);
  }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
