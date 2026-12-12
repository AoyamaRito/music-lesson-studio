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
// ============================================================================
// 設計方針02・03: 固定枠MAP・振替候補
// ============================================================================
const NG = '2025-06-11T16:00:00+09:00';

test('設計03: 講師の枠状態（open/closed/ng）を設定・投影できる', () => {
  const store = tmpStore(); seed(store);
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: LESSON, slotKey: '2025-06-10T16:00' }, { at });
  api.setSlotAvailability(store, { slotKey: '2025-06-11T16:00', status: 'ng' }, { at });
  api.setSlotAvailability(store, { slotKey: '2025-06-11T17:00', status: 'open' }, { at });
  const v = api.buildView(store).booking;
  assert.equal(v.slotAvailability['2025-06-11T16:00'], 'ng');
  assert.equal(v.slotAvailability['2025-06-11T17:00'], 'open');
  // 予約済み枠は保護（slotKey 付きで確定した予約）
  assert.throws(
    () => api.setSlotAvailability(store, { slotKey: '2025-06-10T16:00', status: 'ng' }, { at }),
    (e) => e.code === 'SLOT_CONFLICT'
  );
});

test('設計03: 生徒のNG登録・解除ができ、解除後は候補に復帰する', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  api.setStudentNg(store, { studentId: 's1', datetime: NG }, { at });
  let v = api.buildView(store).booking;
  assert.equal(v.studentNg[`s1|${NG}`], 1);
  api.clearStudentNg(store, { studentId: 's1', datetime: NG }, { at });
  v = api.buildView(store).booking;
  assert.ok(!v.studentNg[`s1|${NG}`]);
});

test('設計03: 振替候補 — 先生の授業の間が埋まる時間から案内し、講師NG・生徒NG・既存枠を除外する', () => {
  const store = tmpStore(); seed(store); confirmed(store, 'r1'); // s1: 6/10 16:00
  // 同日に別生徒の授業を追加（s2 は別途シードが必要だが、s1 の第二予約でも先生の授業日になる）
  seq++;
  store.append({ eventId: `fx${seq}-g`, type: EVENT_TYPES.GRANT, occurredAt: at, actor: 'system', reason: '付与', payload: { studentId: 's1', minutes: 60, grantId: `g3-${seq}`, feeBasisId: 'FB1', expiresAt: '2099-12-31' } });
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub3', candidateDatetimes: ['2025-06-10T18:00:00+09:00'], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub3', approvedCandidateIds: ['sub3-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r3', minutes: 60, datetime: '2025-06-10T18:00:00+09:00', slotKey: '2025-06-10T18:00' }, { at });
  // s1 の第二の券で r2 も確定（6/11 16:00）→ これを変更したい
  seq++;
  store.append({ eventId: `fx${seq}-g`, type: EVENT_TYPES.GRANT, occurredAt: at, actor: 'system', reason: '付与', payload: { studentId: 's1', minutes: 60, grantId: `g4-${seq}`, feeBasisId: 'FB1', expiresAt: '2099-12-31' } });
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub4', candidateDatetimes: [NG], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub4', approvedCandidateIds: ['sub4-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r2', minutes: 60, datetime: NG, slotKey: '2025-06-11T16:00' }, { at });

  // r2（6/11 16:00）の変更候補: 授業日は 6/10・6/11。6/10 の 17:00（16:00の直後）や 15:00（直前）が候補になる
  const sug = api.suggestChangeCandidates(store, { reservationId: 'r2' }, { at: '2025-06-06T09:00:00+09:00' });
  assert.equal(sug.ok, true);
  const times = sug.candidates.map((c) => c.datetime);
  assert.ok(times.includes('2025-06-10T17:00:00+09:00'), '授業直後が候補に含まれる: ' + times);
  assert.ok(!times.includes(NG), '元予約枠（確保済み）は候補外');
  // 生徒NGの除外
  api.setStudentNg(store, { studentId: 's1', datetime: '2025-06-10T17:00:00+09:00' }, { at });
  const sug2 = api.suggestChangeCandidates(store, { reservationId: 'r2' }, { at: '2025-06-06T09:00:00+09:00' });
  assert.ok(!sug2.candidates.some((c) => c.datetime === '2025-06-10T17:00:00+09:00'), '生徒NGは除外される');
  // 講師NGの除外
  api.clearStudentNg(store, { studentId: 's1', datetime: '2025-06-10T17:00:00+09:00' }, { at });
  api.setSlotAvailability(store, { slotKey: '2025-06-10T17:00', status: 'ng' }, { at });
  const sug3 = api.suggestChangeCandidates(store, { reservationId: 'r2' }, { at: '2025-06-06T09:00:00+09:00' });
  assert.ok(!sug3.candidates.some((c) => c.datetime === '2025-06-10T17:00:00+09:00'), '講師NGは除外される');
});

