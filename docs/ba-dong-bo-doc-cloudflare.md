# BA: Đồng bộ vị trí và lịch sử đọc giữa các máy (Cloudflare Workers + D1 + KV)

Trạng thái: **đã triển khai P0–P5 (16/12/2026)**, chưa phát hành trong app. Ghi chú triển khai ở mục 14. Số liệu Cloudflare đọc từ tài liệu chính thức ngày 16/12/2026 (nguồn ở mục 13).

## Quyết định

| Chủ đề | Quyết định |
|---|---|
| Nơi lưu chung | **Cloudflare Workers** làm API, **D1** là nguồn dữ liệu gốc (mọi sự kiện đọc, vị trí, nhật ký), **KV** chỉ làm bộ nhớ đệm đọc nhiều/ghi ít (token thiết bị, mã ghép đôi, cấu hình). Không dùng Durable Objects. |
| Không bật đồng bộ | **Đồng bộ là tuỳ chọn** (chốt): không có mã mời / không đăng nhập thì app chạy y như hiện nay (đọc, đồng bộ thư viện và vị trí với Amazon, thống kê và ước lượng Kindle trên máy). Chỉ thiếu phần gửi sự kiện lên D1 và lịch sử chung giữa các máy. Bật sau vẫn được: lịch sử sẵn có trên máy được tải lên lúc đó (mục 7). |
| Amazon | Giữ nguyên việc đẩy vị trí lên Kindle (`push_reading_position`, 0.5.6). Cloud và Amazon chạy **song song, độc lập**: cái này lỗi không chặn cái kia. |
| Đơn vị ghi | **Chốt: từng trang** (thời gian dừng trên trang, vị trí vào/ra), gom thành **phiên đọc**. Lưu dạng **cột gọn** (khoảng 150 byte/dòng, mục 5.1). Thống kê ngày/tuần/năm được tính lại từ các trang này, giống nhau trên mọi máy. |
| Người dùng | **Sẵn sàng cho nhiều người ngay từ đầu** (chốt): hiện chỉ bạn dùng, sau sẽ có người khác. Mọi bảng có `user_id`; `user_id` chỉ lấy từ token, không bao giờ từ dữ liệu máy gửi lên. Một Worker + một D1 dùng chung cho mọi người (mục 8.9). |
| Danh tính | **Mã mời + mã khôi phục** (chốt, mục 8.9.2). Bạn (owner) tạo mã mời; người được mời nhập mã để có tài khoản và nhận **mã khôi phục** 12 từ để cất. Thêm máy khi còn máy cũ: **ghép đôi** mã 8 ký tự/QR. Mất hết máy: nhập mã khôi phục. Không phụ thuộc Google hay email. Mỗi máy có token riêng, thu hồi được. |
| Hạ tầng | Chạy trên **tài khoản Cloudflare của bạn**, gói Free đủ khi chỉ có bạn (mục 9) và tới khoảng 180 người đọc mỗi ngày (mục 8.9.3). Lên Paid ($5/tháng) **trước khi mời rộng**, hoặc khi cần CPU dài hơn 10 ms/yêu cầu, Time Travel 30 ngày. |
| Ngoại tuyến | Mọi thứ ghi vào **hàng đợi trên máy** trước (SQLite), gửi khi có mạng. Đọc sách không bao giờ chờ mạng. |
| Nhịp gửi lên D1 | **Hàng đợi trên máy, gửi theo lô mỗi 1 phút** (chốt): mỗi lần lật trang ghi vào hàng đợi (outbox SQLite); cứ 60 s gửi cả lô (≤ 100 sự kiện) lên Worker. Gửi sớm khi rời app, đưa app xuống nền, đóng sách. Mỗi sự kiện và mỗi yêu cầu mang **`device_id`**. Không cần hàng đợi phía server (mục 8.7). |
| Vai trò KV | **Không** nằm trên đường gửi dữ liệu đọc. Chỉ giữ token máy (đệm xác thực), mã ghép đôi, cấu hình. Gần như chỉ ghi khi đăng nhập/ghép đôi, nên không chạm giới hạn 1.000 lần ghi/ngày dù nhiều người dùng. Lý do ở mục 8.2. |
| Tên chương | **Không gửi** (chốt). Chỉ gửi số thứ tự chương; tên hiển thị lấy từ file sách trên máy. |
| Mở sách | Máy khác đọc mới hơn → **hỏi** "Chuyển tới?" (chốt), giống Kindle. |
| Vị trí tức thời | **Không cần** (chốt): trễ tối đa khoảng 1 phút là đủ, không dùng Durable Objects. |
| Kéo về | **Mỗi 60 s** khi app đang hiện trên màn hình (chốt), cộng khi mở app, mở sách, bấm Đồng bộ. Không kéo khi app ở nền. |
| Tên miền | `*.workers.dev` mặc định (chốt). |
| Thứ tự ưu tiên số liệu | **Có dữ liệu đo trong D1 thì dùng D1** (chốt). Chỉ khi không có (đọc trên máy Kindle vật lý, app Kindle) mới ước lượng như cách cũ. Ước lượng của nhiều máy cho cùng ngày + sách: giữ số lớn hơn (mục 6.4, 7). |
| Thống kê | Tính **trên D1** từ bảng tổng theo ngày `daily_stat` (cập nhật cùng lô ghi), trả qua `/v1/stats/*`; app vẫn tính được khi ngoại tuyến (mục 8.8). |

## 1. Bối cảnh và vấn đề

Hiện tại (0.5.6), PC và Android **không chia sẻ lịch sử đọc**:

- Số phút đo trong trình đọc (`reading_log`, nguồn `app`) chỉ nằm trong SQLite của máy đó. Máy kia chỉ thấy vị trí Kindle trên Amazon nhích lên rồi **ước lượng** số phút (`stats.rs` `estimate_from_positions`), ghi vào ngày nó kiểm tra. Kết quả: lịch, chuỗi ngày, số phút khác nhau giữa hai máy (ví dụ ngày 15/12: PC 44′, Android không có gì).
- Vị trí chỉ đi qua Amazon. Nếu việc đẩy lên Amazon hỏng (như trước 0.5.6 với tài liệu Send to Kindle chưa có sidecar) thì máy kia không bao giờ biết.
- Thư viện và trình đọc luôn ưu tiên vị trí đã lưu trên chính máy đó (`db.rs` `list_library`: `COALESCE(rp.fraction, r.percent)`), nên vị trí mới hơn từ máy khác bị bỏ qua.

Mục tiêu:

1. **Cùng một lịch sử đọc** trên mọi máy: cùng phút, cùng ngày, cùng chuỗi, cùng huy hiệu.
2. **Vị trí đọc theo kịp** giữa các máy trong vài giây (qua cloud), đồng thời vẫn đẩy lên Kindle như hiện nay.
3. Ghi lại **từng trang đọc bao lâu**, kèm bối cảnh (cỡ chữ, thiết bị, giờ trong ngày…) để có thống kê sâu hơn: tốc độ đọc, chương đọc lâu nhất, giờ đọc hay nhất.

Không phải mục tiêu (bản đầu): đồng bộ highlight/ghi chú (Amazon đã làm), đồng bộ file sách EPUB tự thêm, nhiều người dùng, giao diện web.

## 2. Hiện trạng trong code

