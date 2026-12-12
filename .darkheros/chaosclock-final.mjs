import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { projectBooking, runCarryover, freeCancelDeadline } = require('./src/projections/booking');
const { EVENT_TYPES: E } = require('./src/events/schema');

const ev = (type, payload, occurredAt='2025-07-01T00:00:00+09:00') => ({ type, payload, occurredAt });

// === 攻撃1: 繰越の「翌暦月末」 ===
const mk = () => projectBooking([
  ev(E.GRANT, { grantId:'g1', studentId:'s1', minutes:60, expiresAt:'2025-06-30' }),
]);
const st = mk();
const r1 = runCarryover(st, { studentId:'s1', minutes:60, at:'2025-07-01T00:00:00+09:00' });
console.log('A1 expire 2025-06-30 -> newExpiresAt =', r1.issued?.newExpiresAt, '(望ましい: 2025-07-31)');

const st2 = projectBooking([ ev(E.GRANT, { grantId:'g2', studentId:'s1', minutes:60, expiresAt:'2025-12-31' }) ]);
const r2 = runCarryover(st2, { studentId:'s1', minutes:60, at:'2026-01-01T00:00:00+09:00' });
console.log('A1b expire 2025-12-31 -> newExpiresAt =', r2.issued?.newExpiresAt, '(望ましい: 2026-01-31・年末年始)');

// === 攻撃2: 発生順逆転 GRANT と CONFIRMED ===
const s3 = projectBooking([
  ev(E.RESERVATION_CONFIRMED, { reservationId:'r1', studentId:'s1', minutes:60, datetime:'2025-07-10T18:00:00+09:00', slotKey:'2025-07-10T18:00' }, '2025-07-01T10:00:00+09:00'),
  ev(E.GRANT, { grantId:'g1', studentId:'s1', minutes:60 }, '2025-07-01T09:00:00+09:00'), // 実時刻は先
]);
console.log('A2 r1.status =', s3.reservations.r1.status, '(GRANTが実時刻先行なら CONFIRMED であるべき)');

// === 攻撃3: 休業登録→その日付に後から確定 ===
const s4 = projectBooking([
  ev(E.CLOSURE_REGISTERED, { closureId:'cl1', date:'2025-07-20' }, '2025-07-01T00:00:00+09:00'),
  ev(E.RESERVATION_CONFIRMED, { reservationId:'r2', studentId:'s1', minutes:60, datetime:'2025-07-20T18:00:00+09:00', slotKey:'2025-07-20T18:00' }, '2025-07-02T00:00:00+09:00'),
]);
console.log('A3 affected =', JSON.stringify(s4.closures.cl1.affected), ' r2.status =', s4.reservations.r2.status, '(要対応に含まれるべきか仕様黙秘)');

// === 攻撃4: 変更無料判定の文字列比較（タイムゾーン混在） ===
const s5 = projectBooking([
  ev(E.GRANT, { grantId:'g9', studentId:'s1', minutes:60 }),
  ev(E.RESERVATION_CONFIRMED, { reservationId:'r5', studentId:'s1', minutes:60, datetime:'2025-07-10T18:00:00+09:00', slotKey:'2025-07-10T18:00' }, '2025-07-01T00:00:00+09:00'),
  ev(E.RESERVATION_CHANGE_REQUESTED, { reservationId:'r5', changeId:'ch1' }, '2025-07-08T09:00:00Z'), // JST 7/8 18:00 = 締切 7/8 17:00 JST を 1時間超過
]);
console.log('A4 changeFreeAllowed =', s5.reservations.r5.changeFreeAllowed, '(occurredAt 2025-07-08T09:00:00Z = JST 18:00 は締切超過なので false が望ましい)');
console.log('   deadline =', freeCancelDeadline('2025-07-10T18:00:00+09:00'), ' occurredAt="2025-07-08T09:00:00Z" 文字列比較では', '2025-07-08T09:00:00Z' <= freeCancelDeadline('2025-07-10T18:00:00+09:00'));

// === 攻撃5: 繰越上限2の並行走査レース（60分と120分で同時に3回走らせる） ===
const st6 = projectBooking([
  ev(E.GRANT, { grantId:'a1', studentId:'s1', minutes:60, expiresAt:'2025-06-30' }),
  ev(E.GRANT, { grantId:'a2', studentId:'s1', minutes:60, expiresAt:'2025-06-30' }),
  ev(E.GRANT, { grantId:'a3', studentId:'s1', minutes:120, expiresAt:'2025-06-30' }),
]);
const batch = (minutes) => runCarryover(st6, { studentId:'s1', minutes, at:'2025-07-01T00:00:00+09:00' });
const rs = [batch(60), batch(120), batch(60)]; // 3バッチが同時に走ったと想定
console.log('A5 issued count =', rs.filter(x=>x.issued).length, '(上限2超えの3発行なら成功)');
