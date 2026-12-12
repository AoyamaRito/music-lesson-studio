// >>> BLOCK header type=header
// 悪役「虚空 (Voidborn)」攻撃 — 空・ゼロ・1件・巨大・重複・二度打ち
import { EventStore, newEventId } from '../src/events/store.js';
import { projectBooking } from '../src/projections/booking.js';
import * as api from '../src/api.js';
import fs from 'fs';

const DIR = '/tmp/void-attack';
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });

let results = [];
// <<< /BLOCK header
// >>> BLOCK t type=function
const t = (name, fn) => {
  try {
    const r = fn();
    results.push({ name, outcome: r });
  } catch (e) {
    results.push({ name, error: e.constructor.name + ': ' + e.message });
  }
};
// <<< /BLOCK t
// >>> BLOCK ok type=function
const ok = (v) => results.push({ name: v.name, outcome: v.outcome });
// <<< /BLOCK ok
// >>> BLOCK section_3 type=module

// --- A1: 空イベント列で projectBooking ---
t('A1 projectBooking([]) → 空状態か', () => {
  const s = projectBooking([]);
  return { ticketList: s.ticketList.length, reservations: Object.keys(s.reservations).length, conf: s.conflicts.length };
});

// --- A2: 空イベント列で API 照会 ---
t('A2 getRemaining(空store, "s1") → 存在しない生徒', () => {
  const store = new EventStore(`${DIR}/a2.jsonl`);
  return api.getRemaining(store, 's1');
});
t('A3 getMyReservations(空store, "")', () => {
  const store = new EventStore(`${DIR}/a3.jsonl`);
  return api.getMyReservations(store, '');
});
t('A4 getMyReservations(store, null)', () => {
  const store = new EventStore(`${DIR}/a4.jsonl`);
  return api.getMyReservations(store, null);
});

// --- A5: candidateDatetimes 1件 / 重複のみ ---
t('A5 submitReservation 候補1件', () => {
  const store = new EventStore(`${DIR}/a5.jsonl`);
  const r = api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-05-20T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  return r;
});
t('A6 submitReservation 候補全部重複 ["x","x"] → 統合後1件だが hopeCount=2 は?', () => {
  const store = new EventStore(`${DIR}/a6.jsonl`);
  // hopeCount 2 は候補数2以下なので生通る。ただしイベントには重複除去後1件が入る
  return api.submitReservation(store, { studentId: 's1', submissionId: 'sub6', candidateDatetimes: ['2025-05-20T10:00:00+09:00', '2025-05-20T10:00:00+09:00'], hopeCount: 2 }, { at: '2025-05-20T10:00:00+09:00' });
});

