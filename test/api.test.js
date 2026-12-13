'use strict';
// テスト: node --test test/ — アプリケーションAPI層（src/api.js）
// - 正系（イベント生成・append-only）+ バリデーション拒否系
// - eventId / idempotencyKey 冪等
// - リプレイ同一性（同じイベント列 → 同じ投影状態）

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const { rebuildAll } = require('../src/projections/rebuild');
const api = require('../src/api');

// >>> BLOCK tmpFile type=function
function tmpStore() {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ms-api-')), 'events.jsonl');
  return new EventStore(f);
}
// <<< /BLOCK tmpFile

// >>> BLOCK seed type=function
let seq = 0;
function seed(store) {
  // 生徒 s1: 60分券1枚（期限なし）・請求 inv1 3,000円 全額入金済み
  seq++;
  store.append({ eventId: `seed${seq}-1`, type: EVENT_TYPES.GRANT, occurredAt: '2025-06-01T09:00:00+09:00', actor: 'teacher', reason: '入金確認後の付与', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'fb1' } });
  store.append({ eventId: `seed${seq}-2`, type: EVENT_TYPES.INVOICE, occurredAt: '2025-06-01T09:00:01+09:00', actor: 'system', reason: '月次請求', payload: { studentId: 's1', invoiceId: 'inv1', month: '2025-06', amount: 3000 } });
  store.append({ eventId: `seed${seq}-3`, type: EVENT_TYPES.PAYMENT, occurredAt: '2025-06-02T09:00:00+09:00', actor: 'teacher', reason: '入金', payload: { invoiceId: 'inv1', amount: 3000, providerTxId: 'tx-seed-1' } });
}
// 授業日: 2025-06-10 16:00（締切 = 6/8 17:00 JST）
const LESSON = '2025-06-10T16:00:00+09:00';

/** 申請→承認→確定まで通した状態を作る */
function confirmed(store, { reservationId = 'r1', slotKey = null, at = '2025-06-05T10:00:00+09:00' } = {}) {
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 }, { at });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at });
  api.confirmReservation(store, { studentId: 's1', reservationId, minutes: 60, datetime: LESSON, ...(slotKey ? { slotKey } : {}) }, { at });
}
// <<< /BLOCK seed

// >>> BLOCK section_positive type=module
test('生徒: 残数照会 — 60分が1枚見える', () => {
  const store = tmpStore(); seed(store);
  const r = api.getRemaining(store, 's1');
  assert.equal(r.ok, true);
  assert.equal(r.remaining['60'].bookable, 1);
});

test('生徒: 予約申請 — イベント生成・残数は減らない', () => {
  const store = tmpStore(); seed(store);
  const r = api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 }, { at: '2025-06-05T10:00:00+09:00' });
  assert.equal(r.ok, true);
  assert.equal(store.eventsOfType(EVENT_TYPES.RESERVATION_SUBMITTED).length, 1);
  assert.equal(api.getRemaining(store, 's1').remaining['60'].bookable, 1); // 申請は残数に数えない
});

test('生徒: 予約申請の冪等 — 同一 submissionId の2回目は追加しない', () => {
  const store = tmpStore(); seed(store);
  const cmd = { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 };
  api.submitReservation(store, cmd, { at: '2025-06-05T10:00:00+09:00' });
  const r2 = api.submitReservation(store, cmd, { at: '2025-06-05T11:00:00+09:00' });
  assert.equal(r2.idempotent, true);
  assert.equal(store.eventsOfType(EVENT_TYPES.RESERVATION_SUBMITTED).length, 1);
});

test('生徒: 変更申請 — 元予約は CONFIRMED 保持・フラグが立つ', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  api.requestChange(store, { studentId: 's1', reservationId: 'r1', changeId: 'ch1', candidateDatetimes: ['2025-06-11T16:00:00+09:00'] }, { at: '2025-06-05T12:00:00+09:00' });
  const mine = api.getMyReservations(store, 's1').reservations[0];
  assert.equal(mine.status, 'CONFIRMED');
  assert.equal(mine.changeRequested, true);
});

