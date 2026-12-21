// Điều khiển TikTok web bằng Chromium serverless (@sparticuz/chromium + Playwright) — chạy trong Vercel Function.
//  - LoginFlow: 1 lượt đăng nhập (mã QR hoặc tài khoản + mật khẩu, kèm bước xác minh)
//  - withSession: mở TikTok bằng cookie đã lưu để đọc bạn bè/nhóm hoặc gửi tin
// Ghi chú: page.evaluate / $$eval chỉ chạy các hàm cố định của ta bên trong trang TikTok.
import chromiumPkg from '@sparticuz/chromium';
import { chromium } from 'playwright-core';

const BASE = 'https://www.tiktok.com';
const ITEM = '[data-e2e="dm-new-conversation-item"]';
export const VIEW = { width: 1000, height: 760 };
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export class LoggedOutError extends Error {
  constructor() { super('Phiên TikTok đã hết hạn. Hãy đăng nhập lại.'); this.loggedOut = true; }
}

export async function launch() {
  return chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || (await chromiumPkg.executablePath()),
    args: process.env.CHROMIUM_PATH ? ['--no-sandbox', '--disable-dev-shm-usage'] : chromiumPkg.args,
    headless: true,
  });
}
const contextOpts = (extra = {}) => ({ userAgent: UA, locale: 'vi-VN', timezoneId: process.env.APP_TZ || 'Asia/Ho_Chi_Minh', viewport: VIEW, ...extra });

// Thông báo cookie của TikTok (hiện khi máy chủ ở châu Âu, vd Vercel fra1) che mất mã QR / nút bấm.
// → Bấm "Từ chối cookie không bắt buộc" (lựa chọn ít thu thập dữ liệu nhất); không bấm được thì ẩn khung đi.
const BANNERS = ['tiktok-cookie-banner', '[class*="CookieBanner"]', '[class*="cookie-banner"]', '[data-e2e*="cookie"]'];
const BANNER = BANNERS.join(', ');
const BANNER_BUTTONS = BANNERS.flatMap((b) => [`${b} button`, `${b} [role="button"]`]).join(', ');
export async function dismissCookies(page) {
  try {
    const decline = page.locator(BANNER_BUTTONS)
      .filter({ hasText: /Từ chối|Decline|Reject|Chỉ cookie cần thiết|essential only/i }).first();
    if (await decline.isVisible().catch(() => false)) {
      await decline.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
    await page.addStyleTag({ content: `${BANNER} { display: none !important; }` }).catch(() => {});
  } catch { /* trang đang chuyển */ }
}

export async function isLoggedIn(ctx) {
  return (await ctx.cookies(BASE)).some((c) => c.name === 'sessionid' && c.value);
}

export async function readProfile(page) {
  return page.evaluate(() => {
    try {
      const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      const u = JSON.parse(el.textContent).__DEFAULT_SCOPE__['webapp.app-context'].user || {};
      return { uid: String(u.uid || ''), uniqueId: u.uniqueId || '', nickName: u.nickName || '', avatar: (u.avatarUri || [])[0] || '' };
    } catch { return null; }
  });
}

// Trang QR có đang bắt người dùng làm gì thêm không (xác minh danh tính, captcha, rời trang QR…)
async function needsUserAction(page) {
  if (!/\/login\/qrcode/.test(page.url())) return true;
  return page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 40 && r.height > 40 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
    if ([...document.querySelectorAll('[role="dialog"], [aria-modal="true"], #captcha_container, [id*="captcha" i], [class*="captcha" i], [class*="Verify"], [class*="verify-"]')].some(vis)) return true;
    if (/Xác minh đó là bạn|Xác minh danh tính|Verify it.?s you|verify your identity|Nhập mã gồm|Enter the \d-digit code|Kiểm tra email|Check your email|Xác thực 2 bước|2-step verification|Send code|Gửi mã/i.test(document.body.innerText)) return true;
    const c = document.querySelector('[data-e2e="qr-code"] canvas');
    return !(c && vis(c));
  });
}

