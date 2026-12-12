// >>> BLOCK header type=header
'use strict';
// 講師 音楽教室システム — 通知ディスパッチ層（§3.4）
// 3層: 第1=メール（基本・正本）/ 第2=PWA プッシュ（速報・0円）/ 第3=SMS（重大のみ）
// 役割: 案件種別 → 層へのルーティング、送信記録イベントの追記、失敗時の再送。
// 実送信はしない（mailer/pusher/smsSender を注入）。通知失敗は記録のみで
// 予約・決済・残数の状態を書き換えない。

const { EVENT_TYPES } = require('../events/schema');
const { newEventId } = require('../events/store');

const Q = EVENT_TYPES.NOTIFICATION_QUEUED;
const SENT = EVENT_TYPES.NOTIFICATION_SENT;
const FAILED = EVENT_TYPES.NOTIFICATION_FAILED;
const RETRIED = EVENT_TYPES.NOTIFICATION_RETRIED;

// 案件種別 → 送信層のルーティング表。
// layers の並び = 優先順（第1 mail が常に正本）。
// TODO(要確認): 案件種別と層の対応は仮採用。仕様 §3.4 の案件一覧が確定したら見直し。
//   - 'critical' 相当（重大）: 重大フラグは kind ではなく severe フラグで指定（SMS は severe のみ）
const ROUTES = {
  // 予約ライフサイクル
  RESERVATION_CONFIRMED: ['mail', 'push'],
  RESERVATION_CANCELLED: ['mail'],
  RESERVATION_CHANGE_REQUESTED: ['mail', 'push'],
  CLOSURE_REGISTERED: ['mail', 'push'],
  // 請求・支払
  INVOICE: ['mail'],
  PAYMENT_FAILED: ['mail'],
  // リマインド等
  LESSON_REMINDER: ['mail', 'push'],
  SYSTEM_ERROR: ['mail'],
};

const LAYER_SENDERS = { mail: 'mailer', push: 'pusher', sms: 'smsSender' };
const DEFAULT_MAX_RETRIES = 3;

// <<< /BLOCK header
// >>> BLOCK NotificationDispatcher type=function
// @why: 通知は「記録とディスパッチの土台」であり、失敗しても予約/決済の正本に触れない。
//       送信器を注入可能にして実送信をこの層から切り離す（テスト・運用両方で安全）。
class NotificationDispatcher {
  /**
   * @param {import('../events/store').EventStore} store
   * @param {{mailer?:Function, pusher?:Function, smsSender?:Function}} senders
   *        各送信器は async ({recipientId, notificationId, layer}) => void。失敗時 throw。
   * @param {{maxRetries?:number, now?:Function}} opts
   */
  constructor(store, senders = {}, opts = {}) {
    this.store = store;
    this.senders = senders;
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    this._now = opts.now ?? (() => new Date().toISOString());
    /** 再送キュー: notificationId ごとに layer 別の pending 試行情報 */
    this._retryQueue = new Map(); // notificationId -> [{layer, attempt}]
  }

  /**
   * 通知案件をディスパッチする。
   * @param {{notificationId:string, kind:string, recipientId:string, severe?:boolean}} job
   * @returns {Promise<{notificationId, queued:boolean, results:Array<{layer,ok,attempt}>}>}
   */
  async dispatch(job) {
    const { notificationId, kind, recipientId, severe = false } = job;
    if (severe && !ROUTES[kind]) throw new Error(`未知の案件種別: ${kind}`);

    // 層の決定: ルート表 + severe のみ SMS を追加（第3層は重大のみ）
    const base = ROUTES[kind] || ['mail']; // TODO(要確認): 未登録種別は正本メールのみに後退（仮採用）
    const layers = severe && !base.includes('sms') ? [...base, 'sms'] : base;

    // 冪等: 同一 notificationId の QUEUED は1回のみ（idempotencyKey で店側も二重拒否）
    const queuedKey = `notify:${notificationId}`;
    try {
      this._append({
        type: Q,
        reason: `通知キューイング: kind=${kind}`,
        idempotencyKey: queuedKey,
        payload: { notificationId, kind, recipientId, layers },
      });
    } catch (e) {
      if (String(e.message).includes('冪等キー重複')) {
        return { notificationId, queued: false, results: [] }; // 二重ディスパッチ防止
      }
      throw e;
    }

    const results = [];
    for (const layer of layers) {
      results.push(await this._attemptSend(notificationId, recipientId, layer, 1, severe));
    }
    return { notificationId, queued: true, results };
  }

