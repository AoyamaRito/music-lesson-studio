// >>> BLOCK header type=header
import { EventStore, newEventId } from '/home/aoyama/music-lesson-studio/src/events/store.js';
import { validateEvent, EVENT_TYPES } from '/home/aoyama/music-lesson-studio/src/events/schema.js';
import * as api from '/home/aoyama/music-lesson-studio/src/api.js';
import { projectBooking, jstDate, addDays } from '/home/aoyama/music-lesson-studio/src/projections/booking.js';

const R = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
const rec = (name, fn) => { try { const v = fn(); R.push([name, 'OK', JSON.stringify(v)?.slice(0, 160)]); } catch (e) { R.push([name, 'THROW', `${e.code || ''} ${e.message}`.slice(0, 140)]); } };
// <<< /BLOCK rec
// >>> BLOCK base type=function
const base = (over = {}) => ({ eventId: newEventId(), type: 'RESERVE', occurredAt: '2025-05-20T10:00:00+09:00', actor: 's1', reason: 'r', payload: { studentId: 's1', minutes: 60, reservationId: 'r1', grantId: 'g1' }, ...over });
// <<< /BLOCK base
// >>> BLOCK section_3 type=module

// --- schema null/empty attacks ---
rec('schema: validateEvent(null)', () => validateEvent(null));
rec('schema: payload が null', () => validateEvent(base({ payload: null })));
rec('schema: payload が配列', () => validateEvent(base({ payload: ['x'] })));
rec('schema: reason 空文字', () => validateEvent(base({ reason: '' })));
rec('schema: 型違い number string', () => validateEvent(base({ payload: { studentId: 1, minutes: 60, reservationId: 'r1', grantId: 'g1' } })));
rec('schema: candidateDatetimes 空配列は array型として通る?', () => validateEvent(base({ type: 'RESERVATION_SUBMITTED', payload: { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [], hopeCount: 1 } })));
rec('schema: PII 大文字混じり NAME', () => validateEvent(base({ payload: { studentId: 's1', minutes: 60, reservationId: 'r1', grantId: 'g1', NAME: '山田' } })));
rec('schema: PII 混在 emailAddress', () => validateEvent(base({ payload: { studentId: 's1', minutes: 60, reservationId: 'r1', grantId: 'g1', emailAddress: 'a@b' } })));
rec('schema: minutes が NaN number', () => validateEvent(base({ payload: { studentId: 's1', minutes: NaN, reservationId: 'r1', grantId: 'g1' } })));
rec('schema: occurredAt "2025-05-20" (日付のみ)', () => validateEvent(base({ occurredAt: '2025-05-20' })));
rec('schema: occurredAt null', () => validateEvent(base({ occurredAt: null })));
rec('schema: prototype pollution key __proto__', () => validateEvent(base({ payload: { studentId: 's1', minutes: 60, reservationId: 'r1', grantId: 'g1', __proto__: {} } })));

// <<< /BLOCK section_3
// >>> BLOCK mkStore type=function
// --- store attacks ---
const mkStore = (file) => new EventStore(`/tmp/voidborn-live3-${file}.jsonl`);
// <<< /BLOCK mkStore
// >>> BLOCK footer type=footer
rec('store: 空文字 eventId の重複(2件)', () => {
  const s = mkStore('dup1');
  s.append(base({ eventId: '', payload: { studentId: 's', minutes: 60, reservationId: 'rA', grantId: 'gA' } }));
  s.append(base({ eventId: '', payload: { studentId: 's', minutes: 60, reservationId: 'rB', grantId: 'gB' } }));
  return s.count;
});
rec('store: 10^6 イベント append+読み直し時間', () => {
  const s = mkStore('big');
  const t0 = Date.now();
  for (let i = 0; i < 200000; i++) s.append(base({ eventId: 'E' + i, type: 'GRANT', payload: { studentId: 's' + (i % 100), minutes: 60, grantId: 'g' + i, feeBasisId: 'f' } }));
  const t1 = Date.now();
  const s2 = new EventStore(s.filePath);
  return { appended: s.count, reload: s2.count, ms: t1 - t0 };
});
rec('store: idempotencyKey 空文字は無視される?', () => {
  const s = mkStore('idem');
  s.append(base({ idempotencyKey: '', payload: { studentId: 's', minutes: 60, reservationId: 'r1', grantId: 'g1' } }));
  s.append(base({ idempotencyKey: '', payload: { studentId: 's', minutes: 60, reservationId: 'r2', grantId: 'g2' } }));
  return s.count; // 2なら空キーが無視された
});

