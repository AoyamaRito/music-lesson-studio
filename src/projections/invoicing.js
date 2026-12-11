'use strict';
// 請求・入金・領収書データ プロジェクション（§3.3）
// 規約: append-only イベント列 → 純粋関数で投影。PII は参照IDのみ。eventId/invoiceId/providerTxId/refundId 冪等。
//
// 仮採用一覧:
// - Q-17: 再請求は新請求イベント INVOICE_REBILL とし、payload.rebillOf で元請求へ紐づける。
//   二重請求防止: 同一 (studentId, month) で未払いのアクティブ請求が既にある REBILL は無視する。
// - Q-18: 支払方法の切替は決済イベントの追加で表現（PAYMENT_FAILED の後、別 method の PAYMENT を
//   追加）。請求側に method 履歴を持たない。PAYMENT.method は任意キー（'direct_debit'|'card'|'convenience'）。
// - Q-19: 返金は REFUND_REQUEST.payload.invoiceId（任意キー・既存テスト互換のため必須化しない）で
//   元請求へ紐づけ、決済は REFUND に providerTxId が渡る前提で請求→決済をたどれる。
// - Q-22: 領収書の宛名スナップショットの氏名等はマスタ分離方式Aによりイベントに刻まず、
//   studentId 参照のみ。発行時点の金額・月・内訳参照を RECEIPT_ISSUED に保持する。

const { EVENT_TYPES } = require('../events/schema');

// >>> BLOCK newInvoice type=function
function _newInvoice(p) {
  return {
    invoiceId: p.invoiceId, studentId: p.studentId, month: p.month,
    amount: p.amount, kind: 'original', rebillOf: null, rebills: [],
    status: 'open', paidAmount: 0, cancelledAt: null,
    payments: [],   // { providerTxId, amount, at, method }
    failures: [],   // { at }
    refundIds: [],
    receiptIds: [],
  };
}
// <<< BLOCK newInvoice

// >>> BLOCK projectInvoicing type=function
/**
 * @param {Array} events 発生順イベント列
 * @returns {{ byInvoice: Object, byStudent: Object }}
 *  byInvoice: invoiceId -> 請求状態（上記 _newInvoice 参照）
 *  byStudent: studentId -> { invoiceIds: [] }
 */
function projectInvoicing(events) {
  const byInvoice = {};
  const byStudent = {};
  const seenTx = new Set();     // 入金冪等（Q-18/Q-06 同様: 決済事業者トランザクションID）
  const activeOpen = new Map(); // 二重請求防止: studentId\0month -> open な invoiceId

  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      case EVENT_TYPES.INVOICE:
      case EVENT_TYPES.INVOICE_REBILL: {
        if (byInvoice[p.invoiceId]) break; // eventId/invoiceId 冪等
        // Q-17: 二重請求防止 — 同一生徒・同月で open な請求は常に1件。
        // 再請求は元請求を superseded（置換済み）にしてから受け入れる。2回目の再請求は無視。
        const key = `${p.studentId}\0${p.month}`;
        if (activeOpen.has(key) && ev.type !== EVENT_TYPES.INVOICE_REBILL) break;
        const inv = _newInvoice(p);
        if (ev.type === EVENT_TYPES.INVOICE_REBILL) {
          const orig = byInvoice[p.rebillOf];
          if (!orig || orig.status === 'superseded' || orig.status === 'cancelled') break; // 元請求不明・置換済みの再請求は無視
          inv.kind = 'rebill';
          inv.rebillOf = p.rebillOf;
          orig.rebills.push(p.invoiceId);
          orig.status = 'superseded'; // 元請求は再請求へ一本化（二重請求防止）
          activeOpen.delete(key);
        }
        byInvoice[p.invoiceId] = inv;
        (byStudent[p.studentId] ||= { invoiceIds: [] }).invoiceIds.push(p.invoiceId);
        activeOpen.set(key, p.invoiceId);
        break;
      }
      case EVENT_TYPES.PAYMENT: {
        const inv = byInvoice[p.invoiceId];
        if (!inv || inv.status === 'cancelled') break; // 取消後の入金は投影しない（返金運用へ）
        if (seenTx.has(p.providerTxId)) break;         // Webhook 再送・二度押しの冪等
        seenTx.add(p.providerTxId);
        inv.paidAmount += p.amount;
        inv.payments.push({ providerTxId: p.providerTxId, amount: p.amount, at: ev.occurredAt, method: p.method || null });
        if (inv.paidAmount >= inv.amount) {
          inv.status = 'paid';
          const key = `${inv.studentId}\0${inv.month}`;
          if (activeOpen.get(key) === inv.invoiceId) activeOpen.delete(key);
        }
        break;
      }
      case EVENT_TYPES.PAYMENT_FAILED: {
        const inv = byInvoice[p.invoiceId];
        if (inv) inv.failures.push({ at: ev.occurredAt }); // Q-18: 切替自体は後続 PAYMENT の method で表現
        break;
      }
      case EVENT_TYPES.INVOICE_CANCELLED: {
        const inv = byInvoice[p.invoiceId];
        if (inv && inv.status !== 'paid') { // 入金済み請求の取消は返金運用（REFUND）で扱う
          inv.status = 'cancelled';
          inv.cancelledAt = ev.occurredAt;
          const key = `${inv.studentId}\0${inv.month}`;
          if (activeOpen.get(key) === inv.invoiceId) activeOpen.delete(key);
        }
        break;
      }
      case EVENT_TYPES.RECEIPT_ISSUED: {
        const inv = byInvoice[p.invoiceId];
        if (inv && !inv.receiptIds.includes(p.receiptId)) {
          inv.receiptIds.push(p.receiptId);
        }
        break;
      }
      case EVENT_TYPES.REFUND_REQUEST: {
        const inv = p.invoiceId ? byInvoice[p.invoiceId] : null; // Q-19: 元請求参照
        if (inv && !inv.refundIds.includes(p.refundId)) inv.refundIds.push(p.refundId);
        break;
      }
      default:
        break;
    }
  }
  return { byInvoice, byStudent };
}
// <<< BLOCK projectInvoicing

