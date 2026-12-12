// >>> BLOCK header type=header
import { projectRemaining } from '../src/projections/remaining.js';
import { projectBooking, runCarryover, generateFixedSlots, dailyPending, jstDate } from '../src/projections/booking.js';
import { projectInvoicing, projectReceipts } from '../src/projections/invoicing.js';
import { projectContractPrice } from '../src/projections/contractPrice.js';
import { validateEvent } from '../src/events/schema.js';
import { EventStore } from '../src/events/store.js';
import fs from 'fs';

const R = [];
// <<< /BLOCK header
// >>> BLOCK t type=function
function t(name, fn) {
  try { const out = fn(); R.push([name, 'THREW', String(out).slice(0,140)]); }
  catch (e) { R.push([name, 'THREW', String(e.message).slice(0,140)]); }
}
// <<< /BLOCK t
// >>> BLOCK ok type=function
function ok(name, val) { R.push([name, 'OK', typeof val === 'object' ? JSON.stringify(val)?.slice(0,160) : String(val).slice(0,160)]); }
// <<< /BLOCK ok

// >>> BLOCK E type=function
const E = (type, payload, i=0) => ({ eventId:'e'+i+Math.random(), type, occurredAt:'2025-05-20T10:00:00+09:00', actor:'s1', reason:'r', payload });
// <<< /BLOCK E
// >>> BLOCK footer type=footer

// 1. 空配列
ok('1 空イベント列 remaining', projectRemaining([]).byStudent);
ok('2 空イベント列 booking', Object.keys(projectBooking([]).reservations).length);
ok('3 空イベント列 invoicing', Object.keys(projectInvoicing([]).byInvoice).length);
ok('4 空イベント列 contract', Object.keys(projectContractPrice([]).byStudent).length);

// 2. null/欠損 payload
t('5 payload null remaining', () => projectRemaining([{eventId:'x', type:'GRANT', occurredAt:'2025-05-20T10:00:00+09:00', actor:'a', reason:'r', payload:null}]));
try { ok('5b payload null remaining', projectRemaining([{eventId:'x', type:'GRANT', occurredAt:'2025-05-20T10:00:00+09:00', actor:'a', reason:'r', payload:null}])); } catch(e){ R.push(['5b','THREW',e.message]); }
try { ok('6 payload欠損 booking', Object.keys(projectBooking([{eventId:'x', type:'RESERVATION_CONFIRMED', occurredAt:'2025-05-20T10:00:00+09:00', actor:'a', reason:'r'}]).reservations).length); } catch(e){ R.push(['6','THREW',e.message]); }
try { ok('7 payload欠損 invoicing', Object.keys(projectInvoicing([{eventId:'x', type:'PAYMENT', occurredAt:'2025-05-20T10:00:00+09:00', actor:'a', reason:'r'}]).byInvoice).length); } catch(e){ R.push(['7','THREW',e.message]); }
try { ok('8 payload欠損 contract', Object.keys(projectContractPrice([{eventId:'x', type:'SUSPEND', occurredAt:'2025-05-20T10:00:00+09:00', actor:'a', reason:'r'}]).byStudent).length); } catch(e){ R.push(['8','THREW',e.message]); }

// 3. 検証器の虚無
t('9 validate(null)', () => validateEvent(null));
try { ok('9 validate(null)', validateEvent(null)); } catch(e){ R.push(['9','THREW',e.message]); }
t('10 validate(空reason)', () => validateEvent(E('GRANT', {studentId:'s',minutes:60,grantId:'g',feeBasisId:'f'}, 1) ));
const evEmptyReason = E('GRANT', {studentId:'s',minutes:60,grantId:'g',feeBasisId:'f'}, 1); evEmptyReason.reason='';
t('11 reason空文字', () => validateEvent(evEmptyReason));
const evPII = E('GRANT', {studentId:'s',minutes:60,grantId:'g',feeBasisId:'f',name:'山田'}, 1);
t('12 PII name', () => validateEvent(evPII));
const evPIImemo = E('ADJUST', {studentId:'s',targetInvoiceId:'i',memo:'x'}, 1);
t('13 PII memo大文字? MEMO', () => { const e2=E('ADJUST',{studentId:'s',targetInvoiceId:'i',MEMO:'x'},1); return validateEvent(e2); });
t('14 payload配列[]', () => validateEvent(E('GRANT', [], 1)));
t('15 minutes=0', () => validateEvent(E('GRANT', {studentId:'s',minutes:0,grantId:'g',feeBasisId:'f'}, 1)));
t('16 minutes=-60', () => validateEvent(E('GRANT', {studentId:'s',minutes:-60,grantId:'g',feeBasisId:'f'}, 1)));
t('17 minutes=NaN型?', () => validateEvent(E('GRANT', {studentId:'s',minutes:NaN,grantId:'g',feeBasisId:'f'}, 1)));
t('18 amount=-1000 PAYMENT', () => validateEvent(E('PAYMENT', {invoiceId:'i',amount:-1000,providerTxId:'t'}, 1)));
t('19 occurredAt空/Z無し', () => validateEvent(E('GRANT',{studentId:'s',minutes:60,grantId:'g',feeBasisId:'f'},1)));
const evBad = E('GRANT',{studentId:'s',minutes:60,grantId:'g',feeBasisId:'f'},1); evBad.occurredAt='2025/05/20 10:00';
t('20 occurredAt非ISO', () => validateEvent(evBad));