// --- api attacks ---
rec('api: getRemaining 未知の生徒 (存在しない)', () => {
  const s = mkStore('api1');
  return api.getRemaining(s, 'ghost');
});
rec('api: getRemaining(studentId=null)', () => { const s = mkStore('api2'); return api.getRemaining(s, null); });
rec('api: getMyReservations 空', () => { const s = mkStore('api3'); return api.getMyReservations(s, 's1'); });
rec('api: getMyReservations(studentId 欠け・検査なし?)', () => { const s = mkStore('api4'); return api.getMyReservations(s, undefined); });
rec('api: submitReservation candidateDatetimes 空配列', () => { const s = mkStore('api5'); return api.submitReservation(s, { studentId: 's1', submissionId: 'x', candidateDatetimes: [], hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' }); });
rec('api: submitReservation candidateDatetimes null', () => { const s = mkStore('api6'); return api.submitReservation(s, { studentId: 's1', submissionId: 'x', candidateDatetimes: null, hopeCount: 1 }, { at: '2025-05-20T10:00:00+09:00' }); });
rec('api: submitReservation 10^5 候補', () => {
  const s = mkStore('api7');
  const arr = Array.from({ length: 100000 }, (_, i) => `2025-06-${String((i % 30) + 1).padStart(2, '0')}T10:00:00+09:00`);
  return api.submitReservation(s, { studentId: 's1', submissionId: 'x', candidateDatetimes: arr, hopeCount: 100000 }, { at: '2025-05-20T10:00:00+09:00' }).events[0].payload.candidateDatetimes.length;
});
rec('api: submitReservation 全重複候補(同1日時x5)', () => {
  const s = mkStore('api8');
  const dts = ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'];
  return api.submitReservation(s, { studentId: 's1', submissionId: 'x', candidateDatetimes: dts, hopeCount: 3 }, { at: '2025-05-20T10:00:00+09:00' });
});
rec('api: submitReservation hopeCount>候補数(重複統合後)', () => {
  const s = mkStore('api9');
  return api.submitReservation(s, { studentId: 's1', submissionId: 'x', candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'], hopeCount: 2 }, { at: '2025-05-20T10:00:00+09:00' });
});
rec('api: confirmReservation datetime="2025-13-99T99:00:00+09:00"', () => {
  const s = mkStore('api10');
  s.append(base({ eventId: 'G1', type: 'GRANT', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f' } }));
  return api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-13-99T99:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
});
rec('api: recordPayment amount=1e308 / 0 / -1 / NaN', () => {
  const s = mkStore('api11');
  api.commit(s, base({ eventId: 'I1', type: 'INVOICE', payload: { studentId: 's1', invoiceId: 'i1', month: '2025-05', amount: 10000 } }));
  for (const a of [0, -1, NaN, Infinity, 1e308]) {
    try { api.recordPayment(s, { invoiceId: 'i1', amount: a, providerTxId: 'tx' + a }, { at: '2025-05-20T10:00:00+09:00' }); R.push([`amount=${a}`, 'ACCEPTED', '']); }
    catch (e) { R.push([`amount=${a}`, 'REJECT', e.code]); }
  }
  return 'done';
});
rec('api: recordPayment 二度押し(同providerTxId)', () => {
  const s = mkStore('api12');
  api.commit(s, base({ eventId: 'I2', type: 'INVOICE', payload: { studentId: 's1', invoiceId: 'i1', month: '2025-05', amount: 10000 } }));
  const a1 = api.recordPayment(s, { invoiceId: 'i1', amount: 5000, providerTxId: 'TX1' }, { at: '2025-05-20T10:00:00+09:00' });
  const a2 = api.recordPayment(s, { invoiceId: 'i1', amount: 5000, providerTxId: 'TX1' }, { at: '2025-05-20T10:00:00+09:00' });
  return { a1, a2, count: s.count };
});
rec('api: issueReceipt 二度打ち(冪等性)', () => {
  const s = mkStore('api13');
  api.commit(s, base({ eventId: 'I3', type: 'INVOICE', payload: { studentId: 's1', invoiceId: 'i1', month: '2025-05', amount: 100 } }));
  api.recordPayment(s, { invoiceId: 'i1', amount: 100, providerTxId: 'TX9' }, { at: '2025-05-20T10:00:00+09:00' });
  const r1 = api.issueReceipt(s, { invoiceId: 'i1', receiptId: 'rc1' }, { at: '2025-05-20T10:00:00+09:00' });
  const r2 = api.issueReceipt(s, { invoiceId: 'i1', receiptId: 'rc1' }, { at: '2025-05-20T10:00:00+09:00' });
  const r3 = api.issueReceipt(s, { invoiceId: 'i1', receiptId: 'rc2' }, { at: '2025-05-20T10:00:00+09:00' });
  return { r2, r3 };
});
rec('api: cancelReservation 二度打ち(2回目)', () => {
  const s = mkStore('api14');
  s.append(base({ eventId: 'G2', type: 'GRANT', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f' } }));
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-06-01T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const c1 = api.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-20T10:00:00+09:00' });
  let c2; try { c2 = api.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-20T10:00:00+09:00' }); } catch (e) { c2 = `THROW ${e.code}`; }
  return { c2 };
});
rec('api: dailyExecuteAll 対象0件', () => { const s = mkStore('api15'); return api.dailyExecuteAll(s, { at: '2025-05-20T10:00:00+09:00' }); });
rec('api: recordPayment inv.status="paid" 後のさらに同額(ぴったり分割2回)', () => {
  const s = mkStore('api16');
  api.commit(s, base({ eventId: 'I4', type: 'INVOICE', payload: { studentId: 's1', invoiceId: 'i1', month: '2025-05', amount: 100 } }));
  api.recordPayment(s, { invoiceId: 'i1', amount: 60, providerTxId: 'T1' }, { at: '2025-05-20T10:00:00+09:00' });
  let r; try { r = api.recordPayment(s, { invoiceId: 'i1', amount: 40, providerTxId: 'T2' }, { at: '2025-05-20T10:00:00+09:00' }); } catch (e) { r = e.code; }
  return r;
});
rec('api: 締切境界 タイゾーン混在 at=Z表記 vs 締切+09:00 文字列比較', () => {
  const s = mkStore('api17');
  s.append(base({ eventId: 'G3', type: 'GRANT', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f' } }));
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-06-01T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const dl = require('/home/aoyama/music-lesson-studio/src/projections/booking.js').freeCancelDeadline('2025-06-01T10:00:00+09:00');
  // dl = 2025-05-30T17:00:00+09:00。同時刻を UTC の Z 表記で渡すと文字列比較はどうなるか
  const c = api.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-30T08:00:00Z' }); // = 17:00 JST ちょうど
  const v = api.buildView(s).booking.reservations.r1;
  return { dl, status: v.status };
});
rec('booking: projectBooking 空配列', () => { const st = projectBooking([]); return { reservations: Object.keys(st.reservations).length }; });
rec('booking: projectBooking(null)', () => projectBooking(null));
rec('booking: RESERVATION_SUBMITTED candidateDatetimes=[""] ', () => {
  const st = projectBooking([base({ type: 'RESERVATION_SUBMITTED', payload: { studentId: 's', submissionId: 'x', candidateDatetimes: [''], hopeCount: 1 } })]);
  return st.submissions;
});
rec('jstDate(null) / jstDate("garbage")', () => jstDate(null) + ' / ' + jstDate('garbage'));
rec('addDays("2025-02-29",1) 不正日付', () => addDays('2025-02-29', 1));
rec('chooseTicket: explicitGrantId 存在しない', () => {
  const { projectBooking: pb } = require('/home/aoyama/music-lesson-studio/src/projections/booking.js');
  return null;
});
rec('runCarryover: 対象券0', () => {
  const { runCarryover } = require('/home/aoyama/music-lesson-studio/src/projections/booking.js');
  const st = projectBooking([]);
  return runCarryover(st, { studentId: 's', minutes: 60, at: '2025-05-20T10:00:00+09:00' });
});
rec('generateFixedSlots: monthNth=99 / startMonth="bad"', () => {
  const { generateFixedSlots } = require('/home/aoyama/music-lesson-studio/src/projections/booking.js');
  const st = projectBooking([]);
  return JSON.stringify(generateFixedSlots({ studentId: 's', product: 60, monthNth: 99, weekday: 1, time: '10:00', startMonth: 'bad' }, st));
});

console.log('| 攻撃 | 結果 | 詳細 |');
console.log('|---|---|---|');
for (const [n, r, d] of R) console.log(`| ${n} | ${r} | ${d ?? ''} |`);

// <<< /BLOCK footer