| Thành phần | Nơi | Dùng lại / thay đổi |
|---|---|---|
| Đo thời gian đọc | `Reader.tsx` (`lastInput`, `pending`, `IDLE_MS` = 3 phút, `FLUSH_MS` = 60 s) → `log_reading` | Giữ cách đo "thời gian hoạt động" (bỏ quãng rảnh > 3 phút, chỉ tính khi cửa sổ hiện). Thêm cắt theo **trang**. |
| Nhật ký ngày | `stats.rs` bảng `reading_log (day, asin, source, slot, seconds, positions, merged)` | Trở thành **bảng tính sẵn** dựng lại từ dữ liệu cloud + dữ liệu chưa gửi. Mọi màn thống kê hiện có (`period.rs`, `stats_summary`) đọc bảng này nên không phải viết lại. |
| Ngày đọc | `stats.rs` `day_and_slot_naive`: ngày bắt đầu lúc **04:00** giờ máy | Tính trên máy, theo múi giờ lúc đọc, rồi gửi kèm sự kiện (không để server tự tính). |
| Tiến độ đi tới | `Reader.tsx` `progressAcc`: chỉ bước tiến < 1 % mới tính là đọc | Giữ nguyên quy tắc: nhảy mục lục, kéo thanh tiến độ, X-Ray **không** tính là đọc. |
| Vị trí trình đọc | bảng `reader_position (asin, cfi, fraction, updated_at)` | Gửi lên cloud; nhận vị trí máy khác. |
| Đẩy Kindle | `commands.rs` `push_reading_position` → `client::upload_reading_position` (guid từ file khi chưa có sidecar) | Giữ nguyên, chạy song song. Ghi kết quả (thành công/lỗi) vào sự kiện vị trí. |
| Ước lượng Kindle | `stats.rs` `kindle_obs`, `estimate_from_positions`, `amazon_days.rs` | Khi có cloud: ước lượng chỉ phần **không** được trình đọc của app nào phủ (mục 6.4), tránh đếm trùng giữa các máy. |
| Ghi tay, mục tiêu | `log_manual`, `paper_book`, `app_setting` (`goal_minutes`, `goal_books_year`) | Đồng bộ luôn (nhỏ, ít đổi). |
| Bí mật | `creds.rs` (keyring Windows / kho Android) | Lưu token đồng bộ cùng chỗ. |

## 3. Câu chuyện người dùng

| # | Câu chuyện | Tiêu chí chấp nhận |
|---|---|---|
| US1 | Tôi muốn bật đồng bộ trên máy đầu tiên. | Tài khoản → **Đồng bộ giữa các máy** → **Nhập mã mời**. Màn hình đồng ý (dữ liệu nào được lưu, ở đâu, xoá thế nào). App tạo tài khoản, đăng ký máy, rồi hiện **mã khôi phục** 12 từ: phải bấm "Tôi đã cất mã" (và nhập lại 2 từ ngẫu nhiên để chắc đã chép) mới tiếp tục. Lịch sử đọc sẵn có trên máy được tải lên (mục 7). |
| US2 | Tôi muốn thêm máy thứ hai. | Trên máy 1: **Thêm máy** → mã 8 ký tự + QR (hết hạn sau 10 phút). Trên máy 2: **Nhập mã ghép đôi** hoặc quét QR. Ghép xong ≤ 5 s; lịch sử từ cloud tải về và gộp với lịch sử sẵn có trên máy 2 mà không nhân đôi. |
| US3 | Đọc trên PC rồi mở cùng sách trên điện thoại, tôi muốn tiếp đúng chỗ. | Nếu cloud (hoặc Kindle) có vị trí **mới hơn** vị trí trên máy, khi mở sách hiện hộp "Bạn đọc tới trang X trên *PC* lúc 14:32. Chuyển tới?" (giống Kindle). "Để sau" không hỏi lại cho cùng vị trí đó. Khi đang đọc, vị trí lên D1 chậm nhất **khoảng 1 phút** (một lô); khi máy kia rời app hoặc đóng sách thì gửi ngay. Mở sách luôn hỏi D1. |
| US4 | Tôi muốn lịch, chuỗi ngày và số phút giống nhau trên mọi máy. | Sau khi đồng bộ, Thống kê trên PC và Android hiện **cùng** phút từng ngày, cùng chuỗi, cùng huy hiệu (sai lệch chỉ do dữ liệu chưa gửi, có chỉ báo "đang chờ gửi"). |
| US5 | Tôi muốn biết mình đọc mỗi trang/chương bao lâu. | Chi tiết sách → **Nhịp đọc**: thời gian theo chương, tốc độ (trang/giờ, từ/phút), trang dừng lâu nhất. |
| US6 | Tôi đọc lúc không có mạng. | Đọc bình thường; dữ liệu nằm trong hàng đợi; có mạng lại thì tự gửi. Không mất phút nào kể cả khi tắt app giữa chừng. |
| US7 | Kindle vẫn phải biết tôi đọc tới đâu. | Vị trí vẫn được đẩy lên Amazon như 0.5.6. Lỗi Amazon không ảnh hưởng cloud và ngược lại. |
| US8 | Tôi muốn thu hồi một máy bị mất. | Đồng bộ → danh sách máy (tên, nền tảng, lần cuối) → **Gỡ máy**: token máy đó hết hiệu lực trong khoảng một phút (bộ nhớ đệm KV, mục 8.2); trong lúc đó server vẫn từ chối ghi vì kiểm tra `revoked_at` trong D1 khi nhận sự kiện. |
| US9 | Tôi muốn tắt đồng bộ / xoá dữ liệu trên cloud. | **Tắt trên máy này** (giữ dữ liệu cloud), **Tải dữ liệu của tôi** (file JSON), hoặc **Xoá tài khoản và toàn bộ dữ liệu cloud** (xác nhận hai bước, nhập mã khôi phục; dữ liệu trên máy vẫn còn). |
| US10 | Tôi là người dùng mới, cài app lần đầu. | Nhập mã mời được gửi → tài khoản mới; không thấy bất kỳ dữ liệu nào của người khác. Không có mã thì app vẫn dùng như hiện nay (dữ liệu chỉ trên máy). |
| US11 | Tôi (owner) muốn mời người khác. | Tài khoản → **Mời người dùng** → tạo mã mời (ghi chú tên người được mời, hạn 7 ngày, dùng một lần) → chia sẻ. Danh sách mã: đã dùng / chưa dùng / hết hạn; huỷ được. |
| US12 | Tôi mất / đổi máy, không còn máy nào đăng nhập. | Cài app → **Khôi phục tài khoản** → nhập mã khôi phục 12 từ → có lại toàn bộ lịch sử. App đề nghị gỡ các máy cũ và **tạo mã khôi phục mới** (mã cũ hết hiệu lực). |
| US13 | Tôi muốn xem lại hoặc đổi mã khôi phục. | Không xem lại được (server chỉ giữ bản băm). Trên máy đã đăng nhập: **Tạo mã khôi phục mới** → mã cũ hết hiệu lực ngay. |

## 4. Luồng

### 4.1 Khi đang đọc

```
Lật trang
   └─► đóng "page_span" của trang vừa rời (+ device_id) ──► outbox (SQLite, ngay lập tức)
          ├─► mỗi 60 s, hoặc sớm hơn khi rời app / xuống nền / đóng sách:
          │      lấy ≤ 100 sự kiện ──► POST /v1/events (header X-Device-Id) ──► Worker
          │         └─► D1 batch (một giao dịch): page_span + daily_stat + book_position (vị trí cuối lô)
          │      thành công → xoá khỏi outbox; lỗi mạng → giữ, thử lại ở lô sau
          └─► song song, như 0.5.6: mỗi 60 s, rời app, đóng sách:
                 push_reading_position ──► Amazon sidecar
                 └─► kết quả Amazon (ok/lỗi) đi kèm sự kiện vị trí kế tiếp

Máy kia nhận khi: mở sách (hỏi D1), mở/quay lại app, bấm Đồng bộ,
và mỗi 60 s khi app đang hiện trên màn hình (GET /v1/changes; không có gì mới thì chỉ tốn một lần đọc index).
```

### 4.2 Khi mở sách

```
reader_start
   ├─ vị trí trên máy (reader_position)
   ├─ GET /v1/position/{book}  (D1, một dòng: luôn mới nhất)
   └─ kindle_furthest (Amazon)
         ▼
   chọn vị trí MỚI NHẤT theo thời điểm đọc (không phải xa nhất):
     - mới nhất là của máy này  → mở tại đó
     - mới nhất là của máy khác/Kindle và khác > 1 trang → hỏi "Chuyển tới?"
```

### 4.3 Khi mở app / bấm Đồng bộ

```
POST outbox còn lại ─► GET /v1/changes?since=<cursor> (theo trang, 500 dòng/lần)
   ─► ghi vào bảng cloud_* trên máy ─► dựng lại reading_log ─► Thống kê cập nhật
```

## 5. Thông tin nên lưu (gợi ý)

