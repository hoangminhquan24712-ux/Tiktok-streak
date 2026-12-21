// Nghiệp vụ dùng chung cho API và lịch tự gửi: khoá người dùng, cookie, gửi tin, tải bạn bè, nhật ký.
import { q, one } from './db.js';
import { encryptJson, decryptJson } from './crypto.js';
import { nowIn, prevDate, ymd } from './time.js';
import { withSession, openMessages, sendMessage, listConversations, readProfile, dismissCookies } from './tiktok.js';

const pick = (a) => (Array.isArray(a) && a.length ? a[Math.floor(Math.random() * a.length)] : '🔥');

export const addLog = (uid, type, text) =>
  q('insert into user_log (uid, type, text) values ($1, $2, $3)', [uid, type, String(text).slice(0, 500)]);

// Mỗi người dùng chỉ 1 việc với TikTok cùng lúc (khoá hết hạn sau `seconds`)
export async function lockUser(uid, seconds = 290) {
  return Boolean(await one(`update users set busy_until = now() + make_interval(secs => $2)
    where uid = $1 and (busy_until is null or busy_until < now()) returning uid`, [uid, seconds]));
}
export const unlockUser = (uid) => q('update users set busy_until = null where uid = $1', [uid]);

async function cookiesOf(uid) {
  const r = await one('select cookies_enc from users where uid = $1', [uid]);
  return r && r.cookies_enc ? decryptJson(r.cookies_enc) : null;
}
const saveCookies = (uid, state) =>
  q('update users set cookies_enc = $2, cookies_saved_at = now(), updated_at = now() where uid = $1', [uid, encryptJson(state)]);
async function expire(uid) {
  await q('update users set cookies_enc = null, updated_at = now() where uid = $1', [uid]);
  await addLog(uid, 'err', 'Phiên TikTok đã hết hạn — cần đăng nhập lại');
}

// Mở TikTok bằng cookie của người dùng; tự lưu cookie mới, tự đánh dấu hết hạn
async function session(uid, fn) {
  const state = await cookiesOf(uid);
  if (!state) throw Object.assign(new Error('Chưa đăng nhập TikTok'), { loggedOut: true });
  try {
    const { result, storageState } = await withSession(state, fn);
    await saveCookies(uid, storageState);
    return result;
  } catch (e) {
    if (e.loggedOut) await expire(uid);
    throw e;
  }
}

// Đăng nhập xong → lưu người dùng (username + cookie đã mã hoá)
export async function saveLogin({ profile, storageState }, method) {
  const uid = String(profile.uid);
  await q(`insert into users (uid, unique_id, nickname, avatar, login_method, cookies_enc, cookies_saved_at, last_login_at)
      values ($1, $2, $3, $4, $5, $6, now(), now())
    on conflict (uid) do update set unique_id = excluded.unique_id, nickname = excluded.nickname,
      avatar = coalesce(nullif(excluded.avatar, ''), users.avatar), login_method = excluded.login_method,
      cookies_enc = excluded.cookies_enc, cookies_saved_at = now(), last_login_at = now(), updated_at = now()`,
  [uid, profile.uniqueId || uid, profile.nickName || '', profile.avatar || '', method, encryptJson(storageState)]);
  await addLog(uid, 'ok', `Đã đăng nhập TikTok @${profile.uniqueId} bằng ${{ qr: 'mã QR', password: 'tài khoản & mật khẩu', cookie: 'cookie' }[method] || method}`);
  return uid;
}

// Tải toàn bộ bạn bè + nhóm
export async function loadConversations(uid) {
  const items = await session(uid, (page) => listConversations(page));
  await q('update users set conversations = $2, conversations_at = now(), updated_at = now() where uid = $1', [uid, JSON.stringify(items)]);
  for (const c of items) {
    await q(`update friends set name = $3, avatar = coalesce(nullif($4, ''), avatar), is_group = $5 where uid = $1 and conv_id = $2`,
      [uid, c.convId, c.name, c.avatar, c.isGroup]);
  }
  return items.length;
}

