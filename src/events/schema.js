// >>> BLOCK header type=header
'use strict';
// 講師 音楽教室システム — イベント型定義
// 正本は append-only JSONL。SQL DB は使用しない。
// 個人情報（氏名・連絡先・声・録音）はマスタ側に分離し、イベントは参照IDのみ（マスタ分離方式A）。

/**
 * 共通イベントエンベロープ:
 * {
 *   eventId:   string  — 一意ID（ULID等。移行取込みの冪等化にも使用）
 *   type:      string  — 下記 EVENT_TYPES のいずれか
 *   occurredAt: string — ISO8601 発生時刻
 *   actor:     string  — 操作者（生徒ID / 'teacher' / 'system' 等）
 *   reason:    string  — 理由（必須・空文字不可）
 *   idempotencyKey?: string — 決済事業者トランザクションID 等。同キーの2回目追加は拒否
 *   payload:   object  — 型ごとのデータ。個人情報は参照IDのみ
 * }
 */

const EVENT_TYPES = {
  // --- 残数系 ---
  GRANT: 'GRANT',             // 残数付与（入金確認後）
  RESERVE: 'RESERVE',         // 予約確保（確定予約）
  RELEASE: 'RELEASE',         // 予約解放・固定枠解放
  CONSUME: 'CONSUME',         // 受講による消化
  EXPIRE: 'EXPIRE',           // 失効

  // --- 契約・料金系 ---
  ENROLL: 'ENROLL',           // 入会
  PLAN_CHANGE: 'PLAN_CHANGE', // プラン変更
  RESUME: 'RESUME',           // 復帰
  RE_ENROLL: 'RE_ENROLL',     // 再入会
  SUSPEND: 'SUSPEND',         // 休会
  WITHDRAW: 'WITHDRAW',       // 退会

  // --- 請求・支払系 ---
  INVOICE: 'INVOICE',         // 請求
  PAYMENT: 'PAYMENT',         // 入金
  PAYMENT_FAILED: 'PAYMENT_FAILED', // 引落失敗
  ADJUST: 'ADJUST',           // 調整（Q04: 実施済み分の差し引き等）

  // --- 返金系 ---
  REFUND_REQUEST: 'REFUND_REQUEST', // 返金申請（Q06: 申請/完了/失敗に分離）
  REFUND_COMPLETE: 'REFUND_COMPLETE',
  REFUND_FAILED: 'REFUND_FAILED',

  // --- 請求・領収系（invoicing 拡張） ---
  INVOICE_REBILL: 'INVOICE_REBILL',       // 再請求（Q17: 元請求へ紐づく新請求イベント。payload.rebillOf = 元invoiceId）
  INVOICE_CANCELLED: 'INVOICE_CANCELLED', // 請求取消（誤請求・二重請求の訂正）
  RECEIPT_ISSUED: 'RECEIPT_ISSUED',       // 領収書データ発行（Q22: 宛名スナップショットはマスタ側参照IDのみ。PII は刻まない）

  // --- 予約申請系（残数に数えない） ---
  SLOT_PROPOSE: 'SLOT_PROPOSE', // 候補提出
  SLOT_APPLY: 'SLOT_APPLY',     // 申請中

  // --- 予約エンジン系（設計_予約エンジン.md §6） ---
  RESERVATION_SUBMITTED: 'RESERVATION_SUBMITTED',           // 生徒が候補提出（残数に数えない）
  RESERVATION_WITHDRAWN: 'RESERVATION_WITHDRAWN',           // 未承認候補の撤回
  RESERVATION_APPROVED: 'RESERVATION_APPROVED',             // 先生承認（一部可）
  RESERVATION_CONFIRMED: 'RESERVATION_CONFIRMED',           // 確定予約（承認後/講師直接/変更先）
  RESERVATION_CHANGE_REQUESTED: 'RESERVATION_CHANGE_REQUESTED', // 変更申請（元予約は有効保持）
  RESERVATION_CANCELLED: 'RESERVATION_CANCELLED',           // 取消（生徒/変更/学校都合）
  RESERVATION_CANCELLED_FEE: 'RESERVATION_CANCELLED_FEE',   // 締切後取消（1回消化）
  LESSON_EXECUTED_UNCONFIRMED: 'LESSON_EXECUTED_UNCONFIRMED', // 実施済み・未確認
  LESSON_EXECUTED: 'LESSON_EXECUTED',                       // 実施確定（個別/一括）
  LESSON_NO_SHOW: 'LESSON_NO_SHOW',                         // 無連絡15分超（1回消化）
  LESSON_TEACHER_ABSENT: 'LESSON_TEACHER_ABSENT',           // 先生都合（消化せず同長振替）
  LATE_NOTICE_RECORDED: 'LATE_NOTICE_RECORDED',
  FRUIT_QUOTA_SET: 'FRUIT_QUOTA_SET', // フルーツ別・月の定員（例: 今月スイカは2つまで）
  // @why: [2026-12-13] ユーザー指摘「分子が入れられない」— 消化数（分子）は予約から自動計算するだけだと、
  //   電話受付・外部サイト・体験などの「システム外で消化した枠」を反映できない。手動の消化数を
  //   別イベントとして持つ（自動計算は消さず、合算して表示・上限判定する）。
  FRUIT_USAGE_SET: 'FRUIT_USAGE_SET', // フルーツ別・月の手動消化数（外部受付など）
  GAVE_UP: 'GAVE_UP',         // 予約断念の記録（実証移植: 事務がフォローできるように残す）             // 事前連絡（手動フラグ・Q13 仮採用）
  CLOSURE_REGISTERED: 'CLOSURE_REGISTERED',                 // 休業日登録
  CLOSURE_HANDLED: 'CLOSURE_HANDLED',                       // 休業影響分の選択一括処理
  SLOT_GENERATED: 'SLOT_GENERATED',                         // 固定枠生成（冪等キー付き）
  // @why: [2026-12-13] ユーザー指示「固定枠だが、生徒を選んでからビシバシと決めるほうがわかりいい」。
  //   先生が生徒を選んで枠を決める運用を第一級に扱うため、決定の取り消し（枠を空きに戻す）を
  //   イベントとして持つ。決定＝SLOT_GENERATED、取消＝SLOT_RELEASED（履歴は消さず打ち消す）。
  SLOT_RELEASED: 'SLOT_RELEASED',                           // 固定枠の取り消し（枠を空きに戻す）
  // --- 固定枠MAP・振替候補（設計方針02・03） ---
  SLOT_AVAILABILITY_SET: 'SLOT_AVAILABILITY_SET',           // 講師の枠状態（open=受入可 / closed=未開放・空き / ng=NG）
  STUDENT_NG_SET: 'STUDENT_NG_SET',                         // 生徒のNG（自分の都合の悪い日時。振替候補から外す目印）
  STUDENT_NG_CLEARED: 'STUDENT_NG_CLEARED',                 // 生徒NGの解除
  EXPIRY_CARRYOVER_ISSUED: 'EXPIRY_CARRYOVER_ISSUED',       // 繰越発行（上限チェック付）
  EXPIRY_LOST: 'EXPIRY_LOST',                               // 失効（期限切れ/上限超過）

  // --- 通知系（§3.4: 3層通知。記録のみ・他の状態を書き換えない） ---
  NOTIFICATION_QUEUED: 'NOTIFICATION_QUEUED',   // 通知案件キューイング（冪等キー: notify:<notificationId>）
  NOTIFICATION_SENT: 'NOTIFICATION_SENT',       // 1層の送信成功
  NOTIFICATION_FAILED: 'NOTIFICATION_FAILED',   // 1層の送信失敗（記録のみ。予約/決済は取り消さない）
  NOTIFICATION_RETRIED: 'NOTIFICATION_RETRIED', // 再送キューからの再試行（attempt を記録）

  // --- 認証系（教室で運用できる本人確認。秘密はマスタ側にだけ置き、イベントには参照IDのみ） ---
  JOIN_CODE_ISSUED: 'JOIN_CODE_ISSUED',   // 参加コード発行（単回・短命。コード自体はイベントに書かない）
  JOIN_CODE_USED: 'JOIN_CODE_USED',       // 参加コードの使用（ログイン成立）
  DEVICE_APPROVED: 'DEVICE_APPROVED',     // 端末の承認（2台目以降は先生の承認が要る）
  DEVICE_REVOKED: 'DEVICE_REVOKED',       // 端末の失効（紛失・共用PCの取り消し）
  AUTH_EPOCH_BUMPED: 'AUTH_EPOCH_BUMPED', // 全端末ログアウト（署名トークンを一括失効）
  // @why: [2026-12-13] 予約用の入場 QR（金額を持たない別系統）。決済の QR と混ぜないことを型でも表す。
  //   チケット自体（署名値）はイベントに書かない。発行・入場の事実だけを残す。
  QR_TICKET_ISSUED: 'QR_TICKET_ISSUED',   // 入場チケットの発行（予約用・15分・単回）
  QR_ENTRY_OK: 'QR_ENTRY_OK',             // 入場チケットでのログイン成立
  // @why: [2026-12-13] 「先生がログインできない」の切り分けに毎回時間を使った（サーバ側は 200 なのに
  //   画面では失敗、等）。試行の結果だけを残す（パスワードは絶対に書かない）。原因の追跡に使う。
  LOGIN_OK: 'LOGIN_OK',             // ログイン成立（role とホストのみ）
  LOGIN_FAILED: 'LOGIN_FAILED',     // パスワード不一致
  LOGIN_THROTTLED: 'LOGIN_THROTTLED', // 試行過多（429）

  // --- Google Calendar 連携系（§3.4: 一方向反映の記録のみ。予約・残数は書き換えない） ---
  GOOGLE_SYNCED: 'GOOGLE_SYNCED',       // 反映成功（Google event ID を記録 → 冪等化の正本）
  GOOGLE_SYNC_FAILED: 'GOOGLE_SYNC_FAILED', // 反映失敗（要確認イベント。再反映可・予約は不変）
};

