// >>> BLOCK header type=header
'use strict';
// 時間と順序の悪役 — 実証攻撃スクリプト
const assert = require('assert');
const { projectBooking, chooseTicket, freeCancelDeadline, dailyPending, runCarryover } = require('../src/projections/booking');
const { projectUnpaid } = require('../src/projections/unpaid');
const { projectInvoicing } = require('../src/projections/invoicing');
const { rebuildAll } = require('../src/projections/rebuild');
const { cancelReservation, confirmReservation, submitReservation, recordPayment } = require('../src/api');
const { EventStore } = require('../src/events/store');

let results = [];
// <<< /BLOCK header
// >>> BLOCK ok type=function
const ok = (name, cond, detail) => results.push({ name, broke: !!cond, detail });
// <<< /BLOCK ok
// >>> BLOCK section_2 type=module

const GRANT = { eventId: 'E-G1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 'system', reason: 't', payload: { studentId: 'S1', grantId: 'G1', minutes: 60, expiresAt: '2026-03-10', feeBasisId: 'FB' } };
// <<< /BLOCK section_2
// >>> BLOCK mk type=function
const mk = (type, payload, at, eventId) => ({ eventId, type, occurredAt: at, actor: 'x', reason: 't', payload });
// <<< /BLOCK mk
// >>> BLOCK footer type=footer

// ---- 攻撃1: 締切判定の文字列比較（UTC Z vs JST +09:00）----
// 授業 2026-03-10T10:00 JST → 無料取消締切 2026-03-08T17:00+09:00 = 08:00Z
const lesson = '2026-03-10T10:00:00+09:00';
const deadline = freeCancelDeadline(lesson);
// 締切後の JST 18:30 = 09:30Z に取消操作
const store = new EventStore('/tmp/.atk-chaos-clock-1.jsonl');
store.append(GRANT);
store.append(mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: lesson, slotKey: '2026-03-10T10:00' }, '2026-03-08T01:00:00Z', 'E-C1'));
try {
  const r = cancelReservation(store, { studentId: 'S1', reservationId: 'R1' }, { at: '2026-03-08T09:30:00.000Z' }); // JST 18:30 = 締切超
  const evType = r.events[0] && r.events[0].type;
  ok('締切後取消(JST18:30=09:30Z)が無料取消(CANCELLED)になってしまう', evType === 'RESERVATION_CANCELLED', `期待: RESERVATION_CANCELLED_FEE, 締切=${deadline}, 実際=${evType}`);
} catch (e) { ok('締切後取消(JST18:30)で例外', true, String(e)); }

// 同バグの確認: JST 17:30 = 08:30Z も締切超のはず
const store1b = new EventStore('/tmp/.atk-chaos-clock-1b.jsonl');
store1b.append(GRANT);
store1b.append(mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: lesson, slotKey: 'k' }, '2026-03-08T01:00:00Z', 'E-C1'));
try {
  const r = cancelReservation(store1b, { studentId: 'S1', reservationId: 'R1' }, { at: '2026-03-08T08:30:00.000Z' }); // JST 17:30 締切超
  ok('締切後取消(JST17:30=08:30Z)も無料取消になる', r.events[0].type === 'RESERVATION_CANCELLED', `実際=${r.events[0].type}`);
} catch (e) { ok('JST17:30取消で例外', true, String(e)); }

// ---- 攻撃2: changeFreeAllowed の同型バグ（occurredAt UTC vs 締切 JST 文字列比較）----
{
  const evs = [
    GRANT,
    mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: lesson, slotKey: 'k2' }, '2026-03-08T01:00:00Z', 'E-C2'),
    // 締切後の変更申請（JST 3/8 20:00 = 11:00Z）
    mk('RESERVATION_CHANGE_REQUESTED', { studentId: 'S1', reservationId: 'R1', changeId: 'CH1' }, '2026-03-08T11:00:00.000Z', 'E-CH1'),
  ];
  const st = projectBooking(evs);
  ok('締切後の変更申請で changeFreeAllowed=true（文字列比較バグ）', st.reservations.R1.changeFreeAllowed === true, `changeFreeAllowed=${st.reservations.R1.changeFreeAllowed}（false が正。occurredAt UTC と +09:00 締切の直接文字列比較）`);
}

