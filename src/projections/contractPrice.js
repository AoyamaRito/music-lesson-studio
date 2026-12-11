// >>> BLOCK header type=header
'use strict';
// 契約料金プロジェクション — 生徒ごとの現在契約料金（料金基準ID）と履歴
// Q01/Q02: 未回答のため仮実装 — 料金基準ID（feeBasisId）は契約系イベントの payload に
// 発行側が埋める前提。5パターンの適用ロジック（継続/プラン変更/復帰/再入会）は
// イベント発行側の責務とし、投影はログのまま保持する（自動統一しない）。

const { EVENT_TYPES } = require('../events/schema');

const CONTRACT_EVENTS = new Set([
  EVENT_TYPES.ENROLL, EVENT_TYPES.PLAN_CHANGE, EVENT_TYPES.RESUME,
  EVENT_TYPES.RE_ENROLL, EVENT_TYPES.SUSPEND, EVENT_TYPES.WITHDRAW,
]);

// <<< /BLOCK header
// >>> BLOCK projectContractPrice type=function
/**
 * @param {Array} events 発生順イベント列
 * @returns {{ byStudent: Object }} studentId -> { feeBasisId, status, history: [] }
 */
function projectContractPrice(events) {
  const byStudent = {};
  for (const ev of events) {
    if (!CONTRACT_EVENTS.has(ev.type)) continue;
    const p = ev.payload;
    const s = (byStudent[p.studentId] ||= { feeBasisId: null, status: 'active', history: [] });
    s.history.push({ type: ev.type, feeBasisId: p.feeBasisId || null, at: ev.occurredAt, eventId: ev.eventId });
    switch (ev.type) {
      case EVENT_TYPES.ENROLL:
      case EVENT_TYPES.RE_ENROLL:
        s.feeBasisId = p.feeBasisId; s.status = 'active'; break;
      case EVENT_TYPES.PLAN_CHANGE:
      case EVENT_TYPES.RESUME:
        s.feeBasisId = p.feeBasisId; s.status = 'active'; break;
      case EVENT_TYPES.SUSPEND:
        s.status = 'suspended'; break;
      case EVENT_TYPES.WITHDRAW:
        s.status = 'withdrawn'; break;
    }
  }
  return { byStudent };
}
// <<< /BLOCK projectContractPrice
// >>> BLOCK footer type=footer

module.exports = { projectContractPrice };

// <<< /BLOCK footer