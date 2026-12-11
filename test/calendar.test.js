// >>> BLOCK header type=header
'use strict';
// test/calendar.test.js — Google Calendar 一方向反映（§3.4）のテスト
// 実 API は叩かない（fetch を注入）。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const { projectBooking } = require('../src/projections/booking');
const { GoogleCalendarSync, projectCalendarSync } = require('../src/integrations/googleCalendar');

// <<< /BLOCK header
// >>> BLOCK tmpStore type=function
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcal-'));
  return new EventStore(path.join(dir, 'events.jsonl'));
}
// <<< /BLOCK tmpStore

// >>> BLOCK makeBooking type=function
/** 予約イベント列を流し込み、booking 状態を返す */
function makeBooking(store, { reservationId = 'res1', studentId = 'stu1', datetime = '2025-03-10T16:00:00+09:00', minutes = 60, cancel = false } = {}) {
  store.append({
    eventId: `e-sub-${reservationId}`, type: EVENT_TYPES.RESERVATION_SUBMITTED,
    occurredAt: '2025-03-05T10:00:00+09:00', actor: studentId, reason: 'テスト',
    payload: { studentId, submissionId: `sub-${reservationId}`, candidateDatetimes: [datetime], hopeCount: 1 },
  });
  store.append({
    eventId: `e-ap-${reservationId}`, type: EVENT_TYPES.RESERVATION_APPROVED,
    occurredAt: '2025-03-05T11:00:00+09:00', actor: 'teacher', reason: 'テスト',
    payload: { submissionId: `sub-${reservationId}`, approvedCandidateIds: [`${`sub-${reservationId}`}-c1`], partiallyApproved: false },
  });
  store.append({
    eventId: `e-gr-${reservationId}`, type: EVENT_TYPES.GRANT,
    occurredAt: '2025-03-01T00:00:00+09:00', actor: 'system', reason: 'テスト',
    payload: { studentId, minutes, grantId: `g-${reservationId}`, feeBasisId: 'f1', expiresAt: null },
  });
  store.append({
    eventId: `e-cf-${reservationId}`, type: EVENT_TYPES.RESERVATION_CONFIRMED,
    occurredAt: '2025-03-05T12:00:00+09:00', actor: 'teacher', reason: 'テスト',
    payload: { studentId, reservationId, minutes, datetime, grantId: `g-${reservationId}` },
  });
  if (cancel) {
    store.append({
      eventId: `e-ca-${reservationId}`, type: EVENT_TYPES.RESERVATION_CANCELLED,
      occurredAt: '2025-03-06T09:00:00+09:00', actor: studentId, reason: 'テスト取消',
      payload: { studentId, reservationId, cancelReason: 'STUDENT' },
    });
  }
  return projectBooking(store.allEvents());
}
// <<< /BLOCK makeBooking

// >>> BLOCK mockFetch type=function
function mockFetch(handler) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    return handler({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null }, calls.length);
  };
  fn.calls = calls;
  return fn;
}
// <<< /BLOCK mockFetch

// >>> BLOCK okJson type=function
const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
// <<< /BLOCK okJson
// >>> BLOCK footer type=footer

test('確定予約を1回だけ反映する（再実行で二重作成しない）', async () => {
  const store = tmpStore();
  const state = makeBooking(store);
  const fetchImpl = mockFetch(() => okJson({ id: 'gcal-evt-1' }));
  const sync = new GoogleCalendarSync({ store, accessToken: 'tok', fetchImpl });

  const s1 = await sync.syncAll(state);
  assert.deepStrictEqual(s1, { created: 1, updated: 0, deleted: 0, failed: 0, skipped: 0 });
  assert.strictEqual(fetchImpl.calls.length, 1);
  assert.strictEqual(fetchImpl.calls[0].method, 'POST');
  assert.strictEqual(fetchImpl.calls[0].body.start.dateTime, '2025-03-10T16:00:00+09:00');
  assert.strictEqual(fetchImpl.calls[0].body.end.dateTime, '2025-03-10T17:00:00+09:00'); // 60分

  // 再実行: googleEventId 記録済み → 何もしない
  const s2 = await sync.syncAll(projectBooking(store.allEvents()));
  assert.strictEqual(s2.created, 0);
  assert.strictEqual(s2.skipped, 1);
  assert.strictEqual(fetchImpl.calls.length, 1); // fetch 増えない = 二重作成なし

  const { synced } = projectCalendarSync(store.allEvents());
  assert.strictEqual(synced.get('res1').googleEventId, 'gcal-evt-1');
});