// 全型一覧
const ALL_TYPES = new Set(Object.values(EVENT_TYPES));

// 型ごとの必須 payload キー（最小限の検証。個人情報は ID 参照のみ許可）
const REQUIRED_PAYLOAD = {
  [EVENT_TYPES.GRANT]:    { studentId: 'string', minutes: 'number', grantId: 'string', feeBasisId: 'string' },
  [EVENT_TYPES.RESERVE]:  { studentId: 'string', minutes: 'number', reservationId: 'string', grantId: 'string' },
  [EVENT_TYPES.RELEASE]:  { reservationId: 'string', grantId: 'string' },
  [EVENT_TYPES.CONSUME]:  { studentId: 'string', reservationId: 'string', grantId: 'string' },
  [EVENT_TYPES.EXPIRE]:   { grantId: 'string' },
  [EVENT_TYPES.ENROLL]:   { studentId: 'string', feeBasisId: 'string' }, // Q01: 未回答のため仮実装（料金基準IDの埋め方）
  [EVENT_TYPES.PLAN_CHANGE]: { studentId: 'string', feeBasisId: 'string' },
  [EVENT_TYPES.RESUME]:   { studentId: 'string', feeBasisId: 'string' },
  [EVENT_TYPES.RE_ENROLL]:{ studentId: 'string', feeBasisId: 'string' },
  [EVENT_TYPES.SUSPEND]:  { studentId: 'string' },
  [EVENT_TYPES.WITHDRAW]: { studentId: 'string' },
  [EVENT_TYPES.INVOICE]:  { studentId: 'string', invoiceId: 'string', month: 'string', amount: 'number' },
  [EVENT_TYPES.PAYMENT]:  { invoiceId: 'string', amount: 'number', providerTxId: 'string' },
  // PAYMENT は任意キー method（Q18: 'direct_debit'|'card'|'convenience'。切替は失敗後の新 PAYMENT 追加で表現し履歴を保持）
  [EVENT_TYPES.PAYMENT_FAILED]: { invoiceId: 'string' },
  [EVENT_TYPES.INVOICE_REBILL]: { studentId: 'string', invoiceId: 'string', month: 'string', amount: 'number', rebillOf: 'string' },
  [EVENT_TYPES.INVOICE_CANCELLED]: { invoiceId: 'string' },
  [EVENT_TYPES.RECEIPT_ISSUED]: { receiptId: 'string', invoiceId: 'string', studentId: 'string', amount: 'number' },
  [EVENT_TYPES.ADJUST]:   { studentId: 'string', targetInvoiceId: 'string' }, // Q04: 未回答のため仮実装
  [EVENT_TYPES.REFUND_REQUEST]:  { studentId: 'string', refundId: 'string', providerTxId: 'string' },
  [EVENT_TYPES.REFUND_COMPLETE]: { refundId: 'string', providerTxId: 'string' },
  [EVENT_TYPES.REFUND_FAILED]:   { refundId: 'string', providerTxId: 'string' },
  [EVENT_TYPES.SLOT_PROPOSE]:    { studentId: 'string', proposalId: 'string' },
  [EVENT_TYPES.SLOT_APPLY]:      { studentId: 'string', applicationId: 'string' },
  // --- 予約エンジン系（最小限の必須検証。個人情報は参照IDのみ） ---
  [EVENT_TYPES.RESERVATION_SUBMITTED]: { studentId: 'string', submissionId: 'string', candidateDatetimes: 'array', hopeCount: 'number' },
  [EVENT_TYPES.RESERVATION_WITHDRAWN]: { studentId: 'string', submissionId: 'string', candidateId: 'string' },
  [EVENT_TYPES.RESERVATION_APPROVED]:  { submissionId: 'string', approvedCandidateIds: 'array', partiallyApproved: 'boolean' },
  [EVENT_TYPES.RESERVATION_CONFIRMED]: { studentId: 'string', reservationId: 'string', minutes: 'number', datetime: 'string' },
  [EVENT_TYPES.RESERVATION_CHANGE_REQUESTED]: { studentId: 'string', reservationId: 'string', changeId: 'string', candidateDatetimes: 'array' },
  [EVENT_TYPES.RESERVATION_CANCELLED]: { studentId: 'string', reservationId: 'string', cancelReason: 'string' },
  [EVENT_TYPES.RESERVATION_CANCELLED_FEE]: { studentId: 'string', reservationId: 'string' },
  [EVENT_TYPES.LESSON_EXECUTED_UNCONFIRMED]: { reservationId: 'string' },
  [EVENT_TYPES.LESSON_EXECUTED]: { mode: 'string' },
  [EVENT_TYPES.LESSON_NO_SHOW]:  { reservationId: 'string' },
  [EVENT_TYPES.LESSON_TEACHER_ABSENT]: { reservationId: 'string', makeUpReservationId: 'string' },
  [EVENT_TYPES.LATE_NOTICE_RECORDED]:  { reservationId: 'string' },
  [EVENT_TYPES.CLOSURE_REGISTERED]: { closureId: 'string', date: 'string' },
  [EVENT_TYPES.CLOSURE_HANDLED]:    { closureId: 'string', reservationId: 'string', makeUpReservationId: 'string' },
  [EVENT_TYPES.SLOT_GENERATED]: { studentId: 'string', date: 'string', time: 'string', monthNth: 'number' },
  [EVENT_TYPES.SLOT_RELEASED]: { studentId: 'string', date: 'string', time: 'string' },
  [EVENT_TYPES.SLOT_AVAILABILITY_SET]: { status: 'string' }, // slotKey（date|time）は payload
  [EVENT_TYPES.STUDENT_NG_SET]: { studentId: 'string', datetime: 'string' },
  [EVENT_TYPES.STUDENT_NG_CLEARED]: { studentId: 'string', datetime: 'string' },
  [EVENT_TYPES.EXPIRY_CARRYOVER_ISSUED]: { studentId: 'string', minutes: 'number', carryOverId: 'string', grantId: 'string' },
  [EVENT_TYPES.EXPIRY_LOST]: { studentId: 'string', grantId: 'string', lostReason: 'string' },
  // --- 通知系（個人情報は recipientId 参照のみ。アドレス等は書かない） ---
  // limit: 'number|null' — null は「定員なし（無制限）」= 定員解除を表す（@why: 上限の解除を
  //   イベントで表現できないと「一度設定した定員を外せない」運用上の詰まりになる）
  [EVENT_TYPES.FRUIT_QUOTA_SET]: { month: 'string', fruit: 'string', limit: 'number|null' },
  [EVENT_TYPES.FRUIT_USAGE_SET]: { month: 'string', fruit: 'string', manual: 'number' },
  [EVENT_TYPES.GAVE_UP]: { studentId: 'string' }, // wantedDate/reason は任意
  [EVENT_TYPES.NOTIFICATION_QUEUED]:  { notificationId: 'string', kind: 'string', recipientId: 'string', layers: 'array' },
  [EVENT_TYPES.NOTIFICATION_SENT]:    { notificationId: 'string', layer: 'string', attempt: 'number' },
  [EVENT_TYPES.NOTIFICATION_FAILED]:  { notificationId: 'string', layer: 'string', attempt: 'number', errorMessage: 'string' },
  [EVENT_TYPES.NOTIFICATION_RETRIED]: { notificationId: 'string', layer: 'string', attempt: 'number' },
  // --- 認証系（個人情報なし。端末IDは乱数で、人を特定しない） ---
  [EVENT_TYPES.JOIN_CODE_ISSUED]: { studentId: 'string', expiresAt: 'string' },
  [EVENT_TYPES.JOIN_CODE_USED]:   { studentId: 'string' },
  [EVENT_TYPES.LOGIN_OK]:         { role: 'string' },
  [EVENT_TYPES.LOGIN_FAILED]:     { role: 'string' },
  [EVENT_TYPES.LOGIN_THROTTLED]:  { role: 'string' },
  [EVENT_TYPES.DEVICE_APPROVED]:  { studentId: 'string', deviceId: 'string' },
  [EVENT_TYPES.DEVICE_REVOKED]:   { studentId: 'string', deviceId: 'string' },
  [EVENT_TYPES.AUTH_EPOCH_BUMPED]: { studentId: 'string' },
  [EVENT_TYPES.QR_TICKET_ISSUED]: { studentId: 'string' },
  [EVENT_TYPES.QR_ENTRY_OK]:      { studentId: 'string' },
  // --- Google Calendar 連携系（個人情報なし・参照IDと日時のみ） ---
  [EVENT_TYPES.GOOGLE_SYNCED]:     { reservationId: 'string', googleEventId: 'string', action: 'string' },
  [EVENT_TYPES.GOOGLE_SYNC_FAILED]: { reservationId: 'string', action: 'string', errorMessage: 'string' },
};