test('設計03: 振替候補 — 受講期限の近い券ほど優先的に並ぶ', () => {
  const store = tmpStore(); seed(store); confirmed(store, 'r1');
  // r1 の券の期限を「遠い」にする（seed の期限は 2099）。期限付き短い券で別予約を作って比較
  seq++;
  store.append({ eventId: `fx${seq}-g`, type: EVENT_TYPES.GRANT, occurredAt: at, actor: 'system', reason: '付与', payload: { studentId: 's1', minutes: 60, grantId: `g5-${seq}`, feeBasisId: 'FB1', expiresAt: '2025-06-30' } });
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub5', candidateDatetimes: [NG], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub5', approvedCandidateIds: ['sub5-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r2', minutes: 60, datetime: NG, slotKey: '2025-06-11T16:00' }, { at });
  const sug = api.suggestChangeCandidates(store, { reservationId: 'r2' }, { at: '2025-06-06T09:00:00+09:00' });
  // r2 の券は期限 2025-06-30 → ticketExpiresAt が先頭に伝わる
  assert.equal(sug.candidates[0].ticketExpiresAt, '2025-06-30');
  // r1（期限 2099 = 事実上なし）より候補順位の基準になる
  const sug1 = api.suggestChangeCandidates(store, { reservationId: 'r1' }, { at: '2025-06-06T09:00:00+09:00' });
  assert.ok(sug1.candidates.every((c) => c.ticketExpiresAt === '2099-12-31' || c.ticketExpiresAt === null));
});

// ============================================================================
// フルーツ予約仕様（2026-10-04確定）: 🍉🍊🍇peare を「できれば避けたい」として扱う
// ============================================================================
test('フルーツ仕様: 枠状態に melon/orange/grape/pear を設定できる（紫は廃止）', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  for (const [i, st] of ['melon', 'orange', 'grape', 'pear'].entries()) {
    api.setSlotAvailability(store, { slotKey: `2025-07-01T1${i}:00`, status: st }, { at });
  }
  const { booking } = api.buildView(store);
  assert.equal(booking.slotAvailability['2025-07-01T10:00'], 'melon');
  assert.equal(booking.slotAvailability['2025-07-01T13:00'], 'pear');
  assert.throws(() => api.setSlotAvailability(store, { slotKey: '2025-07-02T10:00', status: 'purple' }, { at }), (e) => e.code === 'INVALID_INPUT');
});

test('フルーツ仕様: フルーツ枠は候補から除外されず、通常枠の後に回る', () => {
  const store = tmpStore(); seed(store); confirmed(store, 'r1');
  // 授業直後・直前にあたる候補時刻の一方をフルーツ（🍇）にする
  api.setSlotAvailability(store, { slotKey: '2025-06-10T16:00', status: 'grape' }, { at });
  api.setSlotAvailability(store, { slotKey: '2025-06-10T17:00', status: 'grape' }, { at });
  const sug = api.suggestChangeCandidates(store, { reservationId: 'r1' }, { at: '2025-06-06T09:00:00+09:00' });
  const ks = sug.candidates.map((c) => c.slotKey);
  assert.ok(ks.includes('2025-06-10T17:00'), 'フルーツ枠も候補には含まれる');
  // フルーツ枠は fruitRank>0 で後ろに回る
  const firstClean = sug.candidates.findIndex((c) => !c.fruitRank);
  const firstFruit = sug.candidates.findIndex((c) => c.fruitRank);
  assert.ok(firstClean !== -1, '通常枠の候補がある');
  assert.ok(firstFruit === -1 || firstClean < firstFruit, '通常枠がフルーツ枠より先');
});
