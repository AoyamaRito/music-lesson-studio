// >>> BLOCK header type=header
import { validateEvent } from '../src/events/schema.js';
import { projectInvoicing } from '../src/projections/invoicing.js';
import { projectUnpaid } from '../src/projections/unpaid.js';
import { projectBooking, runCarryover, generateFixedSlots, jstIso } from '../src/projections/booking.js';

// <<< /BLOCK header
// >>> BLOCK ev type=function
const ev = (type, payload, occurredAt = '2025-06-01T10:00:00+09:00') => {
  const e = { eventId: `E${Math.random()}`, type, occurredAt, actor: 'devil', reason: 'attack', payload };
  try { validateEvent(e); e._valid = true; } catch (err) { e._valid = false; e._err = err.message; }
  return e;
};
// <<< /BLOCK ev
// >>> BLOCK ok type=function
const ok = (label, cond) => console.log(`${cond ? '💥 成功' : '✕ 失敗'} — ${label}`);
// <<< /BLOCK ok
// >>> BLOCK footer type=footer

// A1: NaN amount（typeof NaN === 'number' でスキーマ通過）
const nanEv = ev('PAYMENT', { invoiceId: 'I1', amount: NaN, providerTxId: 'TX-NAN' });
const inv1 = projectInvoicing([
  ev('INVOICE', { studentId: 'S1', invoiceId: 'I1', month: '2025-06', amount: 10000 }),
  nanEv,
]).byInvoice.I1;
ok(`A1 NaN入金: schema通過=${nanEv._valid}, paidAmount=${inv1.paidAmount}, status=${inv1.status}（望ましい: 拒否 or NaNでない）`, nanEv._valid && (Number.isNaN(inv1.paidAmount) || inv1.status !== 'paid'));

// A2: 負の入金
const inv2 = projectInvoicing([
  ev('INVOICE', { studentId: 'S1', invoiceId: 'I2', month: '2025-06', amount: 10000 }),
  ev('PAYMENT', { invoiceId: 'I2', amount: 10000, providerTxId: 'TX1' }),
  ev('PAYMENT', { invoiceId: 'I2', amount: -10000, providerTxId: 'TX2' }),
]).byInvoice.I2;
ok(`A2 負入金: paidAmount=${inv2.paidAmount}, status=${inv2.status}（支払済なのに0に戻る）`, inv2.paidAmount === 0 && inv2.status === 'paid');

// A3: minutes 0 / 負の付与
const g0 = ev('GRANT', { studentId: 'S1', minutes: 0, grantId: 'G0', feeBasisId: 'F' });
const gm = ev('GRANT', { studentId: 'S1', minutes: -60, grantId: 'G-60', feeBasisId: 'F' });
const rem = (await import('../src/projections/remaining.js')).projectRemaining([g0, gm]).byStudent;
ok(`A3 minutes 0/-60: schema通過=${g0._valid}/${gm._valid}, byStudent=${JSON.stringify(rem)}`, g0._valid && gm._valid);

// A5: PII キー emailAddress（FORBIDDEN は 'email' 完全一致のみ）
const pii = ev('GRANT', { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F', emailAddress: 'victim@example.com' });
ok(`A5 PII漏えい emailAddress: 受理=${pii._valid} ${pii._err ?? ''}`, pii._valid);

// A6: 月境界の文字列比較（UTC表記のoccurredAt）
const past = projectUnpaid(
  [ev('INVOICE', { studentId: 'S1', invoiceId: 'I3', month: '2026-06', amount: 5000 })],
  '2026-06-05T15:00:00Z' // JST では 6/6 00:00 → ハード停止のはず
).byStudent.S1;
console.log(`  A6詳細: phase=${past?.phase}, stopped=${past?.stopped}（JST解釈なら hard/true）`);
ok('A6 月境界: UTC時刻の文字列比較で soft に誤判定', past?.phase === 'soft');

// A7: 期限日の授業で消化できるか（expiresAt === lessonDate は選ばれる=閉区間）
const bk = projectBooking([
  ev('GRANT', { studentId: 'S1', minutes: 60, grantId: 'GK', feeBasisId: 'F', expiresAt: '2025-06-30' }),
  ev('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-06-30T18:00:00+09:00', slotKey: '2025-06-30T18:00' }),
]);
ok(`A7 期限当日予約: R1.status=${bk.reservations.R1.status}（閉区間解釈）`, bk.reservations.R1.status === 'CONFIRMED');

// A8: 繰越上限2回 — 3本目の期限切れ券は EXPIRY_LOST になるか
let st = projectBooking([
  ev('GRANT', { studentId: 'S1', minutes: 60, grantId: 'GA', feeBasisId: 'F', expiresAt: '2025-05-31' }),
  ev('GRANT', { studentId: 'S1', minutes: 60, grantId: 'GB', feeBasisId: 'F', expiresAt: '2025-05-31' }),
  ev('GRANT', { studentId: 'S1', minutes: 60, grantId: 'GC', feeBasisId: 'F', expiresAt: '2025-05-31' }),
]);
const r1 = runCarryover(st, { studentId: 'S1', minutes: 60, at: '2025-06-02T10:00:00+09:00' });
const r2 = runCarryover(st, { studentId: 'S1', minutes: 60, at: '2025-06-02T10:00:00+09:00' });
const r3 = runCarryover(st, { studentId: 'S1', minutes: 60, at: '2025-06-02T10:00:00+09:00' });
console.log(`  A8詳細: r1.issued=${r1.issued?.grantId}, r2.issued=${r2.issued?.grantId}, r3=${JSON.stringify(r3)}`);
ok('A8 3本目の期限切れ券: EXPIRY_LOST も返さず黙殺（docblockは「超過分はEXPIRY_LOST」と明言）', r3.issued === null && r3.lost === null);

// A9: 23:59:30 JST の変更申請は無料変更枠か
const st2 = projectBooking([
  ev('RESERVATION_CONFIRMED', { studentId: 'S1', reservationId: 'R9', minutes: 60, datetime: '2025-06-10T18:00:00+09:00', slotKey: 'k9' }),
  ev('RESERVATION_CHANGE_REQUESTED', { studentId: 'S1', reservationId: 'R9', changeId: 'C1', candidateDatetimes: [] }, '2025-06-08T23:59:30+09:00'),
]);
ok(`A9 23:59:30申請: changeFreeAllowed=${st2.reservations.R9.changeFreeAllowed}（文言「23:59まで」なら両解釈あり。23:59:00実装では false）`, st2.reservations.R9.changeFreeAllowed === false);

// A10: monthNth=5 / 0 の固定枠
const st3 = projectBooking([]);
const pats = [5, 0].map((n) => ({ studentId: 'S1', product: 60, monthNth: n, weekday: 1, time: '18:00', startMonth: '2025-06' }));
ok(`A10 monthNth=5→${generateFixedSlots(pats[0], st3).length}件, monthNth=0→${generateFixedSlots(pats[1], st3).length}件（0件なら黙って耐える）`, generateFixedSlots(pats[0], st3).length === 0);

// A11: 同一瞬間だぞ表記が違う候補 → 重複統合されず二重確定競合へ
const st4 = projectBooking([
  ev('RESERVATION_SUBMITTED', { studentId: 'S1', submissionId: 'SB1', candidateDatetimes: ['2025-06-20T18:00:00+09:00', '2025-06-20T09:00:00Z'], hopeCount: 2 }),
]);
ok(`A11 同一瞬間2表記: 候補数=${st4.submissions.SB1.candidates.length}（統合されない）`, st4.submissions.SB1.candidates.length === 2);

// <<< /BLOCK footer