  /** 再送キューにある案件を再試行する（maxRetries を超えた分は破棄・記録のみ） */
  async processRetries() {
    const results = [];
    for (const [notificationId, entries] of this._retryQueue) {
      for (const entry of entries) {
        if (entry.attempt >= this.maxRetries) {
          // @why: 上限到達分を黙ってスキップすると「前日の案内が誰にも気づかれず失われる」
          //   （レッドチーム指摘）。放棄を FAILED（最終）として記録し、キューから外す。
          this._append({
            type: FAILED,
            reason: `再送上限到達・放棄（記録のみ。エスカレーションは未実装）: layer=${entry.layer}`,
            idempotencyKey: `notify:${notificationId}:${entry.layer}:abandoned`,
            payload: { notificationId, layer: entry.layer, attempt: entry.attempt, abandoned: true, errorMessage: `maxRetries=${this.maxRetries} 到達` },
          });
          entry.done = true;
          continue;
        }
        const job = this._byNotification(notificationId);
        entry.attempt += 1;
        const r = await this._attemptSend(
          notificationId, job ? job.payload.recipientId : 'unknown', entry.layer, entry.attempt, false,
        );
        results.push(r);
      }
    }
    // 成功した層はキューから外す
    for (const [notificationId, entries] of this._retryQueue) {
      this._retryQueue.set(notificationId, entries.filter((e) => !e.done));
    }
    return results;
  }

  _byNotification(notificationId) {
    return this.store.eventsOfType(Q).find((e) => e.payload.notificationId === notificationId);
  }

  async _attemptSend(notificationId, recipientId, layer, attempt, severe) {
    const sender = this.senders[LAYER_SENDERS[layer]];
    const markRetried = attempt > 1;
    if (markRetried) {
      this._append({
        type: RETRIED,
        reason: `再送試行: layer=${layer} attempt=${attempt}`,
        payload: { notificationId, layer, attempt },
      });
    }
    try {
      if (!sender) throw new Error(`送信器が未注入: ${layer}`);
      await sender({ notificationId, recipientId, layer, severe });
      this._append({
        type: SENT,
        reason: `送信成功: layer=${layer} attempt=${attempt}`,
        idempotencyKey: `notify:${notificationId}:${layer}:sent:attempt${attempt}`,
        payload: { notificationId, layer, attempt },
      });
      if (markRetried) this._markDone(notificationId, layer);
      return { layer, ok: true, attempt };
    } catch (err) {
      this._append({
        type: FAILED,
        reason: `送信失敗（記録のみ。他状態は変更しない）: layer=${layer}`,
        idempotencyKey: `notify:${notificationId}:${layer}:failed:attempt${attempt}`,
        payload: {
          notificationId, layer, attempt,
          // PII 分離: エラーメッセージから万一の個人情報混入を避けるため最小限のみ
          errorMessage: String(err && err.message || err).slice(0, 200),
        },
      });
      this._enqueueRetry(notificationId, layer, attempt);
      return { layer, ok: false, attempt };
    }
  }

  _enqueueRetry(notificationId, layer, attempt) {
    if (!this._retryQueue.has(notificationId)) this._retryQueue.set(notificationId, []);
    const entries = this._retryQueue.get(notificationId);
    const existing = entries.find((e) => e.layer === layer);
    if (existing) existing.attempt = attempt;
    else entries.push({ layer, attempt, done: false });
  }

  _markDone(notificationId, layer) {
    const entries = this._retryQueue.get(notificationId);
    if (entries) {
      for (const e of entries) if (e.layer === layer) e.done = true;
    }
  }

  _append({ type, reason, idempotencyKey, payload }) {
    return this.store.append({
      eventId: newEventId(),
      type,
      occurredAt: this._now(),
      actor: 'system',
      reason,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      payload,
    });
  }
}
// <<< /BLOCK NotificationDispatcher
// >>> BLOCK footer type=footer

module.exports = { NotificationDispatcher, ROUTES, DEFAULT_MAX_RETRIES };

// <<< /BLOCK footer