Nguyên tắc: lưu **sự kiện thô, chỉ thêm không sửa** (append-only), mỗi sự kiện có `id` do máy tạo (UUID v7, có thứ tự thời gian) để gửi lại bao nhiêu lần cũng không nhân đôi. Mọi con số thống kê là **dẫn xuất** từ sự kiện, nên đổi cách tính sau này không mất gì. **Không lưu nội dung sách** (không chữ, không đoạn trích).

### 5.1 Đoạn đọc trên một trang: `page_span` (quan trọng nhất)

Một dòng mỗi lần người đọc ở trên một trang rồi rời đi.

| Trường | Ví dụ | Vì sao cần |
|---|---|---|
| `id` | `0193f2…` (UUID v7) | Chống trùng khi gửi lại. |
| `session_id` | `0193f1…` | Gom thành phiên đọc. |
| `device_id` | `pc-7f3a` | Biết đọc trên máy nào; lọc khi trừ ước lượng. |
| `book_key` | `PDOC:328356BA…` hoặc `local:<sha256>` | Sách Amazon theo `cde_type:asin`; sách tự thêm theo hash nội dung (để hai máy nhận ra cùng một file). |
| `build` | `CR!CPPE3NY0…:E3D07144` | Vị trí Kindle tính theo bản sách; khác bản thì quy đổi qua `fraction`. |
| `started_at`, `ended_at` | `2026-12-16T07:21:04.120Z` | Giờ UTC từ máy. |
| `tz_offset_min` | `420` | Giờ địa phương lúc đọc (biểu đồ giờ trong ngày, đi du lịch). |
| `reading_day` | `2026-12-16` | Ngày đọc tính trên máy (cắt lúc 04:00 địa phương). Server không tự tính. |
| `active_ms` | `41000` | Thời gian **thật sự đọc** trên trang: trừ quãng rảnh > 3 phút, cửa sổ ẩn, popup từ điển mở quá lâu (tuỳ chọn). Có trần (ví dụ 10 phút/trang). |
| `loc_start`, `loc_end` | `135104`, `135910` | Vị trí Kindle đầu/cuối trang (theo `build`). Ra số "vị trí" đã đọc, so được với ước lượng Kindle. |
| `frac_start`, `frac_end` | `0.2739`, `0.2755` | Tiến độ 0..1, dùng khi khác bản sách. |
| `cfi` | `epubcfi(/6/10!/4/10/2/6…)` | Mở lại đúng chỗ trên trình đọc app. |
| `section` | `5` | Thời gian theo chương. Chỉ số thứ tự: **không gửi tên chương**; tên hiển thị lấy từ file sách trên máy. |
| `page_in_section`, `pages_in_section` | `12`, `38` | Vị trí trong chương. |
| `chars_on_page` | `1840` | Tính từ/phút, ký tự/phút (đếm trên máy, không gửi chữ). |
| `entry` | `next` / `prev` / `jump` / `open` / `resume` | Phân biệt đọc tiếp, đọc lại, nhảy. Chỉ `next` tính là tiến độ. |
| `is_reread` | `false` | Trang đã đọc trước đó (vị trí ≤ xa nhất). Tính thời gian, không tính tiến độ. |
| `layout` | `{"font":18,"line":1.5,"flow":"paginated","theme":"sepia","w":1280,"h":720}` | Trang dài/ngắn phụ thuộc cỡ chữ và màn hình; cần để so tốc độ công bằng. |
| `input` | `key` / `click` / `swipe` / `wheel` | Thói quen lật trang (tuỳ chọn). |
| `app_ver`, `platform` | `0.6.0`, `windows` | Gỡ lỗi, lọc dữ liệu sai do một bản lỗi. |

**Dung lượng và số dòng** (ước tính, đo thật ở P0). Lưu `page_span` thành **cột số nguyên** (bảng `page_span`, mục 8.4) thay vì JSON: `book`, `device`, `session`, `layout` là số tham chiếu sang bảng nhỏ, `build` và `cfi` không lặp lại mỗi trang (chỉ có trong sự kiện vị trí).

| Cách lưu | Mỗi dòng (kể cả index) | D1 Free 500 MB | D1 Paid 10 GB |
|---|---|---|---|
| Cột gọn (đề xuất) | khoảng 150 byte | khoảng **3,3 triệu dòng** | khoảng **66 triệu dòng** |
| JSON đầy đủ | khoảng 1,1 KB | khoảng 450.000 dòng | khoảng 9 triệu dòng |

| Đọc mỗi ngày | Dòng/năm (trang + phiên + vị trí) | Dung lượng/năm (cột gọn) | Gói Free đầy sau |
|---|---|---|---|
| 1 giờ (khoảng 100 trang) | khoảng 40.000 | khoảng 6 MB | khoảng 80 năm |
| 2 giờ | khoảng 80.000 | khoảng 12 MB | khoảng 40 năm |
| 3 giờ | khoảng 120.000 | khoảng 18 MB | khoảng 27 năm |

Giới hạn thật trong ngắn hạn là **số dòng ghi mỗi ngày** của gói Free (100.000), không phải dung lượng: mỗi trang tốn khoảng 4–5 dòng ghi (mục 9), tức khoảng 20.000 trang/ngày **cho cả hệ thống** (mọi người dùng cộng lại, mục 8.9).

### 5.2 Phiên đọc: `reading_session`

Tạo khi mở sách, đóng khi đóng sách hoặc rảnh quá 3 phút. Trường: `id`, `device_id`, `book_key`, `started_at`, `ended_at`, `active_ms` (tổng), `pages` (số trang), `loc_start`, `loc_end`, `furthest_before`, `furthest_after`, `ended_by` (`close` / `idle` / `background` / `crash_recovered`). Là dẫn xuất từ `page_span` nhưng lưu sẵn để màn hình "phiên gần đây" và chuỗi ngày rẻ hơn.

### 5.3 Vị trí: `position_event`

Mỗi lần vị trí được "chốt" (theo nhịp 60 s, rời app, đóng sách, nhảy tới vị trí Kindle). Trường: `id`, `device_id`, `book_key`, `build`, `at`, `loc`, `frac`, `cfi`, `furthest_loc`, `source` (`reader` / `kindle_pull` / `status_push`), `amazon` (`ok` / `fail:<lý do>` / `skipped`, kèm `amazon_at`).

Bảng **`book_position`** (mỗi sách một dòng) là bản tổng hợp: vị trí **mới nhất** (theo `at`) và **xa nhất** (theo `furthest_loc`), máy nào, lúc nào. Khác nhau có chủ đích: mở sách dùng *mới nhất* (người đọc có thể quay lại đọc lại), thẻ tiến độ dùng *xa nhất* (như Kindle).

### 5.4 Nhật ký khác

| Bảng | Nội dung |
|---|---|
| `manual_entry` | Ghi tay (sách giấy): `id`, `reading_day`, `book_key` hoặc `paper_title`, `minutes`, `deleted`. |
| `kindle_estimate` | Phút **ước lượng** cho đọc trên Kindle ngoài app: `id`, `device_id` (máy đã ước lượng), `book_key`, `loc_from`, `loc_to`, `seconds`, `days[]`. Server chỉ giữ phần không trùng (mục 6.4). |
| `book_event` | `first_read`, `finished`, `status_changed` (trạng thái sách, ai đổi, lúc nào). |
| `setting` | `goal_minutes`, `goal_books_year`, `kindle_estimates` …: khoá–giá trị, thắng theo thời điểm sửa sau cùng. |
| `device` | `id`, `name` ("PC phòng làm việc"), `platform`, `app_ver`, `created_at`, `last_seen_at`, `revoked_at`. |

### 5.5 Có thể thêm sau

Thời gian mở từ điển / X-Ray / ghi chú trong lúc đọc (đọc "chủ động"); số highlight mỗi phiên; độ sáng, chế độ tối (giờ đọc đêm); pin, đang sạc (thói quen); lý do kết thúc phiên. Không lưu: vị trí địa lý, nội dung highlight, tiêu đề cửa sổ khác.

## 6. Quy tắc tính và gộp