// 4. 巨大要素 10^6
{
  const big = Array.from({length: 1000000}, (_,i)=>`2025-05-${String(20).padStart(2,'0')}T10:00:0${i%10}+09:00`);
  const t0=Date.now();
  const dup = E('RESERVATION_SUBMITTED',{studentId:'s',submissionId:'sub1',candidateDatetimes:big,hopeCount:3},1);
  const st = projectBooking([dup]);
  ok(`21 10^6候補(subms=${Object.keys(st.submissions).length}, 候補数=${st.submissions.sub1.candidates.length}, ${Date.now()-t0}ms)`, 'done');
}
// 重複候補の統合
{
  const c = ['2025-05-21T10:00:00+09:00','2025-05-21T10:00:00+09:00','2025-05-21T10:00:00+09:00'];
  const st = projectBooking([E('RESERVATION_SUBMITTED',{studentId:'s',submissionId:'sub1',candidateDatetimes:c,hopeCount:3},1)]);
  ok('22 重複候補3本→統合数', st.submissions.sub1.candidates.length);
}

// 5. 二度打ち / 重複登録
{
  const g = E('GRANT',{studentId:'s',minutes:60,grantId:'g1',feeBasisId:'f'},1);
  const res = E('RESERVE',{studentId:'s',minutes:60,reservationId:'r1',grantId:'g1'},2);
  const st = projectRemaining([g,g,g,res,res]);
  ok('23 GRANT三重+RESERVE二重 bookable数', st.byStudent.s?.['60']?.bookable.length);
}
{
  // INVOICE 二重 (同invoiceId)
  const inv = E('INVOICE',{studentId:'s',invoiceId:'i1',month:'2025-05',amount:10000},1);
  const pay = E('PAYMENT',{invoiceId:'i1',amount:10000,providerTxId:'tx1'},2);
  const st = projectInvoicing([inv,inv,pay,pay]);
  const i1 = st.byInvoice.i1;
  ok('24 INVOICE/PAYMENT二重 paidAmount', i1.paidAmount + '/' + i1.status);
}
{
  // REBILL連鎖: rebillのrebill
  const inv = E('INVOICE',{studentId:'s',invoiceId:'i1',month:'2025-05',amount:10000},1);
  const rb1 = E('INVOICE_REBILL',{studentId:'s',invoiceId:'i2',month:'2025-05',amount:10000,rebillOf:'i1'},2);
  const rb2 = E('INVOICE_REBILL',{studentId:'s',invoiceId:'i3',month:'2025-05',amount:10000,rebillOf:'i2'},3);
  const st = projectInvoicing([inv,rb1,rb2]);
  ok('25 REBILL連鎖 status', `${st.byInvoice.i1.status},${st.byInvoice.i2?.status},${st.byInvoice.i3?.status||'無視'}`);
}
{
  // REBILL時 studentId不一致（key不一致で activeOpen矛盾）
  const inv = E('INVOICE',{studentId:'s1',invoiceId:'i1',month:'2025-05',amount:10000},1);
  const rb  = E('INVOICE_REBILL',{studentId:'s2',invoiceId:'i2',month:'2025-05',amount:10000,rebillOf:'i1'},2);
  const st = projectInvoicing([inv,rb]);
  ok('26 REBILL生徒不一致', `${st.byInvoice.i1.status},${st.byInvoice.i2?.status||'無視'}`);
}
{
  // 取消後 PAYMENT の入金は消える?
  const inv = E('INVOICE',{studentId:'s',invoiceId:'i1',month:'2025-05',amount:10000},1);
  const cxl = E('INVOICE_CANCELLED',{invoiceId:'i1'},2);
  const pay = E('PAYMENT',{invoiceId:'i1',amount:10000,providerTxId:'tx1'},3);
  const st = projectInvoicing([inv,cxl,pay]);
  ok('27 取消後入金', `${st.byInvoice.i1.status}/${st.byInvoice.i1.paidAmount}`);
}

