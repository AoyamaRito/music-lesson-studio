import { projectBooking, runCarryover } from '/home/aoyama/music-lesson-studio/src/projections/booking.js';
import { projectUnpaid } from '/home/aoyama/music-lesson-studio/src/projections/unpaid.js';

// A6b: sB の繰越 — sAが既に1回繰越済みでも、まだ発火していないsB分を要求する
const g=(sid,gid)=>({eventId:'e'+gid,type:'GRANT',occurredAt:'2025-05-01T10:00:00+09:00',actor:'t',reason:'r',payload:{studentId:sid,minutes:60,grantId:gid,feeBasisId:'f1',expiresAt:'2025-05-31'}});
const evs=[g('sA','gA1'),g('sB','gB1'),
  {eventId:'x1',type:'EXPIRY_CARRYOVER_ISSUED',occurredAt:'2025-06-01T10:00:00+09:00',actor:'system',reason:'r',payload:{studentId:'sA',minutes:60,carryOverId:'c1',grantId:'gA1'}}];
const st=projectBooking(evs);
// sAの券は繰越済みで available。この状態で sB の繰越を実行
const rB=runCarryover(st,{studentId:'sB',minutes:60,at:'2025-06-02T10:00:00+09:00'});
console.log('A6b sB繰越:', JSON.stringify(rB.issued), JSON.stringify(rB.lost));

// A2b: NaN amount で未払いがどうなるか
const evs2=[{eventId:'i',type:'INVOICE',occurredAt:'2025-06-01T10:00:00+09:00',actor:'t',reason:'r',payload:{studentId:'s1',invoiceId:'i1',month:'2025-06',amount:NaN}}];
const u=projectUnpaid(evs2,'2025-06-10T00:00:00+09:00');
console.log('A2b amount=NaN unpaid:', JSON.stringify(u.byStudent.s1));
// paid が NaN の場合（NaN amountのPAYMENT）
const evs3=[{eventId:'i',type:'INVOICE',occurredAt:'2025-06-01T10:00:00+09:00',actor:'t',reason:'r',payload:{studentId:'s1',invoiceId:'i1',month:'2025-06',amount:1000}},
  {eventId:'p',type:'PAYMENT',occurredAt:'2025-06-02T10:00:00+09:00',actor:'t',reason:'r',payload:{invoiceId:'i1',amount:NaN,providerTxId:'t1'}}];
console.log('A2c PAYMENT NaN:', JSON.stringify(projectUnpaid(evs3,'2025-06-10T00:00:00+09:00').byStudent.s1));

// A7: month='June' でも deadline は 'June-05...' となり now > それ で hard 判定?
const evs4=[{eventId:'i2',type:'INVOICE',occurredAt:'2025-06-01T10:00:00+09:00',actor:'t',reason:'r',payload:{studentId:'s1',invoiceId:'i2',month:'June',amount:100}}];
console.log('A7 month="June":', JSON.stringify(projectUnpaid(evs4,'2025-06-01T10:00:00+09:00').byStudent.s1));
