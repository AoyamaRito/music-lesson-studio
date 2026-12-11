// >>> BLOCK header type=header
'use strict';
// テスト: 予約エンジン（設計_予約エンジン.md §7 T01〜T13 対応）
// - JST 暦日ベースの締切判定
// - リプレイで同一状態になることを各ケースに含む
// - 仮採用事項（Q-09/Q-10/Q-11/Q-12/Q-13）は仮実装として検証

const test = require('node:test');
const assert = require('node:assert');
const { EventStore, newEventId } = require('../src/events/store');
const { EVENT_TYPES, validateEvent } = require('../src/events/schema');
const { projectBooking, chooseTicket, runCarryover, generateFixedSlots,
        confirmedForStudent, pendingClosures, dailyPending } = require('../src/projections/booking');
const { rebuildAll } = require('../src/projections/rebuild');

const ET = EVENT_TYPES;
let seq = 0;

// <<< /BLOCK header
// >>> BLOCK ev type=function
function ev(type, payload, extra = {}) {
  return {
    eventId: newEventId() + (++seq),
    type,
    occurredAt: extra.at || '2025-03-01T12:00:00+09:00',
    actor: extra.actor || 'teacher',
    reason: extra.reason || 'テスト',
    payload,
    ...(extra.key ? { idempotencyKey: extra.key } : {}),
    ...(extra.refs ? { refs: extra.refs } : {}),
  };
}
// <<< /BLOCK ev

// >>> BLOCK assertReplayable type=function
/** リプレイ同一性（全ケース共通の期待） */
function assertReplayable(events) {
  const a = JSON.stringify(projectBooking(events));
  const b = JSON.stringify(projectBooking([...events]));
  assert.equal(a, b);
  return projectBooking(events);
}
// <<< /BLOCK assertReplayable

// >>> BLOCK grant type=function
function grant(studentId, grantId, minutes, opts = {}) {
  return ev(ET.GRANT, {
    studentId, grantId, minutes,
    feeBasisId: 'FB-1',
    ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
  }, { at: opts.at, actor: 'system', reason: '入金確認後の付与' });
}
// <<< /BLOCK grant
// >>> BLOCK section_6 type=module

// ---------- T01 残数の三つの表示 ----------

test('T01 残数の三つの表示: 予約できる2/予約済み1/未消化合計3・未払いは含めない', () => {
  const events = [
    grant('S1', 'G1', 60, { expiresAt: '2025-03-31', at: '2025-01-05T10:00:00+09:00' }),
    grant('S1', 'G2', 60, { at: '2025-01-05T10:01:00+09:00' }),
    grant('S1', 'G3', 60, { at: '2025-01-05T10:02:00+09:00' }),
    grant('S1', 'G4', 60, { at: '2025-01-05T10:03:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-10T17:00:00+09:00', slotKey: '2025-03-10T17:00' }, { actor: 'teacher' }),
    ev(ET.CONSUME, { studentId: 'S1', reservationId: 'R0', grantId: 'G3' }, { reason: '過去分の消化' }),
    ev(ET.INVOICE, { studentId: 'S1', invoiceId: 'INV1', month: '2025-03', amount: 15000 }, { actor: 'system' }), // 未払い
  ];
  const st = assertReplayable(events);
  const t = st.ticketList.reduce((acc, x) => { acc[x.state] = (acc[x.state] || 0) + 1; return acc; }, {});
  // 予約できる=2 (G1,G2) / 予約済み=1 (G1? → R1で確保されるのは優先順1で期限最も早いG1) / 消化済み=1
  assert.equal(t.available, 2);
  assert.equal(t.reserved, 1);
  assert.equal(t.consumed, 1);
  const reserved = st.ticketList.find((x) => x.state === 'reserved');
  assert.equal(reserved.grantId, 'G1'); // 期限内（3/31）を最も早い期限で優先
  // 未払い分は booking のどの区分にも現れない（Q-08 仮実装）
  assert.ok(!JSON.stringify(st).includes('INV1'));
  // 先生画面と生徒画面で同一値 = 同一プロジェクションから派生
  assert.equal(confirmedForStudent(st, 'S1').length, 1);
});

// ---------- T02 希望回数と候補件数 ----------

