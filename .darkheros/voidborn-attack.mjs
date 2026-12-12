// >>> BLOCK header type=header
// 虚無人格 攻撃スクリプト — 空・ゼロ・null・重複・二度打ち・膨大
import { EventStore } from '../src/events/store.js';
import { projectBooking, chooseTicket, dailyPending, freeCancelDeadline } from '../src/projections/booking.js';
import * as api from '../src/api.js';
import { validateEvent, EVENT_TYPES } from '../src/events/schema.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'void-'));
// <<< /BLOCK header
// >>> BLOCK mkStore type=function
const mkStore = (seed = []) => {
  const f = path.join(tmp, `s${Math.random().toString(36).slice(2)}.jsonl`);
  fs.writeFileSync(f, seed.map(e => JSON.stringify(e)).join('\n') + (seed.length ? '\n' : ''));
  return new EventStore(f);
};
// <<< /BLOCK mkStore
// >>> BLOCK grant type=function
const grant = (id, studentId, minutes = 60) => ({
  eventId: 'E' + id, type: 'GRANT', occurredAt: '2025-01-01T00:00:00Z', actor: 'teacher',
  reason: '付与', payload: { grantId: id, studentId, minutes, feeBasisId: 'FB1' },
});
// <<< /BLOCK grant
// >>> BLOCK r type=function
const r = (label, fn) => {
  try { const out = fn(); console.log(`[${label}] OK:`, JSON.stringify(out).slice(0, 220)); }
  catch (e) { console.log(`[${label}] THROW: ${e.message}`); }
};
// <<< /BLOCK r
// >>> BLOCK footer type=footer

// === A1: 空イベント列の投影 ===
r('A1 空投影', () => { const s = projectBooking([]); return { subs: Object.keys(s.submissions).length, res: Object.keys(s.reservations).length }; });

// === A2: 破損行を含むJSONL（クラッシュ中途断線の再現） ===
{
  const f = path.join(tmp, 'broken.jsonl');
  fs.writeFileSync(f, JSON.stringify(grant('G1', 'S1')) + '\n{"eventId": "E2", "type": "GR');
  try { new EventStore(f); console.log('[A2 破損JSONL] OK: 読めた'); }
  catch (e) { console.log(`[A2 破損JSONL] THROW: ${e.message.slice(0, 60)} → 起動不能`); }
}

// === A3: 空ファイル ===
{
  const f = path.join(tmp, 'empty.jsonl'); fs.writeFileSync(f, '');
  const s = new EventStore(f); console.log('[A3 空ファイル] OK count=', s.count);
}

// === A4: candidateDatetimes 全重複 + hopeCount=2 ===
{
  const s = mkStore();
  r('A4 重複候補', () => api.submitReservation(s, {
    studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-10T18:00:00+09:00', '2025-03-10T18:00:00+09:00'], hopeCount: 2,
  }));
}

// === A5: getMyReservations に studentId 未指定（検証欠落） ===
{
  const s = mkStore();
  r('A5 getMyReservations(undefined)', () => api.getMyReservations(s, undefined));
  r('A5b getMyInvoices(undefined)', () => api.getMyInvoices(s, undefined));
  r('A5c getRemaining(undefined)', () => api.getRemaining(s, undefined));
}

// === A6: cancelReservation の文字列比較タイムゾーン罠 ===
{
  const s = mkStore();
  api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-10T18:00:00+09:00'], hopeCount: 1 });
  api.approveSubmission(s, { submissionId: 'SUB1', approvedCandidateIds: ['SUB1-c1'] });
  s.append(grant('G1', 'S1'));
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-10T18:00:00+09:00' });
  console.log('[A6 締切]', freeCancelDeadline('2025-03-10T18:00:00+09:00'));
  // 実際は締切(JST3/8 17:00)を 1時間超過: at = 2025-03-08T09:00:00Z (=JST 18:00)
  r('A6 取消(at=UTC表記で締切超過)', () => api.cancelReservation(s, { studentId: 'S1', reservationId: 'R1' }, { at: '2025-03-08T09:00:00Z' }));
  const v = projectBooking(s.allEvents());
  console.log('[A6 結果] status =', v.reservations.R1.status, '(CANCELLED_FEE であるべき)');
}