// Đọc hộp xác minh của TikTok → các phương thức / nút + có ô nhập mã không (đánh dấu data-gc ổn định để bấm đúng chỗ)
async function readVerify(page) {
  return page.evaluate(() => {
    const vis = (el, min = 30) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > min && r.height > 8 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
    const titleRe = /Xác minh|Xác thực|Verify|Nhập mã|Enter (the )?(\d-digit )?code|mã xác minh|mã gồm|verification code|Kiểm tra email|Check your email|2 bước|2-step|two-step|two-factor|2FA|Send code|Gửi mã/i;
    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter((e) => vis(e, 200));
    let box = dialogs.filter((e) => titleRe.test(e.innerText || '')).pop() || dialogs.pop();
    if (!box) {
      const head = [...document.querySelectorAll('h1, h2, h3, [role="heading"], p, span, div')].find((e) => e.children.length === 0 && vis(e, 10) && titleRe.test(e.textContent));
      if (head) { box = head; while (box.parentElement && box.parentElement !== document.body) { const r = box.getBoundingClientRect(); if (r.width > 300 && r.height > 220) break; box = box.parentElement; } }
    }
    if (!box) return null;

    const isSemantic = (e) => e.tagName === 'BUTTON' || e.tagName === 'A' || e.getAttribute('role') === 'button' || (e.tagName === 'INPUT' && ['button', 'submit'].includes(e.type));
    const isDisabled = (e) => Boolean(e.disabled) || e.getAttribute('aria-disabled') === 'true';
    const hasOwnPointer = (e) => getComputedStyle(e).cursor === 'pointer' && (!e.parentElement || getComputedStyle(e.parentElement).cursor !== 'pointer');
    const boxRect = box.getBoundingClientRect();
    const maxNonSemanticH = Math.max(180, boxRect.height * 0.5);
    const cands = [...box.querySelectorAll('*')].filter((e) => {
      if (!vis(e, 20)) return false;
      if (!isDisabled(e) && getComputedStyle(e).pointerEvents === 'none') return false;
      const txt = ((e.tagName === 'INPUT' ? e.value : e.innerText) || '').trim();
      if (!txt) return false;
      if (e.tagName === 'INPUT' && !['button', 'submit'].includes(e.type)) return false;
      if (e.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"])')) return false;
      if (isSemantic(e)) return true;
      return hasOwnPointer(e) && e.getBoundingClientRect().height < maxNonSemanticH;
    });
    // Ưu tiên nút thật (button/a/role=button); loại wrapper chứa nút thật bên trong
    const outer = cands.filter((e) => {
      if (!isSemantic(e) && cands.some((o) => o !== e && isSemantic(o) && e.contains(o))) return false;
      return !cands.some((o) => o !== e && (isSemantic(o) || !isSemantic(e)) && o.contains(e));
    });

    const keep = new Set();
    const usedIds = new Set();
    let seq = Number(window.__gcSeq || 0);
    const items = outer.slice(0, 12).map((e) => {
      let id = e.getAttribute('data-gc');
      if (!id || !/^b\d+$/.test(id) || usedIds.has(id)) {
        id = 'b' + seq++;
        e.setAttribute('data-gc', id);
      }
      usedIds.add(id);
      keep.add(e);
      const raw = e.tagName === 'INPUT' ? e.value : e.innerText;
      const lines = String(raw || '').split('\n').map((x) => x.trim()).filter(Boolean);
      return { id, label: (lines[0] || '').slice(0, 60), detail: lines.slice(1).join(' · ').slice(0, 80), disabled: isDisabled(e) };
    });
    const inputs = [...box.querySelectorAll('input')].filter((e) => vis(e, 8) && !['hidden', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'password', 'search'].includes(e.type));
    inputs.forEach((e, i) => { e.setAttribute('data-gc', 'i' + i); keep.add(e); });
    // Ô mật khẩu (bước "Nhập mật khẩu" khi chọn xác minh bằng mật khẩu)
    const pwInputs = [...box.querySelectorAll('input[type="password"]')].filter((e) => vis(e, 8));
    pwInputs.forEach((e, i) => { e.setAttribute('data-gc', 'p' + i); keep.add(e); });
    // Nút quay lại (‹) ở góc trên bên trái hộp: chỉ có biểu tượng, không có chữ
    const backRe = /back|quay lại|trở lại|previous/i;
    const backCands = [...box.querySelectorAll('button, [role="button"], a, [aria-label], svg, div, span')].filter((e) => {
      if (!vis(e, 6) || (e.innerText || '').trim()) return false;
      const r = e.getBoundingClientRect();
      if (r.width > 64 || r.height > 64) return false;
      const label = e.getAttribute('aria-label') || e.getAttribute('title') || '';
      if (backRe.test(label)) return true;
      const clickable = e.tagName === 'BUTTON' || e.getAttribute('role') === 'button' || getComputedStyle(e).cursor === 'pointer';
      return clickable && r.top < boxRect.top + 90 && r.left < boxRect.left + boxRect.width * 0.3;
    });
    // ưu tiên phần tử ngoài cùng (vd: <button> chứa <svg>)
    const back = backCands.find((e) => backRe.test(e.getAttribute('aria-label') || '')) || backCands.find((e) => !backCands.some((o) => o !== e && o.contains(e)));
    if (back) { back.setAttribute('data-gc', 'back'); keep.add(back); }
    window.__gcSeq = seq;
    document.querySelectorAll('[data-gc]').forEach((e) => { if (!keep.has(e)) e.removeAttribute('data-gc'); });

    const heading = box.querySelector('h1, h2, h3, [role="heading"]') || [...box.querySelectorAll('p, span, div')].find((e) => e.children.length === 0 && vis(e, 10) && titleRe.test(e.textContent));
    const title = ((heading && heading.innerText) || '').trim().slice(0, 120);
    const skipText = (t) => !t || t === title || items.some((x) => t === x.label || (x.detail && x.detail.includes(t)));
    const alertTexts = [...box.querySelectorAll('[role="alert"], [class*="error" i], [class*="warn" i]')].filter((e) => vis(e, 10)).map((e) => (e.innerText || '').trim()).filter((t) => !skipText(t));
    const bodyTexts = [...box.querySelectorAll('p, span, div')].filter((e) => e.children.length === 0 && vis(e, 10) && e !== heading).map((e) => e.textContent.trim()).filter((t) => !skipText(t) && !alertTexts.some((a) => a.includes(t)));
    const desc = [...new Set([...alertTexts, ...bodyTexts])].slice(0, 4).join(' · ').slice(0, 260);
    return { title, desc, items, codeBoxes: inputs.length, passwordBox: pwInputs.length > 0, hasBack: Boolean(back) };
  });
}

// ======================================================================
// 1 lượt đăng nhập. Gọi run({ method, creds, onUpdate, nextActions, isCancelled, deadline })
// state: starting | qr | filling | interactive | finishing
// ======================================================================
export class LoginFlow {
  constructor() {
    this.state = 'starting';
    this.message = 'Đang mở TikTok…';
    this.qr = null;
    this.shot = null;
    this.verify = null;
  }

  status() {
    return { state: this.state, message: this.message, qr: this.state === 'qr' ? this.qr : null,
      shot: this.state === 'interactive' ? this.shot : null, verify: this.state === 'interactive' ? this.verify : null };
  }

  async snap() {
    await dismissCookies(this.page);
    const jpg = await this.page.screenshot({ type: 'jpeg', quality: 65, timeout: 5000 });
    this.shot = 'data:image/jpeg;base64,' + jpg.toString('base64');
    this.verify = await readVerify(this.page).catch(() => null);
  }

  // Trả về { profile, storageState }
  async run({ method, creds, onUpdate, nextActions, isCancelled, deadline }) {
    const browser = await launch();
    try {
      const ctx = await browser.newContext(contextOpts());
      const page = (this.page = await ctx.newPage());
      if (method === 'password') await this.fillPassword(page, creds);
      else await this.openQr(page);
      creds = null; // không giữ mật khẩu lâu hơn cần thiết
      await onUpdate();

      const since = Date.now();
      while (!(await isLoggedIn(ctx))) {
        if (await isCancelled()) throw new Error('Đã huỷ đăng nhập');
        if (Date.now() > deadline) throw new Error('Hết 5 phút cho lượt đăng nhập này. Bấm thử lại để lấy lượt mới.');
        for (const a of await nextActions()) {
          try { a.action.kind === 'verify' ? await this.verifyAct(a.action) : await this.screenAct(a.action); await a.done(null); }
          catch (e) { await a.done(e.message); }
        }
        try {
          if (method === 'qr' && !(await needsUserAction(page))) await this.updateQr(page);
          else if (method === 'qr' || Date.now() - since > 3000 || this.state === 'interactive') {
            await this.snap();
            this.state = 'interactive';
            this.message = method === 'qr'
              ? 'TikTok cần xác minh đó là bạn. Chọn cách xác minh rồi nhập mã, hoặc bấm trực tiếp trên màn hình bên dưới.'
              : 'Nếu TikTok bắt xác minh (kéo hình, nhập mã gửi về email/SMS) hoặc báo sai mật khẩu, hãy làm trực tiếp trên màn hình bên dưới.';
          }
        } catch { /* trang đang chuyển */ }
        await onUpdate();
        await page.waitForTimeout(this.state === 'interactive' ? 600 : 1300);
      }

      this.state = 'finishing';
      this.message = 'Đăng nhập thành công! Đang lưu cookie…';
      await onUpdate();
      await page.waitForTimeout(2500);
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await dismissCookies(page);
      await page.waitForTimeout(1500);
      const profile = (await readProfile(page).catch(() => null)) || {};
      if (!profile.uid && !profile.uniqueId) throw new Error('Đăng nhập được nhưng không đọc được thông tin tài khoản TikTok. Thử lại.');
      if (!profile.uid) profile.uid = 'u:' + profile.uniqueId;
      return { profile, storageState: await ctx.storageState() };
    } finally {
      this.page = null;
      await browser.close().catch(() => {});
    }
  }

  async openQr(page) {
    await page.goto(BASE + '/login/qrcode', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await dismissCookies(page);
    await page.locator('[data-e2e="qr-code"] canvas').first().waitFor({ state: 'visible', timeout: 40_000 }).catch(() => {
      throw new Error('Không thấy mã QR trên trang TikTok (có thể TikTok đang chặn). Thử lại sau.');
    });
    await page.waitForTimeout(500);
    await this.updateQr(page);
  }

  async updateQr(page) {
    await dismissCookies(page);
    const qrBox = page.locator('[data-e2e="qr-code"]');
    const again = qrBox.locator('button, [role="button"], p:has-text("Làm mới"), p:has-text("Refresh")').first();
    if (await again.isVisible().catch(() => false)) await again.click({ timeout: 2000 }).catch(() => {});
    if (await qrBox.isVisible()) {
      this.qr = 'data:image/png;base64,' + (await qrBox.screenshot({ timeout: 5000 })).toString('base64');
      this.state = 'qr';
      this.message = 'Mở app TikTok trên điện thoại → quét mã → Xác nhận đăng nhập';
    }
  }

  async fillPassword(page, creds) {
    if (!creds || !creds.username || !creds.password) throw new Error('Thiếu tài khoản hoặc mật khẩu');
    this.state = 'filling';
    this.message = 'Đang điền thông tin đăng nhập…';
    await page.goto(BASE + '/login/phone-or-email/email', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await dismissCookies(page);
    const user = page.locator('input[name="username"]').first();
    const pass = page.locator('input[type="password"]').first();
    await user.waitFor({ state: 'visible', timeout: 40_000 }).catch(() => { throw new Error('Không mở được trang đăng nhập bằng mật khẩu của TikTok.'); });
    await page.waitForTimeout(600);
    await user.click();
    await user.pressSequentially(creds.username, { delay: 50 + Math.random() * 50 });
    await pass.click();
    await pass.pressSequentially(creds.password, { delay: 50 + Math.random() * 50 });
    await page.waitForTimeout(400);
    await page.locator('[data-e2e="login-button"]').first().click({ timeout: 10_000 }).catch(() => page.keyboard.press('Enter'));
    this.message = 'Đã bấm Đăng nhập, đang chờ TikTok…';
  }

  // Bấm / kéo / gõ trên màn hình TikTok (người dùng tự xác minh)
  async screenAct(a) {
    const page = this.page;
    if (!page || this.state !== 'interactive') throw new Error('Không có màn hình đăng nhập nào đang mở');
    const clamp = (v, max) => Math.max(0, Math.min(max, Number(v) || 0));
    const pt = (p) => [clamp(p[0], VIEW.width), clamp(p[1], VIEW.height)];
    if (a.type === 'click') { const [x, y] = pt([a.x, a.y]); await page.mouse.click(x, y); }
    else if (a.type === 'drag' && Array.isArray(a.path) && a.path.length >= 2) {
      const pts = a.path.slice(0, 300);
      const [x0, y0] = pt(pts[0]);
      await page.mouse.move(x0, y0);
      await page.mouse.down();
      for (let i = 1; i < pts.length; i++) {
        const [x, y] = pt(pts[i]);
        const dt = clamp(pts[i][2] - pts[i - 1][2], 200);
        if (dt) await page.waitForTimeout(dt);
        await page.mouse.move(x, y);
      }
      await page.mouse.up();
    } else if (a.type === 'type' && typeof a.text === 'string') await page.keyboard.type(a.text.slice(0, 200), { delay: 50 });
    else if (a.type === 'key' && ['Enter', 'Backspace', 'Tab', 'Escape'].includes(a.key)) await page.keyboard.press(a.key);
    else throw new Error('Thao tác không hợp lệ');
    await page.waitForTimeout(400);
    await this.snap().catch(() => {});
  }

  // Chọn phương thức xác minh / bấm nút / nhập mã trong hộp xác minh
  async verifyAct(a) {
    const page = this.page;
    if (!page || this.state !== 'interactive') throw new Error('Không có bước xác minh nào đang mở');
    if (a.type === 'click' && /^b\d+$/.test(String(a.vid || ''))) {
      const target = page.locator(`[data-gc="${a.vid}"]`).first();
      if (!(await target.count())) throw new Error('Màn hình TikTok vừa thay đổi — bấm lại lựa chọn mới');
      await target.click({ timeout: 5000 }).catch(() => { throw new Error('Không bấm được (có thể đang bị che hoặc màn hình vừa đổi) — thử bấm trực tiếp trên ảnh bên dưới'); });
    } else if (a.type === 'back') {
      const back = page.locator('[data-gc="back"]').first();
      if (!(await back.count())) throw new Error('Không thấy nút quay lại trên màn hình TikTok — thử bấm mũi tên ‹ trực tiếp trên ảnh');
      await back.click({ timeout: 5000 }).catch(() => { throw new Error('Không bấm được nút quay lại — thử bấm trực tiếp trên ảnh'); });
    } else if (a.type === 'secret') {
      // mật khẩu TikTok cho bước "Nhập mật khẩu" — không ghi log, không giữ lại
      const secret = String(a.secret || '');
      if (!secret || secret.length > 128) throw new Error('Mật khẩu không hợp lệ');
      const box = page.locator('[data-gc^="p"]').first();
      if (!(await box.count())) throw new Error('Chưa thấy ô mật khẩu trên TikTok — hãy chọn xác minh bằng Mật khẩu trước');
      await box.click({ timeout: 5000 });
      await box.fill(secret);
      await page.waitForTimeout(800);
      const v = await readVerify(page).catch(() => null);
      const submit = v && v.items.find((x) => !x.disabled && /^(Tiếp|Xác minh|Xác nhận|Đăng nhập|Next|Verify|Submit|Continue|Confirm|Log ?in)/i.test(x.label));
      if (submit) await page.locator(`[data-gc="${submit.id}"]`).first().click({ timeout: 5000 }).catch(() => {});
      else await page.keyboard.press('Enter');
    } else if (a.type === 'code') {
      const code = String(a.code || '').trim();
      if (!/^[\w-]{3,12}$/.test(code)) throw new Error('Mã xác minh không hợp lệ');
      const inputs = page.locator('[data-gc^="i"]');
      const n = await inputs.count();
      if (!n) throw new Error('Chưa thấy ô nhập mã trên TikTok — hãy chọn phương thức xác minh trước');
      await inputs.first().click({ timeout: 5000 });
      if (n === 1) await inputs.first().fill('');
      await page.keyboard.type(code, { delay: 90 });
      await page.waitForTimeout(1200);
      const v = await readVerify(page).catch(() => null);
      const submit = v && v.items.find((x) => !x.disabled && /^(Tiếp|Xác minh|Xác nhận|Đăng nhập|Next|Verify|Submit|Continue|Confirm|Log ?in|Gửi$)/i.test(x.label) && !/lại|resend|gửi mã|send code/i.test(x.label));
      if (submit) await page.locator(`[data-gc="${submit.id}"]`).first().click({ timeout: 5000 }).catch(() => {});
    } else throw new Error('Thao tác không hợp lệ');
    await page.waitForTimeout(1500);
    await this.snap().catch(() => {});
  }
}

// ======================================================================
// Đăng nhập bằng cookie: người dùng tự đăng nhập TikTok trên trình duyệt của họ rồi dán cookie vào web.
// Nhận 3 kiểu: JSON (tiện ích Cookie-Editor / EditThisCookie), chuỗi "a=1; b=2", file cookies.txt (Netscape).
// ======================================================================
const SAME_SITE = { no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict' };
export function parseCookies(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Chưa dán cookie');
  const farFuture = Math.floor(Date.now() / 1000) + 180 * 86400;
  let list = [];
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let j;
    try { j = JSON.parse(raw); } catch { throw new Error('Cookie dạng JSON không đọc được — hãy chép lại toàn bộ'); }
    const arr = Array.isArray(j) ? j : Array.isArray(j.cookies) ? j.cookies : [];
    list = arr.map((c) => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: Number(c.expirationDate ?? c.expires ?? c.expiry) || farFuture,
      httpOnly: Boolean(c.httpOnly), secure: c.secure !== false,
      sameSite: SAME_SITE[String(c.sameSite || '').toLowerCase()] || 'Lax',
    }));
  } else if (/\t/.test(raw) && /tiktok\.com\t/i.test(raw)) {
    // cookies.txt (Netscape): domain  flag  path  secure  expiry  name  value
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
      const httpOnly = line.startsWith('#HttpOnly_');
      const p = line.replace(/^#HttpOnly_/, '').split('\t');
      if (p.length < 7) continue;
      list.push({ domain: p[0], path: p[2], secure: p[3].toUpperCase() === 'TRUE', expires: Number(p[4]) || farFuture,
        name: p[5], value: p.slice(6).join('\t'), httpOnly, sameSite: 'Lax' });
    }
  } else {
    // chuỗi "name=value; name2=value2" (vd chép từ tiêu đề Cookie trong DevTools)
    for (const part of raw.split(/\r?\n|;/).map((l) => l.replace(/^cookie:\s*/i, '').trim()).filter(Boolean)) {
      const i = part.indexOf('=');
      if (i > 0) list.push({ name: part.slice(0, i).trim(), value: part.slice(i + 1).trim() });
    }
  }
  const cookies = list
    .filter((c) => c && c.name && !/[\s;=]/.test(String(c.name).trim()) && typeof c.value === 'string' && c.value !== '')
    .map((c) => {
      const name = String(c.name).trim();
      let domain = String(c.domain || '.tiktok.com').trim();
      let path = String(c.path || '/').trim() || '/';
      const sameSite = c.sameSite || 'Lax';
      let secure = sameSite === 'None' ? true : c.secure !== false;
      if (name.startsWith('__Host-')) { domain = 'www.tiktok.com'; path = '/'; secure = true; }
      else if (name.startsWith('__Secure-')) secure = true;
      const exp = c.expires > 1e12 ? c.expires / 1000 : c.expires;
      return { name, value: String(c.value), domain, path,
        expires: exp > 0 ? Math.floor(exp) : farFuture, httpOnly: Boolean(c.httpOnly),
        secure, sameSite };
    })
    .filter((c) => /(^|\.)tiktok\.com$/i.test(c.domain.replace(/^\./, ''))); // chỉ nhận cookie của tiktok.com
  if (!cookies.length) throw new Error('Không thấy cookie nào của tiktok.com trong nội dung đã dán');
  if (!cookies.some((c) => c.name === 'sessionid' && c.value)) {
    throw new Error('Thiếu cookie "sessionid" — hãy xuất cookie khi đang đăng nhập TikTok (cookie này có cờ HttpOnly, dùng tiện ích Cookie-Editor hoặc DevTools để chép)');
  }
  return cookies;
}

// Mở TikTok bằng cookie người dùng dán vào để kiểm tra còn đăng nhập không + đọc thông tin tài khoản
export async function loginWithCookies(cookies) {
  const browser = await launch();
  try {
    const ctx = await browser.newContext(contextOpts({ storageState: { cookies, origins: [] } }));
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await dismissCookies(page);
    await page.waitForTimeout(2500);
    const profile = (await readProfile(page).catch(() => null)) || {};
    if (!(await isLoggedIn(ctx)) || (!profile.uid && !profile.uniqueId)) {
      throw new Error('Cookie không còn đăng nhập được TikTok (có thể đã hết hạn hoặc bạn đã đăng xuất trên trình duyệt đó). Hãy xuất cookie mới.');
    }
    if (!profile.uid) profile.uid = 'u:' + profile.uniqueId;
    return { profile, storageState: await ctx.storageState() };
  } finally {
    await browser.close().catch(() => {});
  }
}

// ======================================================================
// Mở TikTok bằng cookie đã lưu. fn(page) → kết quả. Trả về { result, storageState }.
// Ném LoggedOutError nếu phiên đã hết hạn.
// ======================================================================
export async function withSession(storageState, fn) {
  const browser = await launch();
  try {
    const ctx = await browser.newContext(contextOpts({ viewport: { width: 1280, height: 860 }, storageState }));
    const page = await ctx.newPage();
    try {
      const result = await fn(page);
      if (!(await isLoggedIn(ctx))) throw new LoggedOutError();
      return { result, storageState: await ctx.storageState() };
    } catch (e) {
      if (/\/login/.test(page.url()) || !(await isLoggedIn(ctx).catch(() => true))) throw new LoggedOutError();
      throw e;
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function openMessages(page) {
  await page.goto(BASE + '/messages', { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await dismissCookies(page);
  if (/\/login/.test(page.url())) throw new LoggedOutError();
  await page.locator(ITEM).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => { throw new Error('Không đọc được danh sách tin nhắn trên TikTok'); });
  await page.waitForTimeout(1200);
}

async function scrollList(page, toTop = false) {
  await page.evaluate(({ sel, toTop }) => {
    const it = [...document.querySelectorAll(sel)];
    if (!it.length) return;
    const last = it[it.length - 1];
    let el = last.parentElement;
    while (el && !(el.scrollHeight > el.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    if (toTop) { if (el) el.scrollTop = 0; return; }
    last.scrollIntoView({ block: 'end' });
    if (el) el.scrollTop = el.scrollHeight;
  }, { sel: ITEM, toTop });
  await page.waitForTimeout(toTop ? 700 : 1300);
}

// Toàn bộ bạn bè + nhóm trong trang Tin nhắn
export async function listConversations(page) {
  await openMessages(page);
  const all = new Map();
  for (let round = 0, still = 0; round < 70 && still < 3; round++) {
    const batch = await page.$$eval(ITEM, (els) => els.map((e) => ({
      convId: e.getAttribute('data-conv-id') || '',
      name: (e.querySelector('[data-e2e="dm-new-conversation-nickname"]')?.innerText || '').trim(),
      avatar: e.querySelector('[data-e2e="dm-new-conversation-avatar"] img')?.getAttribute('src') || '',
    })));
    const before = all.size;
    for (const c of batch) if (c.convId && !all.has(c.convId)) all.set(c.convId, { ...c, isGroup: !c.convId.startsWith('0:1:') });
    still = all.size === before ? still + 1 : 0;
    await scrollList(page);
  }
  return [...all.values()];
}

async function openConversation(page, convId) {
  const item = page.locator(`${ITEM}[data-conv-id="${convId.replace(/"/g, '')}"]`).first();
  await scrollList(page, true);
  for (let round = 0, still = 0, last = ''; round < 70 && !(await item.count()); round++) {
    await scrollList(page);
    const key = `${await page.locator(ITEM).count()}|${await page.locator(ITEM).last().getAttribute('data-conv-id').catch(() => '')}`;
    if (key === last) { if (++still >= 3) break; } else still = 0;
    last = key;
  }
  if (!(await item.count())) throw new Error('Không tìm thấy cuộc trò chuyện này trong Tin nhắn TikTok (có thể đã bị xoá)');
  await item.scrollIntoViewIfNeeded();
  await item.click();
  const input = page.locator('[data-e2e="dm-new-input-editor"] [role="textbox"], [data-e2e="message-input-area"] [contenteditable="true"]').first();
  await input.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => { throw new Error('Không mở được khung chat (có thể không được phép nhắn tin với người này)'); });
  await page.waitForTimeout(700);
  return input;
}

// Gửi 1 tin cho 1 hội thoại (trang Tin nhắn đã mở)
export async function sendMessage(page, convId, text) {
  const input = await openConversation(page, convId);
  await input.click();
  await page.keyboard.insertText(text);
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  let left = (await input.innerText().catch(() => '')).trim();
  if (left) {
    await page.locator('[data-e2e="message-send"], [data-e2e="dm-new-send-btn"], [aria-label*="Gửi"], [aria-label*="Send"]').first().click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(1500);
    left = (await input.innerText().catch(() => '')).trim();
  }
  if (left) throw new Error('Đã gõ tin nhưng không bấm gửi được');
}
