// ⏰ Lịch giữ chuỗi — Vercel Schedules gọi function riêng tư này mỗi 15 phút (gói Hobby: tối thiểu 15 phút, lệch ≤ 15 phút).
// Mỗi lượt ≤ 5 phút: gửi cho những người đã tới giờ mà hôm nay chưa gửi; còn thời gian thì làm mới cookie.
// Ai chưa xong sẽ được lượt sau (15 phút) gửi tiếp. Lỗi thì thử lại tối đa 3 lần/ngày.
import { handleSchedule } from '@vercel/schedules';
import { q } from '../lib/db.js';
import { nowIn } from '../lib/time.js';
import { lockUser, unlockUser, sendFor, touch } from '../lib/store.js';

export async function runSchedule(budgetMs = 270_000) {
  const deadline = Date.now() + budgetMs;
  const { date, hm } = nowIn();
  const report = { sent: 0, failed: 0, users: 0, touched: 0 };

  const due = await q(`select u.uid from users u
    where u.enabled and u.cookies_enc is not null and u.send_time <= $1
      and (u.busy_until is null or u.busy_until < now())
      and (u.auto_day is distinct from $2::date or (u.auto_attempts < 3 and u.auto_last_at < now() - interval '14 minutes'))
      and exists (select 1 from friends f where f.uid = u.uid and f.enabled and (f.last_sent_on is null or f.last_sent_on <> $2::date))
    order by u.send_time, u.uid`, [hm, date]);
  for (const { uid } of due) {
    if (Date.now() > deadline - 60_000) break;
    if (!(await lockUser(uid))) continue;
    try {
      await q(`update users set auto_attempts = case when auto_day = $2::date then auto_attempts + 1 else 1 end,
        auto_day = $2::date, auto_last_at = now() where uid = $1`, [uid, date]);
      const r = await sendFor(uid, { onlyUnsent: true, trigger: 'auto', deadline });
      report.sent += r.sent; report.failed += r.failed; report.users++;
      // gửi chưa hết vì hết giờ → không tính là 1 lần thử
      if (r.left && !r.failed) await q('update users set auto_attempts = greatest(auto_attempts - 1, 0) where uid = $1', [uid]);
    } catch (e) {
      console.error('send', uid, e.message);
    } finally {
      await unlockUser(uid);
    }
  }

  // Làm mới cookie cho ai quá 20 tiếng chưa mở TikTok
  const stale = await q(`select uid from users where cookies_enc is not null and (cookies_saved_at is null or cookies_saved_at < now() - interval '20 hours')
    and (busy_until is null or busy_until < now()) order by cookies_saved_at nulls first limit 10`);
  for (const { uid } of stale) {
    if (Date.now() > deadline - 45_000) break;
    if (!(await lockUser(uid, 120))) continue;
    try { await touch(uid); report.touched++; } catch (e) { console.error('touch', uid, e.message); } finally { await unlockUser(uid); }
  }

  // Dọn dẹp
  await q(`delete from logins where created_at < now() - interval '1 hour'`);
  await q(`delete from web_sessions where last_seen_at < now() - interval '180 days'`);
  await q(`delete from user_log where id in (select id from (select id, row_number() over (partition by uid order by at desc) rn from user_log) x where rn > 300)`);
  return report;
}

export const POST = handleSchedule(async (meta) => {
  const r = await runSchedule();
  console.log(`schedule ${meta.executionId}:`, JSON.stringify(r));
});