test('変更は PATCH で反映される', async () => {
  const store = tmpStore();
  makeBooking(store);
  const fetchImpl = mockFetch(() => okJson({ id: 'gcal-evt-1' }));
  const sync = new GoogleCalendarSync({ store, accessToken: 'tok', fetchImpl });
  await sync.syncAll(projectBooking(store.allEvents()));

  // 変更（Q-09 対案 仮採用）: 元予約の取消 + 新 reservationId の確定
  store.append({
    eventId: 'e-cancel-chg', type: EVENT_TYPES.RESERVATION_CANCELLED,
    occurredAt: '2025-03-07T10:00:00+09:00', actor: 'teacher', reason: '変更(対1)',
    payload: { studentId: 'stu1', reservationId: 'res1', cancelReason: 'CHANGE' },
  });
  store.append({
    eventId: 'e-gr2', type: EVENT_TYPES.GRANT,
    occurredAt: '2025-03-01T00:00:00+09:00', actor: 'system', reason: 'テスト',
    payload: { studentId: 'stu1', minutes: 120, grantId: 'g2', feeBasisId: 'f1', expiresAt: null },
  });
  store.append({
    eventId: 'e-cf2', type: EVENT_TYPES.RESERVATION_CONFIRMED,
    occurredAt: '2025-03-07T10:00:01+09:00', actor: 'teacher', reason: '変更(対2)',
    payload: { studentId: 'stu1', reservationId: 'res1b', minutes: 120, datetime: '2025-03-12T18:00:00+09:00', grantId: 'g2', changeId: 'chg1' },
  });
  const s = await sync.syncAll(projectBooking(store.allEvents()));
  assert.strictEqual(s.created, 1); // 新予約
  assert.strictEqual(s.deleted, 1); // 旧予約の Google イベント削除
  const recent = fetchImpl.calls.filter((c) => c.method === 'DELETE' || c.method === 'POST');
  const del = recent.find((c) => c.method === 'DELETE');
  assert.ok(del.url.includes('gcal-evt-1'));
  const created = recent.find((c) => c.method === 'POST' && c.body.summary === 'レッスン (120分)');
  assert.strictEqual(created.body.summary, 'レッスン (120分)');
  assert.strictEqual(created.body.end.dateTime, '2025-03-12T20:00:00+09:00');
});

test('取消は DELETE・既に無くても成功扱い（冪等）', async () => {
  const store = tmpStore();
  const state = makeBooking(store);
  const fetchImpl = mockFetch(() => okJson({ id: 'gcal-evt-1' }));
  const sync = new GoogleCalendarSync({ store, accessToken: 'tok', fetchImpl });
  await sync.syncAll(state);

  store.append({
    eventId: 'e-ca1', type: EVENT_TYPES.RESERVATION_CANCELLED,
    occurredAt: '2025-03-06T09:00:00+09:00', actor: 'stu1', reason: '取消',
    payload: { studentId: 'stu1', reservationId: 'res1', cancelReason: 'STUDENT' },
  });
  // 1回目: 200
  let s = await sync.syncAll(projectBooking(store.allEvents()));
  assert.strictEqual(s.deleted, 1);
  // 2回目: 410 Gone でも失敗にしない（再実行冪等）
  fetchImpl.calls.length = 0;
  const sync2 = new GoogleCalendarSync({ store, accessToken: 'tok', fetchImpl: mockFetch(() => ({ ok: false, status: 410, text: async () => 'Gone' })) });
  s = await sync2.syncAll(projectBooking(store.allEvents()));
  assert.strictEqual(s.deleted, 1);
  assert.strictEqual(s.failed, 0);
});

test('反映失敗は要確認イベントとして記録され、予約・残数は不変・再反映できる', async () => {
  const store = tmpStore();
  const before = projectBooking(store.allEvents());
  const state = makeBooking(store);
  const failing = new GoogleCalendarSync({
    store, accessToken: 'tok',
    fetchImpl: mockFetch(() => ({ ok: false, status: 500, text: async () => 'backend error' })),
  });
  const s = await failing.syncAll(state);
  assert.strictEqual(s.failed, 1);
  assert.strictEqual(s.created, 0);

  // 要確認イベントが正本に記録されている
  const fails = store.eventsOfType(EVENT_TYPES.GOOGLE_SYNC_FAILED);
  assert.strictEqual(fails.length, 1);
  assert.strictEqual(fails[0].payload.reservationId, 'res1');
  const { pending } = projectCalendarSync(store.allEvents());
  assert.strictEqual(pending.length, 1);
  assert.ok(pending[0].errorMessage.includes('500'));

  // 予約状態は反映の前後で不変（google イベント型は予約・残数を書き換えない）
  const after = projectBooking(store.allEvents());
  assert.strictEqual(after.reservations.res1.status, 'CONFIRMED');
  assert.strictEqual(after.ticketList.find((t) => t.grantId === 'g-res1').state, 'reserved');

  // 再反映（fetch 復旧）→ 成功し GOOGLE_SYNCED が記録される
  const recovered = new GoogleCalendarSync({ store, accessToken: 'tok', fetchImpl: mockFetch(() => okJson({ id: 'gcal-evt-2' })) });
  const s2 = await recovered.syncAll(projectBooking(store.allEvents()));
  assert.strictEqual(s2.created, 1);
  const synced = store.eventsOfType(EVENT_TYPES.GOOGLE_SYNCED);
  assert.strictEqual(synced.length, 1);
  assert.strictEqual(synced[0].payload.googleEventId, 'gcal-evt-2');

  // 復旧後の再実行は触らない
  const s3 = await recovered.syncAll(projectBooking(store.allEvents()));
  assert.strictEqual(s3.skipped, 1);
  assert.strictEqual(s3.created, 0);
});

test('反映イベントはリプレイで同じ状態に再構築できる', async () => {
  const store = tmpStore();
  const state = makeBooking(store);
  const sync = new GoogleCalendarSync({ store, accessToken: 'tok', fetchImpl: mockFetch(() => okJson({ id: 'ge1' })) });
  await sync.syncAll(state);
  // 再読み込み（別インスタンス = リプレイ）
  const store2 = new EventStore(store.filePath);
  const a = projectCalendarSync(store.allEvents());
  const b = projectCalendarSync(store2.allEvents());
  assert.deepStrictEqual([...a.synced.entries()], [...b.synced.entries()]);
  assert.deepStrictEqual(a.pending, b.pending);
});

// <<< /BLOCK footer