// >>> BLOCK projectReceipts type=function
/**
 * 領収書データ投影（データ層のみ。PDF 生成は別層）。
 * @param {Array} events 発生順イベント列
 * @returns {{ byReceiptId: Object }}
 *  receiptId -> { receiptId, invoiceId, studentId, amount, issuedAt,
 *                 snapshot: { month, amount, studentId } 発行時点スナップショット（Q-22: 宛名は studentId 参照のみ）,
 *                 refunds: [{ refundId, amount, at }] 部分返金・取消との紐付け,
 *                 cancelled: bool（元請求取消に連動） }
 */
function projectReceipts(events) {
  const { byInvoice } = projectInvoicing(events);
  const byReceiptId = {};
  const refundByRefundId = {};
  for (const ev of events) {
    const p = ev.payload || {};
    if (ev.type === EVENT_TYPES.RECEIPT_ISSUED) {
      if (byReceiptId[p.receiptId]) continue; // 冪等
      const inv = byInvoice[p.invoiceId];
      byReceiptId[p.receiptId] = {
        receiptId: p.receiptId,
        invoiceId: p.invoiceId,
        studentId: p.studentId || (inv && inv.studentId) || null,
        amount: p.amount,
        issuedAt: ev.occurredAt,
        snapshot: {
          // Q-22: 発行時点スナップショット。氏名等 PII は刻まず studentId 参照のみ
          month: (inv && inv.month) || p.month || null,
          amount: p.amount,
          studentId: (inv && inv.studentId) || p.studentId || null,
        },
        refunds: [],
        cancelled: !!(inv && inv.status === 'cancelled'),
      };
    } else if (ev.type === EVENT_TYPES.REFUND_REQUEST) {
      if (!refundByRefundId[p.refundId]) {
        refundByRefundId[p.refundId] = { refundId: p.refundId, invoiceId: p.invoiceId || null, amount: p.amount ?? null };
      }
    } else if (ev.type === EVENT_TYPES.REFUND_COMPLETE) {
      const r = refundByRefundId[p.refundId];
      if (!r) continue;
      // Q-19/Q-22: 元の領収書との関係を残す（請求→領収→返金の逆参照）
      for (const rc of Object.values(byReceiptId)) {
        if (rc.invoiceId === r.invoiceId) {
          if (!rc.refunds.some((x) => x.refundId === r.refundId)) {
            rc.refunds.push({ refundId: r.refundId, amount: r.amount, at: ev.occurredAt });
          }
        }
      }
    }
  }
  return { byReceiptId };
}
// <<< BLOCK projectReceipts

module.exports = { projectInvoicing, projectReceipts };
