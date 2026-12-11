// >>> BLOCK header type=header
'use strict';
// 残数プロジェクション — 3区分（これから予約できる／予約済み／未消化の合計）
// 60分・120分は別商品・別残数（自動分割・合算しない）。
// 未払い分は支払済み残数に加算しない（Q08: 未回答のため仮実装 — 3区分のどれにも数えない扱い）。
// 候補・申請中（SLOT_*）は残数に数えない。
// 再構築可能性: 純粋関数。同じイベント列なら必ず同じ状態。

const { EVENT_TYPES } = require('../events/schema');

// <<< /BLOCK header
// >>> BLOCK compareGrants type=function
/**
 * 使用優先順 — Q05: 未回答のため仮実装。
 * 「期限が近いもの（購入順）から消化」を暫定採用。回答後ここだけ差し替える。
 */
function compareGrants(a, b) {
  return a.grantedAt < b.grantedAt ? -1 : a.grantedAt > b.grantedAt ? 1 : 0;
}
// <<< /BLOCK compareGrants

// >>> BLOCK projectRemaining type=function
/**
 * @param {Array} events 発生順のイベント列
 * @returns {{ byStudent: Object, log: Array }} 生徒ID×分数×grantId 単位の状態
 */
function projectRemaining(events) {
  // grants: grantId -> { studentId, minutes, state: 'available'|'reserved'|'consumed'|'expired', ... }
  const grants = new Map();
  const log = [];

  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      case EVENT_TYPES.GRANT:
        if (!grants.has(p.grantId)) {
          grants.set(p.grantId, {
            grantId: p.grantId, studentId: p.studentId, minutes: p.minutes,
            feeBasisId: p.feeBasisId, grantedAt: ev.occurredAt,
            state: 'available', reservationId: null,
          });
        }
        break;
      case EVENT_TYPES.RESERVE: {
        const g = grants.get(p.grantId);
        if (g && g.state === 'available') { g.state = 'reserved'; g.reservationId = p.reservationId; }
        break;
      }
      case EVENT_TYPES.RELEASE: {
        const g = grants.get(p.grantId);
        if (g && g.state === 'reserved') { g.state = 'available'; g.reservationId = null; }
        break;
      }
      case EVENT_TYPES.CONSUME: {
        const g = grants.get(p.grantId);
        if (g && (g.state === 'reserved' || g.state === 'available')) g.state = 'consumed';
        break;
      }
      case EVENT_TYPES.EXPIRE: {
        const g = grants.get(p.grantId);
        if (g && (g.state === 'available' || g.state === 'reserved')) g.state = 'expired';
        break;
      }
      default:
        break; // 残数に影響しないイベントは無視
    }
  }

  const byStudent = {};
  for (const g of grants.values()) {
    const s = (byStudent[g.studentId] ||= {});
    const m = (s[g.minutes] ||= { bookable: [], reserved: [], consumed: 0, expired: 0 });
    if (g.state === 'available') m.bookable.push(g);
    else if (g.state === 'reserved') m.reserved.push(g);
    else if (g.state === 'consumed') m.consumed += 1;
    else m.expired += 1;
  }
  // 使用優先順（Q05 仮実装）を確定順に反映
  for (const s of Object.values(byStudent)) {
    for (const m of Object.values(s)) {
      m.bookable.sort(compareGrants);
      m.reserved.sort(compareGrants);
    }
  }
  return { byStudent, log };
}
// <<< /BLOCK projectRemaining
// >>> BLOCK footer type=footer

module.exports = { projectRemaining, compareGrants };

// <<< /BLOCK footer