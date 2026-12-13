// >>> BLOCK header type=header
'use strict';
// テスト: 過去日時の拒否（実証実験で見つかった「過去日でも 201 が返る」穴の回帰テスト）
// @why: [2026-12-13] 200人生徒の12ヶ月運転で、過去の枠にも予約確定が通ることが判明した。
//   過去枠を確定できると券が黙って消化され、カレンダーに現れない行だけが残る。
//   さらに同じ枠を「空き」と誤認して二重に確定でき、現実では説明不能な残数不足になる。
//   よって申請・変更申請・確定・変更確定の4入口すべてで未来日時を要求する。
// @tags: SPEC, VALIDATION, PAST_DATETIME
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const api = require('../src/api');

const at = '2025-06-05T10:00:00+09:00';        // 実行時点
const PAST = '2025-06-04T16:00:00+09:00';      // 実行時点より過去
const FUTURE = '2025-06-10T16:00:00+09:00';    // 未来
// <<< /BLOCK header
// >>> BLOCK helpers type=function
let seq = 0;
function tmpStore() {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ms-past-')), 'events.jsonl');
  return new EventStore(f);
}
function seed(store) {
  seq++;
  store.append({ eventId: `pst${seq}-1`, type: EVENT_TYPES.ENROLL, occurredAt: at, actor: 'teacher', payload: { studentId: 's1', feeBasisId: 'FB1' }, reason: '入会' });
  store.append({ eventId: `pst${seq}-2`, type: EVENT_TYPES.GRANT, occurredAt: at, actor: 'system', payload: { studentId: 's1', minutes: 60, grantId: `pg${seq}`, feeBasisId: 'FB1', expiresAt: '2099-12-31' }, reason: '付与' });
}
function codeOf(fn) {
  try { fn(); } catch (e) { return e.code || 'ERROR'; }
  return 'OK';
}
// <<< /BLOCK helpers
// >>> BLOCK tests type=function

test('過去日時の申請は PAST_DATETIME で拒否（イベントは増えない）', () => {
  const store = tmpStore(); seed(store);
  const before = store.allEvents().length;
  assert.equal(codeOf(() => api.submitReservation(store,
    { studentId: 's1', submissionId: 'subPast', candidateDatetimes: [PAST], hopeCount: 1 }, { at })),
  'PAST_DATETIME');
  assert.equal(store.allEvents().length, before, '拒否時にイベントが増えない');
});

test('過去と未来が混在する申請も拒否（1件でも過去なら丸ごと不受理）', () => {
  const store = tmpStore(); seed(store);
  assert.equal(codeOf(() => api.submitReservation(store,
    { studentId: 's1', submissionId: 'subMix', candidateDatetimes: [FUTURE, PAST], hopeCount: 2 }, { at })),
  'PAST_DATETIME');
});

test('未来日時の申請は通る（過剰拒否していないことの確認）', () => {
  const store = tmpStore(); seed(store);
  const r = api.submitReservation(store,
    { studentId: 's1', submissionId: 'subOk', candidateDatetimes: [FUTURE], hopeCount: 1 }, { at });
  assert.ok(!r.error, '未来日時の申請が通る');
});

test('過去日時の確定は PAST_DATETIME（券を消費しない）', () => {
  const store = tmpStore(); seed(store);
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [FUTURE], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at });
  const before = store.eventsOfType(EVENT_TYPES.CONSUME).length;
  assert.equal(codeOf(() => api.confirmReservation(store,
    { studentId: 's1', reservationId: 'rPast', minutes: 60, datetime: PAST }, { at })), 'PAST_DATETIME');
  assert.equal(store.eventsOfType(EVENT_TYPES.CONSUME).length, before, '拒否時に消化が起きない');
});

test('変更申請の過去候補は PAST_DATETIME（元予約は有効なまま）', () => {
  const store = tmpStore(); seed(store);
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [FUTURE], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: FUTURE }, { at });
  assert.equal(codeOf(() => api.requestChange(store,
    { studentId: 's1', reservationId: 'r1', changeId: 'chPast', candidateDatetimes: [PAST] }, { at })),
  'PAST_DATETIME');
  const r = api.getMyReservations(store, 's1').reservations.find((x) => x.reservationId === 'r1');
  assert.equal(r.status, 'CONFIRMED', '変更申請が拒否されたら元予約は確定のまま');
});

test('変更確定の過去日時は PAST_DATETIME（元予約を解放しない）', () => {
  const store = tmpStore(); seed(store);
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [FUTURE], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: FUTURE }, { at });
  assert.equal(codeOf(() => api.confirmChange(store,
    { reservationId: 'r1', newReservationId: 'r2', changeId: 'ch1', newDatetime: PAST }, { at })),
  'PAST_DATETIME');
  const r = api.getMyReservations(store, 's1').reservations.find((x) => x.reservationId === 'r1');
  assert.equal(r.status, 'CONFIRMED', '変更確定が拒否されたら元予約は解放されない（2イベント対が片方だけにならない）');
});

test('同じ瞬間（Z 表記）も過去として扱う（表記ゆれですり抜けない）', () => {
  const store = tmpStore(); seed(store);
  // at = 2025-06-05T10:00+09:00 = 2025-06-05T01:00Z
  assert.equal(codeOf(() => api.submitReservation(store,
    { studentId: 's1', submissionId: 'subZ', candidateDatetimes: ['2025-06-05T00:59:00Z'], hopeCount: 1 }, { at })),
  'PAST_DATETIME');
  assert.equal(codeOf(() => api.submitReservation(store,
    { studentId: 's1', submissionId: 'subZ2', candidateDatetimes: ['2025-06-05T01:01:00Z'], hopeCount: 1 }, { at })),
  'OK');
});
// <<< /BLOCK tests
// >>> BLOCK footer type=footer
// <<< /BLOCK footer

// >>> BLOCK e2e type=function
// HTTP 経由の実測: 生徒APIの入力エラーでサーバが落ちないこと（実測でプロセス即死を踏んだ回帰）
const { createServer } = require('../src/server');
test('HTTP: 過去日の申請は 400 PAST_DATETIME で、その後もサーバが応答し続ける', async () => {
  const os2 = require('os');
  const prev = process.env.MusicStudio_DATA;
  process.env.MusicStudio_DATA = fs.mkdtempSync(path.join(os2.tmpdir(), 'ms-past-http-'));
  const server = createServer();
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const past = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const r1 = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-student-id': 'S2' },
      body: JSON.stringify({ minutes: 60, candidates: [past] }),
    });
    assert.equal(r1.status, 400);
    assert.equal((await r1.json()).error, 'PAST_DATETIME');
    // 落ちていないことの確認（同じプロセスが次のリクエストへ答える）
    const r2 = await fetch(`${base}/api/me`, { headers: { 'x-student-id': 'S2' } });
    assert.equal(r2.status, 200, '入力エラー1件でサーバが死なない');
    // 他の入力エラーも同様に 400 で返る（未処理拒否にならない）
    const r3 = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-student-id': 'S2' },
      body: JSON.stringify({ minutes: 60, candidates: [] }),
    });
    assert.equal(r3.status, 400);
    assert.equal((await fetch(`${base}/api/me`, { headers: { 'x-student-id': 'S2' } })).status, 200);
  } finally {
    server.close();
    if (prev === undefined) delete process.env.MusicStudio_DATA; else process.env.MusicStudio_DATA = prev;
  }
});
// <<< /BLOCK e2e