1. **Phút đọc của một ngày** = tổng `active_ms` của `page_span` có `reading_day` đó (mọi máy) + ghi tay + ước lượng Kindle còn lại sau khi trừ trùng. Đây chính là `reading_log` hiện tại, chỉ khác nguồn.
2. **Hai máy đọc cùng lúc** (hiếm): cộng cả hai (đều là thời gian thật).
3. **Tiến độ** chỉ tăng với `entry = next` và bước < 1 %, giống hiện nay.
4. **D1 trước, ước lượng sau** (chốt): phút đọc **đo được** (có `page_span` trong D1, từ bất kỳ máy nào) luôn được dùng. Ước lượng chỉ dành cho đoạn sách **không** có dữ liệu đo, tức đọc trên máy Kindle vật lý hoặc app Kindle. Cụ thể: một khoảng vị trí `[loc_from, loc_to]` của sách đã được `page_span` (bất kỳ máy nào) phủ thì **không** ước lượng lại. Vì vị trí app đẩy lên Amazon (0.5.6), máy khác sẽ thấy Kindle "nhích" đúng đoạn app vừa đọc; quy tắc này loại bỏ nó. Chỉ một máy được ước lượng cho mỗi khoảng: ước lượng gửi lên kèm khoảng vị trí, server dùng `INSERT … ON CONFLICT` theo khoảng đã chuẩn hoá để giữ bản đầu tiên.
5. **Đồng hồ máy lệch**: dùng `started_at` của máy cho ngày đọc; server ghi thêm `received_at` để phát hiện lệch > 10 phút (cảnh báo trong nhật ký).
6. **Vị trí**: thắng theo `at` (mới nhất); `furthest` = lớn nhất. Không có xung đột sửa–sửa vì mọi thứ khác là thêm-không-sửa.
7. **Huy hiệu, chuỗi**: tính lại trên máy từ dữ liệu đã gộp (giữ code `stats.rs`), không lưu trên cloud.

## 7. Dữ liệu cũ

Lần bật đầu tiên trên mỗi máy, gửi lịch sử có sẵn dưới dạng sự kiện tổng hợp (`legacy_day`: `reading_day`, `book_key`, `source`, `slot`, `seconds`, `positions`, `device_id`), **không** chia ra trang. Gộp:

- Nguồn `app` của các máy khác nhau: cộng (là đọc thật trên từng máy).
- Nguồn `kindle` (ước lượng cho việc đọc **ngoài app**: máy Kindle, app Kindle): mỗi máy đã **tự đoán riêng** cho cùng một lần đọc, nên cộng lại sẽ thành gấp đôi. Ví dụ ngày 27/11 bạn đọc "Máu Bẩn" 30 phút trên máy Kindle; PC thấy vị trí nhích và đoán 25′, Android cũng thấy và đoán 30′. Thực tế chỉ có **một** lần đọc 30 phút. Quy tắc: (1) đoạn nào **có dữ liệu đo** của app (bất kỳ máy) thì bỏ ước lượng của đoạn đó; (2) phần còn lại, mỗi **ngày + sách** giữ **số lớn hơn** giữa các máy (30′), không cộng (55′). Không cần chọn máy nào làm gốc.
- Nguồn `manual` (ghi tay): giữ theo ngày + sách + tên, trùng thì giữ một.
- Có màn hình xem trước trước khi gộp: "PC: 214 ngày, Android: 32 ngày; 18 ngày cả hai cùng ước lượng → giữ số lớn hơn".

## 8. Kỹ thuật

### 8.1 Vì sao D1 làm nguồn gốc, KV chỉ làm đệm

- **KV nhất quán cuối cùng**: ghi xong có thể mất "60 giây hoặc hơn" mới thấy ở nơi khác; mỗi khoá ghi tối đa **1 lần/giây**; gói Free chỉ **1.000 lần ghi/ngày**. Chính tài liệu KV nói không hợp với thao tác nguyên tử hay giao dịch. → Không dùng cho sự kiện đọc.
- **D1** là SQLite: `batch()` chạy **trong một giao dịch**, lỗi thì không câu nào có hiệu lực; Free cho **100.000 dòng ghi/ngày**, 5 triệu dòng đọc/ngày, DB tối đa 500 MB; Time Travel khôi phục theo phút trong 7 ngày (Free) / 30 ngày (Paid).

### 8.2 Vai trò của KV

Dữ liệu đọc và vị trí **không** đi qua KV:

- KV **không phải Redis**: không có danh sách/hàng đợi, không có phép tăng nguyên tử, không giao dịch.
- Mỗi khoá KV chỉ ghi được **1 lần/giây**; gói Free chỉ có **1.000 lần ghi KV/ngày** cho cả tài khoản.
- KV có thể chậm **"60 giây hoặc hơn"** mới thấy giá trị mới ở nơi khác. Cộng với lô 60 s, máy kia có thể nhận vị trí cũ tới 2 phút; D1 trả ngay giá trị mới nhất của lô cuối.

KV làm những việc **đọc nhiều, ghi rất ít**, nơi chậm một phút không sao:

| Khoá KV | Giá trị | Ghi khi | Đọc khi |
|---|---|---|---|
| `tok:{sha256(token)}` | `{user, device, revoked}` | Ghép đôi, gỡ máy | Mọi yêu cầu đọc (tránh truy vấn D1 để xác thực). Thay đổi có thể mất "60 giây hoặc hơn" mới tới mọi nơi, nên `POST /v1/events` kiểm tra thêm `revoked_at` trong D1. |
| `pair:{code}` | `{user, by_device}`, `expirationTtl` 600 s | Tạo mã ghép đôi | Nhập mã. |
| `cfg:app` | phiên bản tối thiểu, cờ tính năng | Tay (wrangler) | Mở app. |

Không dùng KV để chống gửi trùng: chống trùng bằng khoá chính `id` trong D1 (`INSERT … ON CONFLICT(id) DO NOTHING`).

Nếu sau này bỏ hẳn KV, mọi thứ vẫn chạy (D1 làm được hết), chỉ tốn thêm vài truy vấn D1 cho xác thực và thư viện.

### 8.3 API (Worker, JSON qua HTTPS, `Authorization: Bearer <token>`)

| Phương thức | Đường dẫn | Việc |
|---|---|---|
| `POST` | `/v1/register` | Mã mời + tên máy → kiểm mã (chưa dùng, chưa hết hạn) → tạo `user` + máy → trả **token** và **mã khôi phục** (chỉ trả một lần). Mã mời bị đánh dấu đã dùng trong **cùng giao dịch** D1. |
| `POST` | `/v1/recover` | Mã khôi phục + tên máy → đăng ký máy mới cho đúng người dùng → token. Tuỳ chọn: gỡ mọi máy cũ. |
| `POST` | `/v1/recovery/rotate` | (đã đăng nhập) Tạo mã khôi phục mới, mã cũ hết hiệu lực. |
| `POST`/`GET`/`DELETE` | `/v1/invites[/:id]` | (chỉ owner) Tạo / liệt kê / huỷ mã mời. |
| `POST` | `/v1/pair/start` | Tạo mã ghép đôi (KV, 10 phút). |
| `POST` | `/v1/pair/claim` | Máy mới nhập mã → token riêng. Giới hạn 5 lần/phút/IP bằng binding rate limit. |
| `POST` | `/v1/events` | Nhận tối đa 100 sự kiện (mọi loại). Trả `{accepted, duplicate, cursor}`. |
| `GET` | `/v1/changes?since=&limit=` | Sự kiện mới hơn `cursor` (số thứ tự server), theo trang. |
| `GET` | `/v1/position/:book` | Vị trí mới nhất + xa nhất của một sách (D1). |
| `GET` | `/v1/positions` | Vị trí mọi sách của người dùng (D1, một dòng mỗi sách), cho thư viện. |
| `GET` | `/v1/stats/daily?from=&to=` | Phút, số trang, vị trí theo ngày (và theo sách, nguồn, máy). |
| `GET` | `/v1/stats/hours?from=&to=` | Phút theo giờ trong ngày × thứ trong tuần (bản đồ nhiệt). |
| `GET` | `/v1/stats/book/:book` | Theo một sách: phút theo chương (số thứ tự), tốc độ, trang dừng lâu nhất, phiên. |
| `GET`/`DELETE` | `/v1/devices[/:id]` | Danh sách / gỡ máy. |
| `GET` | `/v1/export` | Toàn bộ dữ liệu của người dùng (JSON). |
| `DELETE` | `/v1/account` | Xoá tài khoản và mọi dữ liệu (cần token + mã khôi phục). |

