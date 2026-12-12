// >>> BLOCK header type=header
'use strict';
// 通知ディスパッチ層（§3.4 3層通知）の単体テスト。実送信はしない（モック注入のみ）。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const { NotificationDispatcher } = require('../src/notifications/dispatch');

const { NOTIFICATION_QUEUED, NOTIFICATION_SENT, NOTIFICATION_FAILED, NOTIFICATION_RETRIED } = EVENT_TYPES;

// <<< /BLOCK header
// >>> BLOCK tmpStore type=function
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-notify-'));
  return new EventStore(path.join(dir, 'events.jsonl'));
}
// <<< /BLOCK tmpStore

// >>> BLOCK senderMock type=function
function senderMock() {
  const calls = [];
  const fn = async (msg) => { calls.push(msg); };
  fn.calls = calls;
  return fn;
}
// <<< /BLOCK senderMock
// >>> BLOCK section_4 type=module

// --- ルーティング ---

test('ルーティング: 通常案件は mail/push で SMS には行かない', async () => {
  const store = tmpStore();
  const mailer = senderMock(); const pusher = senderMock(); const smsSender = senderMock();
  const d = new NotificationDispatcher(store, { mailer, pusher, smsSender });
  const r = await d.dispatch({ notificationId: 'n1', kind: 'RESERVATION_CONFIRMED', recipientId: 'stu1' });
  assert.equal(r.queued, true);
  assert.deepEqual(r.results.map((x) => x.layer), ['mail', 'push']);
  assert.equal(smsSender.calls.length, 0);
});

test('ルーティング: severe=true のときだけ SMS 層が追加される', async () => {
  const store = tmpStore();
  const mailer = senderMock(); const pusher = senderMock(); const smsSender = senderMock();
  const d = new NotificationDispatcher(store, { mailer, pusher, smsSender });
  const r = await d.dispatch({ notificationId: 'n2', kind: 'PAYMENT_FAILED', recipientId: 'stu1', severe: true });
  assert.deepEqual(r.results.map((x) => x.layer), ['mail', 'sms']);
  assert.equal(smsSender.calls.length, 1);
});

// --- 送信記録イベント ---

test('記録: QUEUED/SENT イベントが正本に追記される', async () => {
  const store = tmpStore();
  const d = new NotificationDispatcher(store, { mailer: senderMock() });
  await d.dispatch({ notificationId: 'n3', kind: 'INVOICE', recipientId: 'stu2' });
  const types = store.allEvents().map((e) => e.type);
  assert.ok(types.includes(NOTIFICATION_QUEUED));
  assert.ok(types.includes(NOTIFICATION_SENT));
});

// --- 失敗時の記録と再送 ---

test('失敗: FAILED が記録され、再送キューで RETRIED→成功 まで進む', async () => {
  const store = tmpStore();
  let fail = true;
// <<< /BLOCK section_4
// >>> BLOCK mailer type=function
  const mailer = async () => { if (fail) throw new Error('smtp down'); };
// <<< /BLOCK mailer
// >>> BLOCK section_6 type=module
  const d = new NotificationDispatcher(store, { mailer }, { maxRetries: 3 });
  const r = await d.dispatch({ notificationId: 'n4', kind: 'INVOICE', recipientId: 'stu3' });
  assert.equal(r.results[0].ok, false);
  assert.ok(store.eventsOfType(NOTIFICATION_FAILED).length >= 1);

  const retried1 = await d.processRetries();
  assert.equal(retried1.length, 1);
  assert.equal(retried1[0].ok, false); // まだ失敗中
  fail = false;
  const retried2 = await d.processRetries();
  assert.equal(retried2[0].ok, true);
  assert.ok(store.eventsOfType(NOTIFICATION_RETRIED).length >= 2);
});

