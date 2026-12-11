// >>> BLOCK header type=header
'use strict';
// 返金プロジェクション
// Q05: 未回答のため仮実装 — 返金額算式（購入時単価×使用優先順に基づく未消化分−実費）は
// 算定せず、申請 payload の金額をそのまま採用（案の算出は発行側・別モジュールに隔離）。
// Q06: 未回答のため仮実装 — 申請→完了/失敗の2段イベント＋決済事業者返金トランザクションID
// を冪等キーとして扱う（二度押し・再通知で二重返金しない）。

const { EVENT_TYPES } = require('../events/schema');

// <<< /BLOCK header
// >>> BLOCK projectRefunds type=function
/**
 * @param {Array} events 発生順イベント列
 * @returns {{ byRefundId: Object }}
 *  refundId -> { studentId, status: 'requested'|'completed'|'failed', amount, providerTxId }
 */
function projectRefunds(events) {
  const byRefundId = {};
  const seenTx = new Set();
  for (const ev of events) {
    const p = ev.payload || {};
    if (ev.type === EVENT_TYPES.REFUND_REQUEST) {
      if (byRefundId[p.refundId]) continue; // 二度押し無視
      byRefundId[p.refundId] = {
        refundId: p.refundId, studentId: p.studentId,
        status: 'requested', amount: p.amount ?? null, providerTxId: p.providerTxId,
        requestedAt: ev.occurredAt,
      };
    } else if (ev.type === EVENT_TYPES.REFUND_COMPLETE) {
      const r = byRefundId[p.refundId];
      if (r && !seenTx.has(p.providerTxId)) { // Webhook 再送の冪等（Q06）
        seenTx.add(p.providerTxId);
        r.status = 'completed'; r.completedAt = ev.occurredAt;
      }
    } else if (ev.type === EVENT_TYPES.REFUND_FAILED) {
      const r = byRefundId[p.refundId];
      if (r) { r.status = 'failed'; r.failedAt = ev.occurredAt; }
    }
  }
  return { byRefundId };
}
// <<< /BLOCK projectRefunds
// >>> BLOCK footer type=footer

module.exports = { projectRefunds };

// <<< /BLOCK footer