// Làm mới cookie (mở TikTok 1 lần)
export async function touch(uid) {
  const pr = await session(uid, async (page) => {
    await page.goto('https://www.tiktok.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await dismissCookies(page);
    await page.waitForTimeout(3000);
    return readProfile(page).catch(() => null);
  });
  if (pr && String(pr.uid) === uid) {
    await q(`update users set unique_id = $2, nickname = $3, avatar = coalesce(nullif($4, ''), avatar), updated_at = now() where uid = $1`,
      [uid, pr.uniqueId, pr.nickName, pr.avatar]);
  }
}

// Gửi tin. opts: { convIds?, onlyUnsent?, text?, trigger: 'auto'|'manual', deadline (ms) }
// Hết giờ (deadline) thì dừng, phần còn lại để lượt sau.
export async function sendFor(uid, opts) {
  const trigger = opts.trigger === 'manual' ? 'manual' : 'auto';
  const user = await one('select unique_id, messages from users where uid = $1', [uid]);
  const today = nowIn().date;
  let friends = await q('select * from friends where uid = $1 order by sort, created_at', [uid]);
  if (Array.isArray(opts.convIds)) friends = friends.filter((f) => opts.convIds.includes(f.conv_id));
  else friends = friends.filter((f) => f.enabled && (!opts.onlyUnsent || ymd(f.last_sent_on) !== today));
  const result = { sent: 0, failed: 0, errors: {}, left: 0 };
  if (!friends.length) return result;

  const record = async (f, status, text, error, streak) => {
    await q(`insert into streak_logs (uid, unique_id, conv_id, target_name, is_group, status, trigger, message, error, streak_days, day)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [uid, user.unique_id, f.conv_id, f.name, f.is_group, status, trigger, text || null, error || null, streak, nowIn().date]);
  };
  const fail = async (f, text, msg) => {
    result.failed++;
    result.errors[f.conv_id] = msg;
    await q('update friends set last_error = $3 where uid = $1 and conv_id = $2', [uid, f.conv_id, msg]);
    await addLog(uid, 'err', `Lỗi gửi cho ${f.name}: ${msg}`);
    await record(f, 'failed', text, msg, f.streak_days);
  };

  const todo = friends.map((f) => ({ f, text: (opts.text || '').trim() || pick(user.messages) }));
  const done = new Set();
  try {
    await session(uid, async (page) => {
      await openMessages(page);
      for (const [i, { f, text }] of todo.entries()) {
        if (Date.now() > opts.deadline - 25_000) break; // còn ít thời gian → để lượt sau
        done.add(f.conv_id);
        try {
          await sendMessage(page, f.conv_id, text);
        } catch (e) {
          if (e.loggedOut) throw e;
          await fail(f, text, e.message);
          continue;
        }
        const date = nowIn().date;
        const last = ymd(f.last_sent_on);
        const streak = last === date ? f.streak_days : last === prevDate(date) ? f.streak_days + 1 : 1;
        await q('update friends set streak_days = $3, last_sent_on = $4, last_error = null where uid = $1 and conv_id = $2', [uid, f.conv_id, streak, date]);
        result.sent++;
        await addLog(uid, 'ok', `Đã gửi cho ${f.name}: "${text}"`);
        await record(f, 'success', text, null, streak);
        if (i < todo.length - 1) await page.waitForTimeout(5000 + Math.floor(Math.random() * 4000));
      }
    });
  } catch (e) {
    // cả lượt lỗi (vd: phiên hết hạn) → ghi thất bại cho những ai chưa gửi
    await addLog(uid, 'err', e.message).catch(() => {});
    for (const { f, text } of todo) if (!done.has(f.conv_id)) { done.add(f.conv_id); await fail(f, text, e.message).catch(() => {}); }
    if (!result.sent && !result.failed) throw e;
  }
  result.left = todo.length - done.size;
  return result;
}