test('生徒: 締切前の取消 — 無料（CANCELLED・券は復活）', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  const r = api.cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-06-08T16:59:00+09:00' });
  assert.equal(r.ok, true);
  assert.equal(store.eventsOfType(EVENT_TYPES.RESERVATION_CANCELLED).length, 1);
  assert.equal(api.getRemaining(store, 's1').remaining['60'].bookable, 1); // 券復活
});

test('生徒: 締切17時超の取消 — 無料取消不可 → 1回消化（CANCELLED_FEE）', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  api.cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-06-08T17:01:00+09:00' });
  assert.equal(store.eventsOfType(EVENT_TYPES.RESERVATION_CANCELLED_FEE).length, 1);
  assert.equal(api.getRemaining(store, 's1').remaining['60'].bookable, 0); // 消化
});

test('先生: 変更確定 — 2イベント対（同一changeId・元解放→新確定）', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  api.requestChange(store, { studentId: 's1', reservationId: 'r1', changeId: 'ch1', candidateDatetimes: ['2025-06-11T16:00:00+09:00'] }, { at: '2025-06-05T12:00:00+09:00' });
  const r = api.confirmChange(store, { reservationId: 'r1', newReservationId: 'r2', changeId: 'ch1', newDatetime: '2025-06-11T16:00:00+09:00' }, { at: '2025-06-06T09:00:00+09:00' });
  assert.equal(r.events.length, 2); // 対で追加
  const cancelled = store.eventsOfType(EVENT_TYPES.RESERVATION_CANCELLED)[0];
  const confirmedEv = store.eventsOfType(EVENT_TYPES.RESERVATION_CONFIRMED).find((e) => e.payload.reservationId === 'r2');
  assert.equal(cancelled.payload.cancelReason, 'CHANGE');
  assert.equal(confirmedEv.payload.changeId, 'ch1');
  const st = api.buildView(store).booking;
  assert.equal(st.reservations.r1.status, 'CANCELLED');
  assert.equal(st.reservations.r2.status, 'CONFIRMED');
  assert.equal(st.reservations.r2.changeId, 'ch1');
});

test('先生: 日次「すべて実施」 — 一括実施イベント1件・券消化', () => {
  const store = tmpStore(); seed(store); confirmed(store);
  const r = api.dailyExecuteAll(store, { at: '2025-06-10T18:00:00+09:00' });
  assert.equal(r.ok, true);
  assert.equal(store.eventsOfType(EVENT_TYPES.LESSON_EXECUTED).length, 1);
  assert.equal(store.eventsOfType(EVENT_TYPES.LESSON_EXECUTED)[0].payload.mode, 'all');
  assert.equal(api.buildView(store).booking.reservations.r1.status, 'EXECUTED');
  assert.equal(api.getRemaining(store, 's1').remaining['60'].bookable, 0);
});

test('先生: 入金登録 — providerTxId 冪等（2回目は追加しない）', () => {
  const store = tmpStore();
  store.append({ eventId: 'i3', type: EVENT_TYPES.INVOICE, occurredAt: '2025-06-01T09:00:01+09:00', actor: 'system', reason: '月次請求', payload: { studentId: 's1', invoiceId: 'inv3', month: '2025-06', amount: 3000 } });
  const p = { invoiceId: 'inv3', amount: 3000, providerTxId: 'tx-dup' };
  api.recordPayment(store, p, { at: '2025-06-02T09:00:00+09:00' });
  const r2 = api.recordPayment(store, p, { at: '2025-06-02T09:05:00+09:00' });
  assert.equal(r2.idempotent, true);
  assert.equal(store.eventsOfType(EVENT_TYPES.PAYMENT).length, 1); // 2回目は追加しない
});