### 8.4 D1 (phác thảo)

```sql
CREATE TABLE user    (id TEXT PRIMARY KEY,            -- UUID, không phải email
                      recovery_hash TEXT UNIQUE,       -- SHA-256 của mã khôi phục (mục 8.9.2)
                      recovery_rotated_at INTEGER, invited_by TEXT,
                      created_at INTEGER NOT NULL, deleted_at INTEGER, role TEXT NOT NULL DEFAULT 'user');
-- Mã mời: chỉ lưu bản băm. Dùng một lần, có hạn. Lưu trong D1 (không phải KV) vì "dùng một lần" cần nhất quán mạnh.
CREATE TABLE invite  (id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, note TEXT,
                      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
                      used_by TEXT, used_at INTEGER, revoked_at INTEGER);
CREATE TABLE device  (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, platform TEXT,
                      app_ver TEXT, token_hash TEXT UNIQUE NOT NULL,
                      created_at INTEGER, last_seen_at INTEGER, revoked_at INTEGER);
-- Mọi sự kiện, chỉ thêm. seq là con trỏ đồng bộ (tăng dần, do server cấp).
CREATE TABLE event   (seq INTEGER PRIMARY KEY AUTOINCREMENT,
                      id TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
                      kind TEXT NOT NULL,           -- session | position | manual | estimate | book_event | setting | legacy_day
                      book_key TEXT, reading_day TEXT, at INTEGER NOT NULL,
                      body TEXT NOT NULL,           -- JSON của sự kiện (mục 5)
                      received_at INTEGER NOT NULL);
CREATE INDEX event_user_seq ON event(user_id, seq);
CREATE TABLE book_position (user_id TEXT, book_key TEXT, latest TEXT, furthest TEXT, updated_at INTEGER,
                      PRIMARY KEY (user_id, book_key));
-- Trang đọc: cột số gọn (khoảng 150 byte/dòng), không JSON. Không đi qua bảng event.
CREATE TABLE book    (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, book_key TEXT NOT NULL, UNIQUE (user_id, book_key));
CREATE TABLE layout  (id INTEGER PRIMARY KEY, spec TEXT UNIQUE NOT NULL);   -- dùng chung, không có dữ liệu cá nhân
CREATE TABLE page_span (seq INTEGER PRIMARY KEY AUTOINCREMENT,
                      id BLOB UNIQUE NOT NULL,      -- UUID v7, 16 byte
                      user_id TEXT NOT NULL, device INTEGER NOT NULL, book INTEGER NOT NULL,
                      session BLOB, reading_day INTEGER,  -- 20261216
                      started_at INTEGER, active_ms INTEGER,
                      loc_start INTEGER, loc_end INTEGER, section INTEGER,
                      page INTEGER, pages INTEGER, chars INTEGER,
                      entry INTEGER, reread INTEGER, layout INTEGER, tz INTEGER);
CREATE INDEX page_span_user_seq ON page_span(user_id, seq);
-- Tổng theo ngày, cập nhật trong cùng batch với page_span (UPSERT cộng dồn).
CREATE TABLE daily_stat (user_id TEXT, reading_day INTEGER, book INTEGER, source TEXT, device INTEGER, hour INTEGER,
                      seconds INTEGER NOT NULL DEFAULT 0, pages INTEGER NOT NULL DEFAULT 0, positions INTEGER NOT NULL DEFAULT 0,
                      PRIMARY KEY (user_id, reading_day, book, source, device, hour));
```

Ghi chú từ tài liệu D1:

- Tối đa **100 tham số** mỗi câu: đừng dồn 100 sự kiện vào một `INSERT` nhiều dòng; dùng **một `batch()` gồm 100 câu `prepare().bind()`**. Một `batch` tính là một truy vấn trong giới hạn 50 truy vấn/lần gọi (Free).
- Mỗi index cộng thêm một dòng ghi. `page_span` có 2 index: `UNIQUE(id)` (chống trùng) và `(user_id, seq)` (kéo về theo người dùng).
- D1 xử lý tuần tự từng truy vấn trên một database: đủ cho vài máy của một người.
- `event.body` lưu JSON cho các loại ít dòng (vị trí, phiên, ghi tay…) để thêm trường mới không cần đổi bảng. `page_span` là loại nhiều dòng nhất nên dùng cột gọn.
- Kéo thay đổi về: `GET /v1/changes` trả cả `event` và `page_span` mới hơn con trỏ của từng bảng.

### 8.5 Trên máy (Rust + React)

- Bảng mới: `sync_outbox (id, kind, body, created_at, tries, last_error)`, `cloud_event` (bản sao sự kiện đã nhận), `sync_state (cursor, device)`.
- Kéo về: một bộ hẹn giờ 60 s chạy khi cửa sổ đang hiện (`document.visibilityState === "visible"`), dừng khi app xuống nền.
- `Reader.tsx`: theo dõi trang hiện tại; khi `relocate` sang trang khác, đóng `page_span` (thời gian hoạt động trên trang, theo cùng quy tắc rảnh 3 phút) và gọi `record_page_span`. Lệnh này chỉ ghi outbox (kèm `device_id`). Một tác vụ nền trong Rust gửi outbox **mỗi 60 s** theo lô ≤ 100, và gửi ngay khi rời app / xuống nền / đóng sách. Vị trí Kindle giữ nhịp 60 s / rời app / đóng sách như 0.5.6.
- `device_id`: tạo một lần khi ghép đôi (UUID), lưu cùng token trong keyring; gửi trong header `X-Device-Id` và trong từng sự kiện. Server kiểm tra nó khớp với token.
- Mất điện, tắt app ngang: span đang mở được lưu tạm mỗi 15 s; mở lại thì khôi phục (`ended_by = crash_recovered`).
- `reading_log` dựng lại từ `cloud_event` + outbox chưa gửi, sau mỗi lần kéo về.
- Mạng: gọi Worker từ Rust (`reqwest`, đã dùng cho Amazon), không từ webview.

### 8.6 Dự án Worker

Thư mục mới `sync-worker/` (TypeScript), `wrangler.jsonc` (Cloudflare khuyên dùng JSON cho dự án mới):

```jsonc
{
  "name": "pntome-sync",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "d1_databases": [{ "binding": "DB", "database_name": "pntome", "database_id": "<id>", "migrations_dir": "migrations" }],
  "kv_namespaces": [{ "binding": "CACHE", "id": "<id>" }],
  "ratelimits": [{ "name": "PAIR_LIMIT", "namespace_id": "1001", "simple": { "limit": 5, "period": 60 } }],  // chống dò mã ghép đôi / mã mời / mã khôi phục (khoá = IP cho các endpoint chưa đăng nhập); thêm một binding khác giới hạn mỗi người dùng (khoá = user_id)
  "triggers": { "crons": ["17 3 * * *"] }
}
```

Cron hằng ngày: dọn mã ghép đôi hết hạn, cảnh báo máy lâu không thấy, (về sau) nén `page_span` quá 2 năm thành tổng theo ngày. Bí mật (nếu cần) đặt bằng `wrangler secret put`, không đưa vào `vars`.

### 8.7 Hàng đợi: trên máy hay trên Cloudflare? Dịch vụ kiểu Redis

Cloudflare không có Redis. Ba dịch vụ gần nhất và một lựa chọn bên ngoài:

| Dịch vụ | Giống Redis ở chỗ | Khác / giới hạn chính (tài liệu 16/12/2026) | Gói Free |
|---|---|---|---|
| **Durable Objects** | Gần Redis nhất: một đối tượng **đơn luồng**, lưu trữ **nhất quán mạnh**, có giao dịch, giữ trạng thái trong bộ nhớ, **alarm** để hẹn giờ chạy (ví dụ xả lô mỗi 60 s). Tài liệu gợi ý dùng để "gom và tổng hợp dữ liệu trước khi lưu". | Bộ nhớ trong bị xoá khi đối tượng ngủ, nên dữ liệu phải ghi xuống SQLite của nó. Alarm chạy ít nhất một lần, có thể trễ tới một phút khi bảo trì. Soft limit 1.000 yêu cầu/giây/đối tượng. | Có (loại SQLite): 100.000 yêu cầu/ngày, 100.000 dòng ghi/ngày, 5 GB. |
| **Queues** | Hàng đợi tin nhắn: gửi từng tin, consumer nhận **theo lô** (≤ 100 tin, chờ tối đa **60 s** `max_batch_timeout`) rồi ghi D1 một lần. | Giao **ít nhất một lần** (có thể trùng, phải chống trùng bằng `id`). Tài liệu đã đọc không nói có giữ thứ tự. Gói Free giữ tin 24 giờ. Mỗi tin tốn 3 thao tác. | Có: 10.000 thao tác/ngày (khoảng 3.300 tin). |
| **KV** | Khoá–giá trị. | Không có danh sách, phép tăng, giao dịch; nhất quán chậm "60 giây hoặc hơn"; 1 lần ghi/giây/khoá. Chỉ hợp làm bộ nhớ đệm. | 1.000 lần ghi/ngày. |
| **Upstash Redis** (bên thứ ba) | Redis thật, gọi qua HTTP bằng `@upstash/redis`, Cloudflare có hướng dẫn tích hợp. | Thêm một nhà cung cấp, một tài khoản và một bí mật nữa. | Theo Upstash. |

Ba phương án cho "gom 1 phút rồi đẩy lô":

| Phương án | Luồng | Ưu | Nhược |
|---|---|---|---|
| **A. Hàng đợi trên máy (đề xuất)** | Máy ghi outbox SQLite → mỗi 60 s gửi lô → Worker → D1 batch. | Đơn giản nhất; vẫn cần outbox để đọc ngoại tuyến nên **không thêm thành phần nào**; chống trùng bằng `id`; một yêu cầu/phút. | Máy kia thấy vị trí trễ tối đa khoảng 1 phút khi cả hai cùng mở (rời app/đóng sách thì gửi ngay). |
| B. Cloudflare Queues | Máy gửi từng trang → Worker `send()` → Queue → consumer lô 60 s → D1. | Gom lô ở server, kể cả khi nhiều máy cùng gửi. | Vẫn phải có outbox trên máy cho ngoại tuyến; nhiều yêu cầu hơn (mỗi trang một); trùng tin; Free chỉ khoảng 3.300 tin/ngày; vị trí nằm trong hàng đợi không ai đọc được cho tới khi xả. |
| C. Durable Object | Máy gửi từng trang (hoặc lô) → DO giữ **vị trí mới nhất** (đọc được ngay, nhất quán mạnh) + đệm các trang → alarm 60 s xả lô vào D1. | Vị trí **tức thời** giữa các máy; giống cách dùng Redis làm bộ đệm ghi. | Phức tạp nhất; thêm một lớp lưu trữ phải theo dõi; vẫn cần outbox. |

Chốt: **A**. Vị trí trễ tối đa khoảng 1 phút là đủ, nên không dùng Durable Objects (C). Queues (B) không đem lại gì thêm khi máy đã tự gom lô.

### 8.8 Thống kê lấy từ D1

Có, và nên làm: D1 có dữ liệu của **mọi máy**, nên đây là nơi duy nhất trả được thống kê đúng cho cả hai.

- Bảng `daily_stat` (ngày × sách × nguồn × máy × giờ) được **cộng dồn trong cùng batch** khi nhận `page_span`, nên đọc thống kê chỉ quét vài trăm dòng tổng, không quét hàng chục nghìn trang (rẻ về "dòng đọc").
- Ước lượng Kindle (cho đọc ngoài app) cũng ghi vào `daily_stat` với `source = 'kindle'`, sau khi áp quy tắc mục 6.4.
- App gọi `/v1/stats/*` khi có mạng, lưu bản sao vào `reading_log` trên máy; ngoại tuyến thì tính từ bản sao + outbox chưa gửi. Chuỗi ngày và huy hiệu tiếp tục tính trên máy từ các con số này (code `stats.rs` giữ nguyên).
- Thống kê mới có được nhờ dữ liệu từng trang: phút theo **máy** (PC/điện thoại), **bản đồ nhiệt** giờ × thứ, **tốc độ** (trang/giờ, ký tự/phút) theo sách và theo thời gian, **thời gian theo chương** (số thứ tự, tên lấy trên máy), **trang dừng lâu nhất**, tỉ lệ **đọc lại**, độ dài **phiên** trung bình.
- Ví dụ truy vấn (phút theo ngày trong tháng):

```sql
SELECT reading_day, SUM(seconds) / 60 AS minutes, SUM(pages) AS pages
FROM daily_stat WHERE user_id = ?1 AND reading_day BETWEEN ?2 AND ?3
GROUP BY reading_day ORDER BY reading_day;
```

### 8.9 Nhiều người dùng

#### 8.9.1 Cô lập dữ liệu

- Mọi bảng có `user_id` (trừ `layout`, không chứa dữ liệu cá nhân). Mọi khoá chính, index và truy vấn bắt đầu bằng `user_id`.
- Worker lấy `user_id` **chỉ từ token** (`tok:` trong KV → D1). Thân yêu cầu không có trường `user_id`; nếu có thì bỏ qua.
- Một hàm truy cập dữ liệu duy nhất trong Worker luôn thêm `WHERE user_id = ?`; test tự động: người dùng B không đọc/ghi được dữ liệu của A bằng bất kỳ endpoint nào.
- `id` sự kiện là UUID do máy tạo, nên trùng giữa hai người là không thực tế; dù vậy `ON CONFLICT(id) DO NOTHING` chỉ bỏ qua khi cùng `user_id` (nếu khác người thì từ chối và ghi nhật ký).

#### 8.9.2 Đăng nhập: mã mời + mã khôi phục (chốt)

Đã cân nhắc đăng nhập Google và mã qua email; chọn **mã mời + mã khôi phục** vì không phụ thuộc dịch vụ ngoài, server không giữ email hay danh tính nào, và người dùng là nhóm do bạn mời.

**Ba loại mã:**

| Mã | Ai tạo | Dạng | Dùng để | Hạn | Server lưu |
|---|---|---|---|---|---|
| **Mã mời** | Owner | 10 ký tự Base32 không dễ nhầm (bỏ 0/O, 1/I/L), ví dụ `K7QM-2XPA-9H` | Tạo tài khoản mới | 7 ngày, một lần | SHA-256 trong bảng `invite` (D1) |
| **Mã khôi phục** | Server, lúc tạo tài khoản | 12 từ từ danh sách 2.048 từ (khoảng 132 bit), ví dụ `river-lamp-…` | Lấy lại tài khoản khi **không còn máy nào** | Đến khi đổi | SHA-256 trong `user.recovery_hash` |
| **Mã ghép đôi** | Máy đã đăng nhập | 8 ký tự + QR | Thêm máy khi **còn** máy cũ | 10 phút, một lần | KV `pair:` với `expirationTtl` 600 s |

**Luồng:**

```
Owner: Mời người dùng ──► POST /v1/invites ──► mã mời ──(Zalo, tin nhắn)──► Người được mời
Người được mời: Nhập mã mời ──► POST /v1/register
   ──► D1 batch: kiểm invite (chưa dùng, chưa hết hạn) → tạo user → tạo device → đánh dấu invite đã dùng
   ──► trả token (cất vào keyring) + mã khôi phục 12 từ (hiện MỘT lần, bắt xác nhận đã chép)
Mất hết máy: Khôi phục tài khoản ──► POST /v1/recover (mã 12 từ) ──► token máy mới
   ──► đề nghị gỡ máy cũ + tạo mã khôi phục mới
```

**Tài khoản đầu tiên (owner):** chưa có ai để tạo mã mời, nên mã mời đầu tiên được tạo bằng lệnh `wrangler d1 execute` (chèn bản băm của một mã do bạn tự chọn, `role = 'owner'` khi dùng). Sau đó mọi mã mời đều tạo trong app.