// === A7: confirmChange で newReservationId 重複（対の破壊） ===
{
  const s = mkStore();
  s.append(grant('G1', 'S1')); s.append(grant('G2', 'S1'));
  api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-10T18:00:00+09:00'], hopeCount: 1 });
  api.approveSubmission(s, { submissionId: 'SUB1', approvedCandidateIds: ['SUB1-c1'] });
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-10T18:00:00+09:00' });
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R2', minutes: 60, datetime: '2025-03-11T18:00:00+09:00' });
  r('A7 confirmChange(new=R2 既存)', () => api.confirmChange(s, { reservationId: 'R1', newReservationId: 'R2', changeId: 'CH1', newDatetime: '2025-03-12T18:00:00+09:00' }));
  const v = projectBooking(s.allEvents());
  console.log('[A7 結果] R1 =', v.reservations.R1.status, '/ R2 =', v.reservations.R2.status, 'datetime =', v.reservations.R2.datetime);
}

// === A8: withdraw の二度打ち（冪等でなくエラー） ===
{
  const s = mkStore();
  api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-10T18:00:00+09:00'], hopeCount: 1 });
  r('A8 1回目', () => api.withdrawCandidate(s, { studentId: 'S1', submissionId: 'SUB1', candidateId: 'SUB1-c1' }));
  r('A8 2回目(同一要求)', () => api.withdrawCandidate(s, { studentId: 'S1', submissionId: 'SUB1', candidateId: 'SUB1-c1' }));
}

// === A9: recordPayment の eventId 混線（別コマンドのeventIdで idempotent 返す） ===
{
  const s = mkStore();
  const invEv = { eventId: 'INVOICE-EV1', type: 'INVOICE', occurredAt: '2025-03-01T00:00:00Z', actor: 'teacher', reason: '請求', payload: { studentId: 'S1', invoiceId: 'INV1', month: '2025-03', amount: 10000 } };
  s.append(invEv);
  r('A9 他イベントのeventIdで入金', () => api.recordPayment(s, { invoiceId: 'INV1', amount: 5000, providerTxId: 'TX-NEW', eventId: 'INVOICE-EV1' }));
  console.log('[A9 結果] PAYMENT 件数 =', s.eventsOfType('PAYMENT').length, '(0なら入金が消えた)');
}

// === A10: 非ISO datetime が正本に入ると生徒一覧が全滅 ===
{
  const s = mkStore([grant('G1', 'S1')]);
  s.append({ eventId: 'E9', type: 'RESERVATION_CONFIRMED', occurredAt: '2025-03-01T00:00:00Z', actor: 'teacher', reason: '確定', payload: { studentId: 'S1', reservationId: 'RX', minutes: 60, datetime: 'not-a-date' } });
  r('A10 getMyReservations(S1)', () => api.getMyReservations(s, 'S1'));
  r('A10b dailyPending', () => dailyPending(projectBooking(s.allEvents()), '2025-03-05T00:00:00Z').length);
}

// === A11: 膨大イベントで commit の O(n) 全走査 ===
{
  const s = mkStore();
  const t0 = Date.now();
  for (let i = 0; i < 100000; i++) s.append(grant('G' + i, 'S' + (i % 50)));
  const t1 = Date.now();
  r('A11 commit 1回', () => api.submitReservation(s, { studentId: 'S1', submissionId: 'BIG', candidateDatetimes: ['2025-03-10T18:00:00+09:00'], hopeCount: 1 }));
  console.log(`[A11] load=${((t1 - t0) / 1000).toFixed(1)}s events=${s.count}`);
}

// === A12: LESSON_EXECUTED payload {mode:'garbage'}（型検証のみで通る） ===
{
  const s = mkStore();
  r('A12 mode=garbage', () => validateEvent({ eventId: 'E1', type: EVENT_TYPES.LESSON_EXECUTED, occurredAt: '2025-01-01T00:00:00Z', actor: 'teacher', reason: 'x', payload: { mode: 'garbage' } }));
}

// === A13: slotKey 省略で同時刻二重確定 ===
{
  const s = mkStore([grant('G1', 'S1'), grant('G2', 'S2')]);
  r('A13-1', () => api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-10T18:00:00+09:00' }));
  r('A13-2 同時刻別生徒', () => api.confirmReservation(s, { studentId: 'S2', reservationId: 'R2', minutes: 60, datetime: '2025-03-10T18:00:00+09:00' }));
}

// === A14: null / 空文字攻撃（validateEvent 直撃） ===
r('A14 ev=null', () => validateEvent(null));
r('A14b reason=""', () => validateEvent({ eventId: 'E', type: 'GRANT', occurredAt: '2025-01-01T00:00:00Z', actor: 'a', reason: '', payload: { grantId: 'G', studentId: 'S', minutes: 60, feeBasisId: 'F' } }));
r('A14c payload=null(GRANT)', () => validateEvent({ eventId: 'E', type: 'GRANT', occurredAt: '2025-01-01T00:00:00Z', actor: 'a', reason: 'x', payload: null }));
r('A14d append(null)', () => mkStore().append(null));

// <<< /BLOCK footer