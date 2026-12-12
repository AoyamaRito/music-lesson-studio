// >>> BLOCK header type=header
// 境界値の悪魔 — 実叩き検証
const B = await import('../src/projections/booking.js');
const U = await import('../src/projections/unpaid.js');
const { projectInvoicing } = await import('../src/projections/invoicing.js');
const S = await import('../src/events/schema.js');
const T = S.EVENT_TYPES;

const out = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
const rec = (name, got, want) => out.push({ name, got: JSON.stringify(got), want: typeof want === 'object' ? JSON.stringify(want) : String(want) });
// <<< /BLOCK rec
// >>> BLOCK section_2 type=module

// === 攻撃1: isPastDeadline — UTC/JST 文字列比較の月境界 ===
// JST 2025-06-06 00:00 = UTC 2025-06-05T15:00:00Z → 6日0時 = hard であるべき
const got1 = U.isPastDeadline('2025-06-05T15:00:00Z', '2025-06');
rec('A1 isPastDeadline(6日0時JST=UTC 6/5T15Z)', got1, /*hard:true 期待*/ true);

// === 攻撃2: 締切ちょうど 17:00:00 の無料取消（閉区間か開区間か） ===
const lesson = '2025-06-10T18:00:00+09:00';
const dl = B.freeCancelDeadline(lesson); // 6/8 17:00 JST
rec('A2 freeCancelDeadline', dl, '2025-06-08T17:00:00+09:00');
// <<< /BLOCK section_2
// >>> BLOCK ev type=function
const ev = (type, payload, occurredAt) => ({ eventId: 'e' + Math.random(), type, payload, occurredAt });
// <<< /BLOCK ev
// >>> BLOCK footer type=footer
const st1 = B.projectBooking([
  ev(T.GRANT, { grantId: 'g1', studentId: 's1', minutes: 60 }, '2025-06-01T00:00:00Z'),
  ev(T.RESERVATION_CONFIRMED, { reservationId: 'r1', studentId: 's1', minutes: 60, datetime: lesson, slotKey: '2025-06-10T18:00' }, '2025-06-05T00:00:00Z'),
  ev(T.RESERVATION_CHANGE_REQUESTED, { reservationId: 'r1', changeId: 'ch1' }, dl), // ちょうど締切時刻
]);
rec('A2 ちょうど17:00:00の変更申請 changeFreeAllowed', st1.reservations.r1.changeFreeAllowed, 'true(閉区間)かfalse(開区間)か仕様黙秘');

// === 攻撃3: 券期限 = 受講日ちょうど（expiresAt >= lessonDate 閉区間） ===
const st2 = B.projectBooking([
  ev(T.GRANT, { grantId: 'g2', studentId: 's1', minutes: 60, expiresAt: '2025-06-10' }, '2025-06-01T00:00:00Z'),
  ev(T.RESERVATION_CONFIRMED, { reservationId: 'r2', studentId: 's1', minutes: 60, datetime: '2025-06-10T22:30:00+09:00' }, '2025-06-05T00:00:00Z'),
]);
rec('A3 期限日当日23時の授業で消化可?', st2.reservations.r2.status, 'CONFIRMED(期限日内=閉区間) — 当日でも深夜まで可という解釈の妥当性は仕様黙秘');

// === 攻撃4: 繰越上限2回到達後の期限切れ券 → EXPIRY_LOST が返るか ===
let st3 = B.projectBooking([
  ev(T.GRANT, { grantId: 'x1', studentId: 's1', minutes: 60, expiresAt: '2025-05-31' }, '2025-01-01T00:00:00Z'),
  ev(T.EXPIRY_CARRYOVER_ISSUED, { grantId: 'x1', carryOverId: 'CO1' }, '2025-05-30T00:00:00Z'),
  ev(T.GRANT, { grantId: 'x2', studentId: 's1', minutes: 60, expiresAt: '2025-06-30' }, '2025-01-01T00:00:00Z'),
  ev(T.EXPIRY_CARRYOVER_ISSUED, { grantId: 'x2', carryOverId: 'CO2' }, '2025-06-29T00:00:00Z'),
  ev(T.GRANT, { grantId: 'x3', studentId: 's1', minutes: 60, expiresAt: '2025-07-31' }, '2025-01-01T00:00:00Z'),
]);
const r4 = B.runCarryover(st3, { studentId: 's1', minutes: 60, at: '2025-07-31T00:00:00+09:00' });
rec('A4 上限到達後の切れかけ券', r4, '{issued:null, lost:EXPIRY_LOST} 期待 — 実際は lost:null(消失)');

