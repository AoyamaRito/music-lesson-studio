// >>> BLOCK header type=header
'use strict';
// 決済系イベントの記録ヘルパ。既存 store の append 規約（schema 検証・冪等キー）を守る。
// PAYMENT / PAYMENT_FAILED / REFUND_REQUEST / REFUND_COMPLETE / REFUND_FAILED を記録する。

const { EVENT_TYPES } = require('../events/schema');
const { newEventId } = require('../events/store');

// <<< /BLOCK header
// >>> BLOCK recordPaymentEvent type=function
/**
 * 共通ビルダ。payload は各型の必須キーを満たすこと（schema が検証する）。
 * @param {EventStore} store
 * @param {object} args
 * @param {string} args.type EVENT_TYPES の決済系型
 * @param {string} args.reason 理由（必須）
 * @param {object} args.payload
 * @param {string} [args.idempotencyKey] 決済事業者トランザクションID 等
 * @param {string} [args.actor] 既定 'system'
 * @param {string} [args.occurredAt] 既定 現在時刻
 */
function recordPaymentEvent(store, { type, reason, payload, idempotencyKey, actor = 'system', occurredAt }) {
  const ev = {
    eventId: newEventId(),
    type,
    occurredAt: occurredAt ?? new Date().toISOString(),
    actor,
    reason,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    payload,
  };
  return store.append(ev);
}
// <<< /BLOCK recordPaymentEvent

// >>> BLOCK recordPayment type=function
/** 入金記録。冪等キーは Square の providerTxId。二重記録は store が拒否する。 */
function recordPayment(store, { invoiceId, amount, providerTxId, reason = 'Square 入金', actor, occurredAt }) {
  return recordPaymentEvent(store, {
    type: EVENT_TYPES.PAYMENT,
    reason,
    actor,
    occurredAt,
    idempotencyKey: providerTxId,
    payload: { invoiceId, amount, providerTxId },
  });
}
// <<< /BLOCK recordPayment

// >>> BLOCK recordRefundRequest type=function
/** 返金申請。 */
function recordRefundRequest(store, { studentId, refundId, providerTxId, reason = '返金申請', actor, occurredAt }) {
  return recordPaymentEvent(store, {
    type: EVENT_TYPES.REFUND_REQUEST,
    reason,
    actor,
    occurredAt,
    idempotencyKey: `refund-req:${refundId}`, // TODO(要確認): 返金の冪等キー設計（refundId で二重申請防止）
    payload: { studentId, refundId, providerTxId },
  });
}
// <<< /BLOCK recordRefundRequest

// >>> BLOCK recordRefundComplete type=function
/** 返金完了。refundId を冪等キーに二重完了を防止する。 */
function recordRefundComplete(store, { refundId, providerTxId, reason = '返金完了', actor, occurredAt }) {
  return recordPaymentEvent(store, {
    type: EVENT_TYPES.REFUND_COMPLETE,
    reason,
    actor,
    occurredAt,
    idempotencyKey: `refund-done:${refundId}`,
    payload: { refundId, providerTxId },
  });
}
// <<< /BLOCK recordRefundComplete
// >>> BLOCK footer type=footer

module.exports = { recordPaymentEvent, recordPayment, recordRefundRequest, recordRefundComplete };

// <<< /BLOCK footer