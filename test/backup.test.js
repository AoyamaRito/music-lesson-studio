// >>> BLOCK header type=header
'use strict';
// 復旧試験（§3.5）: 破壊 → リストア → rebuild で同一状態 → 再同期で二重イベントなし
// 実行: node --test test/backup.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore, newEventId } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const { rebuildAll } = require('../src/projections/rebuild');
const { createBackup, restoreLatest, listBackups } = require('../src/backup');
const { runRecoveryCheck, detectPaidButStopped, detectConfirmedButAvailable } = require('../src/recovery');
const { NotificationDispatcher } = require('../src/notifications/dispatch');

// <<< /BLOCK header
// >>> BLOCK tmpDir type=function
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ms-bk-'));
}
// <<< /BLOCK tmpDir
// >>> BLOCK section_2 type=module

let seq = 0;
// <<< /BLOCK section_2
// >>> BLOCK ev type=function
function ev(type, payload, extra = {}) {
  return {
    eventId: newEventId() + (++seq),
    type,
    occurredAt: extra.at || `2025-06-0${(seq % 9) + 1}T10:00:00Z`,
    actor: extra.actor || 'teacher',
    reason: extra.reason || 'test',
    ...(extra.key ? { idempotencyKey: extra.key } : {}),
    payload,
  };
}
// <<< /BLOCK ev

// >>> BLOCK buildStore type=function
/** 入金・確定・通知まで到達している正本を作る */
function buildStore(f) {
  const store = new EventStore(f);
  store.append(ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F1' }));
  store.append(ev(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-06-20T16:00:00+09:00' }));
  store.append(ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'INV1', month: '2025-06', amount: 10000 }));
  store.append(ev(EVENT_TYPES.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'SQ-TX-1' }, { key: 'SQ-TX-1' }));
  return store;
}
// <<< /BLOCK buildStore
// >>> BLOCK footer type=footer

test('破壊→リストア→rebuild で同一状態', async () => {
  const root = tmpDir();
  const f = path.join(root, 'events.jsonl');
  const store = buildStore(f);

  // 通知を先に正本へ記録してからバックアップ（復旧後の再同期で二重通知を検証するため）
  const sent = [];
  const d1 = new NotificationDispatcher(store, { mailer: () => { sent.push('a'); } });
  await d1.dispatch({ notificationId: 'N1', kind: 'INVOICE', recipientId: 'S1' });
  assert.equal(sent.length, 1);
  assert.equal(store.eventsOfType(EVENT_TYPES.NOTIFICATION_SENT).length, 1);

  const before = rebuildAll(store.allEvents());

  const backupDir = path.join(root, 'backups');
  const { eventCount } = createBackup(store, backupDir);
  assert.equal(eventCount, 6); // 4イベント + 通知（QUEUED/SENT）
  assert.equal(listBackups(backupDir).length, 1);

  // 破壊: 正本を削除し、さらに壊れたファイルを置く
  fs.unlinkSync(f);
  fs.writeFileSync(f, '{"eventId":"BROKEN",\n');

  const restored = restoreLatest(backupDir, f);
  assert.equal(restored.eventCount, 6);

  const store2 = new EventStore(f);
  assert.equal(store2.count, 6);
  assert.deepEqual(rebuildAll(store2.allEvents()), before); // 同一状態
});

test('再同期で二重イベントなし（冪等キー・通知とも）', async () => {
  const sent = [];
  const root = tmpDir();
  const f = path.join(root, 'events.jsonl');
  const store = buildStore(f);
  const backupDir = path.join(root, 'backups');

  // 通知を正本へ記録してからバックアップ（復旧後の再同期で二重通知を検証するため）
  await new NotificationDispatcher(store, { mailer: () => { sent.push('a'); } })
    .dispatch({ notificationId: 'N1', kind: 'INVOICE', recipientId: 'S1' });
  assert.equal(sent.length, 1);
  createBackup(store, backupDir);
  assert.equal(store.count, 6); // 4イベント + 通知2件（QUEUED/SENT）

  // 破壊→リストア
  fs.unlinkSync(f);
  restoreLatest(backupDir, f);
  const store2 = new EventStore(f);

  // 再同期1: 同じ providerTxId（冪等キー）の入金は拒否される → 二重請求なし
  assert.throws(
    () => store2.append(ev(EVENT_TYPES.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'SQ-TX-1' }, { key: 'SQ-TX-1' })),
    /冪等キー重複/,
  );

  // 再同期2: 同じ notificationId の再ディスパッチは queued:false → 二重通知なし
  const d2 = new NotificationDispatcher(store2, { mailer: () => { sent.push('b'); } });
  const r = await d2.dispatch({ notificationId: 'N1', kind: 'INVOICE', recipientId: 'S1' });
  assert.equal(r.queued, false);
  assert.equal(sent.length, 1); // 再送信されていない
  assert.equal(store2.count, 6); // 復旧側に新規イベントは増えない
});

test('復旧検知: 入金済みなのに未払い停止／確定済みなのに空き扱い', () => {
  const root = tmpDir();
  const f = path.join(root, 'events.jsonl');

  // (a) 正常系: 検知ゼロ + 再構築時間が記録される
  const ok = buildStore(f);
  const r1 = runRecoveryCheck(ok, rebuildAll);
  assert.equal(r1.findings.length, 0);
  assert.ok(typeof r1.rebuildMs === 'number' && r1.rebuildMs >= 0);

  // (b) 入金済みなのに停止（整合を崩した状態を直接 projectUnpaid へ）
  const { projectUnpaid } = require('../src/projections/unpaid');
  const unpaidEv = [
    ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'INV9', month: '2025-01', amount: 10000 }, { at: '2025-01-05T00:00:00Z' }),
    ev(EVENT_TYPES.PAYMENT, { invoiceId: 'INV9', amount: 10000, providerTxId: 'SQ-TX-9' }, { key: 'SQ-TX-9' }),
  ];
  // 全額入金済みでも停止フラグが立った状態（復旧時に起きうる不整合）を注入して検知できること
  const fake = { byStudent: { S1: { unpaid: [], stopped: true } } };
  assert.deepEqual(detectPaidButStopped(fake).map((x) => x.kind), ['PAID_BUT_STOPPED']);
  assert.equal(detectPaidButStopped(projectUnpaid(unpaidEv)).length, 0); // 正常データは検知しない

  // (c) 確定済みなのに空き扱い（チケット未確保の CONFIRMED）
  const bookingEv = [
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F1' }),
    ev(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-06-20T16:00:00+09:00' }),
  ];
  const { projectBooking } = require('../src/projections/booking');
  const bk = projectBooking(bookingEv);
  assert.equal(detectConfirmedButAvailable(bk).length, 0); // 正常は ticket=reserved（確保済み）
  bk.ticketList[0].state = 'available'; // 空きに戻ってしまった（復旧時の不整合）
  assert.deepEqual(detectConfirmedButAvailable(bk).map((x) => x.kind), ['CONFIRMED_BUT_AVAILABLE']);
});

// <<< /BLOCK footer