**Vì sao băm SHA-256 là đủ:** mã khôi phục 132 bit và mã mời 50 bit (kèm hạn 7 ngày, giới hạn số lần thử) là bí mật ngẫu nhiên, không phải mật khẩu người tự đặt, nên không cần hàm băm chậm (vốn tốn CPU, dễ vượt 10 ms của gói Free).

**Chống dò mã:** `/v1/register`, `/v1/recover`, `/v1/pair/claim` giới hạn 5 lần/phút theo IP (binding rate limit; giới hạn theo từng nơi và gần đúng, đủ cho mục đích này). Sai 20 lần trong một giờ với cùng mã mời thì huỷ mã đó.

**Giảm rủi ro mất mã khôi phục** (nhược điểm lớn nhất):

- Bắt xác nhận đã chép (nhập lại 2 từ ngẫu nhiên) ngay khi tạo.
- Nhắc trong app sau 7 ngày và khi chỉ còn một máy: "Bạn đã cất mã khôi phục chưa?"
- Nút **Lưu vào trình quản lý mật khẩu** / **Lưu file** (PC) bên cạnh nút sao chép.
- **Owner hỗ trợ thủ công**: khi người dùng mất cả mã lẫn máy, owner (sau khi tự xác minh người đó qua kênh riêng) tạo **mã khôi phục thay thế** cho đúng tài khoản đó bằng `wrangler d1 execute`. Bản đầu không có giao diện cho việc này.

Không dùng tài khoản Amazon làm danh tính: Worker không tự kiểm được, và **không bao giờ** gửi thông tin đăng nhập Amazon của người dùng lên server.

#### 8.9.3 Sức chứa của một Worker + một D1

Mỗi người dùng đọc 1 giờ/ngày tạo khoảng 200 yêu cầu, 550 dòng ghi D1 và 6 MB/năm.

| Giới hạn | Gói Free | Đủ cho khoảng | Workers Paid ($5/tháng) | Đủ cho khoảng |
|---|---|---|---|---|
| Yêu cầu Worker | 100.000/ngày | 500 người | 10 triệu/tháng (+ $0,30/triệu) | 1.600 người, sau đó trả thêm |
| D1 dòng ghi | 100.000/ngày | **180 người** (giới hạn chặt nhất) | 50 triệu/tháng (+ $1/triệu) | 3.000 người, sau đó trả thêm |
| D1 dung lượng | 500 MB/DB | khoảng 80 người-năm | 10 GB/DB (không tăng được) | khoảng 1.600 người-năm |
| D1 tốc độ | Một DB xử lý tuần tự từng truy vấn | 1.000 người đang đọc ≈ 17 lô/giây, còn xa giới hạn | như Free | như Free |

Khi vượt: (1) lên Paid; (2) chia người dùng ra nhiều D1 theo `user_id` (mỗi DB 10 GB, mỗi tài khoản tới 1 triệu DB trên Paid); hoặc (3) chuyển sang một Durable Object (SQLite) cho mỗi người dùng. Thiết kế có `user_id` ở mọi nơi nên cả hai cách đều không phải đổi định dạng dữ liệu.

Lưu ý gói Free: hết hạn mức ngày thì **mọi người dùng** cùng bị chặn tới 00:00 UTC (dữ liệu vẫn nằm an toàn trong outbox trên máy). Nên đặt cảnh báo và lên Paid trước khi mời rộng.

#### 8.9.4 Quyền riêng tư và vận hành

- **Đồng ý trước khi bật**: màn hình nói rõ lưu gì (vị trí, thời gian đọc theo trang, ASIN; không có nội dung sách, tên chương, email), lưu ở đâu (Cloudflare, tài khoản của bạn), xoá thế nào.
- **Chính sách quyền riêng tư** (một trang tĩnh) trước khi có người dùng khác.
- **Tải dữ liệu** (`GET /v1/export`) và **xoá tài khoản** (`DELETE /v1/account`: xoá mọi dòng của `user_id` theo từng khúc 1.000 dòng, như tài liệu D1 khuyên). Time Travel của D1 vẫn giữ bản cũ 7–30 ngày: nêu điều này trong chính sách.
- **Chống lạm dụng**: giới hạn tần suất theo `user_id`, tối đa 100 sự kiện và 256 KB mỗi lô, tối đa 10 máy mỗi người.
- **Quản trị**: cột `role` (`owner` cho bạn); bản đầu quản trị bằng `wrangler d1 execute`, chưa cần trang quản trị.

## 9. Chi phí cho một người dùng (2–3 máy)

Giả định: đọc 1 giờ/ngày, khoảng 100 trang, **gửi lô mỗi 1 phút**, mở app 10 lần/ngày.

| Hạng mục | Mỗi ngày | Gói Free cho phép |
|---|---|---|
| Yêu cầu Worker | khoảng 60 (một lô/phút khi đọc) + 30 (kéo/mở sách/thống kê) + 60–120 (kéo mỗi phút khi app hiện, 1–2 giờ/ngày) ≈ 150–210 | 100.000/ngày |
| D1 dòng ghi | mỗi trang: `page_span` + 2 index + `daily_stat` (UPSERT) ≈ 4–5; mỗi lô thêm `book_position` → khoảng 550 | 100.000/ngày |
| D1 dòng đọc | khoảng vài nghìn (kéo thay đổi theo index) | 5.000.000/ngày |
| KV ghi | gần 0 (chỉ khi đăng nhập / ghép đôi) | 1.000/ngày |
| KV đọc | khoảng 200 (xác thực + thư viện) | 100.000/ngày |
| Dung lượng D1 | khoảng 6 MB/năm (cột gọn) | 500 MB/DB |

Kết luận: **gói Free đủ**. Một lô 1 phút khoảng 1–3 trang (đọc bình thường), nên mỗi yêu cầu nhẹ, xa giới hạn **10 ms CPU/yêu cầu** của gói Free (thời gian chờ D1 không tính CPU). Lô lớn chỉ xuất hiện khi gửi bù sau lúc mất mạng: chia lô 50 và đo ở P0. Nếu vẫn chạm giới hạn: Workers Paid $5/tháng (CPU mặc định 30 s, 10 triệu yêu cầu/tháng).

## 10. Giai đoạn

| Giai đoạn | Nội dung | Khối lượng ước tính |
|---|---|---|
| P0 | Spike: dựng Worker + D1 + KV, migrations có `user_id`, mã mời + đăng ký + mã khôi phục + ghép đôi (mục 8.9.2), `POST /v1/events`, `GET /v1/changes`; test cô lập dữ liệu giữa hai người dùng; đo CPU của lô 100 sự kiện trên gói Free. | 3–4 ngày |
| P1 | **Vị trí**: `position_event` + `book_position`, hỏi "Chuyển tới?" khi mở sách (gộp cloud + Kindle + máy), thẻ sách dùng *xa nhất*. Song song đẩy Amazon như 0.5.6. Sửa luôn lỗi "thư viện luôn ưu tiên vị trí máy này". | 3–4 ngày |
| P2 | **Lịch sử**: `page_span`, `reading_session`, outbox gửi lô mỗi phút, `daily_stat` + `/v1/stats/daily`, kéo về, dựng lại `reading_log`; nhập dữ liệu cũ (mục 7); màn hình Đồng bộ (máy, trạng thái, chờ gửi). | 5–7 ngày |
| P3 | Ước lượng Kindle không trùng (mục 6.4), ghi tay, mục tiêu, cài đặt. | 2–3 ngày |
| P4 | **Nhịp đọc**: thời gian theo chương, tốc độ, trang dừng lâu; nén dữ liệu cũ bằng cron. | 3–4 ngày |
| P5 | **Mở cho người khác**: màn hình đồng ý, chính sách quyền riêng tư, tải dữ liệu, xoá tài khoản, giới hạn theo người dùng, cảnh báo hạn mức, cân nhắc lên Paid. | 2–3 ngày |

## 11. Rủi ro