// === 攻撃5: runCarryover の期限ちょうど当日 ===
let st4 = B.projectBooking([
  ev(T.GRANT, { grantId: 'y1', studentId: 's1', minutes: 60, expiresAt: '2025-05-31' }, '2025-01-01T00:00:00Z'),
]);
const r5 = B.runCarryover(st4, { studentId: 's1', minutes: 60, at: '2025-05-31T23:59:00+09:00' });
rec('A5 期限当日に繰越申請 expiresAt<=atDate', r5.issued?.newExpiresAt ?? null, '2025-06-30 なら閉区間採用');

// === 攻撃6: generateFixedSlots monthNth=5 / 0 / weekday=7 ===
const stE = B.projectBooking([]);
rec('A6a monthNth=5', B.generateFixedSlots({ studentId: 's1', product: 60, monthNth: 5, weekday: 1, time: '18:00', startMonth: '2025-06' }, stE), '[] (黙って拒否) — 第5回存在月で挙動未定義');
rec('A6b monthNth=0', B.generateFixedSlots({ studentId: 's1', product: 60, monthNth: 0, weekday: 1, time: '18:00', startMonth: '2025-06' }, stE), '[] 沈黙');
rec('A6c weekday=7', B.generateFixedSlots({ studentId: 's1', product: 60, monthNth: 1, weekday: 7, time: '18:00', startMonth: '2025-06' }, stE), '[] 沈黙(0=日〜6=土の外)');

// === 攻撃7: 12月末日券の繰越（年跨ぎ翌暦月末） ===
let st5 = B.projectBooking([
  ev(T.GRANT, { grantId: 'z1', studentId: 's1', minutes: 60, expiresAt: '2025-12-31' }, '2025-01-01T00:00:00Z'),
]);
const r7 = B.runCarryover(st5, { studentId: 's1', minutes: 60, at: '2025-12-31T00:00:00+09:00' });
rec('A7 12/31券の繰越先', r7.issued?.newExpiresAt ?? null, '2026-01-31 期待');

// === 攻撃8: 請求 amount=0 / 過剰入金 ===
const invs = projectInvoicing([
  ev(T.INVOICE, { invoiceId: 'i1', studentId: 's1', month: '2025-06', amount: 0 }, '2025-06-01T00:00:00Z'),
]);
rec('A8 amount=0請求の状態', invs.byInvoice.i1.status, 'open のまま(0円請求は入金イベント無しに paid 化されない)');
const invs2 = projectInvoicing([
  ev(T.INVOICE, { invoiceId: 'i2', studentId: 's1', month: '2025-06', amount: 10000 }, '2025-06-01T00:00:00Z'),
  ev(T.PAYMENT, { invoiceId: 'i2', providerTxId: 'tx1', amount: 15000 }, '2025-06-02T00:00:00Z'),
]);
rec('A8b 過剰入金15000/10000', { status: invs2.byInvoice.i2.status, paid: invs2.byInvoice.i2.paidAmount }, 'paid/10000 — 超過分の扱いは仕様黙秘');

// === 攻撃9: unpaid の month='YYYY-MM' 形式外 / 境界 23:59:59 ===
rec('A9a deadlineOfMonth', U.deadlineOfMonth('2025-06'), '2025-06-05T23:59:59+09:00');
rec('A9b 23:59:59 ちょうど', U.isPastDeadline('2025-06-05T23:59:59+09:00', '2025-06'), 'false(閉区間: 5日まで可)');

for (const o of out) console.log(`${o.name}\n  got : ${o.got}\n  want: ${o.want}\n`);

// <<< /BLOCK footer