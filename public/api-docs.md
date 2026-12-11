# 生徒用 JSON API 仕様（api-docs.md）

> Music Lesson Studio（講師）生徒画面 `public/student.html` が呼び出す JSON API の仕様。
> 実装は `src/server.js`（別ワーカー担当）が行う。本書は画面側の期待する契約（contract）。
> すべて JSON。認証は Cookie セッション（未ログイン時は `401 {"error":"UNAUTHENTICATED"}`）。
> エラー形式は共通: `{ "error": "<ERROR_CODE>" }`。
> 残数の計算は `src/projections/remaining.js` / `booking.js` のプロジェクションに一致させること（両画面一致・未払い分は3区分に数えない）。

---

## 1. GET /api/me — ログイン中の自分

```json
{
  "studentId": "s001",
  "displayName": "山田 太郎",
  "minutesPlan": [60, 120],
  "nextConfirmed": { "reservationId": "r100", "datetime": "2025-07-10T18:00:00+09:00", "minutes": 60 },
  "restrictions": { "type": "NONE" | "UNPAID_HOLD" | "SUSPENDED", "reason": "6月分未入金のため新規予約停止中" }
}
```

## 2. GET /api/me/remaining — 残数3区分

3区分 = ①これから予約できる（bookable）②予約済み（reserved）③未消化の合計（remainingTotal）。60分・120分は別商品・別残数。**未払い分はどの区分にも数えない**（サーバ側で除外）。

```json
{
  "asOf": "2025-07-01T12:00:00+09:00",
  "products": {
    "60": {
      "bookable": 2,
      "reserved": 1,
      "remainingTotal": 3,
      "candidates": 3,
      "desiredCount": 4,
      "details": [
        { "grantId": "g011", "expiresOn": "2025-07-31", "origin": "monthly|carryover|extra", "expiredWithin": false }
      ],
      "excludedUnpaid": 1,
      "notes": ["未払い分1回は3区分に含まれません（入金確認後に加算）"]
    },
    "120": { "bookable": 0, "reserved": 0, "remainingTotal": 0, "candidates": 0, "desiredCount": 0, "details": [], "excludedUnpaid": 0, "notes": [] }
  }
}
```

- `candidates` = 提出済み候補件数（残数に数えない・参考表示）。
- `desiredCount` = 希望回数（候補件数と別記録）。

## 3. GET /api/me/bookings — 確定枠・申請中一覧

```json
{
  "confirmed": [
    {
      "reservationId": "r100",
      "minutes": 60,
      "datetime": "2025-07-10T18:00:00+09:00",
      "status": "CONFIRMED",
      "freeCancel": {
        "canFreeCancel": true,
        "deadline": "2025-07-08T17:00:00+09:00",
        "reason": "授業2日前17:00まで無料取消可"
      },
      "changeFree": { "isFree": true, "judgedAt": "2025-07-01T12:00:00+09:00", "note": "変更申請の無料可否は申請時刻で判定" }
    }
  ],
  "pending": [
    {
      "applicationId": "a200",
      "minutes": 60,
      "status": "SUBMITTED",
      "candidates": [ { "candidateId": "c1", "datetime": "2025-07-12T10:00:00+09:00" } ],
      "submitDeadline": "2025-07-08T17:00:00+09:00",
      "canWithdraw": true
    }
  ]
}
```

- `freeCancel.canFreeCancel` は「17時超に確定した枠は無料取消不可」を事前表示するために必須。
- 変更（§5）の前にこの `changeFree` を提示する。

## 4. POST /api/bookings — 予約申請（候補提出）

```json
// リクエスト
{ "minutes": 60, "candidates": ["2025-07-12T10:00:00+09:00", "2025-07-13T10:00:00+09:00"] }
// 成功 201
{ "applicationId": "a201", "status": "SUBMITTED", "candidates": 2 }
// エラー例: {"error":"DEADLINE_PASSED"} {"error":"NO_BOOKABLE_REMAINING"} {"error":"TOO_MANY_CANDIDATES"}
```

- 候補は通常3〜10件（1〜2件も可、サーバで上限検証）。申請だけでは残数を確保しない。
- 締切: 授業2日前 17:00（日本時間暦日）まで。

## 5. POST /api/bookings/{reservationId}/change — 確定枠の変更申請

```json
// リクエスト
{ "candidates": ["2025-07-17T18:00:00+09:00"] }
// 成功 201
{ "applicationId": "a202", "status": "SUBMITTED", "changeId": "ch300",
  "note": "変更先が確定するまで元予約は有効保持されます" }
```

- 無料可否は申請時刻で判定（画面は申請前に `changeFree` を表示）。

## 6. DELETE /api/bookings/{reservationId} — 確定枠の取消

```json
// 成功 200
{ "reservationId": "r100", "status": "CANCELLED", "ticketRestored": true,
  "restoredGrantId": "g011", "restoredTo": "元の種類・商品・期限（新期限を付けない）" }
// 無料取消期限超過: {"error":"FREE_CANCEL_DEADLINE_PASSED","deadline":"2025-07-08T17:00:00+09:00"}
```

## 7. DELETE /api/applications/{applicationId}/candidates/{candidateId} — 候補の撤回

```json
// 成功 200 { "applicationId": "a200", "candidates": 2 }
// 消化なし。撤回済み・処理済みは撤回不可: {"error":"ALREADY_PROCESSED"}
```

## 8. GET /api/me/invoices — マイ請求・入金履歴

```json
{
  "invoices": [
    {
      "invoiceId": "inv2025-06-s001",
      "targetMonth": "2025-06",
      "items": [ { "description": "60分×4回", "amount": 40000 } ],
      "amount": 40000,
      "paymentMethod": "bank_transfer|card|convenience",
      "payment": { "status": "PAID|UNPAID|PENDING", "paidOn": "2025-06-28", "receiptId": "rc001" }
    }
  ],
  "payments": [
    { "paymentId": "p001", "invoiceId": "inv2025-06-s001", "amount": 40000, "paidOn": "2025-06-28", "method": "bank_transfer" }
  ],
  "unpaid": { "exists": true, "amount": 40000, "targetMonth": "2025-07", "restrictionNote": "5日23:59までにご入金ください（6日0時から受講・新規予約停止）" }
}
```

## 9. GET /api/me/notify-guide — 通知案内メタ（任意）

```json
{ "iosStepsRequired": true, "pushEndpoint": "POST /api/me/push-subscribe" }
```

## 10. POST /api/me/push-subscribe — PWA 通知購読登録

```json
// リクエスト: PushSubscription JSON（ブラウザ pushManager.subscribe の結果）
{ "subscription": { "endpoint": "https://...", "keys": { "p256dh": "...", "auth": "..." } } }
// 成功 200 { "ok": true }
```

- iOS はホーム画面追加済み PWA かつタップ起点の `Notification.requestPermission()` のみ有効（Safari タブでは不可）。画面側は5手順案内でこれを保証する。

---

### 共通注意（server.js 実装者へ）

1. 残数3区分は `projectRemaining`（remaining.js）の `bookable / reserved / consumed` 集計に一致させる。未払い分は 3区分に加算しない（`excludedUnpaid` で別示）。
2. 締切判定は `booking.js` の `freeCancelDeadline` / `approvalDeadline`（JST 暦日・授業2日前17:00 / 23:59）を使う。
3. 生徒トップの「次の確定予約」は `confirmedForStudent` の CONFIRMED のみ。SUBMITTED/APPROVED は確定扱いにしない。
4. 変更は元予約を変更先確定まで有効保持（一体処理）。取消の復元は元の種類・商品・期限。