| Rủi ro | Cách giảm |
|---|---|
| Đếm trùng giữa phút đo được và phút ước lượng Kindle | Quy tắc phủ vị trí (mục 6.4) + test với dữ liệu thật của hai máy. |
| Mất dữ liệu khi tắt app ngang | Outbox ghi trước, span đang mở lưu tạm 15 s/lần. |
| Token bị lộ | Chỉ lưu `sha256(token)` trên server; token trong keyring; gỡ máy được. Không dùng IP để định danh. |
| KV chậm nhất quán | KV không giữ vị trí hay dữ liệu đọc; chỉ token, mã ghép đôi, cấu hình. |
| Gói Free: 10 ms CPU | Đo ở P0; lô nhỏ hơn hoặc Paid $5. |
| Mã sách (ASIN) lên cloud | Cloud chỉ có ASIN, không có tên sách hay tên chương (đã chốt); tên hiển thị lấy trên máy. |
| Người dùng mất cả mã khôi phục lẫn mọi máy | Xác nhận đã chép, nhắc định kỳ, lưu vào trình quản lý mật khẩu; owner cấp mã thay thế thủ công (mục 8.9.2). |
| Dò mã mời / mã khôi phục | Mã ngẫu nhiên đủ dài, giới hạn số lần thử theo IP, mã mời có hạn và tự huỷ khi bị dò. |
| Lộ dữ liệu giữa người dùng | `user_id` chỉ từ token; một lớp truy cập dữ liệu; test cô lập ở P0 (mục 8.9.1). |
| Một người dùng làm cạn hạn mức Free của mọi người | Giới hạn theo `user_id`; cảnh báo hạn mức; lên Paid trước khi mời rộng (mục 8.9.3). |
| Nghĩa vụ với dữ liệu người khác | Đồng ý, chính sách, tải/xoá dữ liệu (mục 8.9.4). |
| Tắt app ngang trước khi lô được gửi | Outbox nằm trong SQLite nên không mất; lần mở sau gửi tiếp. Chỉ trễ, không mất. |
| Cloudflare đổi giới hạn/giá | Số liệu trong tài liệu này đọc ngày 16/12/2026; kiểm tra lại trước P0. Trang KV mâu thuẫn về dung lượng gói Paid (bảng giới hạn ghi "không giới hạn", trang giá ghi 1 GB kèm phí vượt) — không ảnh hưởng vì KV chỉ chứa vài KB. |
| Trạng thái "beta/GA" của read replication D1 và binding rate limit không ghi rõ trong tài liệu đã đọc | Không cần read replication ở quy mô này; rate limit chỉ dùng cho ghép đôi, có thể thay bằng đếm trong D1. |

## 12. Đã chốt

Đã chốt ngày 16/12/2026: hiện chỉ bạn dùng nhưng thiết kế **nhiều người dùng** ngay từ đầu (`user_id` ở mọi bảng); đồng bộ là tuỳ chọn; **mã mời + mã khôi phục** để có/lấy lại tài khoản; ghép đôi bằng mã/QR cho máy sau; lưu từng trang; không gửi tên chương; mở sách thì hỏi; tên miền `*.workers.dev`; hàng đợi trên máy, gửi lô mỗi 1 phút kèm `device_id`; D1 trước, ước lượng chỉ khi không có dữ liệu đo; thống kê lấy từ D1; không cần vị trí tức thời (không Durable Objects); kéo về mỗi 60 s khi app hiện.

Không còn câu hỏi mở. Bước tiếp theo: spike P0.

## 13. Nguồn (đọc ngày 16/12/2026)

- D1: [Limits](https://developers.cloudflare.com/d1/platform/limits/) · [Pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [Worker API](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [Read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/) · [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) · [SQL statements](https://developers.cloudflare.com/d1/sql-api/sql-statements/)
- KV: [How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/) · [Limits](https://developers.cloudflare.com/kv/platform/limits/) · [Pricing](https://developers.cloudflare.com/kv/platform/pricing/) · [Write](https://developers.cloudflare.com/kv/api/write-key-value-pairs/) · [Read](https://developers.cloudflare.com/kv/api/read-key-value-pairs/)
- Queues: [Pricing](https://developers.cloudflare.com/queues/platform/pricing/) · [Limits](https://developers.cloudflare.com/queues/platform/limits/) · [Batching, retries](https://developers.cloudflare.com/queues/configuration/batching-retries/) · [Configure](https://developers.cloudflare.com/queues/configuration/configure-queues/) · [Delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
- Durable Objects: [Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Limits](https://developers.cloudflare.com/durable-objects/platform/limits/) · [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) · [Storage API](https://developers.cloudflare.com/durable-objects/api/storage-api/) · [What are Durable Objects](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/) · [Upstash](https://developers.cloudflare.com/workers/databases/third-party-integrations/upstash/)
- Workers: [Limits](https://developers.cloudflare.com/workers/platform/limits/) · [Pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) · [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) · [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) · [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## 14. Ghi chú triển khai (16/12/2026)

Mã nguồn: `sync-worker/` (Worker, D1, test), `app/src-tauri/src/sync.rs` (hàng đợi, gửi/kéo, lệnh), `app/src/sync/` (đo từng trang, màn hình Đồng bộ, Nhịp đọc). Worker chạy ở `https://pntome-sync.pnote-sync.workers.dev`, D1 `pntome` (APAC), KV `CACHE`.

Khác với thiết kế ban đầu, có lý do:

| Điểm | Thiết kế | Triển khai | Vì sao |
|---|---|---|---|
| Mã ghép đôi | KV `pair:` | Bảng D1 `pair_code` | KV có thể chậm "60 giây hoặc hơn" mới thấy khoá mới ở nơi khác, ghép đôi sẽ hỏng ngẫu nhiên; D1 nhất quán ngay và đánh dấu "đã dùng" trong cùng giao dịch. |
| Vai trò KV | token, mã ghép đôi, cấu hình | Chỉ đệm token cho các yêu cầu đọc | Mọi ghi đều kiểm tra token trong D1, nên gỡ máy có hiệu lực ngay với việc ghi. |
| Khoá sách | `EBOK:…`, `PDOC:…` | Chính khoá thư viện của app (`asin`, `paper:sách-giấy`, `local-…`, `kindle:app`) | Khớp `reading_log` trên máy, không cần ánh xạ. |
| Mã khôi phục | 12 từ / 2.048 từ (132 bit) | 12 từ / 256 từ (96 bit) | Danh sách tự soạn, từ ngắn dễ chép; 96 bit vẫn không thể dò khi có giới hạn 5 lần/phút. |
| Thống kê trên máy | gọi `/v1/stats/*` rồi dựng lại `reading_log` | Dữ liệu của máy khác về bảng `remote_log`; `stats::read_log` gộp `reading_log` + `remote_log` | Mọi màn thống kê, chuỗi, huy hiệu, wrap đọc qua `read_log` nên dùng được ngay, kể cả khi ngoại tuyến. `/v1/stats/*` dùng cho Nhịp đọc và có sẵn cho sau này. |
| Sự kiện vị trí | mỗi lần chốt | Cùng nhịp đẩy Kindle: mỗi 60 s, khi rời app, khi đóng sách | Vị trí theo từng trang đã nằm trong `page_span`; `position` chỉ cần cho "mới nhất/xa nhất". |
| Gộp ước lượng Kindle | giữ số lớn hơn | Như thiết kế, làm ở cả server (`/v1/stats/daily`) và trên máy (`one_estimate_per_book`); thêm: ước lượng trừ phần vị trí mà app trên máy khác đã đọc (`read_elsewhere`) | "D1 trước, ước lượng sau". |
| Lịch sử cũ | tải lên khi bật | Tải lên **một lần cho mỗi tài khoản** trên mỗi cài đặt | Bật lại đồng bộ không gửi trùng các ngày đã gửi theo từng trang. |

Đo trên Worker thật (gói Free, giới hạn 10 ms CPU): lô 100 trang tối đa 5 ms CPU, kéo 600 dòng 6 ms, thống kê 1 ms.

Kiểm thử: 20 test Worker (cô lập người dùng, gửi lại không trùng, mã dùng một lần, khôi phục, gỡ máy, nén dữ liệu cũ); 4 test Rust (gộp `remote_log`, một ước lượng mỗi ngày/sách, lưu thay đổi một lần); 1 test đầu cuối hai máy với Worker chạy thật (`cargo test --lib end_to_end -- --ignored`, xem `sync-worker/README.md`).

Chưa làm: cảnh báo khi gần hết hạn mức gói Free; thử trên app thật (PC và Android) với tài khoản thật.
