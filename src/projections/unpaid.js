// >>> BLOCK header type=header
'use strict';
// 未払いプロジェクション — 月境界（対象月5日23:59 / 6日0時）に基づく未払い状態
// Q03: 未回答のため仮実装 — 月境界の日時解釈（タイムゾーン・境界超過授業の帰属）は
// monthBoundary の仮実装に隔離。回答後ここだけ差し替える。
// Q04: 未回答のため仮実装 — 実施済み分の差し引きは ADJUST イベント1件追加方式。

const { EVENT_TYPES } = require('../events/schema');

/**
 * 月境界 — Q03: 未回答のため仮実装。
 * 締切: 対象月5日 23:59:59 まで（JST 固定と仮定）。6日0時から制御強化。
 */
const STRICT = 'T23:59:59+09:00';

// <<< /BLOCK header
// >>> BLOCK deadlineOfMonth type=function
function deadlineOfMonth(month) { // month: 'YYYY-MM'
  return `${month}-05${STRICT}`;
}
// <<< /BLOCK deadlineOfMonth

// >>> BLOCK isPastDeadline type=function
function isPastDeadline(occurredAt, month) {
  return occurredAt > deadlineOfMonth(month);
}
// <<< /BLOCK isPastDeadline

// >>> BLOCK projectUnpaid type=function
/**
 * @param {Array} events 発生順イベント列
 * @returns {{ byStudent: Object }}
 *  studentId -> { unpaid: [{invoiceId, month, amount, phase}], stopped: bool }
 *  phase: 'soft'(5日まで=新規予約停止のみ) | 'hard'(6日0時以降=受講停止・固定枠解放対象)
 */
function projectUnpaid(events, now) {
  const invoices = new Map(); // invoiceId -> { studentId, month, amount, paid: 0, adjusted: false }
  const payments = new Set(); // 冪等: providerTxId
  const byStudent = {};
  const nowAt = now || (events.length ? events[events.length - 1].occurredAt : '9999-12-31T23:59:59Z');

  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      case EVENT_TYPES.INVOICE:
        if (!invoices.has(p.invoiceId)) {
          invoices.set(p.invoiceId, { invoiceId: p.invoiceId, studentId: p.studentId, month: p.month, amount: p.amount, paid: 0, adjusted: false });
        }
        break;
      case EVENT_TYPES.INVOICE_REBILL: {
        // Q-17 仮採用: 再請求は元請求を置換する（元を adjusted=true にし、再請求1件だけ未払いに数える）
        const orig = invoices.get(p.rebillOf);
        if (!orig || orig.adjusted) break; // 二重請求防止
        orig.adjusted = true;
        if (!invoices.has(p.invoiceId)) {
          invoices.set(p.invoiceId, { invoiceId: p.invoiceId, studentId: p.studentId, month: p.month, amount: p.amount, paid: 0, adjusted: false });
        }
        break;
      }
      case EVENT_TYPES.PAYMENT: {
        const inv = invoices.get(p.invoiceId);
        if (inv && !payments.has(p.providerTxId)) { payments.add(p.providerTxId); inv.paid += p.amount; }
        break;
      }
      case EVENT_TYPES.PAYMENT_FAILED:
        break;
      case EVENT_TYPES.ADJUST: // Q04: 仮実装 — 調整イベントで請求を無効化（二重付与防止）
        {
          const inv = invoices.get(p.invoiceId || p.targetInvoiceId);
          if (inv) inv.adjusted = true;
        }
        break;
      default:
        break;
    }
  }

  for (const inv of invoices.values()) {
    if (inv.adjusted) continue; // 調整済みは未払いに数えない
    if (inv.paid >= inv.amount) continue;
    const hard = isPastDeadline(now, inv.month);
    const s = (byStudent[inv.studentId] ||= { unpaid: [], stopped: false });
    s.unpaid.push({
      invoiceId: inv.invoiceId, month: inv.month,
      amount: inv.amount - inv.paid,
      phase: hard ? 'hard' : 'soft',
    });
    // @why: [2026-12-21] 運用方針（オーナー指示）: 未払いは後払いを許す。期限超過（hard）は
    //   「先生に見せる要確認ラベル」に降格し、システムが自動で stopped（受講停止）にしない。
    //   停止が必要な時は先生が手動で判断する（予約受付の遮断は別途・手動運用）。
  }
  return { byStudent };
}
// <<< /BLOCK projectUnpaid
// >>> BLOCK footer type=footer

module.exports = { projectUnpaid, deadlineOfMonth, isPastDeadline };

// <<< /BLOCK footer