// マスタ分離方式A: イベント内に直接書いてよい個人情報フィールドのホワイトリストは「なし」。
// これらのキーが payload に現れたら検証で拒否する。
const FORBIDDEN_PII_KEYS = ['name', 'fullName', 'email', 'phone', 'tel', 'address', 'voice', 'recording', 'audio', 'memo'];

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// <<< /BLOCK header
// >>> BLOCK typeOf type=function
function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
// <<< /BLOCK typeOf

// >>> BLOCK validateEvent type=function
/**
 * イベント1件を検証する。不正なら Error を throw。
 */
function validateEvent(ev) {
  if (!ev || typeOf(ev) !== 'object') throw new Error('イベントはオブジェクトであること');
  for (const k of ['eventId', 'type', 'occurredAt', 'actor', 'reason']) {
    if (typeof ev[k] !== 'string' || ev[k].length === 0) {
      throw new Error(`必須フィールド "${k}" は空でない文字列であること`);
    }
  }
  if (!ALL_TYPES.has(ev.type)) throw new Error(`未知のイベント型: ${ev.type}`);
  if (!ISO.test(ev.occurredAt)) throw new Error(`occurredAt は ISO8601 であること: ${ev.occurredAt}`);
  const req = REQUIRED_PAYLOAD[ev.type];
  if (req) {
    if (!ev.payload || typeOf(ev.payload) !== 'object') throw new Error(`payload オブジェクトが必要 (${ev.type})`);
    for (const [k, t] of Object.entries(req)) {
      // 'number|null' のような複合型表記を許す（null 許容。上記 FRUIT_QUOTA_SET 参照）
      const allowed = t.split('|');
      if (!allowed.includes(typeOf(ev.payload[k]))) {
        throw new Error(`payload.${k} は ${t} 型であること (${ev.type})`);
      }
    }
    // マスタ分離方式A: PII 直接保持の禁止
    for (const key of Object.keys(ev.payload)) {
      if (FORBIDDEN_PII_KEYS.includes(key.toLowerCase())) {
        throw new Error(`個人情報 "${key}" をイベントへ直接書けない（マスタ分離方式A。参照IDのみ）`);
      }
    }
  }
  if (ev.idempotencyKey !== undefined && (typeof ev.idempotencyKey !== 'string' || !ev.idempotencyKey)) {
    throw new Error('idempotencyKey は空でない文字列');
  }
  return true;
}
// <<< /BLOCK validateEvent
// >>> BLOCK footer type=footer

module.exports = { EVENT_TYPES, ALL_TYPES, REQUIRED_PAYLOAD, FORBIDDEN_PII_KEYS, validateEvent };

// <<< /BLOCK footer