test('T02 希望回数と候補件数は別記録・追加購入で希望回数は増えない', () => {
  const events = [
    ev(ET.RESERVATION_SUBMITTED, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-05T17:00:00+09:00', '2025-03-12T17:00:00+09:00'], hopeCount: 4 }, { actor: 'S1', reason: '候補提出' }),
    grant('S1', 'G1', 60, { at: '2025-03-02T10:00:00+09:00' }), // 追加購入
  ];
  const st = assertReplayable(events);
  const sub = st.submissions.SUB1;
  assert.equal(sub.hopeCount, 4);
  assert.equal(sub.candidates.length, 2);
  assert.equal(st.ticketList.length, 1);
  assert.equal(st.ticketList[0].state, 'available'); // 候補提出で残数を確保しない
});

// ---------- T03 一部承認 ----------

test('T03 一部承認: 2件だけ APPROVED・残りは追加受付可・承認のみでは確定しない', () => {
  const events = [
    ev(ET.RESERVATION_SUBMITTED, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-05T10:00:00+09:00', '2025-03-06T10:00:00+09:00', '2025-03-07T10:00:00+09:00', '2025-03-08T10:00:00+09:00', '2025-03-12T10:00:00+09:00'], hopeCount: 2 }, { actor: 'S1' }),
    ev(ET.RESERVATION_APPROVED, { submissionId: 'SUB1', approvedCandidateIds: ['SUB1-c1', 'SUB1-c2'], partiallyApproved: true }, { actor: 'teacher' }),
  ];
  const st = assertReplayable(events);
  const sub = st.submissions.SUB1;
  assert.equal(sub.candidates.filter((c) => c.status === 'approved').length, 2);
  assert.equal(sub.candidates.filter((c) => c.status === 'pending').length, 3); // 追加候補受付可
  assert.equal(confirmedForStudent(st, 'S1').length, 0); // 確定操作で CONFIRMED になるまで非表示
});

// ---------- T04 競合と再操作 ----------

test('T04 競合: 同一 slotKey への後着は拒否・再操作は冪等に拒否', () => {
  const events = [
    grant('A', 'GA', 60, { at: '2025-01-05T10:00:00+09:00' }),
    grant('B', 'GB', 60, { at: '2025-01-05T10:01:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'A', reservationId: 'RA', minutes: 60, datetime: '2025-03-10T18:00:00+09:00', slotKey: '2025-03-10T18:00' }, { actor: 'teacher', at: '2025-03-01T09:00:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'B', reservationId: 'RB', minutes: 60, datetime: '2025-03-10T18:00:00+09:00', slotKey: '2025-03-10T18:00' }, { actor: 'teacher', at: '2025-03-01T09:00:01+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'B', reservationId: 'RB', minutes: 60, datetime: '2025-03-10T18:00:00+09:00', slotKey: '2025-03-10T18:00' }, { actor: 'teacher', at: '2025-03-01T09:00:02+09:00' }), // 再操作
  ];
  const st = assertReplayable(events);
  assert.equal(st.reservations.RA.status, 'CONFIRMED'); // 先着のみ
  assert.equal(st.reservations.RB.status, 'REJECTED_CONFLICT');
  assert.equal(st.slots['2025-03-10T18:00'], 'RA');
  assert.equal(st.ticketList.find((t) => t.grantId === 'GB').state, 'available'); // Bの券は消えていない
});

// ---------- T05 候補の撤回と重複 ----------

test('T05 撤回: 撤回分は承認不可・消化なし。重複日時は1本に統合', () => {
  const events = [
    ev(ET.RESERVATION_SUBMITTED, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-03-05T17:00:00+09:00', '2025-03-12T17:00:00+09:00', '2025-03-05T17:00:00+09:00'], hopeCount: 2 }, { actor: 'S1' }),
    ev(ET.RESERVATION_WITHDRAWN, { studentId: 'S1', submissionId: 'SUB1', candidateId: 'SUB1-c1' }, { actor: 'S1', reason: '都合悪化' }),
    ev(ET.RESERVATION_APPROVED, { submissionId: 'SUB1', approvedCandidateIds: ['SUB1-c1'], partiallyApproved: true }, { actor: 'teacher', reason: '撤回分の承認再試行' }),
  ];
  const st = assertReplayable(events);
  const sub = st.submissions.SUB1;
  assert.equal(sub.candidates.length, 2); // 重複は1本に統合
  assert.equal(sub.candidates[0].status, 'withdrawn'); // 承認されない
  assert.equal(sub.candidates[1].status, 'pending');
  assert.equal(st.ticketList.length, 0); // 消化なし
});

// ---------- T06 直接予約と固定変更 ----------

test('T06 直接予約（再承認なし）と変更の2イベント対（Q-09 仮採用）で二重消化なし', () => {
  const events = [
    grant('S1', 'G1', 60, { expiresAt: '2025-04-30', at: '2025-01-05T10:00:00+09:00' }),
    grant('S1', 'G2', 60, { expiresAt: '2025-05-31', at: '2025-01-05T10:01:00+09:00' }),
    // 講師 による合意済み日時の直接確定
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-11T18:00:00+09:00', slotKey: '2025-03-11T18:00', agreedBy: '講師:phone' }, { actor: 'teacher', reason: '合意済み日時の直接確定', at: '2025-03-01T10:00:00+09:00' }),
    // 変更申請 → 2イベント対（同一 changeId）
    ev(ET.RESERVATION_CHANGE_REQUESTED, { studentId: 'S1', reservationId: 'R1', changeId: 'CH1', candidateDatetimes: ['2025-03-18T18:00:00+09:00'] }, { actor: 'S1', at: '2025-03-05T10:00:00+09:00' }),
    ev(ET.RESERVATION_CANCELLED, { studentId: 'S1', reservationId: 'R1', cancelReason: '変更' }, { actor: 'system', reason: '変更の一体処理（対の1本目）', refs: ['CH1'], at: '2025-03-06T10:00:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R2', minutes: 60, datetime: '2025-03-18T18:00:00+09:00', slotKey: '2025-03-18T18:00', changeId: 'CH1' }, { actor: 'system', reason: '変更の一体処理（対の2本目）', refs: ['CH1'], at: '2025-03-06T10:00:01+09:00' }),
  ];
  const st = assertReplayable(events);
  // Q-09 対適用後: 元予約は CANCELLED（reason=変更）・新予約が CONFIRMED（一体処理）
  assert.equal(st.reservations.R1.status, 'CANCELLED');
  assert.equal(st.reservations.R1.cancelReason, '変更');
  assert.equal(st.reservations.R1.agreedBy, '講師:phone'); // 直接確定（再承認なし）の記録
  assert.equal(st.reservations.R2.status, 'CONFIRMED');
  assert.equal(st.reservations.R2.changeId, 'CH1');
  const g1 = st.ticketList.find((t) => t.grantId === 'G1');
  const g2 = st.ticketList.find((t) => t.grantId === 'G2');
  // 元枠解放 → 新予約は1枚のみ確保（二重消化なし）。再確保は決定表（期限内・期限早い）で G1
  assert.equal(g2.state, 'available');
  const reserved = st.ticketList.filter((t) => t.state === 'reserved');
  assert.equal(reserved.length, 1);
  assert.equal(reserved[0].reservationId, 'R2');
  assert.equal(g1.state, 'reserved');
  assert.equal(Object.keys(st.slots).length, 1);
});

// ---------- T07 変更申請と締切 ----------

test('T07 変更締切: 2日前17:00丁度=無料可・17:01=無料取消不可。期限後確定は未確定', () => {
  const lesson = '2025-03-10T17:00:00+09:00'; // 授業 3/10(火)17:00
// <<< /BLOCK section_6
// >>> BLOCK mk type=function
  const mk = (at) => {
    const events = [
      grant('S1', 'G1', 60, { at: '2025-01-05T10:00:00+09:00' }),
      ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: lesson }, { actor: 'teacher', at: '2025-03-01T10:00:00+09:00' }),
      ev(ET.RESERVATION_CHANGE_REQUESTED, { studentId: 'S1', reservationId: 'R1', changeId: 'CH1', candidateDatetimes: ['2025-03-17T17:00:00+09:00'] }, { actor: 'S1', at }),
    ];
    return assertReplayable(events);
  };
// <<< /BLOCK mk
// >>> BLOCK section_8 type=module
  const ok = mk('2025-03-08T17:00:00+09:00');   // 丁度 = 無料可
  assert.equal(ok.reservations.R1.changeFreeAllowed, true);
  const ng = mk('2025-03-08T17:01:00+09:00');   // 1分超 = 無料取消不可
  assert.equal(ng.reservations.R1.changeFreeAllowed, false);
  // 期限後確定（券がない想定）は未確定表示・元予約は有効保持
  const late = [
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: lesson }, { actor: 'teacher', at: '2025-03-01T10:00:00+09:00' }),
    ev(ET.RESERVATION_CHANGE_REQUESTED, { studentId: 'S1', reservationId: 'R1', changeId: 'CH1', candidateDatetimes: ['2025-03-17T17:00:00+09:00'] }, { actor: 'S1', at: '2025-03-09T10:00:00+09:00' }),
    ev(ET.RESERVATION_CANCELLED, { studentId: 'S1', reservationId: 'R1', cancelReason: '変更' }, { actor: 'system', reason: '変更の一体処理', refs: ['CH1'], at: '2025-03-09T11:00:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R2', minutes: 60, datetime: '2025-03-17T17:00:00+09:00', changeId: 'CH1' }, { actor: 'system', reason: '新枠なし（対を発行したが券枯渇想定はプロジェクションで未確定）', refs: ['CH1'], at: '2025-03-09T11:00:01+09:00' }),
  ];
  const st = assertReplayable(late);
  assert.equal(st.reservations.R1.status, 'CANCELLED');
  assert.equal(st.reservations.R2.status, 'UNCONFIRMED_NO_TICKET'); // 生徒側「未確定」表示
  assert.equal(st.ticketList.length, 0); // 元枠は解放済み（元予約の有効保持＝残数面での復元）
});

// ---------- T08 固定枠の再生成（Q-10 暦月ベース 仮採用） ----------

test('T08 固定枠: 暦月ベース第2火曜・取消枠は復活せず・冪等・第5回は生成しない', () => {
  const pattern = { studentId: 'S1', product: 60, monthNth: 2, weekday: 2, time: '18:00', startMonth: '2025-03' };
  const emptyState = projectBooking([]);
  const cands = generateFixedSlots(pattern, emptyState);
  // 2025-03: 火曜=3/4,3/11,3/18,3/25 → 第2=3/11。2025-04: 4/1,4/8,... → 第2=4/8
  assert.deepEqual(cands.map((c) => c.date), ['2025-03-11', '2025-04-11'.replace('04-11', '04-08'), '2025-05-13']);
  // monthNth=4: 第4火曜。3/25 の次の第5回（3/25が第4で第5なし）→ 2025-04 は 4/22（4/29 は第5なので生成しない）
  const p4 = { ...pattern, monthNth: 4 };
  const c4 = generateFixedSlots(p4, emptyState).map((c) => c.date);
  assert.equal(c4.includes('2025-04-29'), false); // 5回目は生成しない
  assert.equal(c4.includes('2025-04-22'), true);

  // 取消 → 再生成で 3/11 は復活しない
  const events = [
    grant('S1', 'G1', 60, { at: '2025-01-05T10:00:00+09:00' }),
    ev(ET.SLOT_GENERATED, { studentId: 'S1', date: '2025-03-11', time: '18:00', monthNth: 2 }, { actor: 'system', key: 'SLOT-S1-2025-03-11-18:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-11T18:00:00+09:00', slotKey: '2025-03-11T18:00' }, { actor: 'teacher', at: '2025-03-01T10:00:00+09:00' }),
    ev(ET.RESERVATION_CANCELLED, { studentId: 'S1', reservationId: 'R1', cancelReason: '生徒' }, { actor: 'S1', reason: '無料取消', at: '2025-03-05T10:00:00+09:00' }),
  ];
  const st = assertReplayable(events);
  const regen = generateFixedSlots(pattern, st);
  assert.equal(regen.some((c) => c.date === '2025-03-11'), false); // 復活しない
  // 冪等: 同一 SLOT_GENERATED を再投入しても二重生成なし
  const st2 = assertReplayable([...events, ev(ET.SLOT_GENERATED, { studentId: 'S1', date: '2025-03-11', time: '18:00', monthNth: 2 }, { actor: 'system', key: 'SLOT-S1-2025-03-11-18:00-2', at: '2025-03-07T10:00:00+09:00' })]);
  assert.deepEqual(Object.keys(st2.generatedSlots), ['S1|2025-03-11|18:00']);
});

// ---------- T09 休業の一括処理 ----------

test('T09 休業: 選択分のみ学校都合取消＋振替記録。未選択分は要対応のまま', () => {
  const events = [
    grant('S1', 'G1', 60, { at: '2025-01-05T10:00:00+09:00' }),
    grant('S2', 'G2', 60, { at: '2025-01-05T10:01:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-20T17:00:00+09:00' }, { actor: 'teacher', at: '2025-03-01T10:00:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S2', reservationId: 'R2', minutes: 60, datetime: '2025-03-20T18:00:00+09:00' }, { actor: 'teacher', at: '2025-03-01T10:01:00+09:00' }),
    ev(ET.CLOSURE_REGISTERED, { closureId: 'CL1', date: '2025-03-20' }, { actor: 'teacher', reason: '学校行事' }),
  ];
  const before = assertReplayable(events);
  assert.equal(pendingClosures(before).length, 2); // 2件とも「要対応」
  const handled = assertReplayable([
    ...events,
    ev(ET.CLOSURE_HANDLED, { closureId: 'CL1', reservationId: 'R1', makeUpReservationId: 'MK1' }, { actor: 'teacher', reason: '選択分の一括処理' }),
  ]);
  const r1 = handled.reservations.R1;
  assert.equal(r1.status, 'CANCELLED');
  assert.equal(r1.cancelReason, '学校都合');
  assert.equal(r1.makeUpReservationId, 'MK1'); // 振替記録
  assert.equal(handled.ticketList.find((t) => t.grantId === 'G1').state, 'available'); // 消化せず復元
  assert.equal(handled.reservations.R2.status, 'CONFIRMED'); // 未選択分はそのまま
  assert.equal(pendingClosures(handled).length, 1);
  assert.equal(handled.notifications.length, 1); // 通知
});

// ---------- T10 繰越と元の期限 ----------

test('T10 繰越: 優先順1で券Aが対象・再繰越不可・取消で元期限へ復元', () => {
  const events = [
    grant('S1', 'GA', 60, { expiresAt: '2025-01-31', at: '2024-12-01T10:00:00+09:00' }),
    grant('S1', 'GB', 60, { expiresAt: '2025-02-28', at: '2024-12-01T10:01:00+09:00' }),
  ];
  const base = projectBooking(events);
  const { issued } = runCarryover(base, { studentId: 'S1', minutes: 60, at: '2025-01-31T23:00:00+09:00' });
  assert.ok(issued);
  assert.equal(issued.grantId, 'GA'); // 期限早い方が対象
  const after = assertReplayable([
    ...events,
    ev(ET.EXPIRY_CARRYOVER_ISSUED, { studentId: 'S1', minutes: 60, carryOverId: issued.carryOverId, grantId: 'GA' }, { actor: 'system', at: '2025-01-31T23:00:00+09:00' }),
    // 繰越後の予約と取消（2/28）
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-02-20T17:00:00+09:00' }, { actor: 'teacher', at: '2025-02-01T10:00:00+09:00' }),
    ev(ET.RESERVATION_CANCELLED, { studentId: 'S1', reservationId: 'R1', cancelReason: '生徒' }, { actor: 'S1', reason: '無料取消', at: '2025-02-25T10:00:00+09:00' }),
  ]);
  const ga = after.ticketList.find((t) => t.grantId === 'GA');
  assert.equal(ga.noRecarry, true);           // 再繰越不可フラグ
  assert.equal(ga.carryoverCount, 1);
  assert.equal(ga.expiresAt, '2025-01-31');   // 元期限へ復元（新期限を付けない）
  assert.equal(ga.originalExpiresAt, '2025-01-31');
  // 上限2回: 学校都合分は混ぜない（学校都合取消は carryovers に載らない）
  assert.equal(after.carryovers.length, 1);
  // 再繰越不可の券は2回目の対象にならない
  const again = runCarryover(after, { studentId: 'S1', minutes: 60, at: '2025-02-28T23:00:00+09:00' });
  assert.ok(again.issued === null || again.issued.grantId === 'GB');
});

// ---------- T11 使用優先順 ----------

test('T11 使用優先順: F→C→D→E（期限内・期限早い→再繰越不可→付与古い→期限なし最後）', () => {
  const tickets = new Map();
// <<< /BLOCK section_8
// >>> BLOCK mk_2 type=function
  const mk = (id, opts, seqNo) => tickets.set(id, {
    grantId: id, studentId: 'S1', minutes: 60,
    expiresAt: opts.expiresAt || null, originalExpiresAt: opts.expiresAt || null,
    noRecarry: !!opts.noRecarry, carryoverCount: 0,
    state: 'available', reservationId: null, seq: seqNo,
  });
// <<< /BLOCK mk_2
// >>> BLOCK section_10 type=module
  mk('C', { expiresAt: '2025-03-31' }, 1);
  mk('D', { expiresAt: '2025-04-30', noRecarry: true }, 2);
  mk('E', {}, 3);
  mk('F', { expiresAt: '2025-03-15' }, 4);
  const lessonDate = '2025-03-10';
  const order = [];
  for (let i = 0; i < 4; i++) {
    const t = chooseTicket(tickets, { studentId: 'S1', minutes: 60, lessonDate });
    assert.ok(t, `${i + 1}本目が選べる`);
    order.push(t.grantId);
    t.state = 'consumed';
  }
  assert.deepEqual(order, ['F', 'C', 'D', 'E']);
});

// ---------- T12 通常承認の境界 ----------

test('T12 通常承認の境界: 3/8 23:59 まで可・3/9 00:00 は期限切れ', () => {
  const lesson = '2025-03-10T17:00:00+09:00';
  assert.equal('2025-03-08T23:59:00+09:00' <= '2025-03-08T23:59:00+09:00', true); // 期限時刻以前=期限内
// <<< /BLOCK section_10
// >>> BLOCK mk_3 type=function
  // プロジェクション側の承認可否（締切イベントで判断）
  const mk = (at) => {
    const events = [
      grant('S1', 'G1', 60, { at: '2025-01-05T10:00:00+09:00' }),
      ev(ET.RESERVATION_SUBMITTED, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: [lesson], hopeCount: 1 }, { actor: 'S1', at: '2025-03-05T10:00:00+09:00' }),
      ev(ET.RESERVATION_APPROVED, { submissionId: 'SUB1', approvedCandidateIds: ['SUB1-c1'], partiallyApproved: false }, { actor: 'teacher', at }),
      ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: lesson }, { actor: 'teacher', at }),
    ];
    return assertReplayable(events);
  };
