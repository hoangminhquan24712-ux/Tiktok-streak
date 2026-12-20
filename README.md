# 🔥 Giữ chuỗi TikTok — chạy trên Vercel

Web cho nhiều người dùng: mỗi người đăng nhập TikTok của mình (mã QR hoặc tài khoản + mật khẩu), tick chọn bạn bè/nhóm, hệ thống tự gửi tin mỗi ngày để giữ chuỗi 🔥. Dữ liệu lưu trên Supabase (project **Tim**, schema `giu_chuoi`).

## Cấu trúc

| Đường dẫn | Việc |
|---|---|
| `public/index.html` | Giao diện web |
| `api/app.js` | Toàn bộ API (1 Vercel Function). Đăng nhập/tải bạn bè/gửi tin chạy Chromium ngay trong function, tối đa 5 phút |
| `api/schedule.js` | Lịch tự gửi — Vercel Schedules gọi mỗi 15 phút (function riêng tư, không có URL công khai) |
| `lib/` | Chromium + TikTok, Postgres, mã hoá cookie, giờ |
| `vercel.json` | Vùng `fra1` (gần Supabase), thời gian chạy 300 giây, lịch, chuyển `/api/*` về `api/app.js` |

## Deploy (bạn tự làm)

1. **Đưa code lên GitHub** (repo riêng tư). File `.gitignore` đã chặn `.env.local` và `node_modules`.
2. Vào **vercel.com → Add New → Project** → chọn repo đó → *Framework Preset*: **Other** → để trống Build Command.
3. Mục **Environment Variables**: thêm 3 biến, chép **giá trị từ file `.env.local`** trên máy này:
   - `DATABASE_URL` — kết nối Supabase (role `giu_chuoi`, chỉ có quyền trong schema `giu_chuoi`)
   - `COOKIE_KEY` — khoá mã hoá cookie TikTok (giữ bí mật, mất khoá = mọi người phải đăng nhập lại)
   - `APP_TZ` — `Asia/Ho_Chi_Minh` (giờ dùng cho lịch gửi và đồng hồ trên web)
4. Bấm **Deploy**. Xong vào tab **Schedules** của project để thấy lịch `giu-chuoi` chạy mỗi 15 phút.

Không dùng GitHub thì có thể cài Vercel CLI rồi chạy `vercel` trong thư mục này, sau đó `vercel env add` 3 biến trên và `vercel --prod`.

## Giới hạn của gói Hobby

- Mỗi lượt đăng nhập (quét QR + xác minh) tối đa **5 phút**.
- Lịch chạy mỗi **15 phút** và có thể lệch tới 15 phút → đặt 20:00 thì tin được gửi trong khoảng 20:00–20:30.
- Mỗi lượt lịch ≤ 5 phút: ai chưa kịp gửi sẽ được lượt 15 phút sau gửi tiếp; lỗi thì thử lại tối đa 3 lần/ngày.
- Máy chủ Vercel là IP trung tâm dữ liệu → TikTok có thể hay bắt xác minh hơn, hoặc chặn. Dùng tài khoản phụ để thử trước.

## Chạy thử ở máy

```bash
npm install
npm run dev     # http://localhost:3100 (dùng .env.local)
```
