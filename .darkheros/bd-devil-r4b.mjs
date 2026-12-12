import { projectBooking } from '../src/projections/booking.js';
import { EVENT_TYPES as E } from '../src/events/schema.js';
const ev = (type, payload, occurredAt) => ({ eventId:'id'+Math.random().toString(36).slice(2,8), type, occurredAt, actor:'t', reason:'r', payload });
const G = ev(E.GRANT, { studentId:'s1', minutes:60, grantId:'g1', feeBasisId:'f', expiresAt:'2025-05-31' }, '2025-05-01T00:00:00Z');
const C = ev(E.RESERVATION_CONFIRMED, { studentId:'s1', reservationId:'r1', minutes:60, datetime:'2025-06-10T18:00:00+09:00' }, '2025-06-01T00:00:00Z');
// 授業2日前 = 6/8。無料変更締切 = 6/8 17:00 JST = 6/8 08:00Z。
// UTC表記で 6/8 09:00Z (= 17:01 JST超過) に変更申請
const CH_UTC = ev(E.RESERVATION_CHANGE_REQUESTED, { studentId:'s1', reservationId:'r1', changeId:'ch1', candidateDatetimes:['2025-06-11T18:00:00+09:00'] }, '2025-06-08T09:00:00Z');
const CH_JST = ev(E.RESERVATION_CHANGE_REQUESTED, { studentId:'s1', reservationId:'r1', changeId:'ch1', candidateDatetimes:['2025-06-11T18:00:00+09:00'] }, '2025-06-08T17:01:00+09:00');
console.log('UTC表記 17:01JST:', projectBooking([G,C,CH_UTC]).reservations.r1.changeFreeAllowed);
console.log('JST表記 17:01JST:', projectBooking([G,C,CH_JST]).reservations.r1.changeFreeAllowed);
// 締切ちょうど 17:00:00
const CH_EQ = ev(E.RESERVATION_CHANGE_REQUESTED, { studentId:'s1', reservationId:'r1', changeId:'ch1', candidateDatetimes:['x'] }, '2025-06-08T17:00:00+09:00');
console.log('JST表記 ちょうど17:00:', projectBooking([G,C,CH_EQ]).reservations.r1.changeFreeAllowed);