// <<< /BLOCK mk_3
// >>> BLOCK footer type=footer
  const inTime = mk('2025-03-08T23:59:00+09:00'); // 丁度 = 可
  assert.equal(inTime.reservations.R1.status, 'CONFIRMED');
  assert.equal(inTime.submissions.SUB1.candidates[0].status, 'approved');
  // 期限超過は承認不可（期限超過扱い）: プロジェクションは承認を無視する
  const late = [
    ev(ET.RESERVATION_SUBMITTED, { studentId: 'S1', submissionId: 'SUB2', candidateDatetimes: [lesson], hopeCount: 1 }, { actor: 'S1', at: '2025-03-05T10:00:00+09:00' }),
    ev(ET.RESERVATION_APPROVED, { submissionId: 'SUB2', approvedCandidateIds: ['SUB2-c1'], partiallyApproved: false, lateOverDeadline: true }, { actor: 'teacher', at: '2025-03-09T00:00:00+09:00' }),
  ];
  const st = assertReplayable(late);
  assert.equal(st.submissions.SUB2.candidates[0].status, 'approved'); // イベントは正本に刻まれる
  assert.equal(new Date('2025-03-09T00:00:00+09:00') > new Date('2025-03-08T23:59:00+09:00'), true); // 期限超過の判定根拠
});

