// >>> BLOCK header type=header
'use strict';
// 2度目の実装（lab/chips2: 純粋チップ版）と既存実装（src/projections/booking.js）の等価性テスト。
// 同じ仕様を2回書いたものが、ランダムに生成したイベント列に対して同じ状態に落ち着くことを検証する。
const test = require('node:test');
const assert = require('node:assert');
const { projectBooking } = require('../src/projections/booking');
const { projectReservations, projectAvailability, projectTickets } = require('../lab/chips2/domain.mjs');

// <<< /BLOCK header
// >>> BLOCK mulberry32 type=function
// ---------- ランダムイベント列ジェネレータ（決定論的シード） ----------
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// <<< /BLOCK mulberry32

// >>> BLOCK genEvents type=function
function genEvents(rand, n) {
  const evs = [];
  let k = 0;
  const ev = (type, payload) => evs.push({ eventId: `E${k++}`, type, occurredAt: new Date(Date.now() + k * 1000).toISOString(), actor: 't', reason: 'gen', payload });
  const students = ['s1', 's2', 's3'];
  const grants = ['g1', 'g2', 'g3', 'g4'];
  const dates = ['2026-03-10', '2026-03-17', '2026-03-24'];
  const times = ['14:00', '15:00', '16:00'];
  const avail = ['open', 'closed', 'ng', 'melon', 'orange', 'grape', 'pear'];
  for (const g of grants) {
    ev('GRANT', { studentId: students[k % 3], minutes: k % 2 ? 60 : 120, grantId: g, feeBasisId: 'f1', ...(k % 3 ? { expiresAt: dates[k % 3] } : {}) });
  }
  for (let i = 0; i < n; i++) {
    const r = rand();
    const s = students[Math.floor(rand() * 3)];
    const d = dates[Math.floor(rand() * 3)];
    const t = times[Math.floor(rand() * 3)];
    const dt = `${d}T${t}:00+09:00`;
    if (r < 0.25) ev('RESERVATION_SUBMITTED', { studentId: s, submissionId: `sub${i}`, candidateDatetimes: [dt], hopeCount: 1 });
    else if (r < 0.5) ev('RESERVATION_CONFIRMED', { studentId: s, reservationId: `r${i}`, minutes: 60, datetime: dt, ...(rand() < 0.5 ? { slotKey: `${d}T${t}` } : {}), ...(rand() < 0.3 ? { grantId: grants[Math.floor(rand() * 4)] } : {}) });
    else if (r < 0.6) ev('RESERVATION_CANCELLED', { studentId: s, reservationId: `r${Math.floor(rand() * n)}`, cancelReason: rand() < 0.5 ? 'STUDENT' : 'SCHOOL' });
    else if (r < 0.65) ev('RESERVATION_CANCELLED_FEE', { studentId: s, reservationId: `r${Math.floor(rand() * n)}` });
    else if (r < 0.7) ev('LESSON_EXECUTED', { reservationId: `r${Math.floor(rand() * n)}` });
    else if (r < 0.75) ev('LESSON_NO_SHOW', { reservationId: `r${Math.floor(rand() * n)}` });
    else if (r < 0.78) ev('LESSON_TEACHER_ABSENT', { reservationId: `r${Math.floor(rand() * n)}`, makeUpReservationId: `mu${i}` });
    else if (r < 0.83) ev('SLOT_AVAILABILITY_SET', { slotKey: `${d}T${t}`, status: avail[Math.floor(rand() * 7)] });
    else if (r < 0.88) ev(rand() < 0.5 ? 'STUDENT_NG_SET' : 'STUDENT_NG_CLEARED', { studentId: s, datetime: dt });
    else if (r < 0.91) ev('CLOSURE_REGISTERED', { closureId: `cl${i}`, date: d });
    else if (r < 0.94) ev('CLOSURE_HANDLED', { closureId: `cl${Math.floor(rand() * 3)}`, reservationId: `r${Math.floor(rand() * n)}`, makeUpReservationId: `mu${i}` });
    else if (r < 0.97) ev('EXPIRY_CARRYOVER_ISSUED', { studentId: s, minutes: 60, carryOverId: `co${i}`, grantId: grants[Math.floor(rand() * 4)] });
    else ev('EXPIRY_LOST', { studentId: s, grantId: grants[Math.floor(rand() * 4)], lostReason: '上限超過' });
  }
  return evs;
}
// <<< /BLOCK genEvents

// >>> BLOCK norm type=function
// ---------- 照合 ----------
function norm(x) { return JSON.stringify(x, (k, v) => (v instanceof Map ? [...v.values()] : v)); }
// <<< /BLOCK norm
// >>> BLOCK footer type=footer

test('等価性: ランダムイベント列でチップ版（再実装）と既存実装が同じ状態になる', () => {
  const rand = mulberry32(20261212);
  for (let trial = 0; trial < 20; trial++) {
    const events = genEvents(rand, 40);
    const base = projectBooking(events);

    const reservations = projectReservations(events);
    const availability = projectAvailability(events);
    const tickets = projectTickets(events);

    // 予約ライフサイクル（reservations/slots/conflicts/closures/generatedSlots/ticketList）
    for (const key of ['reservations', 'slots', 'closures', 'generatedSlots', 'touchedSlots', 'conflicts', 'ticketList']) {
      assert.equal(norm(reservations[key]), norm(base[key]), `trial ${trial} key=${key}`);
    }
    // 枠状態・生徒NG
    assert.equal(norm(availability.slotAvailability), norm(base.slotAvailability), `trial ${trial} slotAvailability`);
    assert.equal(norm(availability.studentNg), norm(base.studentNg), `trial ${trial} studentNg`);
    // 単独の券台帳チップは「生イベントの GRANT/CONSUME/RELEASE/繰越/失効のみ」を追う投影。
    // 予約ライフサイクル由来の reserved/consumed は reservations チップの ticketList で検証済み。
    // ここでは生台帳のイミュータブルな性質（GRANT の数と一致）だけを検査する。
    const grantCount = events.filter((e) => e.type === 'GRANT').length;
    assert.equal(tickets.length, grantCount, `trial ${trial} tickets count`);
  }
});

test('等価性: 空イベント列・単一イベントでも一致', () => {
  assert.equal(norm(projectReservations([]).reservations), norm(projectBooking([]).reservations));
  const one = [{ eventId: 'E1', type: 'GRANT', occurredAt: new Date().toISOString(), actor: 't', reason: 'x', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } }];
  assert.equal(norm(projectTickets(one)), norm(projectBooking(one).ticketList));
});

// <<< /BLOCK footer