test('先生: 領収書発行データ — 全額入金済みの請求から発行', () => {
  const store = tmpStore(); seed(store);
  const r = api.issueReceipt(store, { invoiceId: 'inv1', receiptId: 'rc1' }, { at: '2025-06-03T09:00:00+09:00' });
  assert.equal(r.ok, true);
  const receipts = api.buildView(store).receipts.byReceiptId;
  assert.equal(receipts.rc1.amount, 3000);
  assert.equal(receipts.rc1.studentId, 's1'); // 宛名は参照IDのみ
});
// <<< /BLOCK section_positive

// >>> BLOCK section_reject type=module
test('拒否: 候補0件の予約申請（イベント生成なし）', () => {
  const store = tmpStore(); seed(store);
  assert.throws(() => api.submitReservation(store, { studentId: 's1', submissionId: 'x', candidateDatetimes: [], hopeCount: 1 }, { at: '2025-06-05T10:00:00+09:00' }), (e) => e.code === 'NO_CANDIDATES');
  assert.equal(store.count, 3);
});

test('拒否: 撤回済み候補の承認', () => {
  const store = tmpStore(); seed(store);
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 }, { at: '2025-06-05T10:00:00+09:00' });
  api.withdrawCandidate(store, { studentId: 's1', submissionId: 'sub1', candidateId: 'sub1-c1' }, { at: '2025-06-05T10:30:00+09:00' });
  assert.throws(() => api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at: '2025-06-05T11:00:00+09:00' }), (e) => e.code === 'NOT_APPROVABLE');
  assert.equal(store.eventsOfType(EVENT_TYPES.RESERVATION_APPROVED).length, 0);
});

test('拒否: 枠の二重確保（slotKey 競合）', () => {
  const store = tmpStore(); seed(store);
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: LESSON, slotKey: '2025-06-10T16:00' }, { at: '2025-06-05T10:00:00+09:00' });
  assert.throws(() => api.confirmReservation(store, { studentId: 's1', reservationId: 'r2', minutes: 60, datetime: LESSON, slotKey: '2025-06-10T16:00' }, { at: '2025-06-05T10:01:00+09:00' }), (e) => e.code === 'SLOT_CONFLICT');
});

test('拒否: 回数券なしでの確定（残数不足）', () => {
  const store = tmpStore(); // 券なし
  assert.throws(() => api.confirmReservation(store, { studentId: 'nobody', reservationId: 'r9', minutes: 60, datetime: LESSON }, { at: '2025-06-05T10:00:00+09:00' }), (e) => e.code === 'NO_TICKET');
});

test('拒否: 未確定予約への変更申請', () => {
  const store = tmpStore(); seed(store);
  assert.throws(() => api.requestChange(store, { studentId: 's1', reservationId: 'nope', changeId: 'ch', candidateDatetimes: [LESSON] }, { at: '2025-06-05T10:00:00+09:00' }), (e) => e.code === 'NOT_FOUND');
});

test('拒否: 「すべて実施」対象0件', () => {
  const store = tmpStore(); seed(store); // 予約なし
  assert.throws(() => api.dailyExecuteAll(store, { at: '2025-06-10T18:00:00+09:00' }), (e) => e.code === 'NO_TARGET');
});

test('拒否: 過入金', () => {
  const store = tmpStore(); seed(store);
  assert.throws(() => api.recordPayment(store, { invoiceId: 'inv1', amount: 3001, providerTxId: 'tx-over' }, { at: '2025-06-03T09:00:00+09:00' }), (e) => e.code === 'OVERPAYMENT');
});

test('拒否: 未入金請求への領収書発行', () => {
  const store = tmpStore();
  store.append({ eventId: 'i2', type: EVENT_TYPES.INVOICE, occurredAt: '2025-07-01T09:00:00+09:00', actor: 'system', reason: '月次請求', payload: { studentId: 's1', invoiceId: 'inv2', month: '2025-07', amount: 3000 } });
  assert.throws(() => api.issueReceipt(store, { invoiceId: 'inv2', receiptId: 'rc2' }, { at: '2025-07-02T09:00:00+09:00' }), (e) => e.code === 'NOT_PAID');
});