// ---- 攻撃3: projectUnpaid の now 未指定 → hard 化しない（本番 rebuildAll 経路）----
{
  const evs = [
    mk('INVOICE', { studentId: 'S1', invoiceId: 'I1', month: '2026-01', amount: 10000 }, '2026-01-01T00:00:00+09:00', 'E-I1'),
  ];
  const nowAt = '2026-02-20T00:00:00.000Z'; // 期限（1/5 23:59 JST）を大幅超過
  const direct = projectUnpaid(evs, nowAt).byStudent.S1;
  const viaRebuild = rebuildAll(evs).unpaid.byStudent.S1;
  ok('rebuildAll 経路では未払いが hard 停止にならない（now が undefined）', viaRebuild && viaRebuild.stopped === false && direct && direct.stopped === true, `直指定=${JSON.stringify(direct)} / rebuildAll=${JSON.stringify(viaRebuild)}`);
}
// さらに now を渡しても境界の文字列比較で崩れる: JST 1/6 00:30 = 1/5 15:30Z
{
  const evs = [mk('INVOICE', { studentId: 'S1', invoiceId: 'I1', month: '2026-01', amount: 10000 }, '2026-01-01T00:00:00+09:00', 'E-I1')];
  const st = projectUnpaid(evs, '2026-01-05T15:30:00.000Z').byStudent.S1; // JST では 1/6 00:30 = hard
  ok('月境界 JST 1/6 00:30 でも soft のまま（UTC 文字列比較バグ）', st && st.phase === 'hard', `phase=${st && st.phase}（hard が正）`);
}

// ---- 攻撃4: 全額入金済み請求への REBILL → 二重請求 ----
{
  const evs = [
    mk('INVOICE', { studentId: 'S1', invoiceId: 'I1', month: '2026-03', amount: 16000 }, '2026-02-25T00:00:00+09:00', 'E-I1'),
    mk('PAYMENT', { invoiceId: 'I1', amount: 16000, providerTxId: 'TX1' }, '2026-03-01T00:00:00Z', 'E-P1'),
    mk('INVOICE_REBILL', { studentId: 'S1', invoiceId: 'I2', month: '2026-03', amount: 16000, rebillOf: 'I1' }, '2026-03-05T00:00:00Z', 'E-R1'),
  ];
  const st = projectInvoicing(evs);
  const open2 = st.byInvoice.I2 && st.byInvoice.I2.status === 'open';
  ok('入金済み月への再請求が通って二重請求になる', open2, `I1=${st.byInvoice.I1.status}(paid), I2=${st.byInvoice.I2 && st.byInvoice.I2.status} — 同一(studentId,month)に paid+open が併存`);
}

// ---- 攻撃5: 期限切れ券の明示指定（explicitGrantId は期限を検査しない）----
{
  const evs = [
    { ...GRANT, payload: { ...GRANT.payload, expiresAt: '2026-03-05' } }, // 期限 3/5
    mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R9', minutes: 60, datetime: '2026-03-20T10:00:00+09:00', grantId: 'G1' }, '2026-03-06T00:00:00Z', 'E-C9'),
  ];
  const st = projectBooking(evs);
  const r = st.reservations.R9;
  ok('期限切れ券を grantId 明示で確定でき消化される', r && r.status === 'CONFIRMED' && r.ticketGrantId === 'G1', `status=${r && r.status}, ticket=${r && r.ticketGrantId}（期限 3/5 の券を 3/20 の授業で消化）`);
}

