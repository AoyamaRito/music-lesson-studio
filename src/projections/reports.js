'use strict';
// CSV 集計プロジェクション（§3.3 / T24）
// 取消・返金を含む各数字が、invoiceId / providerTxId / refundId / receiptId で
// 元の請求・決済・領収へたどれることを要件とする（トレーサビリティ完備）。
// 規約: append-only イベント列 → 純粋関数。PII は参照IDのみ。冪等は ID セットで担保。
//
// 仮採用:
// - Q-18: 支払方法別集計は PAYMENT.method（任意キー。旧イベントは method: 'unknown' 扱い）
// - Q-19: 返金の紐付け先は REFUND_REQUEST.payload.invoiceId → 元請求・元決済をたどる

const { EVENT_TYPES } = require('../events/schema');

// >>> BLOCK projectReports type=function
/**
 * @param {Array} events 発生順イベント列
 * @returns {{
 *   byMonth: Object, // month -> { invoiceCount, issuedAmount, paidAmount, refundedAmount, cancelledAmount, outstandingAmount, byMethod: {method: amount}, entries: [...] }
 *   trace: { byInvoiceId: Object, byTxId: Object, byRefundId: Object, byReceiptId: Object }
 * }}
 * entries の各要素は invoiceId / paymentTxIds / refundIds / receiptIds を持ち、
 * 取消・返金を含む全数字から元の請求・決済へたどれる（T24）。
 */
function projectReports(events) {
  const byMonth = {};
  const trace = { byInvoiceId: {}, byTxId: {}, byRefundId: {}, byReceiptId: {} };
  const seenTx = new Set();
  const seenRefund = new Set();
  const refundAmounts = new Map(); // refundId -> 申請時の返金額（Q-19）

  function monthOf(month) {
    return (byMonth[month] ||= {
      invoiceCount: 0, issuedAmount: 0, paidAmount: 0, refundedAmount: 0,
      cancelledAmount: 0, outstandingAmount: 0, byMethod: {}, entries: [],
    });
  }

  // 請求を先に確定させるため2パス（再請求の rebillOf 参照解決のため）
  const invoices = new Map();
  for (const ev of events) {
    const p = ev.payload || {};
    if (ev.type === EVENT_TYPES.INVOICE || ev.type === EVENT_TYPES.INVOICE_REBILL) {
      if (!invoices.has(p.invoiceId)) {
        invoices.set(p.invoiceId, {
          invoiceId: p.invoiceId, studentId: p.studentId, month: p.month, amount: p.amount,
          kind: ev.type === EVENT_TYPES.INVOICE_REBILL ? 'rebill' : 'original',
          rebillOf: p.rebillOf || null, status: 'open', paidAmount: 0,
          paymentTxIds: [], refundIds: [], receiptIds: [],
        });
      }
    }
  }

  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      case EVENT_TYPES.PAYMENT: {
        const inv = invoices.get(p.invoiceId);
        if (!inv || inv.status === 'cancelled' || seenTx.has(p.providerTxId)) break;
        seenTx.add(p.providerTxId);
        inv.paidAmount += p.amount;
        inv.paymentTxIds.push(p.providerTxId);
        const method = p.method || 'unknown'; // Q-18: method 未指定の旧イベント
        monthOf(inv.month).byMethod[method] = (monthOf(inv.month).byMethod[method] || 0) + p.amount;
        trace.byTxId[p.providerTxId] = { invoiceId: inv.invoiceId, amount: p.amount, method, at: ev.occurredAt, eventId: ev.eventId };
        break;
      }
      case EVENT_TYPES.INVOICE_CANCELLED: {
        const inv = invoices.get(p.invoiceId);
        if (inv && inv.status !== 'paid') inv.status = 'cancelled';
        break;
      }
      case EVENT_TYPES.RECEIPT_ISSUED: {
        const inv = invoices.get(p.invoiceId);
        if (inv && !inv.receiptIds.includes(p.receiptId)) {
          inv.receiptIds.push(p.receiptId);
          trace.byReceiptId[p.receiptId] = { invoiceId: inv.invoiceId, amount: p.amount, at: ev.occurredAt };
        }
        break;
      }
      case EVENT_TYPES.REFUND_REQUEST: {
        const inv = p.invoiceId ? invoices.get(p.invoiceId) : null; // Q-19
        if (inv && !inv.refundIds.includes(p.refundId)) inv.refundIds.push(p.refundId);
        refundAmounts.set(p.refundId, p.amount ?? null); // Q-19: 返金額は申請 payload から
        break;
      }
      case EVENT_TYPES.REFUND_COMPLETE: {
        if (seenRefund.has(p.refundId)) break; // 二重返金防止（Q-06）
        const inv = [...invoices.values()].find((i) => i.refundIds.includes(p.refundId));
        if (!inv) break;
        seenRefund.add(p.refundId);
        const amt = refundAmounts.get(p.refundId) ?? 0;
        monthOf(inv.month).refundedAmount += amt;
        trace.byRefundId[p.refundId] = {
          invoiceId: inv.invoiceId, paymentTxIds: inv.paymentTxIds.slice(), // 元の決済へたどれる（Q-19）
          amount: amt, at: ev.occurredAt,
        };
        break;
      }
      default:
        break;
    }
  }

  for (const inv of invoices.values()) {
    const m = monthOf(inv.month);
    m.invoiceCount += 1;
    m.issuedAmount += inv.amount;
    m.paidAmount += Math.min(inv.paidAmount, inv.amount);
    if (inv.status === 'cancelled') m.cancelledAmount += inv.amount;
    else if (inv.status !== 'superseded') m.outstandingAmount += Math.max(0, inv.amount - inv.paidAmount); // superseded: 再請求へ一本化（Q-17）
    m.entries.push({
      invoiceId: inv.invoiceId, studentId: inv.studentId, amount: inv.amount,
      kind: inv.kind, rebillOf: inv.rebillOf, status: inv.status,
      paymentTxIds: inv.paymentTxIds.slice(), refundIds: inv.refundIds.slice(), receiptIds: inv.receiptIds.slice(),
    });
    trace.byInvoiceId[inv.invoiceId] = {
      month: inv.month, amount: inv.amount, status: inv.status, rebillOf: inv.rebillOf,
      rebills: [...invoices.values()].filter((i) => i.rebillOf === inv.invoiceId).map((i) => i.invoiceId),
      paymentTxIds: inv.paymentTxIds, refundIds: inv.refundIds, receiptIds: inv.receiptIds,
    };
  }

  return { byMonth, trace };
}
// <<< BLOCK projectReports

module.exports = { projectReports };
