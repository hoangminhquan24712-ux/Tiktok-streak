// Giờ của ứng dụng (APP_TZ, mặc định Asia/Ho_Chi_Minh) — máy chủ Vercel chạy giờ UTC nên luôn quy đổi.
export const TZ = process.env.APP_TZ || 'Asia/Ho_Chi_Minh';
export function nowIn(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
export function prevDate(date) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
// cột kiểu date của Postgres → 'YYYY-MM-DD'
export const ymd = (v) => (!v ? null : typeof v === 'string' ? v.slice(0, 10)
  : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`);
