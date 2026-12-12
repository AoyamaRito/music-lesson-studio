import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { projectBooking, runCarryover, freeCancelDeadline } = require('../src/projections/booking.js');
const { projectInvoicing } = require('../src/projections/invoicing.js');
const api = require('../src/api.js');
const { EVENT_TYPES } = require('../src/events/schema.js');

const ev = (type, payload, at='2026-03-01T00:00:00Z') => ({ eventId:'e'+Math.random(), type, occurredAt:at, payload });

// A1: cancelReservation 締切判定 — UTC形式の at と JST文字列の「文字列比較」
{
  const store = { _e: [], allEvents(){ return this._e; }, append(e){ this._e.push(e); } };
  store._e.push(ev(EVENT_TYPES.GRANT, {grantId:'g1',studentId:'s1',minutes:60}));
  store._e.push(ev(EVENT_TYPES.RESERVATION_CONFIRMED, {reservationId:'r1',studentId:'s1',minutes:60,datetime:'2026-03-10T18:00:00+09:00',grantId:'g1'}));
  // 締切は 2026-03-08T17:00:00+09:00 = 2026-03-08T08:00:00Z。JST 3/8 16:59 = UTC 07:59 → 無料取消可のはず
  try {
    const r = api.cancelReservation(store, {studentId:'s1',reservationId:'r1'}, {at:'2026-03-08T07:59:00Z'});
    console.log('A1 UTC at 3/8 16:59 JST →', JSON.stringify(r.events?.[0]?.type), '(望ましい: RESERVATION_CANCELLED=無料)');
  } catch(e){ console.log('A1 →', e.code); }
}
// 同一JST時刻を +09:00 表記で
{
  const store = { _e: [], allEvents(){ return this._e; }, append(e){ this._e.push(e); } };
  store._e.push(ev(EVENT_TYPES.GRANT, {grantId:'g1',studentId:'s1',minutes:60}));
  store._e.push(ev(EVENT_TYPES.RESERVATION_CONFIRMED, {reservationId:'r1',studentId:'s1',minutes:60,datetime:'2026-03-10T18:00:00+09:00',grantId:'g1'}));
  const r = api.cancelReservation(store, {studentId:'s1',reservationId:'r1'}, {at:'2026-03-08T16:59:00+09:00'});
  console.log('A1b +09:00 at 16:59 →', JSON.stringify(r.events?.[0]?.type), '(望ましい: 無料取消)');
}

// A2: runCarryover 12月期限 → 翌暦月末
{
  const state = projectBooking([ev(EVENT_TYPES.GRANT,{grantId:'g1',studentId:'s1',minutes:60,expiresAt:'2026-12-15'})]);
  const r = runCarryover(state, {studentId:'s1',minutes:60,at:'2026-12-16T00:00:00+09:00'});
  console.log('A2 12月期限の繰越新期限 →', r.issued?.newExpiresAt, '(仕様文言「元期限の翌暦月末」なら 2027-01-31)');
}
{
  const state = projectBooking([ev(EVENT_TYPES.GRANT,{grantId:'g1',studentId:'s1',minutes:60,expiresAt:'2026-12-31'})]);
  const r = runCarryover(state, {studentId:'s1',minutes:60,at:'2027-01-01T00:00:00+09:00'});
  console.log('A2b 12/31期限 →', r.issued?.newExpiresAt, '(新期限<=旧期限なら繰越が無意味)');
}

// A3: 繰越上限2回が生徒横断で共有か
{
  const events = [];
  for (const [g,s] of [['gA','A'],['gB','A'],['gC','B']]) events.push(ev(EVENT_TYPES.GRANT,{grantId:g,studentId:s,minutes:60,expiresAt:'2026-01-10'}));
  const s1 = projectBooking(events);
  runCarryover(s1,{studentId:'A',minutes:60,at:'2026-02-01T00:00:00Z'});
  // 繰越イベントを流し込む
  s1.ticketList; // flatten
  const evs2 = [...events, ev(EVENT_TYPES.EXPIRY_CARRYOVER_ISSUED,{carryOverId:'c1',grantId:'gA'}), ev(EVENT_TYPES.EXPIRY_CARRYOVER_ISSUED,{carryOverId:'c2',grantId:'gB'})];
  const s2 = projectBooking(evs2);
  const r = runCarryover(s2,{studentId:'B',minutes:60,at:'2026-02-01T00:00:00Z'});
  console.log('A3 生徒Bの繰越（Aが既に2回）→', JSON.stringify(r), '(生徒毎上限なら B は繰越可のはず)');
}

// A4: 浮動小数点の過入金判定
{
  const events = [ev(EVENT_TYPES.INVOICE,{invoiceId:'i1',studentId:'s1',month:'2026-03',amount:0.3})];
  const st1 = projectInvoicing(events);
  console.log('A4 0.1+0.2 > 0.3 ? →', 0.1+0.2 > 0.3, '(0.1入金後に0.2入金すると OVERPAYMENT 拒否か)');
  const store = { _e: [...events], allEvents(){return this._e;}, append(e){this._e.push(e);} };
  try { api.recordPayment(store,{invoiceId:'i1',amount:0.1,providerTxId:'t1'},{at:'2026-03-02T00:00:00Z'}); console.log('A4 1回目 0.1 → OK'); } catch(e){ console.log('A4 1回目 →',e.code); }
  try { api.recordPayment(store,{invoiceId:'i1',amount:0.2,providerTxId:'t2'},{at:'2026-03-03T00:00:00Z'}); console.log('A4 2回目 0.2 → OK (合計0.3で支払済みになるべき)'); } catch(e){ console.log('A4 2回目 →', e.code, '← 拒否されたら過入金誤判定'); }
}

// A5: 候補重複と hopeCount
{
  const store = { _e: [], allEvents(){return this._e;}, append(e){this._e.push(e);} };
  const r = api.submitReservation(store,{studentId:'s1',submissionId:'sub1',candidateDatetimes:['2026-03-10T10:00:00+09:00','2026-03-10T10:00:00+09:00'],hopeCount:2},{at:'2026-03-01T00:00:00Z'});
  const sub = projectBooking(store._e).submissions['sub1'];
  console.log('A5 重複候補2件・hopeCount2 → 承認され candidates:', sub.candidates.length, 'hopeCount:', sub.hopeCount, '(候補1件なのに hopeCount 2 が通る)');
}

// A6: dailyPending「終了時刻を過ぎた」— 開始時刻との比較
{
  const events=[ev(EVENT_TYPES.GRANT,{grantId:'g1',studentId:'s1',minutes:60}),ev(EVENT_TYPES.RESERVATION_CONFIRMED,{reservationId:'r1',studentId:'s1',minutes:60,datetime:'2026-03-10T10:00:00+09:00',grantId:'g1'})];
  const st = projectBooking(events);
  // 授業開始15分後（まだ授業中）
  console.log('A6 授業中(開始+15分)の dailyPending 件数 →', st && require('../src/projections/booking.js').dailyPending(st,'2026-03-10T01:15:00Z').length, '(終了時刻基準なら0件のはず)');
}
