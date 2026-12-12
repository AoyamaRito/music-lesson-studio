import { validateEvent } from '/home/aoyama/music-lesson-studio/src/events/schema.js';
import { projectUnpaid } from '/home/aoyama/music-lesson-studio/src/projections/unpaid.js';
import { projectBooking, freeCancelDeadline } from '/home/aoyama/music-lesson-studio/src/projections/booking.js';

const log=(...a)=>console.log(...a);
const E=(type,payload,occurredAt='2025-06-05T15:00:00+09:00')=>({eventId:'e'+Math.random(),type,occurredAt,actor:'s1',reason:'r',payload});

// A1: NaN/負/0
for (const v of [NaN, -1000, 0, 1e308]) {
  try { validateEvent(E('GRANT',{studentId:'s1',minutes:v,grantId:'g1',feeBasisId:'f1'})); log('A1 schema通過:', String(v)); }
  catch(e){ log('A1 拒否:', String(v)); }
}
// A1b: amount NaN
try { validateEvent(E('INVOICE',{studentId:'s1',invoiceId:'i1',month:'2025-06',amount:NaN})); log('A1b INVOICE amount=NaN 通過'); } catch(e){ log('A1b 拒否:', e.message); }
// A1c: month 変な文字列（'YYYY-MM' でない）
try { validateEvent(E('INVOICE',{studentId:'s1',invoiceId:'i2',month:'June',amount:100})); log('A1c month="June" 通過'); } catch(e){ log('A1c 拒否'); }

// A2: 未払い月境界
const evs=[E('INVOICE',{studentId:'s1',invoiceId:'i1',month:'2025-06',amount:1000},'2025-06-01T10:00:00+09:00')];
for (const [name,now] of [['6/5 23:59:59 JST (Z表記)','2025-06-05T14:59:59Z'],['6/6 00:00:00 JST (Z表記)','2025-06-05T15:00:00Z'],['6/5 23:59:59.5 JST','2025-06-05T23:59:59.500+09:00'],['6/6 00:00:00 JST (+09)','2025-06-06T00:00:00+09:00']]) {
  const r=projectUnpaid(evs, now);
  log('A2', name, '→ phase:', r.byStudent.s1?.unpaid[0]?.phase);
}

// A3: 過払い
const evs3=[evs[0], E('PAYMENT',{invoiceId:'i1',amount:1500,providerTxId:'t1'},'2025-06-02T10:00:00+09:00')];
const u3=projectUnpaid(evs3,'2025-06-10T00:00:00+09:00');
log('A3 過払い時 unpaid件数:', u3.byStudent.s1?.unpaid?.length ?? 0);

// A4/A5: freeCancel 文字列比較の境界
const lesson='2025-06-10T10:00:00+09:00';
const dl=freeCancelDeadline(lesson);
log('A4 deadline =', dl);
log('A4 17:00:00.001 は締切内?', '2025-06-08T17:00:00.001+09:00' <= dl, '(17:00:00.001は締切"後"のはず)');
log('A5 同一瞬間のZ表記は締切内?', '2025-06-08T08:00:00Z' <= dl, '(同一瞬間なので締切"内"のはず)');

// A6: carryover 上限カウントの範囲
const g=(sid,gid)=>({eventId:'e'+gid,type:'GRANT',occurredAt:'2025-05-01T10:00:00+09:00',actor:'t',reason:'r',payload:{studentId:sid,minutes:60,grantId:gid,feeBasisId:'f1'}});
const evs6=[g('sA','gA1'),g('sB','gB1'),
  {eventId:'x1',type:'EXPIRY_CARRYOVER_ISSUED',occurredAt:'2025-06-01T10:00:00+09:00',actor:'system',reason:'r',payload:{studentId:'sA',minutes:60,carryOverId:'c1',grantId:'gA1'}}];
const st6=projectBooking(evs6);
log('A6 carryovers全体件数:', st6.carryovers.length, '（sA=1件。この状態で sB の繰越可否を runCarryover が判定）');
