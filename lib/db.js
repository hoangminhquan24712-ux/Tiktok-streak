// Kết nối Postgres (Supabase project "Tim") qua pooler, xác thực SSL bằng CA của Supabase.
import pg from 'pg';
import { SUPABASE_CA } from './ca.js';

let pool = null;
export function db() {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Thiếu biến môi trường DATABASE_URL');
  pool = new pg.Pool({
    connectionString: url,
    ssl: { ca: SUPABASE_CA, servername: new URL(url).hostname, rejectUnauthorized: true },
    max: 3,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (e) => console.error('DB:', e.message));
  return pool;
}
export const q = async (sql, params = []) => (await db().query(sql, params)).rows;
export const one = async (sql, params = []) => (await q(sql, params))[0] || null;
