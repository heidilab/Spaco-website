# Booking 鏡像入 Financial Master (2026-11-28)

Heidi asked (2026-11-28): since the site already talks to her OneDrive
Excel for receipts, can it fill in every booking and transaction and do
the month's 結算 too? Phase 1 of the answer: the site becomes the source
of truth for the Booking Details / Transaction half of each month sheet
and keeps it in sync; her existing Total / Profit / split formulas then
do the 結算 from the mirrored numbers.

## What it writes

Per branch, one Financial Master workbook (chosen separately from the
receipts workbook) and a first month. For every month sheet from that
month on (`NOV-2026`, …, up to 3 months ahead), on the lines between the
header and 「Total Expenses:」:

| Column (by header text) | Value |
|---|---|
| Date (A) | booking date, real Excel date |
| Time (B) | `19:00-00:00` |
| ppl (C) | guests (adults + 0.5 × children) |
| Rent / BBQ·Hotpot / Shisha / 到會 / Drinks | `salesCategoryBreakdown` (same as 匯出 Master); zero stays blank |
| 會員積分優惠 (I) | −(promo + points discount) |
| 信用卡手續費 (J) | card surcharge the customer paid |
| 加時/罰款 (K) | extensions + forfeited deposit |
| Total (L) | `=SUM(D:K)` — her own formula style |
| Date / Payment Methods / Amount (M–O) | one line per payment (`bookingTransactions`), her spelling 『Kpay』『FPS』; Amount is the gross received, card surcharge included (what the statement shows) |
| Total (P) | `=SUM(O7:O8)` when a booking has several payments |
| Vendor / Amount (Q/R) | the booking's own DR lines: channel commission, 『Kpay』 (actual from the statement) or 『Kpay (est.)』, 折扣優惠 |
| Source (S) | marketing channel label |
| Returned Deposit (T) | `depositRefund.amount` |
| Remarks (U) | payment notes / 過夜 / A+C; her text is kept when the site has none |
| SPACO ID (V) | booking id — how a line is found again |

Multi-line bookings are merged vertically per column (A–L, P, Q/R when
one DR line, S, T, U), like hers.

## Rules

- Lines carrying a booking id are the site's: rewritten in place, cleared
  (Total formula restored) when the booking leaves the month.
- A hand-typed booking line (Time filled, no id) with the same date and
  start time as a site booking is **taken over**. Since 2026-12-05 a
  hand-typed line on the same date whose start time is within 2 hours
  is taken over too, when it is the only candidate both ways (灣仔
  11-15 was typed 18:15 while the site said 18:00 and ended up twice).
  Any other hand-typed line is never touched and is reported
  (「手打對唔上 N 行」).
- Sales cells come from `monthCloseSales` — the same maths as the 月結
  page row — so a 自訂項目 (free-form custom item) lands in the column
  staff picked for it on the booking (`options.customCategory`, default
  guessed from its name), and anything else the five columns do not
  explain rides in 加時/罰款 instead of vanishing (2026-12-05).
- Receipt / expense lines (Vendor filled, no Time), fixed costs, the
  Total lines and the Profit / split formulas are never touched.
- Layout is top-down in date order. When the band is full, rows are
  inserted where the layout got stuck (`range/insert shift=Down` over
  A..V), so `SUM(R6:R40)` / `COUNTA(B6:B32)` style ranges below expand.
- Unchanged bookings cost nothing: cells are compared with what Graph
  returns before anything is written.

## Environments

Preview and production share Firestore, and the config doc
`system/onedrive_receipts` with it. Each mirror target stores the Vercel
environment it was chosen on (`env`); the cron only runs targets of its
own environment. So on `spaco-test.vercel.app` Heidi picks a **copy** of
a workbook and only the test site writes it; production ignores that
entry. Preview includes `isTest` bookings (same as the finance pages).

## Code

- `src/lib/bookingMirror.ts` — pure: `detectBookingLayout`, `analyzeBand`,
  `planBookingMirror` → `MirrorOp[]`, `bookingBlock`, `toMirrorBooking`.
  Tests: `bookingMirror.test.ts` (16).
- `src/lib/bookingMirrorSync.ts` — server: loads bookings (Admin SDK,
  branch via `finance.branchKey`), finance config, KPay statements,
  channel registry; plans each month; applies ops through Graph (merges
  packed in `$batch`, 20 per call); state in
  `system/onedrive_booking_mirror`.
- `src/lib/msgraph.ts` — `writeRangeFormulas`, `mergeRange`,
  `unmergeRange`, `graphBatch`, `rangeActionUrl`.
- Routes: `POST /api/onedrive/mirror-run` (「立即鏡像」, relays while
  `partial`), `GET /api/onedrive/mirror-preview?branchKey=` (dry run),
  `GET /api/cron/onedrive-booking-mirror` (`7,22,37,52 * * * *`, offset
  from the receipts cron so the two never write one workbook at once).
- Config: `/api/onedrive/config` accepts `bookingMirrorForBranch`
  `{ branchKey, excel: { itemId, name, path }, fromMonth }` and
  `clearBookingMirrorForBranch`.
- 後台 → 財務總覽 → OneDrive 連結 → section 4.

## Not in phase 1 (talk to Heidi)

- Profit-split percentages stay her formulas (Q44 `=Q43*30%` …); the
  site's per-month split config is not written.
- Writing is cron / button driven (≤ 15 min), not on every booking save.
- Her A-column date format and merged-cell borders are whatever the
  template rows carry; inserted rows inherit the row above.
- Verified against the real CWB / TST 2026-2027 workbooks offline (layout
  detection, placement). Live Graph writes verified 2026-11-29 on the
  test site against the COPY `Financial/For Test/(CWB)2026-2027 Financial
  Master.xlsx`: 10 NOV-2026 bookings written with ids, merges, `=SUM`
  formulas, hand row 14 (2026-11-21, not in the site) left alone, receipts
  and expenses untouched. First run stalled (one Vercel 60 s timeout per
  round) — fixed by a workbook session + 25 s per-call timeout + 8-merge
  batches. Second-run fixes: Source printed the raw channel id (`agent`)
  when no custom registry doc exists → built-in registry fallback (行家);
  Amount (O) now includes the card surcharge, like her hand entries.
- KPay fees: 『Kpay (est.)』 until the month's KPay statement is uploaded on
  月結 → KPay 對帳 (the same `month_closes/kpay-statement_*` docs); the next run
  (cron ≤ 15 min, or 立即鏡像) rewrites the line as 『Kpay』 with the actual
  fee. Matching: order ref → transaction no → same date + amount.
