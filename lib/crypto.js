// Mã hoá cookie TikTok (AES-256-GCM, khoá COOKIE_KEY trong biến môi trường) + token ngẫu nhiên.
import crypto from 'node:crypto';

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (n = 32) => crypto.randomBytes(n).toString('base64url');

function key() {
  const k = process.env.COOKIE_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(k)) throw new Error('COOKIE_KEY phải là 64 ký tự hex');
  return Buffer.from(k, 'hex');
}
export function encryptJson(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return ['c1', iv, c.getAuthTag(), ct].map((x) => (typeof x === 'string' ? x : x.toString('base64url'))).join('.');
}
export function decryptJson(s) {
  const [v, iv, tag, ct] = String(s).split('.');
  if (v !== 'c1') throw new Error('Sai định dạng cookie đã mã hoá');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8'));
}