// ---- 攻撃6: 休業登録が確定より先 → 影響予約に入らず要対応から漏れる（順序依存）----
{
  const closureDate = '2026-04-10';
  const evs = [
    GRANT,
    mk('CLOSURE_REGISTERED', { closureId: 'CL1', date: closureDate }, '2026-04-01T00:00:00Z', 'E-CL1'),
    mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R10', minutes: 60, datetime: `${closureDate}T10:00:00+09:00`, slotKey: `${closureDate}T10:00` }, '2026-04-02T00:00:00Z', 'E-C10'),
  ];
  const st = projectBooking(evs);
  const cl = st.closures.CL1;
  ok('休業登録後に確定された予約が休業影響から漏れる', cl.affected.length === 0 && st.reservations.R10.status === 'CONFIRMED', `affected=[${cl.affected}] — 3/10 の授業が休業日に確定されたまま・要対応に表示されない（イベント順序で結果が変わる）`);
}

// ---- 攻撃7: 授業開始時刻を過ぎただけで「終了済み未確認」扱い（レッスン中に confirm-all 可能）----
{
  const st = projectBooking([GRANT, mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R11', minutes: 60, datetime: '2026-03-10T17:00:00+09:00', slotKey: 'x' }, '2026-03-09T00:00:00Z', 'E-C11')]);
  const at = '2026-03-10T08:05:00.000Z'; // JST 17:05 — まだ授業中（終了は 18:00）
  const pend = dailyPending(st, at);
  ok('授業開始5分後なのに dailyPending（終了済み未確認）に入る', pend.some((r) => r.reservationId === 'R11'), `datetime は開始時刻と比較されるのみ — 終了時刻(開始+60分)を考慮していない`);
}

// ---- 攻撃8: LESSON_EXECUTED の時刻逆転（未来の実施報告を過去に遡って通す）----
{
  const evs = [
    GRANT,
    mk('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R12', minutes: 60, datetime: '2026-03-20T10:00:00+09:00', slotKey: 'y' }, '2026-03-09T00:00:00Z', 'E-C12'),
    mk('LESSON_EXECUTED', { mode: 'all' }, '2026-03-11T00:00:00Z', 'E-EX'), // 授業日の9日も前に「実施」
  ];
  const st = projectBooking(evs);
  ok('未来の授業が実施日の9日前に消化される（occurredAt と datetime の整合検査なし）', st.reservations.R12.status === 'EXECUTED', `status=${st.reservations.R12.status}`);
}

// ---- 攻撃9: 繰越で「過去の月末」が新期限になる（12月の翌暦月末 = 1月末はOK、うるう年2月）----
{
  const st = projectBooking([{ ...GRANT, payload: { ...GRANT.payload, expiresAt: '2024-01-31' } }]);
  const r = runCarryover(st, { studentId: 'S1', minutes: 60, at: '2024-01-31T10:00:00+09:00' });
  ok('うるう年1月末の繰越: 新期限は 2024-02-29 になるべき', r.issued && r.issued.newExpiresAt === '2024-02-29', `newExpiresAt=${r.issued && r.issued.newExpiresAt}`);
}

// ---- 攻撃10: 入金イベントが請求より先（順序シャッフル耐性）----
{
  const evs = [
    mk('PAYMENT', { invoiceId: 'I1', amount: 16000, providerTxId: 'TX9' }, '2026-03-01T00:00:00Z', 'E-P9'),
    mk('INVOICE', { studentId: 'S1', invoiceId: 'I1', month: '2026-03', amount: 16000 }, '2026-03-02T00:00:00Z', 'E-I9'),
  ];
  const st = projectInvoicing(evs);
  ok('入金が請求より先に来ると入金が無音で消失する', st.byInvoice.I1.paidAmount === 0, `paidAmount=${st.byInvoice.I1.paidAmount} — 再生順が変わると結果が変わり、取りこぼしは通知されない`);
}

console.log(JSON.stringify(results, null, 2));
const broke = results.filter((r) => r.broke).length;
console.log(`\n壊れた攻撃: ${broke}/${results.length}`);

// <<< /BLOCK footer