// 6. 存在しないものの参照
{
  const r = projectBooking([E('RESERVATION_CANCELLED',{studentId:'s',reservationId:'ghost',cancelReason:'生徒'},1)]);
  ok('28 幽霊予約取消', r.reservations.ghost ? r.reservations.ghost.status : '無視(作られない)');
}
{
  const r = projectBooking([E('RESERVATION_CONFIRMED',{studentId:'s',reservationId:'r1',minutes:60,datetime:'2025-05-25T10:00:00+09:00'},1)]);
  ok('29 券ゼロで確定', r.reservations.r1.status);
}
{
  const r = projectBooking([E('LESSON_EXECUTED',{mode:'all'},1)]);
  ok('30 all実施 予約ゼロ', r.notifications.length + '件通知/' + Object.keys(r.reservations).length);
}
{
  const r = projectBooking([E('CLOSURE_HANDLED',{closureId:'ghost',reservationId:'r1',makeUpReservationId:'m1'},1)]);
  ok('31 幽霊休業処理', Object.keys(r.reservations).length + '/' + Object.keys(r.closures).length);
}
{
  // 存在しない生徒の carryover
  const st = projectBooking([E('GRANT',{studentId:'s',minutes:60,grantId:'g1',expiresAt:'2025-05-19',feeBasisId:'f'},1)]);
  ok('32 他人の繰越', JSON.stringify(runCarryover(st,{studentId:'other',minutes:60,at:'2025-05-20T10:00:00+09:00'})));
}
{
  // 会議 60分券しかないのに120分
  const st = projectBooking([E('GRANT',{studentId:'s',minutes:60,grantId:'g1',feeBasisId:'f'},1)]);
  ok('33 120分確定(60分券のみ)', projectBooking([E('GRANT',{studentId:'s',minutes:60,grantId:'g1',feeBasisId:'f'},1),E('RESERVATION_CONFIRMED',{studentId:'s',reservationId:'r1',minutes:120,datetime:'2025-05-25T10:00:00+09:00'},2)]).reservations.r1.status);
}

// 7. 空文字/フォーマット虚無
{
  const r = projectBooking([E('GRANT',{studentId:'s',minutes:60,grantId:'g1',feeBasisId:'f'},1),E('RESERVATION_CONFIRMED',{studentId:'s',reservationId:'r1',minutes:60,datetime:'not-a-date'},2)]);
  ok('34 datetime崩れ', `${r.reservations.r1.status}/${r.reservations.r1.ticketGrantId}`);
}
{
  // datetime='2025-13-45T99:99:99+09:00'
  try { ok('35 破綻日時 jstDate', jstDate('2025-13-45T99:99:99+09:00')); } catch(e){ R.push(['35','THREW',e.message]); }
}
{
  // generateFixedSlots 空state
  ok('36 固定枠空state', generateFixedSlots({studentId:'s',product:60,monthNth:4,weekday:1,time:'10:00',startMonth:'2025-02'}, projectBooking([])).length);
}
{
  // 2月で第5回指定
  ok('37 2月第5月曜', generateFixedSlots({studentId:'s',product:60,monthNth:5,weekday:1,time:'10:00',startMonth:'2025-02'}, projectBooking([])).length);
}
{
  // dailyPending 空文字 now
  try { ok('38 dailyPending now空文字', dailyPending(projectBooking([]), '').length); } catch(e){ R.push(['38','THREW',e.message]); }
}

// 8. EventStore 虚無
{
  const f = '/tmp/nihility-store.jsonl';
  fs.writeFileSync(f, ''); // 空ファイル
  const s = new EventStore(f);
  ok('39 空JSONL store count', s.count);
}
{
  const f = '/tmp/nihility-store2.jsonl';
  fs.writeFileSync(f, '\n\n\n');
  const s = new EventStore(f);
  ok('40 改行のみJSONL count', s.count);
}
{
  const f = '/tmp/nihility-store3.jsonl';
  fs.writeFileSync(f, '{}\n'); // 壊れたイベント行
  try { const s = new EventStore(f); ok('41 壊れ行JSONL count', s.count); } catch(e){ R.push(['41','THREW',e.message]); }
}
{
  const f = '/tmp/nihility-store4.jsonl';
  fs.writeFileSync(f, '{"eventId":"a"}\n');
  try { const s = new EventStore(f); ok('42 半端イベント行読込', s.count); } catch(e){ R.push(['42','THREW',e.message]); }
}
{
  // 同一 eventId 二度 append
  const s = new EventStore('/tmp/nihility-store5.jsonl');
  const ev = E('ADJUST',{studentId:'s',targetInvoiceId:'i'},1);
  s.append(ev);
  try { s.append({...ev}); ok('43 eventId二重append', '許された'); } catch(e){ R.push(['43','THREW',e.message.slice(0,80)]); }
}
{
  // idempotencyKey 空文字
  const s = new EventStore('/tmp/nihility-store6.jsonl');
  const ev = E('PAYMENT',{invoiceId:'i',amount:1,providerTxId:'t'},1); ev.idempotencyKey='';
  try { ok('44 idemKey空文字', s.append(ev).eventId); } catch(e){ R.push(['44','THREW',e.message.slice(0,80)]); }
}
{
  // stores dir 無し
  try { const s = new EventStore('/tmp/nihility-deep/a/b/x.jsonl'); s.append(E('ADJUST',{studentId:'s',targetInvoiceId:'i'},1)); ok('45 dir無し自動作成', 'ok'); } catch(e){ R.push(['45','THREW',e.message]); }
}

for (const [n, st, msg] of R) console.log(`${st==='THREW'?'💥':'  '} ${n} [${st}] ${msg}`);

// <<< /BLOCK footer