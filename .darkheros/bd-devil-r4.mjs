import { projectBooking, runCarryover, jstDate } from '../src/projections/booking.js';
import { projectInvoicing, projectReceipts } from '../src/projections/invoicing.js';
import { EVENT_TYPES as E, validateEvent } from '../src/events/schema.js';
const ev = (type, payload, occurredAt, extra={}) => ({ eventId:'id'+Math.random().toString(36).slice(2,8), type, occurredAt, actor:'t', reason:'r', payload, ...extra });

// A1: 繰越の年末境界 — 期限12/31の券を12/31に繰越 → 新期限が同じ日?
const st = { carryovers:[], lost:[], ticketList:[{ grantId:'g1', studentId:'s1', minutes:60, expiresAt:'2025-12-31', noRecarry:false, carryoverCount:0, state:'available' }] };
console.log('A1 runCarryover(12/31):', JSON.stringify(runCarryover(st, { studentId:'s1', minutes:60, at:'2025-12-31T10:00:00+09:00' })));

// A2: occurredAt がUTC表記のとき changeFreeAllowed の文字列比較
const evs = [
  ev(E.RESERVATION_CONFIRMED, { studentId:'s1', reservationId:'r1', minutes:60, datetime:'2025-03-10T15:00:00+09:00', slotKey:null }, '2025-03-01T00:00:00Z'),
  // 締切は 3/8 17:00 JST = 3/8 08:00Z。3/8 18:00 JST(=09:00Z) に変更申請 → free であるべきでない
  ev(E.RESERVATION_CHANGE_REQUESTED, { studentId:'s1', reservationId:'r1', changeId:'ch1', candidateDatetimes:['2025-03-11T15:00:00+09:00'] }, '2025-03-08T09:00:00Z'),
];
const s2 = projectBooking(evs);
console.log('A2 changeFreeAllowed(UTC 18:00JST 申請):', s2.reservations.r1.changeFreeAllowed);
// 同じ瞬間を JST 表記で
const evs2 = structuredClone(evs); evs2[1].occurredAt = '2025-03-08T18:00:00+09:00';
console.log('A2' + "' JST表記:", projectBooking(evs2).reservations.r1.changeFreeAllowed);

// A3: 期限当日に期限切れ券で受講（chooseTicket は >= で当日含む）
const st3 = projectBooking([
  ev(E.GRANT, { studentId:'s1', minutes:60, grantId:'g1', feeBasisId:'f', expiresAt:'2025-05-20' }, '2025-05-01T00:00:00Z'),
  ev(E.RESERVATION_CONFIRMED, { studentId:'s1', reservationId:'r1', minutes:60, datetime:'2025-05-20T18:00:00+09:00' }, '2025-05-19T00:00:00Z'),
]);
console.log('A3 期限当日の券使用:', st3.reservations.r1.status, st3.reservations.r1.ticketGrantId);

// A4: 繰越上限2回は生徒横断で共有されるか
const st4 = { carryovers:[{a:1},{a:2}], lost:[], ticketList:[{ grantId:'g2', studentId:'s2', minutes:60, expiresAt:'2025-05-01', noRecarry:false, carryoverCount:0, state:'available' }] };
console.log('A4 生徒s2の繰越(他生徒で2回消費済):', JSON.stringify(runCarryover(st4, { studentId:'s2', minutes:60, at:'2025-05-02T00:00:00+09:00' })));

// A5: PAYMENT amount 0 / 負数
const invs = projectInvoicing([
  ev(E.INVOICE, { studentId:'s1', invoiceId:'i1', month:'2025-05', amount:10000 }, '2025-05-01T00:00:00Z'),
  ev(E.PAYMENT, { invoiceId:'i1', amount:0, providerTxId:'tx1' }, '2025-05-02T00:00:00Z'),
]);
console.log('A5 amount:0 → status:', invs.byInvoice.i1.status, 'paidAmount:', invs.byInvoice.i1.paidAmount);
const invs2 = projectInvoicing([
  ev(E.INVOICE, { studentId:'s1', invoiceId:'i2', month:'2025-05', amount:10000 }, '2025-05-01T00:00:00Z'),
  ev(E.PAYMENT, { invoiceId:'i2', amount:-3000, providerTxId:'tx2' }, '2025-05-02T00:00:00Z'),
]);
console.log('A5' + "' amount:-3000 → status:", invs2.byInvoice.i2.status, 'paidAmount:', invs2.byInvoice.i2.paidAmount);
// 負の amount はスキーマ検証を通るか
try { validateEvent(ev(E.PAYMENT, { invoiceId:'i', amount:-1, providerTxId:'x' }, '2025-05-02T00:00:00Z')); console.log("A5'' amount:-1 スキーマ通過"); } catch(e){ console.log("A5'' 拒否:", e.message); }

// A6: carryover で newExpiresAt が当日になる繰越後、その券は同日でまた繰越可能?
const st6 = { carryovers:[], lost:[], ticketList:[{ grantId:'g1', studentId:'s1', minutes:60, expiresAt:'2025-11-30', noRecarry:false, carryoverCount:0, state:'available' }] };
console.log('A6 11/30→繰越:', JSON.stringify(runCarryover(st6, { studentId:'s1', minutes:60, at:'2025-11-30T10:00:00+09:00' })));
