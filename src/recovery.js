// >>> BLOCK header type=header
'use strict';
// <<< /BLOCK header
// >>> BLOCK detectPaidButStopped type=function
// 復旧検知ヘルパ（§3.5: 復旧後、入金済みなのに未払い停止／確定済みなのに空き扱い／
// 取消済みなのに予約復活を検知し理由付きで修正）。
// 検知のみを行い、修正（イベント追記）はオペレータ確認のうえ正本へ行う（自動修正はしない）。
// 再構築時間の記録もここで行う（「バックアップがある」の説明だけでは完了にしない）。
/**
 * 入金済みなのに未払い停止 の検知。
 * unpaid 停止中の生徒について、当該請求が実は全額入金済みであれば不整合。
 * @param {{byStudent:Object}} unpaidState projectUnpaid の結果
 * @returns {Array<{kind:string, studentId:string, reason:string}>}
 */
function detectPaidButStopped(unpaidState) {
  const out = [];
  for (const [studentId, s] of Object.entries(unpaidState.byStudent || {})) {
    if (!s.stopped) continue;
    const residual = s.unpaid.filter((u) => u.amount > 0);
    if (residual.length === 0) {
      out.push({
        kind: 'PAID_BUT_STOPPED',
        studentId,
        reason: '停止中だが未払い残高が0（入金が反映されていない可能性）',
      });
    }
  }
  return out;
}
// <<< /BLOCK detectPaidButStopped

// >>> BLOCK detectConfirmedButAvailable type=function
/**
 * 確定済みなのに空き扱い の検知。
 * CONFIRMED の予約について、対応するチケットが consumed（確保済み）でなければ
 * 残数側が空きとして扱っている＝二重予約の元。
 * @param {{reservations:Object, ticketList:Array}} bookingState projectBooking の結果
 */
function detectConfirmedButAvailable(bookingState) {
  const out = [];
  const tickets = new Map((bookingState.ticketList || []).map((t) => [t.grantId, t]));
  for (const r of Object.values(bookingState.reservations || {})) {
    if (r.status !== 'CONFIRMED') continue;
      const t = r.ticketGrantId ? tickets.get(r.ticketGrantId) : null;
      const held = t && (t.state === 'reserved' || t.state === 'consumed');
      if (!held) {
        out.push({
          kind: 'CONFIRMED_BUT_AVAILABLE',
          reservationId: r.reservationId,
          studentId: r.studentId,
          reason: `確定予約なのにチケットが確保されていない（ticketState=${t ? t.state : 'missing'}）`,
        });
    }
  }
  return out;
}
// <<< /BLOCK detectConfirmedButAvailable

// >>> BLOCK detectCancelledButResurrected type=function
/**
 * 取消済みなのに予約復活 の検知。
 * 取消イベントが存在する reservationId が CONFIRMED に戻っていれば不整合。
 * @param {Array} events 発生順イベント列
 * @param {{reservations:Object}} bookingState projectBooking の結果
 */
function detectCancelledButResurrected(events, bookingState) {
  const { EVENT_TYPES } = require('./events/schema');
  const cancelled = new Set(
    events.filter((e) => e.type === EVENT_TYPES.RESERVATION_CANCELLED).map((e) => e.payload.reservationId),
  );
  const out = [];
  for (const r of Object.values(bookingState.reservations || {})) {
    if (cancelled.has(r.reservationId) && r.status === 'CONFIRMED') {
      out.push({
        kind: 'CANCELLED_BUT_RESURRECTED',
        reservationId: r.reservationId,
        reason: '取消済みの予約が CONFIRMED に戻っている',
      });
    }
  }
  return out;
}
// <<< /BLOCK detectCancelledButResurrected

// >>> BLOCK runRecoveryCheck type=function
/**
 * 復旧試験 1 回分を実行し、結果を記録可能な形で返す（§3.5: 再構築時間を記録）。
 * @param {import('./events/store').EventStore} store リストア済みの正本ストア
 * @param {Function} rebuildAll (events) => state
 * @param {{now?:Function}} opts
 */
function runRecoveryCheck(store, rebuildAll, opts = {}) {
  const now = opts.now || (() => new Date().toISOString());
  const t0 = Date.now();
  const state = rebuildAll(store.allEvents());
  const rebuildMs = Date.now() - t0;
  return {
    checkedAt: now(),
    eventCount: store.count,
    rebuildMs, // 再構築時間の記録（復旧試験の証跡）
    findings: [
      ...detectPaidButStopped(state.unpaid),
      ...detectConfirmedButAvailable(state.booking),
      ...detectCancelledButResurrected(store.allEvents(), state.booking),
    ],
  };
}
// <<< /BLOCK runRecoveryCheck
// >>> BLOCK footer type=footer

module.exports = {
  detectPaidButStopped,
  detectConfirmedButAvailable,
  detectCancelledButResurrected,
  runRecoveryCheck,
};

// <<< /BLOCK footer