// --- A7: 巨大候補 10^5 ---
t('A7 巨大 candidateDatetimes 10^5件', () => {
  const store = new EventStore(`${DIR}/a7.jsonl`);
  const dt = Array.from({ length: 100000 }, (_, i) => `2025-05-20T10:00:0${i % 10}+09:00`);
  const t0 = Date.now();
  const r = api.submitReservation(store, { studentId: 's1', submissionId: 'sub7', candidateDatetimes: dt, hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  return { ok: r.ok, ms: Date.now() - t0, size: JSON.stringify(r.events[0].payload.candidateDatetimes).length };
});

// --- A8: 同一 submissionId 二度打ち（冪等） ---
t('A8 submitReservation 同 submissionId 二度打ち', () => {
  const store = new EventStore(`${DIR}/a8.jsonl`);
  const args = { studentId: 's1', submissionId: 'sub8', candidateDatetimes: ['2025-05-20T10:00:00+09:00'], hopeCount: 1 };
  const r1 = api.submitReservation(store, args, { at: '2025-05-20T10:00:00+09:00' });
  const r2 = api.submitReservation(store, args, { at: '2025-05-20T11:00:00+09:00' });
  return { r1: r1.events.length, r2: { events: r2.events.length, idempotent: r2.idempotent }, count: store.count };
});

// --- A9: 同一 eventId で別 payload（キー衝突・中身違い） ---
t('A9 同 idempotencyKey で別 payload 二度打ち', () => {
  const store = new EventStore(`${DIR}/a9.jsonl`);
  const r1 = api.submitReservation(store, { studentId: 's1', submissionId: 'sub9', candidateDatetimes: ['2025-05-21T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  const r2 = api.submitReservation(store, { studentId: 's2', submissionId: 'sub9', candidateDatetimes: ['2025-05-22T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  // s2 が自分の申請を送ったつもりが sub9 衝突で「idempotent 成功」を食らう?
  return { r2 };
});

// --- A10: approve に空配列 / unknown id 配列 ---
t('A10 approveSubmission approvedCandidateIds=[]', () => {
  const store = new EventStore(`${DIR}/a10.jsonl`);
  api.submitReservation(store, { studentId: 's1', submissionId: 'subA', candidateDatetimes: ['2025-05-21T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  return api.approveSubmission(store, { submissionId: 'subA', approvedCandidateIds: [] }, { at: '2025-05-20T10:00:00+09:00' });
});
t('A11 approveSubmission 存在しない候補ID混在', () => {
  const store = new EventStore(`${DIR}/a11.jsonl`);
  api.submitReservation(store, { studentId: 's1', submissionId: 'subB', candidateDatetimes: ['2025-05-21T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  return api.approveSubmission(store, { submissionId: 'subB', approvedCandidateIds: ['subB-c1', 'subB-c99'] }, { at: '2025-05-20T10:00:00+09:00' });
});

// --- A12: confirmReservation 二度打ち（別 reservationId・同 slot） ---
t('A12 同slot確定→2件目', () => {
  const store = new EventStore(`${DIR}/a12.jsonl`);
  // 券付与
  store.append({ eventId: 'e1', type: 'GRANT', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '入金', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00', slotKey: '2025-05-25T10:00' }, { at: '2025-05-20T10:00:00+09:00' });
  store.append({ eventId: 'e2', type: 'GRANT', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '入金', payload: { studentId: 's2', minutes: 60, grantId: 'g2', feeBasisId: 'f2' } });
  const r2 = api.confirmReservation(store, { studentId: 's2', reservationId: 'r2', minutes: 60, datetime: '2025-05-25T10:00:00+09:00', slotKey: '2025-05-25T10:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const view = api.buildView(store);
  return { r2: r2.events ? 'committed' : r2, slots: Object.keys(view.booking.slots).length, conflicts: view.booking.conflicts.length };
});

// --- A13: 同一 reservationId で confirm 二度打ち → 2回目 API は DUPLICATE、しかし投影は冪等無視か ---
t('A13 confirmReservation 同 reservationId 二度打ち', () => {
  const store = new EventStore(`${DIR}/a13.jsonl`);
  store.append({ eventId: 'e1', type: 'GRANT', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  const a = api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00', key: undefined });
  let second;
  try {
    second = api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-26T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  } catch (e) { second = 'ApiError:' + e.code; }
  return { first: a.events.length, second, count: store.count };
});

// --- A14: cancel 二度打ち（冪等キー cancel:rid 共有） ---
t('A14 cancelReservation 二度打ち', () => {
  const store = new EventStore(`${DIR}/a14.jsonl`);
  store.append({ eventId: 'e1', type: 'GRANT', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const c1 = api.cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-20T10:00:00+09:00' });
  const c2 = api.cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-21T10:00:00+09:00' });
  const view = api.buildView(store);
  return { c1: c1.events.length, c2: { len: c2.events.length, idem: c2.idempotent }, evCount: store.count, status: view.booking.reservations.r1.status };
});

// --- A15: 締切後取消（FEE）→ 二度打ち → 券2回消化? ---
t('A15 締切後取消二度打ち（券二重消化?）', () => {
  const store = new EventStore(`${DIR}/a15.jsonl`);
  store.append({ eventId: 'e1', type: 'GRANT', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const c1 = api.cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-24T10:00:00+09:00' }); // 締切超
  const view = api.buildView(store);
  const t1 = view.booking.ticketList.find((x) => x.grantId === 'g1');
  const c2 = api.cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-24T10:00:00+09:00' });
  return { c1type: c1.events[0]?.type, ticketState: t1.state, c2: { len: c2.events.length, idem: c2.idempotent } };
});

// --- A16: recordPayment 0 / 負数 / NaN / Infinity ---
t('A16 recordPayment amount=0', () => {
  const store = new EventStore(`${DIR}/a16.jsonl`);
  store.append({ eventId: 'i1', type: 'INVOICE', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', invoiceId: 'inv1', month: '2025-05', amount: 10000 } });
  return api.recordPayment(store, { invoiceId: 'inv1', amount: 0, providerTxId: 'tx1' }, { at: '2025-05-20T10:00:00+09:00' });
});
t('A17 recordPayment amount=NaN', () => {
  const store = new EventStore(`${DIR}/a17.jsonl`);
  store.append({ eventId: 'i1', type: 'INVOICE', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', invoiceId: 'inv1', month: '2025-05', amount: 10000 } });
  return api.recordPayment(store, { invoiceId: 'inv1', amount: NaN, providerTxId: 'tx1' }, { at: '2025-05-20T10:00:00+09:00' });
});
t('A18 recordPayment 存在しない請求', () => {
  const store = new EventStore(`${DIR}/a18.jsonl`);
  return api.recordPayment(store, { invoiceId: 'ghost', amount: 100, providerTxId: 'tx1' }, { at: '2025-05-20T10:00:00+09:00' });
});
t('A19 recordPayment 二度打ち（同 providerTxId）', () => {
  const store = new EventStore(`${DIR}/a19.jsonl`);
  store.append({ eventId: 'i1', type: 'INVOICE', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', invoiceId: 'inv1', month: '2025-05', amount: 10000 } });
  const p1 = api.recordPayment(store, { invoiceId: 'inv1', amount: 4000, providerTxId: 'TX-1' }, { at: '2025-05-20T10:00:00+09:00' });
  const p2 = api.recordPayment(store, { invoiceId: 'inv1', amount: 6000, providerTxId: 'TX-1' }, { at: '2025-05-20T10:00:00+09:00' });
  const view = api.buildView(store);
  const inv = view.invoicing.byInvoice.inv1;
  return { p1: p1.events.length, p2: { len: p2.events.length, idem: p2.idempotent }, paid: inv.paidAmount, status: inv.status };
});

// --- A20: 巨大 amount → OVERPAYMENT 境界（ぴったり全額は?） ---
t('A20 ちょうど全額→領収二度打ち', () => {
  const store = new EventStore(`${DIR}/a20.jsonl`);
  store.append({ eventId: 'i1', type: 'INVOICE', occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: 'x', payload: { studentId: 's1', invoiceId: 'inv1', month: '2025-05', amount: 10000 } });
  api.recordPayment(store, { invoiceId: 'inv1', amount: 10000, providerTxId: 'TX-A' }, { at: '2025-05-20T10:00:00+09:00' });
  const r1 = api.issueReceipt(store, { invoiceId: 'inv1', receiptId: 'rc1' }, { at: '2025-05-20T10:00:00+09:00' });
  let r2;
  try { r2 = api.issueReceipt(store, { invoiceId: 'inv1', receiptId: 'rc2' }, { at: '2025-05-20T10:00:00+09:00' }); }
  catch (e) { r2 = 'ApiError:' + e.code; }
  return { r1ok: r1.ok, r2 };
});

// --- A21: store 読み込み時、空ファイル / 空行 / 改行のみ ---
t('A21 空JSONLストア読み込み', () => {
  fs.writeFileSync(`${DIR}/empty.jsonl`, '');
  const store = new EventStore(`${DIR}/empty.jsonl`);
  return { count: store.count };
});
t('A22 破損行混じりJSONL（1行目正常・2行目破損）', () => {
  fs.writeFileSync(`${DIR}/corrupt.jsonl`, JSON.stringify({ eventId: 'x1', type: 'ENROLL', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', feeBasisId: 'f' } }) + '\n{broken json\n');
  const store = new EventStore(`${DIR}/corrupt.jsonl`);
  return { count: store.count };
});
t('A23 存在しないファイルパスのストア', () => {
  const store = new EventStore(`${DIR}/nonexistent-dir-xyz/a.jsonl`);
  return { count: store.count };
});

// --- A24: validateEvent に null / 空オブジェクト ---
t('A24 validateEvent(null)', () => {
  const { validateEvent } = await0();
// <<< /BLOCK section_3
// >>> BLOCK await0 type=function
  function await0() { return require0(); }
// <<< /BLOCK await0
// >>> BLOCK require0 type=function
  function require0() { return { validateEvent: req().validateEvent }; }
// <<< /BLOCK require0
// >>> BLOCK req type=function
  function req() { return process.versions.node ? require('../src/events/schema.js') : {}; }
// <<< /BLOCK req
// >>> BLOCK footer type=footer
  return null;
});

// A24-26 直接テスト（CJS require は node:module 経由）
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { validateEvent, EVENT_TYPES } = require('../src/events/schema.js');
t('A24b validateEvent(null)', () => validateEvent(null));
t('A25 validateEvent({}) 全空エンベロープ', () => validateEvent({}));
t('A26 GRANT payload minutes=0', () => validateEvent({
  eventId: 'x', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x',
  payload: { studentId: 's1', minutes: 0, grantId: 'g', feeBasisId: 'f' },
}));
t('A26b GRANT payload minutes=-60', () => validateEvent({
  eventId: 'x', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x',
  payload: { studentId: 's1', minutes: -60, grantId: 'g', feeBasisId: 'f' },
}));
t('A27 未知型 + required 未定義型', () => validateEvent({
  eventId: 'x', type: 'TOTALLY_UNKNOWN', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x',
  payload: { whatever: 1 },
}));
t('A28 idempotencyKey 空文字', () => validateEvent({
  eventId: 'x', type: 'ENROLL', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x',
  payload: { studentId: 's1', feeBasisId: 'f' }, idempotencyKey: '',
}));
t('A29 reason 空文字', () => validateEvent({
  eventId: 'x', type: 'ENROLL', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: '',
  payload: { studentId: 's1', feeBasisId: 'f' },
}));
t('A30 PII 混入 payload.name (大文字 NAME すり抜け?)', () => validateEvent({
  eventId: 'x', type: 'ENROLL', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x',
  payload: { studentId: 's1', feeBasisId: 'f', NAME: '山田太郎' },
}));
t('A30b PII 類似キー customerEmail / mobile すり抜け?', () => {
  const r = validateEvent({
    eventId: 'x', type: 'ENROLL', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x',
    payload: { studentId: 's1', feeBasisId: 'f', customerEmail: 'a@b.c' },
  });
  return { validated: r };
});
t('A31 occurredAt date-only / 不正形式', () => validateEvent({
  eventId: 'x', type: 'ENROLL', occurredAt: '2025-05-01', actor: 't', reason: 'x',
  payload: { studentId: 's1', feeBasisId: 'f' },
}));

// --- A32: RESERVATION_SUBMITTED 候補1件だが hopeCount=5（候補より多い） ---
t('A32 hopeCount > 候補数', () => {
  const store = new EventStore(`${DIR}/a32.jsonl`);
  return api.submitReservation(store, { studentId: 's1', submissionId: 's32', candidateDatetimes: ['2025-05-21T10:00:00+09:00'], hopeCount: 5 }, { at: '2025-05-20T10:00:00+09:00' });
});

// --- A33: 巨大イベント 10^6 件 GRANT の投影時間 ---
t('A33 10^6 GRANT 投影', () => {
  const events = [];
  for (let i = 0; i < 1000000; i++) {
    events.push({ eventId: 'g' + i, type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's' + (i % 1000), minutes: 60, grantId: 'g' + i, feeBasisId: 'f' } });
  }
  const t0 = Date.now();
  const s = projectBooking(events);
  return { ms: Date.now() - t0, tickets: s.ticketList.length };
});

// --- A34: 同一 grantId 二重付与（ensureTicket 冪等?） ---
t('A34 同 grantId GRANT 二回（別 minutes）', () => {
  const s = projectBooking([
    { eventId: 'a', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f' } },
    { eventId: 'b', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-02T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 120, grantId: 'g1', feeBasisId: 'f' } },
  ]);
  const t1 = s.ticketList.find((x) => x.grantId === 'g1');
  return { tickets: s.ticketList.length, first: t1 };
});

// --- A35: closure 対象0件・handled 二度打ち ---
t('A35 CLOSURE_HANDLED 二度打ち', () => {
  const store = new EventStore(`${DIR}/a35.jsonl`);
  store.append({ eventId: 'g1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'gg', feeBasisId: 'f' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  store.append({ eventId: 'c1', type: EVENT_TYPES.CLOSURE_REGISTERED, occurredAt: '2025-05-21T00:00:00+09:00', actor: 't', reason: 'x', payload: { closureId: 'cl1', date: '2025-05-25' } });
  store.append({ eventId: 'c2', type: EVENT_TYPES.CLOSURE_HANDLED, occurredAt: '2025-05-21T01:00:00+09:00', actor: 't', reason: 'x', payload: { closureId: 'cl1', reservationId: 'r1', makeUpReservationId: 'mk1' } });
  store.append({ eventId: 'c3', type: EVENT_TYPES.CLOSURE_HANDLED, occurredAt: '2025-05-21T02:00:00+09:00', actor: 't', reason: 'x', payload: { closureId: 'cl1', reservationId: 'r1', makeUpReservationId: 'mk1' } });
  const view = api.buildView(store);
  const cl = view.booking.closures.cl1;
  const r = view.booking.reservations.r1;
  return { handled: cl.handled.length, status: r.status, notifications: view.booking.notifications.length };
});

// --- A36: dailyExecuteAll 二度打ち（同一日冪等キー） ---
t('A36 dailyExecuteAll 二度打ち同日', () => {
  const store = new EventStore(`${DIR}/a36.jsonl`);
  store.append({ eventId: 'g1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'gg', feeBasisId: 'f' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-24T20:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const d1 = api.dailyExecuteAll(store, { at: '2025-05-24T22:00:00+09:00' });
  const d2 = api.dailyExecuteAll(store, { at: '2025-05-24T23:00:00+09:00' });
  const view = api.buildView(store);
  return { d1: d1.events.length, d2: { len: d2.events.length, idem: d2.idempotent }, status: view.booking.reservations.r1.status };
});

// --- A37: LESSON_EXECUTED mode:'all' 二度打ち（生イベント直）→ consume 冪等? ---
t('A37 LESSON_EXECUTED(all) 二度打ち → 券再消化しない?', () => {
  const store = new EventStore(`${DIR}/a37.jsonl`);
  store.append({ eventId: 'g1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'gg', feeBasisId: 'f' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-24T20:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  store.append({ eventId: 'x1', type: EVENT_TYPES.LESSON_EXECUTED, occurredAt: '2025-05-24T22:00:00+09:00', actor: 't', reason: 'x', payload: { mode: 'all' } });
  const view = api.buildView(store);
  const after1 = view.booking.reservations.r1.status;
  store.append({ eventId: 'x2', type: EVENT_TYPES.LESSON_EXECUTED, occurredAt: '2025-05-24T23:00:00+09:00', actor: 't', reason: 'x', payload: { mode: 'all' } });
  const view2 = api.buildView(store);
  return { after1, after2: view2.booking.reservations.r1.status, notif1: view.booking.notifications.length, notif2: view2.booking.notifications.length };
});

// --- A38: LESSON_EXECUTED mode:'all' 直後、payload に mode:'weird' ---
t('A38 LESSON_EXECUTED mode=weird（all以外・reservationIdなし）', () => {
  const store = new EventStore(`${DIR}/a38.jsonl`);
  store.append({ eventId: 'g1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'gg', feeBasisId: 'f' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-24T20:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  store.append({ eventId: 'x1', type: EVENT_TYPES.LESSON_EXECUTED, occurredAt: '2025-05-24T22:00:00+09:00', actor: 't', reason: 'x', payload: { mode: 'weird' } });
  const view = api.buildView(store);
  return { status: view.booking.reservations.r1.status };
});

// --- A39: getRemaining studentId 空文字（A2 で空 store・今度は reqStr パス違い） ---
t('A39 getMyInvoices 空studentId', () => {
  const store = new EventStore(`${DIR}/a39.jsonl`);
  return api.getMyInvoices(store, '');
});

// --- A40: SPEC: 存在しない申請への approve（submissions が {}） ---
t('A40 approveSubmission 存在しない submissionId', () => {
  const store = new EventStore(`${DIR}/a40.jsonl`);
  return api.approveSubmission(store, { submissionId: 'ghost', approvedCandidateIds: ['g-c1'] }, { at: '2025-05-20T10:00:00+09:00' });
});

// --- A41: withdrawCandidate 二度打ち（撤回済み候補へ） ---
t('A41 withdrawCandidate 二度打ち', () => {
  const store = new EventStore(`${DIR}/a41.jsonl`);
  api.submitReservation(store, { studentId: 's1', submissionId: 's41', candidateDatetimes: ['2025-05-21T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' });
  const w1 = api.withdrawCandidate(store, { studentId: 's1', submissionId: 's41', candidateId: 's41-c1' }, { at: '2025-05-20T10:00:00+09:00' });
  let w2;
  try { w2 = api.withdrawCandidate(store, { studentId: 's1', submissionId: 's41', candidateId: 's41-c1' }, { at: '2025-05-20T10:00:00+09:00' }); }
  catch (e) { w2 = 'ApiError:' + e.code; }
  return { w1: w1.ok, w2 };
});

// --- A42: EventStore.append 同 eventId 別内容の直打ち ---
t('A42 append 同 eventId 二回（別 payload）', () => {
  const store = new EventStore(`${DIR}/a42.jsonl`);
  store.append({ eventId: 'dup', type: EVENT_TYPES.ENROLL, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', feeBasisId: 'f' } });
  store.append({ eventId: 'dup2', type: EVENT_TYPES.ENROLL, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's2', feeBasisId: 'f' } });
  try {
    store.append({ eventId: 'dup', type: EVENT_TYPES.ENROLL, occurredAt: '2025-05-02T00:00:00+09:00', actor: 't', reason: 'y', payload: { studentId: 's3', feeBasisId: 'f' } });
    return '許された（やばい）';
  } catch (e) { return '拒否: ' + e.message; }
});

// --- A43: commit 複数ドラフト中 2件目だけ invalid → 1件目は書かれるか（部分書き込み） ---
t('A43 commit 複数ドラフト・2件目 invalid（部分書き込み検査）', () => {
  const store = new EventStore(`${DIR}/a43.jsonl`);
  const drafts = [
    { eventId: 'd1', type: EVENT_TYPES.ENROLL, occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: { studentId: 's1', feeBasisId: 'f' } },
    { eventId: 'd2', type: 'UNKNOWN_TYPE', occurredAt: '2025-05-01T00:00:00+09:00', actor: 't', reason: 'x', payload: {} },
  ];
  try {
    api.commit(store, drafts);
    return 'スルーされた';
  } catch (e) {
    const saved = fs.readFileSync(`${DIR}/a43.jsonl`, 'utf8').trim().split('\n').length;
    return { threw: e.message.slice(0, 40), linesOnDisk: saved, inMem: store.count };
  }
});

// --- A44: hopeCount=0 ---
t('A44 hopeCount=0', () => {
  const store = new EventStore(`${DIR}/a44.jsonl`);
  return api.submitReservation(store, { studentId: 's1', submissionId: 's44', candidateDatetimes: ['2025-05-21T10:00:00+09:00'], hopeCount: 0 }, { at: '2025-05-20T10:00:00+09:00' });
});

// --- A45: chooseTicket tickets 空 Map ---
t('A45 chooseTicket 空券プール', () => {
  const r = require('../src/projections/booking.js');
  return r.chooseTicket(new Map(), { studentId: 's1', minutes: 60, lessonDate: '2025-05-25' });
});

// 出力
for (const r of results) {
  const out = r.error ? `❌ THROW ${r.error}` : `→ ${JSON.stringify(r.outcome)}`;
  console.log(`${r.name} ${out}`);
}

// <<< /BLOCK footer