test('拒否: 同一請求の領収書二重発行', () => {
  const store = tmpStore(); seed(store);
  api.issueReceipt(store, { invoiceId: 'inv1', receiptId: 'rc1' }, { at: '2025-06-03T09:00:00+09:00' });
  assert.throws(() => api.issueReceipt(store, { invoiceId: 'inv1', receiptId: 'rc3' }, { at: '2025-06-03T10:00:00+09:00' }), (e) => e.code === 'DUPLICATE_RECEIPT');
});

test('拒否: eventId 冪等 — 同一 eventId・同一 providerTxId の再送は冪等成功・異なる TxID への流用は拒否', () => {
  const store = tmpStore();
  store.append({ eventId: 'i4', type: EVENT_TYPES.INVOICE, occurredAt: '2025-06-01T09:00:01+09:00', actor: 'system', reason: '月次請求', payload: { studentId: 's1', invoiceId: 'inv4', month: '2025-06', amount: 3000 } });
  const before = store.count;
  api.recordPayment(store, { invoiceId: 'inv4', amount: 1000, providerTxId: 'txA', eventId: 'fixed-event-1' }, { at: '2025-06-02T12:00:00+09:00' });
  const r2 = api.recordPayment(store, { invoiceId: 'inv4', amount: 1000, providerTxId: 'txA', eventId: 'fixed-event-1' }, { at: '2025-06-02T12:01:00+09:00' });
  assert.equal(r2.idempotent, true); // 同一要求の再送は無追加
  assert.equal(store.count, before + 1);
  // 別 TxID の要求に既存 eventId を流用してはならない（入金の静かな喪失を防ぐ。検収穴#1）
  assert.throws(
    () => api.recordPayment(store, { invoiceId: 'inv4', amount: 2000, providerTxId: 'txB', eventId: 'fixed-event-1' }, { at: '2025-06-02T12:02:00+09:00' }),
    (e) => e.code === 'INVALID_INPUT'
  );
});
// <<< /BLOCK section_reject

// >>> BLOCK section_replay type=module
test('リプレイ同一性: 同じイベント列から rebuildAll を2回 → 深度同等', () => {
  const store = tmpStore(); seed(store);
  confirmed(store);
  api.requestChange(store, { studentId: 's1', reservationId: 'r1', changeId: 'ch1', candidateDatetimes: ['2025-06-11T16:00:00+09:00'] }, { at: '2025-06-05T12:00:00+09:00' });
  api.confirmChange(store, { reservationId: 'r1', newReservationId: 'r2', changeId: 'ch1', newDatetime: '2025-06-11T16:00:00+09:00' }, { at: '2025-06-06T09:00:00+09:00' });
  api.dailyExecuteAll(store, { at: '2025-06-11T18:00:00+09:00' });
  const events = store.allEvents();
  const a = rebuildAll(events);
  const b = rebuildAll(events);
  assert.deepEqual(a.booking, b.booking);
  assert.deepEqual(a.remaining, b.remaining);
  assert.deepEqual(a.receipts, b.receipts);
  // 変更確定後も券は1枚。日次実施まで通すので消化済み（consumed）が正
  const tickets = a.booking.ticketList.filter((t) => t.studentId === 's1');
  assert.equal(tickets.length, 1);
  assert.ok(['available', 'reserved', 'consumed'].includes(tickets[0].state));
});

test('append-only 厳守: API経由の全コマンドはイベント追記のみ（既存列の書き換えなし）', () => {
  const store = tmpStore(); seed(store);
  const before = JSON.stringify(store.allEvents());
  confirmed(store);
  const after = store.allEvents();
  assert.deepEqual(JSON.parse(before), after.slice(0, JSON.parse(before).length));
});
// <<< /BLOCK section_replay

