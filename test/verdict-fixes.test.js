// >>> BLOCK header type=header
'use strict';
// テスト: 検収レポート（verdict-final.md）の最重要穴 5件の回帰テスト
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const api = require('../src/api');

const LESSON = '2025-06-10T16:00:00+09:00';
const at = '2025-06-05T10:00:00+09:00';

let seq = 0;
// <<< /BLOCK header
// >>> BLOCK tmpStore type=function
function tmpStore() {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ms-fix-')), 'events.jsonl');
  return new EventStore(f);
}
// <<< /BLOCK tmpStore
// >>> BLOCK seed type=function
function seed(store) {
  seq++;
  store.append({ eventId: `fx${seq}-1`, type: EVENT_TYPES.ENROLL, occurredAt: at, actor: 'teacher', payload: { studentId: 's1', feeBasisId: 'FB1' }, reason: '入会' });
  store.append({ eventId: `fx${seq}-2`, type: EVENT_TYPES.GRANT, occurredAt: at, actor: 'system', payload: { studentId: 's1', minutes: 60, grantId: `g${seq}`, feeBasisId: 'FB1', expiresAt: '2099-12-31' }, reason: '付与' });
  store.append({ eventId: `fx${seq}-3`, type: EVENT_TYPES.INVOICE, occurredAt: at, actor: 'system', payload: { studentId: 's1', invoiceId: 'inv1', month: '2025-06', amount: 3000 }, reason: '請求' });
}
// <<< /BLOCK seed
// >>> BLOCK confirmed type=function
function confirmed(store, reservationId = 'r1') {
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId, minutes: 60, datetime: LESSON }, { at });
}
// <<< /BLOCK confirmed
// >>> BLOCK footer type=footer

// 穴#1: 他人の eventId（INVOICE 等）を recordPayment に渡しても入金が喪失しない
test('穴#1 recordPayment: 異型イベントの eventId 流用は INVALID_INPUT（入金喪失しない）', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  const invEvent = store.eventsOfType(EVENT_TYPES.INVOICE)[0];
  assert.throws(
    () => api.recordPayment(store, {
      studentId: 's1', invoiceId: 'inv1', amount: 3000, providerTxId: 'TX-1', eventId: invEvent.eventId,
    }, { at }),
    (e) => e.code === 'INVALID_INPUT'
  );
  assert.equal(store.eventsOfType(EVENT_TYPES.PAYMENT).length, 0); // 誤要求は記録されない
  // 正常系: 同一 providerTxId の2度打ちは冪等成功
  const ok = api.recordPayment(store, { studentId: 's1', invoiceId: 'inv1', amount: 3000, providerTxId: 'TX-1' }, { at });
  assert.equal(ok.ok, true);
  const dup = api.recordPayment(store, { studentId: 's1', invoiceId: 'inv1', amount: 3000, providerTxId: 'TX-1' }, { at });
  assert.equal(dup.idempotent, true);
  assert.equal(store.eventsOfType(EVENT_TYPES.PAYMENT).length, 1);
});

// 穴#3: 変更先に既存予約IDを渡しても黙って冪等成功しない
test('穴#3 confirmChange: 変更先が既存予約なら SLOT_CONFLICT（虚偽の冪等成功をしない）', () => {
  const store = tmpStore(); seed(store); confirmed(store, 'r1');
  // 2件目の予約に必要な券を追加付与して r2 を確定
  seq++;
  store.append({ eventId: `fx${seq}-g`, type: EVENT_TYPES.GRANT, occurredAt: at, actor: 'system', reason: '付与', payload: { studentId: 's1', minutes: 60, grantId: `g2-${seq}`, feeBasisId: 'FB1', expiresAt: '2099-12-31' } });
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub2', candidateDatetimes: ['2025-06-11T16:00:00+09:00'], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub2', approvedCandidateIds: ['sub2-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r2', minutes: 60, datetime: '2025-06-11T16:00:00+09:00' }, { at });
  // r1 → 既存の r2 への「変更」は競合エラー（旧実装では confirm:r2 と冪等キー衝突し ok(idempotent) を返していた）
  assert.throws(
    () => api.confirmChange(store, { reservationId: 'r1', newReservationId: 'r2', changeId: 'ch1', newDatetime: '2025-06-11T16:00:00+09:00' }, { at }),
    (e) => e.code === 'SLOT_CONFLICT'
  );
});


// 穴#4: 重複候補は入力エラー
test('穴#4 submitReservation: 重複候補は INVALID_INPUT', () => {
  const store = tmpStore(); seed(store);
  assert.throws(
    () => api.submitReservation(store, { studentId: 's1', submissionId: 'subX', candidateDatetimes: [LESSON, LESSON], hopeCount: 2 }, { at }),
    (e) => e.code === 'INVALID_INPUT'
  );
});

test('穴#4 requestChange: 重複候補は INVALID_INPUT', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  assert.throws(
    () => api.requestChange(store, { studentId: 's1', reservationId: 'r1', changeId: 'ch9', candidateDatetimes: ['2025-06-11T16:00:00+09:00', '2025-06-11T16:00:00+09:00'] }, { at }),
    (e) => e.code === 'INVALID_INPUT'
  );
});

// 穴#5: 存在しない学生（undefined）は INVALID_INPUT・空文字は予約なし
test('穴#5 getMyReservations: undefined は INVALID_INPUT・空文字は空配列', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  assert.throws(() => api.getMyReservations(store, undefined), (e) => e.code === 'INVALID_INPUT');
  assert.throws(() => api.getMyReservations(store, null), (e) => e.code === 'INVALID_INPUT');
  const empty = api.getMyReservations(store, '');
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.reservations, []);
});

// <<< /BLOCK footer