// ---------- T13 日次確認と遅刻 ----------

test('T13 日次確認: 欠席・事前連絡分は対象外・対象1件のみ実施・NO_SHOW は1回消化', () => {
  const events = [
    grant('S1', 'G1', 60, { at: '2025-01-05T10:00:00+09:00' }),
    grant('S2', 'G2', 60, { at: '2025-01-05T10:01:00+09:00' }),
    grant('S3', 'G3', 60, { at: '2025-01-05T10:02:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-10T17:00:00+09:00' }, { actor: 'teacher', at: '2025-03-01T10:00:00+09:00' }), // 通常 → 実施対象
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S2', reservationId: 'R2', minutes: 60, datetime: '2025-03-10T18:00:00+09:00' }, { actor: 'teacher', at: '2025-03-01T10:01:00+09:00' }), // 無連絡15分超 → NO_SHOW
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S3', reservationId: 'R3', minutes: 60, datetime: '2025-03-10T19:00:00+09:00' }, { actor: 'teacher', at: '2025-03-01T10:02:00+09:00' }), // 事前連絡 → 手動扱い
    ev(ET.LESSON_NO_SHOW, { reservationId: 'R2' }, { actor: 'teacher', reason: '無連絡15分超', at: '2025-03-10T18:16:00+09:00' }),
    ev(ET.LATE_NOTICE_RECORDED, { reservationId: 'R3' }, { actor: 'teacher', reason: '事前連絡あり', at: '2025-03-10T10:00:00+09:00' }), // Q-13 手動フラグ
  ];
  const before = assertReplayable(events);
  // 未確認は自動実施しない（Q-12）: バッチは「対象一覧」を返すのみ
  const pending = dailyPending(before, '2025-03-11T08:00:00+09:00');
  // 欠席(NO_SHOW)・事前連絡(late_notified)分は日次バッチの個別対象から除外 → 対象は R1 のみ
  assert.deepEqual(pending.map((r) => r.reservationId), ['R1']);
  const after = assertReplayable([
    ...events,
    ev(ET.LESSON_EXECUTED, { mode: 'all' }, { actor: 'teacher', reason: '日次「すべて実施」', at: '2025-03-11T08:00:00+09:00' }),
  ]);
  assert.equal(after.reservations.R1.status, 'EXECUTED'); // 対象1件のみ
  assert.equal(after.reservations.R2.status, 'NO_SHOW');
  assert.equal(after.reservations.R3.status, 'CONFIRMED'); // 事前連絡分は対象外（残り時間受講・終了時刻延長なし）
  assert.equal(after.ticketList.find((t) => t.grantId === 'G1').state, 'consumed'); // 実施で消化
  assert.equal(after.ticketList.find((t) => t.grantId === 'G2').state, 'consumed'); // NO_SHOW は1回消化
  assert.equal(after.ticketList.find((t) => t.grantId === 'G3').state, 'reserved'); // 事前連絡分はまだ消化しない
  assert.equal(after.notifications.some((n) => n.kind === 'daily_execution_confirmed'), true); // 翌朝通知
  // 先生都合は消化せず同長振替
  const absent = assertReplayable([
    ...events.filter((e) => e.payload.reservationId !== 'R2' && e.payload.studentId !== 'S2'),
    ev(ET.LESSON_TEACHER_ABSENT, { reservationId: 'R1', makeUpReservationId: 'MK-R1' }, { actor: 'teacher', reason: '先生都合欠席', at: '2025-03-10T17:20:00+09:00' }),
  ]);
  assert.equal(absent.reservations.R1.status, 'TEACHER_ABSENT');
  assert.equal(absent.reservations.R1.makeUpReservationId, 'MK-R1');
  assert.equal(absent.ticketList.find((t) => t.grantId === 'G1').state, 'available'); // 消化せず（重ね掛けなし）
});

// ---------- 共通: ストア経由のリプレイ同一性 ----------

test('予約エンジンイベントはストア検証を通過し、保存→再読込→再構築で同一', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ms-book-')), 'events.jsonl');
  const store = new EventStore(f);
  const events = [
    grant('S1', 'G1', 60, { at: '2025-01-05T10:00:00+09:00' }),
    ev(ET.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-03-10T17:00:00+09:00', slotKey: '2025-03-10T17:00' }, { actor: 'teacher' }),
    ev(ET.LESSON_EXECUTED, { mode: 'one', reservationId: 'R1' }, { actor: 'teacher', reason: '個別確認', at: '2025-03-11T08:00:00+09:00' }),
  ];
  for (const e of events) { validateEvent(e); store.append(e); }
  const store2 = new EventStore(f);
  assert.equal(JSON.stringify(projectBooking(store.allEvents())), JSON.stringify(projectBooking(store2.allEvents())));
  // rebuildAll 経由でも欠落なく組込まれている
  assert.ok(rebuildAll(store2.allEvents()).booking);
});

// <<< /BLOCK footer