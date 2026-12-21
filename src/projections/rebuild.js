// >>> BLOCK header type=header
'use strict';
// 全プロジェクション再構築 — イベント列から読み取りモデル4種を一括再構築する。

const { EventStore } = require('../events/store');
const { projectRemaining } = require('./remaining');
const { projectContractPrice } = require('./contractPrice');
const { projectUnpaid } = require('./unpaid');
const { projectRefunds } = require('./refunds');
const { projectInvoicing, projectReceipts } = require('./invoicing');
const { projectReports } = require('./reports');
const { projectBooking } = require('./booking');

// <<< /BLOCK header
// >>> BLOCK rebuildAll type=function
/**
 * @param {string} [now] 未払いフェーズ判定の時刻。省略すると最終イベント時刻になる（イベント停止中は時刻が止まる）。
 *   本番・チップ経由は実時刻を渡す（phase は時間ベースの仕様なので）。
 */
function rebuildAll(events, now) {
  return {
    remaining: projectRemaining(events),
    contractPrice: projectContractPrice(events),
    unpaid: projectUnpaid(events, now),
    refunds: projectRefunds(events),
    booking: projectBooking(events),
    invoicing: projectInvoicing(events),
    receipts: projectReceipts(events),
    reports: projectReports(events),
  };
}
// <<< /BLOCK rebuildAll

// >>> BLOCK rebuildFromStore type=function
/** ストアから直接再構築 */
function rebuildFromStore(store) {
  return rebuildAll(store.allEvents());
}
// <<< /BLOCK rebuildFromStore
// >>> BLOCK footer type=footer

module.exports = { rebuildAll, rebuildFromStore, EventStore, projectBooking };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node rebuild.js <events.jsonl>'); process.exit(1); }
  const store = new EventStore(file);
  const state = rebuildFromStore(store);
  console.log(JSON.stringify(state, null, 2));
}

// <<< /BLOCK footer