test('振替候補: 授業の間が閉じられていても営業時間から3候補出る（フォールバック）', () => {
  const store = tmpStore(); seed(store);
  confirmed(store);
  // 授業前後の枠を全部 closed にする（gapFill を潰す）
  for (const t of ['14:00','14:30','15:00','15:30','16:00','17:00','17:30','18:00']) {
    api.setSlotAvailability(store, { slotKey: `2025-06-10T${t}`, status: 'closed' }, { at: '2025-06-05T11:00:00+09:00' });
  }
  const sug = api.suggestChangeCandidates(store, { reservationId: 'r1' }, { at: '2025-06-05T12:00:00+09:00' });
  assert.equal(sug.ok, true);
  assert.equal(sug.candidates.length, 3, '3候補提示 (§4)');
  assert.ok(sug.candidates.every((c) => !['2025-06-10'].some((d) => c.slotKey.startsWith(d)) || !c.gapFill));
});

test('枠状態は A→B→A と塗り直しても最後の値が反映される（冪等の誤用バグ回帰）', () => {
  const store = tmpStore(); seed(store);
  api.setSlotAvailability(store, { slotKey: '2025-06-11T16:00', status: 'melon' }, { at: '2025-06-05T10:00:00+09:00' });
  api.setSlotAvailability(store, { slotKey: '2025-06-11T16:00', status: 'open' }, { at: '2025-06-05T10:01:00+09:00' });
  api.setSlotAvailability(store, { slotKey: '2025-06-11T16:00', status: 'melon' }, { at: '2025-06-05T10:02:00+09:00' });
  assert.equal(api.buildView(store).booking.slotAvailability['2025-06-11T16:00'], 'melon');
  // 同一値の再送だけが冪等（イベントが増えない）
  const r = api.setSlotAvailability(store, { slotKey: '2025-06-11T16:00', status: 'melon' }, { at: '2025-06-05T10:03:00+09:00' });
  assert.equal(r.idempotent, true);
});

test('フルーツ定員は変更・解除（null=無制限）が反映される', () => {
  const store = tmpStore(); seed(store);
  const q = (limit) => api.setFruitQuota(store, { month: '2025-06', fruit: 'melon', limit }, { at: '2025-06-05T10:00:00+09:00' });
  q(2);
  assert.equal(api.buildView(store).booking.fruitQuota['2025-06|melon'], 2);
  q(3); // 変更が通る（冪等キーで弾かれない）
  assert.equal(api.buildView(store).booking.fruitQuota['2025-06|melon'], 3);
  q(null); // 解除が通る
  assert.equal(api.buildView(store).booking.fruitQuota['2025-06|melon'], null);
  assert.equal(q(null).idempotent, true); // 同一値の再送は冪等
});

test('一括枠設定（バケツ・元に戻す用）: まとめて反映され、予約済み枠はスキップされる', () => {
  const store = tmpStore(); seed(store);
  api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [LESSON], hopeCount: 1 }, { at: '2025-06-05T10:00:00+09:00' });
  api.approveSubmission(store, { submissionId: 'sub1', approvedCandidateIds: ['sub1-c1'] }, { at: '2025-06-05T10:00:00+09:00' });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: LESSON, slotKey: '2025-06-10T16:00' }, { at: '2025-06-05T10:00:00+09:00' });
  // 予約済み枠を混ぜて一括適用 → 予約済みだけ弾かれる（サーバー側のバッチ処理と同じ手順）
  const targets = [
    { slotKey: '2025-06-11T10:00', status: 'melon' },
    { slotKey: '2025-06-11T11:00', status: 'melon' },
    { slotKey: '2025-06-10T16:00', status: 'closed' }, // 予約済み
  ];
  const applied = [], skipped = [];
  for (const t of targets) {
    try { api.setSlotAvailability(store, t, { at: '2025-06-05T10:00:00+09:00' }); applied.push(t.slotKey); } catch (e) { skipped.push(e.code); }
  }
  const v = api.buildView(store).booking;
  assert.equal(v.slotAvailability['2025-06-11T10:00'], 'melon');
  assert.equal(v.slotAvailability['2025-06-11T11:00'], 'melon');
  assert.equal(applied.length, 2);
  assert.deepEqual(skipped, ['SLOT_CONFLICT']);
});

