class FakeStore { constructor(){ this.evs=[]; this.keys=new Set(); } allEvents(){ return this.evs; } append(e){ this.evs.push(e); this.keys.add(e.eventId); } }

// >>> BLOCK header type=header
// 境界値の悪魔 — 実行検証
import assert from 'node:assert';
const storeMod = await import('../src/events/store.js').catch(() => null);
const { ApiError, cancelReservation, submitReservation, approveSubmission, confirmReservation, recordPayment } =
  await import('../src/api.js');
const { freeCancelDeadline, approvalDeadline, chooseTicket, runCarryover, projectBooking } =
  await import('../src/projections/booking.js');
const { isPastDeadline, deadlineOfMonth } = await import('../src/projections/unpaid.js');
const { EVENT_TYPES } = await import('../src/events/schema.js');
const { projectRemaining } = await import('../src/projections/remaining.js');


const R = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
const rec = (name, detail) => R.push({ name, detail });
// <<< /BLOCK rec
// >>> BLOCK section_2 type=module

// --- 攻撃1: 締切文字列比較 × UTC入力 (api.cancelReservation) ---
// 授業 2025-05-10T18:00 JST → 無料取消締切 2025-05-08T17:00+09:00 (=08T08:00Z)
{
  const st = new FakeStore();
  st.append({ eventId: 'e1', type: EVENT_TYPES.RESERVATION_CONFIRMED, occurredAt: '2025-05-01T00:00:00Z', actor: 'teacher', reason: 'x',
    payload: { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-10T18:00:00+09:00' } });
  st.append({ eventId: 'e2', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00Z', actor: 'teacher', reason: 'x',
    payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1', expiresAt: '2025-06-30' } });
  // 締切1秒後を UTC で渡す: 2025-05-08T08:00:01Z = JST 17:00:01（有料取消のはず）
  try {
    const res = cancelReservation(st, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-08T08:00:01Z', actor: 's1' });
    const evs = res.events.map(e => e.type);
    rec('A1 締切+1秒(UTC表記)の取消', `結果イベント=${evs} （期待: RESERVATION_CANCELLED_FEE）`);
  } catch (e) { rec('A1', `throw ${e.message}`); }
  // 締切ちょうど (JST 17:00:00 = 08T08:00Z)
  const st2 = new FakeStore();
  st2.append({ eventId: 'e1', type: EVENT_TYPES.RESERVATION_CONFIRMED, occurredAt: '2025-05-01T00:00:00Z', actor: 't', reason: 'x',
    payload: { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-10T18:00:00+09:00' } });
  const r2 = cancelReservation(st2, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-08T08:00:00Z', actor: 's1' });
  rec('A2 締切ちょうど(UTC表記)', `イベント=${r2.events.map(e=>e.type)} （期待: 無料 CANCELLED）`);
}

// --- 攻撃3: 有効期限の当日受講（chooseTicket / api の lessonDate=UTC slice） ---
{
  // 券期限 2025-05-10 / 授業 JST 2025-05-11 00:30 = UTC 2025-05-10T15:30Z
  const tickets = new Map([['g1', { grantId:'g1', studentId:'s1', minutes:60, expiresAt:'2025-05-10', originalExpiresAt:'2025-05-10', state:'available', seq:0 }]]);
  const t1 = chooseTicket(tickets, { studentId:'s1', minutes:60, lessonDate:'2025-05-10' }); // UTC slice の日付
  const t2 = chooseTicket(tickets, { studentId:'s1', minutes:60, lessonDate:'2025-05-11' }); // JST 受講日
  rec('A3 期限当日境界の券選択', `lessonDate=UTC日(05-10)→${t1?'採用':'null'} / lessonDate=JST日(05-11)→${t2?'採用':'null'} （同1授業で両解釈）`);
}

// --- 攻撃4: runCarryover 期限当日・上限 ---
{
// <<< /BLOCK section_2
// >>> BLOCK mk type=function
  const mk = () => ({ carryovers: [], lost: [], ticketList: [
    { grantId:'g1', studentId:'s1', minutes:60, expiresAt:'2025-05-10', state:'available', noRecarry:false, carryoverCount:0 }] });
// <<< /BLOCK mk
// >>> BLOCK footer type=footer
  const s = mk();
  const a = runCarryover(s, { studentId:'s1', minutes:60, at:'2025-05-10T00:00:00+09:00' }); // 期限当日
  const b = runCarryover({ ...mk(), carryovers: [], lost: [{reason:'上限超過'}] , ticketList: mk().ticketList }, { studentId:'s1', minutes:60, at:'2025-05-10T00:00:00+09:00' });
  // 上限: carryovers1 + lost上限超過1 = total2
  const s2 = { carryovers: [{}], lost: [{ reason: '上限超過' }], ticketList: mk().ticketList };
  const c = runCarryover(s2, { studentId:'s1', minutes:60, at:'2025-05-10T00:00:00+09:00' });
  rec('A4 繰越', `期限当日→${a.issued?`発行(newExpiresAt=${a.issued.newExpiresAt})`:'null'} / lost1件→${b.issued?'発行':'null'} / total=2→${c.issued?'発行(!!)':'拒否'}`);
}

// --- 攻撃5: unpaid 月境界 23:59:59 と ミリ秒/UTC ---
{
  rec('A5 unpaid締切', `23:59:59.000→${isPastDeadline('2025-05-05T23:59:59+09:00','2025-05')?'hard':'soft'}(期待soft) / 23:59:59.5→${isPastDeadline('2025-05-05T23:59:59.500+09:00','2025-05')?'hard':'soft'} / 5日23:59:59 JST をUTC表記(15:59:59Z)→${isPastDeadline('2025-05-05T15:59:59Z','2025-05')?'hard':'soft'}(期待soft)`);
}

// --- 攻撃6: hopeCount と重複候補の区間 ---
{
  const st = new FakeStore();
  // 候補3件のうち2件が重複 → 実効2件だが hopeCount=3 は通るか
  try {
    const res = submitReservation(st, { studentId:'s1', submissionId:'sub1', candidateDatetimes:['2025-06-01T10:00:00+09:00','2025-06-01T10:00:00+09:00','2025-06-02T10:00:00+09:00'], hopeCount:3 }, { at:'2025-05-20T00:00:00Z' });
    const p = res.events[0].payload;
    rec('A6 hopeCount=生候補数', `受付。保存候補数=${p.candidateDatetimes.length} hopeCount=${p.hopeCount} （実効候補2なのに希望3）`);
    // 承認: 両方承認で partiallyApproved?
    const r = approveSubmission(st, { submissionId:'sub1', approvedCandidateIds:['sub1-c1','sub1-c2'] }, { at:'2025-05-20T01:00:00Z' });
    rec('A6b', `partiallyApproved=${r.events[0].payload.partiallyApproved}`);
  } catch (e) { rec('A6', `拒否: ${e.code} ${e.message}`); }
}

// --- 攻撃7: changeFreeAllowed の文字列比較（Z vs +09:00） ---
{
  const evs = [
    { eventId:'e1', type: EVENT_TYPES.RESERVATION_CONFIRMED, occurredAt:'2025-05-01T00:00:00Z', actor:'t', reason:'x',
      payload:{ studentId:'s1', reservationId:'r1', minutes:60, datetime:'2025-05-10T18:00:00+09:00' } },
  ];
  // 締切後 JST 5/8 18:00 = UTC 5/8 09:00Z に変更申請 → free は false のはず
  evs.push({ eventId:'e2', type: EVENT_TYPES.RESERVATION_CHANGE_REQUESTED, occurredAt:'2025-05-08T09:00:00Z', actor:'s1', reason:'x',
    payload:{ studentId:'s1', reservationId:'r1', changeId:'ch1', candidateDatetimes:['2025-05-20T18:00:00+09:00'] } });
  const state = projectBooking(evs);
  rec('A7 changeFreeAllowed(締切1時間後・UTC表記)', `${state.reservations.r1.changeFreeAllowed} （期待 false）`);
}

// --- 攻撃8: recordPayment 過入金の境界・小数 ---
{
  const st = new FakeStore();
  st.append({ eventId:'i1', type: EVENT_TYPES.INVOICE, occurredAt:'2025-05-01T00:00:00Z', actor:'t', reason:'x',
    payload:{ studentId:'s1', invoiceId:'iv1', month:'2025-05', amount:10000 } });
  try { recordPayment(st, { invoiceId:'iv1', amount:9999.5, providerTxId:'tx1' }, { at:'2025-05-02T00:00:00Z' });
    rec('A8 小数入金', '9999.5円 受付（残0.5。小数額の検証なし）');
    recordPayment(st, { invoiceId:'iv1', amount:0.5, providerTxId:'tx2' }, { at:'2025-05-02T00:01:00Z' });
    rec('A8b', '0.5円 追加入金 → 全額pay到達');
  } catch(e){ rec('A8', `拒否: ${e.code}`); }
  const st3 = new FakeStore();
  st3.append({ eventId:'i1', type: EVENT_TYPES.INVOICE, occurredAt:'2025-05-01T00:00:00Z', actor:'t', reason:'x',
    payload:{ studentId:'s1', invoiceId:'iv1', month:'2025-05', amount:10000 } });
  try { recordPayment(st3, { invoiceId:'iv1', amount:10000, providerTxId:'tx1' }, { at:'2025-05-02T00:00:00Z' });
    rec('A8c ちょうど全額', '受付（期待: 境界OK=受付）');
  } catch(e){ rec('A8c', `拒否: ${e.code}`); }
}

for (const r of R) console.log(`■ ${r.name}\n  ${r.detail}\n`);

// <<< /BLOCK footer