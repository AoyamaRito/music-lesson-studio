// >>> BLOCK header type=header
'use strict';
// テスト: 実証実験 [2026-12-13] からの移植分（退会・返金・督促記録・予約断念）
// @why: music-school 実証で「これらの操作がAPIに存在しないと現実運転で困る」ことが判明。
//   既存のイベント型（WITHDRAW/REFUND_*/NOTIFICATION_QUEUED + 新設 GAVE_UP）のコマンド層を検証する。
// @tags: SPEC, Q-xx, PORTED_FROM_EXPERIMENT

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const api = require('../src/api');

// <<< /BLOCK header
// >>> BLOCK tmpStore type=function
/** ApiError の code を検査するアサート */
function assertCode(fn, code) {
  try { fn(); } catch (e) { return assert.equal(e.code, code); }
  assert.fail('ApiError が投げられなかった');
}

function tmpStore() {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ms-ported-')), 'events.jsonl');
  return new EventStore(f);
}
// <<< /BLOCK tmpStore

// >>> BLOCK seedEnrolled type=function
function seedEnrolled(store) {
  store.append({ eventId: 'e1', type: EVENT_TYPES.ENROLL, occurredAt: '2025-06-01T09:00:00+09:00', actor: 'teacher', reason: '入会', payload: { studentId: 's1', feeBasisId: 'fb1' } });
}
// <<< /BLOCK seedEnrolled
// >>> BLOCK footer type=footer

test('退会: active な生徒は退会でき、二重退会は拒否される', () => {
  const store = tmpStore(); seedEnrolled(store);
  const out = api.withdrawStudent(store, { studentId: 's1', reason: '不満' }, { at: '2025-06-05T10:00:00+09:00' });
  assert.equal(out.ok, true);
  const ev = store.allEvents().find((e) => e.type === EVENT_TYPES.WITHDRAW);
  assert.ok(ev, 'WITHDRAW イベントが刻まれる');
  assertCode(() => api.withdrawStudent(store, { studentId: 's1' }, { at: '2025-06-06T10:00:00+09:00' }), 'ALREADY_WITHDRAWN');
});

test('退会: 冪等キー withdraw:{studentId} で再呼び出しは冪等成功（イベント増えない）', () => {
  const store = tmpStore(); seedEnrolled(store);
  api.withdrawStudent(store, { studentId: 's1' }, { at: '2025-06-05T10:00:00+09:00' });
  const n = store.allEvents().length;
  // 2回目は ALREADY_WITHDRAWN 拒否でイベントは増えない
  assertCode(() => api.withdrawStudent(store, { studentId: 's1' }, { at: '2025-06-05T11:00:00+09:00' }), 'ALREADY_WITHDRAWN');
  assert.equal(store.allEvents().length, n);
});

test('返金: 申請→完了。同トランザクションの二重申請・二重完了を拒否', () => {
  const store = tmpStore(); seedEnrolled(store);
  api.requestRefund(store, { studentId: 's1', refundId: 'rf1', providerTxId: 'rtx1', invoiceId: 'inv1', amount: 3000 }, { at: '2025-06-05T10:00:00+09:00' });
  assertCode(() => api.requestRefund(store, { studentId: 's1', refundId: 'rf2', providerTxId: 'rtx1', invoiceId: 'inv1' }, { at: '2025-06-05T10:01:00+09:00' }), 'DUPLICATE_PROVIDER_TX');
  assertCode(() => api.requestRefund(store, { studentId: 's1', refundId: 'rf1', providerTxId: 'rtx2', invoiceId: 'inv1' }, { at: '2025-06-05T10:02:00+09:00' }), 'DUPLICATE_REFUND');
  const done = api.completeRefund(store, { refundId: 'rf1', providerTxId: 'rtx1' }, { at: '2025-06-05T11:00:00+09:00' });
  assert.equal(done.ok, true);
  // 2回目の完了は冪等（イベントを増やさない）
  const again = api.completeRefund(store, { refundId: 'rf1', providerTxId: 'rtx1' }, { at: '2025-06-05T12:00:00+09:00' });
  assert.equal(again.idempotent, true);
  const n = store.allEvents().filter((e) => e.type === EVENT_TYPES.REFUND_COMPLETE).length;
  assert.equal(n, 1);
});

test('予約断念の記録: GAVE_UP イベントが刻まれる', () => {
  const store = tmpStore(); seedEnrolled(store);
  const out = api.logGaveUp(store, { studentId: 's1', wantedDate: '2025-06-20', reason: 'my_hours_full' }, { at: '2025-06-05T10:00:00+09:00' });
  assert.equal(out.ok, true);
  const ev = store.allEvents().find((e) => e.type === 'GAVE_UP');
  assert.equal(ev.payload.studentId, 's1');
  assert.equal(ev.payload.reason, 'my_hours_full');
});

test('督促記録: NOTIFICATION_QUEUED が1回ずつ刻まれる（履歴が残る）', () => {
  const store = tmpStore(); seedEnrolled(store);
  api.queueNotice(store, { studentId: 's1', message: '未払いのご案内' }, { at: '2025-06-05T10:00:00+09:00' });
  api.queueNotice(store, { studentId: 's1', message: '2回目のご案内' }, { at: '2025-06-12T10:00:00+09:00' });
  const notices = store.allEvents().filter((e) => e.type === EVENT_TYPES.NOTIFICATION_QUEUED);
  assert.equal(notices.length, 2); // 1回ごとに記録。大量連投しない基盤
  assert.equal(notices[0].payload.recipientId, 's1');
});

// <<< /BLOCK footer