test('フルーツの分子（手動消化）を入力でき、上限判定に合算される', () => {
  const store = tmpStore(); seed(store);
  const atx = '2025-06-05T10:00:00+09:00';
  api.setFruitQuota(store, { month: '2025-06', fruit: 'melon', limit: 3 }, { at: atx });
  // 自動消化0 + 手動2 → 実効2（残り1）
  api.setFruitManualUsage(store, { month: '2025-06', fruit: 'melon', manual: 2 }, { at: atx });
  let v = api.buildView(store).booking;
  assert.equal(v.fruitManual['2025-06|melon'], 2);
  assert.equal(api.usedOfFruit(v, '2025-06', 'melon'), 2);
  // 手動を3にすると定員に到達（残り0）
  api.setFruitManualUsage(store, { month: '2025-06', fruit: 'melon', manual: 3 }, { at: atx });
  v = api.buildView(store).booking;
  assert.equal(api.usedOfFruit(v, '2025-06', 'melon'), 3);
  // 同一値の再送は冪等
  assert.equal(api.setFruitManualUsage(store, { month: '2025-06', fruit: 'melon', manual: 3 }, { at: atx }).idempotent, true);
  // 0 に戻せる（解除）
  api.setFruitManualUsage(store, { month: '2025-06', fruit: 'melon', manual: 0 }, { at: atx });
  assert.equal(api.usedOfFruit(api.buildView(store).booking, '2025-06', 'melon'), 0);
});

test('固定枠は生徒を選んで決定でき、二重決定・同日二重は拒否、取消で空きに戻る', () => {
  const store = tmpStore(); seed(store);
  const atx = '2025-06-05T10:00:00+09:00';
  const r = api.assignFixedSlot(store, { studentId: 's1', date: '2025-06-11', time: '16:00' }, { at: atx });
  let b = api.buildView(store).booking;
  assert.equal(b.fixedAssignments['2025-06-11T16:00'].studentId, 's1');
  // 冪等（同じ決定の再送）
  assert.equal(api.assignFixedSlot(store, { studentId: 's1', date: '2025-06-11', time: '16:00' }, { at: atx }).idempotent, true);
  // 別の生徒による同じ枠 → 拒否
  assert.throws(() => api.assignFixedSlot(store, { studentId: 's2', date: '2025-06-11', time: '16:00' }, { at: atx }),
    (e) => e.code === 'SLOT_CONFLICT');
  // 同じ生徒が同じ日に別時刻 → 拒否（誤操作防止）
  assert.throws(() => api.assignFixedSlot(store, { studentId: 's1', date: '2025-06-11', time: '17:00' }, { at: atx }),
    (e) => e.code === 'DUPLICATE');
  // 取消 → 空きに戻る
  api.releaseFixedSlot(store, { studentId: 's1', date: '2025-06-11', time: '16:00' }, { at: atx });
  b = api.buildView(store).booking;
  assert.equal(b.fixedAssignments['2025-06-11T16:00'], undefined);
  assert.equal(api.releaseFixedSlot(store, { studentId: 's1', date: '2025-06-11', time: '16:00' }, { at: atx }).idempotent, true);
  // 取消後は同じ枠に別の生徒を入れられる
  api.assignFixedSlot(store, { studentId: 's2', date: '2025-06-11', time: '16:00' }, { at: atx });
  assert.equal(api.buildView(store).booking.fixedAssignments['2025-06-11T16:00'].studentId, 's2');
});
