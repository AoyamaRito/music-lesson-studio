// >>> BLOCK header type=header
'use strict';
// レッドチーム（dark_heros）が実証した穴の回帰テスト
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventStore } = require('../src/events/store');
const { rebuildAll } = require('../src/projections/rebuild');
const api = require('../src/api');

// <<< /BLOCK header
// >>> BLOCK freshStore type=function
function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-'));
  return new EventStore(path.join(dir, 'events.jsonl'));
}
// <<< /BLOCK freshStore
// >>> BLOCK seedTicket type=function
// 最小シード: 生徒s1に60分券を付与して確定予約を作る
function seedTicket(store, { studentId = 's1', minutes = 60, expiresAt = null } = {}) {
  store.append({ eventId: `G-${Math.random()}`, type: 'GRANT', occurredAt: new Date().toISOString(), actor: 'teacher', reason: 'seed', payload: { studentId, minutes, grantId: `g-${Math.random()}`, feeBasisId: 'f1' } });
}
// <<< /BLOCK seedTicket
// >>> BLOCK footer type=footer

test('締切判定はタイムゾーン表記に依存しない（Z表記の締切超取消は1回消化）', () => {
  const store = freshStore();
  seedTicket(store);
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2026-03-10T19:00:00+09:00' }, { at: '2026-03-08T00:00:00Z', actor: 'teacher' });
  // 締切 = 3/8 17:00 JST = 3/8 08:00Z。締切後の Z 表記で取消 → 無料取消になってはならない
  const r = api.cancelReservation(store, { reservationId: 'r1', studentId: 's1' }, { at: '2026-03-08T11:00:00Z', actor: 's1' });
  assert.equal(r.events[0].type, 'RESERVATION_CANCELLED_FEE');
  // 同一瞬間の +09:00 表記（辞書比較では締切後になる）でも同じ判定
  const store2 = freshStore();
  seedTicket(store2);
  api.confirmReservation(store2, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2026-03-10T19:00:00+09:00' }, { at: '2026-03-08T00:00:00Z', actor: 'teacher' });
  const r2 = api.cancelReservation(store2, { reservationId: 'r1', studentId: 's1' }, { at: '2026-03-08T20:00:00+09:00', actor: 's1' });
  assert.equal(r2.events[0].type, 'RESERVATION_CANCELLED_FEE');
});

test('slotKey 未指定でも同一日時の二重確定は拒否される', () => {
  const store = freshStore();
  seedTicket(store); seedTicket(store);
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2026-03-10T14:00:00+09:00' }, { at: '2026-03-08T00:00:00Z', actor: 'teacher' });
  assert.throws(
    () => api.confirmReservation(store, { studentId: 's1', reservationId: 'r2', minutes: 60, datetime: '2026-03-10T14:00:00+09:00' }, { at: '2026-03-08T00:00:00Z', actor: 'teacher' }),
    (e) => e.code === 'SLOT_CONFLICT'
  );
});

test('生徒NG: 登録→解除→再登録が受理される（冪等黙殺されない）', () => {
  const store = freshStore();
  api.setStudentNg(store, { studentId: 's1', datetime: '2026-03-10T10:00:00Z' }, { at: '2026-03-01T00:00:00Z', actor: 's1' });
  api.clearStudentNg(store, { studentId: 's1', datetime: '2026-03-10T10:00:00Z' }, { at: '2026-03-01T01:00:00Z', actor: 's1' });
  const r = api.setStudentNg(store, { studentId: 's1', datetime: '2026-03-10T10:00:00Z' }, { at: '2026-03-01T02:00:00Z', actor: 's1' });
  assert.ok(r);
  const { state } = { state: rebuildAll(store.allEvents()) };
  const keys = Object.keys(state.booking.studentNg);
  assert.equal(keys.length, 1);
  // Z 表記でも正規 JST 形式で登録される
  assert.ok(keys[0].endsWith('+09:00'), keys[0]);
});

test('枠状態: open→ng への切替が受理される（冪等黙殺されない）+ 不正 slotKey は拒否', () => {
  const store = freshStore();
  api.setSlotAvailability(store, { slotKey: '2026-12-20T14:00', status: 'open' }, { at: '2026-12-01T00:00:00Z', actor: 'teacher' });
  const r = api.setSlotAvailability(store, { slotKey: '2026-12-20T14:00', status: 'ng' }, { at: '2026-12-01T01:00:00Z', actor: 'teacher' });
  assert.ok(r);
  const { state } = { state: rebuildAll(store.allEvents()) };
  assert.equal(state.booking.slotAvailability['2026-12-20T14:00'], 'ng');
  assert.throws(
    () => api.setSlotAvailability(store, { slotKey: '2026-12-20T14:00:00+09:00', status: 'open' }, { at: '2026-12-01T02:00:00Z', actor: 'teacher' }),
    (e) => e.code === 'INVALID_INPUT'
  );
});

test('chooseTicket: 配列を渡しても explicitGrantId でクラッシュしない・期限切れ券は消化しない', () => {
  const { chooseTicket } = require('../src/projections/booking');
  const list = [
    { grantId: 'g1', studentId: 's1', minutes: 60, state: 'available', seq: 1 },
    { grantId: 'g2', studentId: 's1', minutes: 60, state: 'available', expiresAt: '2026-03-10', seq: 2 },
  ];
  // 配列 + 明示指定 → TypeError にならない
  assert.equal(chooseTicket(list, { studentId: 's1', minutes: 60, lessonDate: '2026-03-09', explicitGrantId: 'g1' }).grantId, 'g1');
  assert.equal(chooseTicket(list, { studentId: 's1', minutes: 60, lessonDate: '2026-03-09', explicitGrantId: 'gX' }), null);
  // 期限切れ（受講日 > expiresAt）は通常経路でも選ばれない
  const picked = chooseTicket(list, { studentId: 's1', minutes: 60, lessonDate: '2026-03-11' });
  assert.ok(!picked || picked.grantId !== 'g2');
});

// <<< /BLOCK footer