test('再送: 最大回数を超えると再試行しない', async () => {
  const store = tmpStore();
// <<< /BLOCK section_6
// >>> BLOCK mailer_2 type=function
  const mailer = async () => { throw new Error('always down'); };
// <<< /BLOCK mailer_2
// >>> BLOCK section_8 type=module
  const d = new NotificationDispatcher(store, { mailer }, { maxRetries: 2 });
  await d.dispatch({ notificationId: 'n5', kind: 'INVOICE', recipientId: 'stu4' });
  const r1 = await d.processRetries(); // attempt 2（== maxRetries なので試行）
  assert.equal(r1.length, 1);
  const r2 = await d.processRetries(); // attempt 3 > maxRetries → 試行せず放棄を記録
  assert.equal(r2.length, 0);
  const failed = store.eventsOfType(NOTIFICATION_FAILED);
  // 試行は attempt 1・2。3回目は試行せず「放棄（abandoned）」を記録する
  assert.deepEqual(failed.map((e) => e.payload.attempt), [1, 2, 2]);
  assert.ok(failed[2].payload.abandoned);
  assert.ok(failed[2].idempotencyKey.includes('abandoned'));
});

// --- 冪等 ---

test('冪等: 同一 notificationId の再ディスパッチは無視される', async () => {
  const store = tmpStore();
  const mailer = senderMock();
  const d = new NotificationDispatcher(store, { mailer });
  await d.dispatch({ notificationId: 'n6', kind: 'INVOICE', recipientId: 'stu5' });
  const second = await d.dispatch({ notificationId: 'n6', kind: 'INVOICE', recipientId: 'stu5' });
  assert.equal(second.queued, false);
  assert.equal(mailer.calls.length, 1); // 二重送信なし
  assert.equal(store.eventsOfType(NOTIFICATION_QUEUED).length, 1);
});

test('冪等: 送信記録イベントにも試行単位の冪等キーが付き、store が重複を拒否する', async () => {
  const store = tmpStore();
  const d = new NotificationDispatcher(store, { mailer: senderMock() });
  await d.dispatch({ notificationId: 'n7', kind: 'INVOICE', recipientId: 'stu6' });
  const sent = store.eventsOfType(NOTIFICATION_SENT)[0];
  assert.ok(sent.idempotencyKey);
  assert.throws(() => store.append({ ...sent, eventId: 'dup-event' }), /冪等キー重複/);
});

// --- 通知失敗は他の状態を書き換えない ---

test('分離: 通知失敗イベントが追加されても予約/残数系イベントは不変', async () => {
  const store = tmpStore();
  // 先に予約状態を作る（通知層は触らない前提の土台イベント）
  store.append({
    eventId: 'ev-res1', type: 'RESERVATION_CONFIRMED', occurredAt: '2025-12-11T09:00:00Z',
    actor: 'teacher', reason: '承認', payload: { studentId: 'stu7', reservationId: 'r1', minutes: 60, datetime: '2025-12-20T10:00:00+09:00' },
  });
  const before = store.allEvents().slice();
  const beforeTypes = before.map((e) => e.type);

// <<< /BLOCK section_8
// >>> BLOCK mailer_3 type=function
  const mailer = async () => { throw new Error('dead'); };
// <<< /BLOCK mailer_3
// >>> BLOCK footer type=footer
  const d = new NotificationDispatcher(store, { mailer }, { maxRetries: 1 });
  await d.dispatch({ notificationId: 'n8', kind: 'RESERVATION_CONFIRMED', recipientId: 'stu7' });
  await d.processRetries();

  // 既存イベント列（eventId と内容）が1つも変わっていないこと
  const after = store.allEvents().slice(0, before.length);
  assert.deepEqual(after.map((e) => e.eventId), before.map((e) => e.eventId));
  assert.deepEqual(after, before);
  // 追加されたのは通知系イベントのみ
  const added = store.allEvents().slice(before.length).map((e) => e.type);
  for (const t of added) {
    assert.ok(t.startsWith('NOTIFICATION_'), `予約/残数系が書き換わった: ${t}`);
  }
  assert.deepEqual(beforeTypes, ['RESERVATION_CONFIRMED']);
});

// <<< /BLOCK footer