// >>> BLOCK header type=header
// 境界値分析の悪魔 — 実証攻撃
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { cancelReservation, submitReservation, confirmReservation, recordPayment } = require('../src/api.js');
const { isPastDeadline, deadlineOfMonth } = require('../src/projections/unpaid.js');
const { chooseTicket, approvalDeadline } = require('../src/projections/booking.js');
const { EventStore } = require('../src/events/store.js');
const { EVENT_TYPES } = require('../src/events/schema.js');
const store = () => new EventStore('/tmp/bd-devil-store.jsonl');

const R = [];
// <<< /BLOCK header
// >>> BLOCK report type=function
const report = (name, ok, detail) => { R.push({ name, ok, detail }); console.log(`${ok ? '✅耐えた' : '💥壊れた'} ${name} — ${detail}`); };
// <<< /BLOCK report
// >>> BLOCK section_2 type=module

// ---- 攻撃1: 締切判定の文字列比較 × タイムゾーン混在 ----
// 授業 2025-05-10T18:00+09:00。無料取消締切 = 2025-05-08T17:00+09:00。
// 攻撃: at を UTC 表記「2025-05-08T09:00:00Z」(= JST 18:00 = 締切1時間後) で取消
try {
  const store = store();
  store.append({ eventId: 'e1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', payload: { grantId: 'g1', studentId: 's1', minutes: 60, expiresAt: null } });
  store.append({ eventId: 'e2', type: EVENT_TYPES.RESERVATION_CONFIRMED, occurredAt: '2025-05-01T00:00:00+09:00', payload: { reservationId: 'r1', studentId: 's1', minutes: 60, datetime: '2025-05-10T18:00:00+09:00', grantId: 'g1' } });
  const res = cancelReservation(store, { studentId: 's1', reservationId: 'r1' }, { at: '2025-05-08T09:00:00Z' }); // JST 5/8 18:00 = 締切後
  const ev = res.events[0];
  const fee = ev && ev.type === EVENT_TYPES.RESERVATION_CANCELLED_FEE;
  report('締切超でもUTC表記なら無料取消できる', !fee, `type=${ev && ev.type} (締切後1時間なのに無料取消が通る should=CANCELLED_FEE)`);
} catch (e) { report('締切超でもUTC表記なら無料取消できる', true, `拒否: ${e.code}`); }

// ---- 攻撃2: isPastDeadline 同一JST表記の6日0時ちょうど ----
const d6 = isPastDeadline('2025-05-06T00:00:00+09:00', '2025-05');
report('未払い hard 境界(6日0時00分00秒 JST)', d6 === true, `isPastDeadline → ${d6} (仕様: 6日0時から hard なので true であるべき)`);
// 直前: 5日23:59:59 → soft が正
const d5 = isPastDeadline('2025-05-05T23:59:59+09:00', '2025-05');
report('未払い soft 境界(5日23:59:59 JST)', d5 === false, `isPastDeadline → ${d5} (soft が正)`);
// UTC表記の 6日0時 JST = 5日15:00Z
const d6z = isPastDeadline('2025-05-05T15:00:00Z', '2025-05');
report('未払い hard 境界(6日0時 JST を UTC 表記)', d6z === true, `isPastDeadline → ${d6z}`);

// ---- 攻撃3: confirmReservation の lessonDate = datetime.slice(0,10) × UTC深夜 ----
// 券の期限 2025-06-01。授業 2025-06-01T00:00+09:00 = 2025-05-31T15:00Z。
// JST では期限内だが slice すると 05-31 → 期限切れ扱いで拒否されるはず
try {
  const store = store();
  store.append({ eventId: 'a1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', payload: { grantId: 'g9', studentId: 's9', minutes: 60, expiresAt: '2025-06-01' } });
  confirmReservation(store, { studentId: 's9', reservationId: 'r9', minutes: 60, datetime: '2025-05-31T15:00:00Z' }, { at: '2025-05-20T00:00:00+09:00' });
  report('期限当日(JST深夜0時)授業の確定', false, 'NO_TICKET で拒否されず通った…?');
} catch (e) {
  report('期限当日(JST深夜0時)授業の確定', e.code !== 'NO_TICKET', `code=${e.code} (JSTでは期限6/1当日=期限内。UTC表記だと期限切れ扱い)`);
}
// 対照: +09:00 表記なら通る
try {
  const store = store();
  store.append({ eventId: 'a2', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', payload: { grantId: 'g10', studentId: 's10', minutes: 60, expiresAt: '2025-06-01' } });
  confirmReservation(store, { studentId: 's10', reservationId: 'r10', minutes: 60, datetime: '2025-06-01T00:00:00+09:00' }, { at: '2025-05-20T00:00:00+09:00' });
  report('同一瞬間を+09:00表記で確定', true, 'OK（表記で結果が変わる＝非決定）');
} catch (e) { report('同一瞬間を+09:00表記で確定', false, `code=${e.code}`); }

// ---- 攻撃4: chooseTicket expiresAt >= lessonDate の閉区間（当日可）----
const map = new Map([['x', { grantId: 'x', studentId: 's', minutes: 60, state: 'available', expiresAt: '2025-06-01', seq: 0 }]]);
const t1 = chooseTicket(map, { studentId: 's', minutes: 60, lessonDate: '2025-06-01' });
report('券期限=受講日ちょうど(閉区間)', !!t1, t1 ? '消化できる（>= 閉区間）' : 'null（開区間扱い）');
const t2 = chooseTicket(map, { studentId: 's', minutes: 60, lessonDate: '2025-06-02' });
report('券期限翌日の授業', t2 === null, t2 ? '消化できてしまう' : 'null（正）');

// ---- 攻撃5: hopeCount が重複候補と Set 正規化でずれる ----
try {
  const store = store();
  const res = submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'], hopeCount: 2 }, { at: '2025-05-01T00:00:00+09:00' });
  const ev = res.events[0];
  report('hopeCount=2 が重複統合後の候補1件を超える', !(ev.payload.hopeCount > ev.payload.candidateDatetimes.length),
    `hopeCount=${ev.payload.hopeCount} candidates=${ev.payload.candidateDatetimes.length} (正規化後不変条件破れ。後段の一部承認判定 partial が狂う)`);
} catch (e) { report('hopeCount が重複統合後の候補1件を超える', true, `拒否: ${e.code}`); }

// <<< /BLOCK section_2
// >>> BLOCK payAttack type=function
// ---- 攻撃6: recordPayment の amount 境界 (Infinity / 小数) ----
async function payAttack() {
  const store = store();
  store.append({ eventId: 'i1', type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', payload: { invoiceId: 'inv1', studentId: 's1', month: '2025-05', amount: 10000 } });
  // Infinity
  try {
    recordPayment(store, { invoiceId: 'inv1', providerTxId: 'tx1', amount: Infinity }, { at: '2025-05-02T00:00:00+09:00' });
    report('入金 amount=Infinity', false, '通過し paidAmount=Infinity で paid 化する恐れ');
  } catch (e) { report('入金 amount=Infinity', true, `拒否: ${e.code}`); }
  // 過入金ぴったり = 残額ちょうど
  try {
    recordPayment(store, { invoiceId: 'inv1', providerTxId: 'tx2', amount: 10000 }, { at: '2025-05-02T00:00:00+09:00' });
    report('残額ちょうどの入金(閉境界)', true, 'OK（> でなく >= の余地あるが exact は通る）');
  } catch (e) { report('残額ちょうどの入金(閉境界)', false, `code=${e.code} (残額ぴったりは許容が正)`);
    // 小数 0.005 丸め
    try {
      const s2 = store();
      s2.append({ eventId: 'i2', type: EVENT_TYPES.INVOICE, occurredAt: 'x', payload: { invoiceId: 'inv2', studentId: 's1', month: '2025-05', amount: 0.3 } });
      recordPayment(s2, { invoiceId: 'inv2', providerTxId: 't1', amount: 0.1 }, {});
      recordPayment(s2, { invoiceId: 'inv2', providerTxId: 't2', amount: 0.2 }, {});
      report('0.1+0.2=0.30000000000000004 の浮動小数過入金誤判定', true, 'OK');
    } catch (e2) { report('0.1+0.2 浮動小数の過入金誤判定', false, `code=${e2.code} (0.3 未満ではないのに OVERPAYMENT)`); }
  }
}
// <<< /BLOCK payAttack
// >>> BLOCK footer type=footer
await payAttack();

// ---- 攻撃7: approvalDeadline 23:59:30（23:59 ちょうどの解釈）----
const dl = approvalDeadline('2025-05-10T18:00:00+09:00');
report('通常承認締切の粒度', dl === '2025-05-08T23:59:00+09:00', `approvalDeadline → ${dl}。仕様「同日23:59まで」の解釈: 23:59:30 は可か不可か両解釈が成立`);

console.log('\n成功(壊れた) ' + R.filter(r => !r.ok).length + ' / 失敗(耐えた) ' + R.filter(r => r.ok).length);

// <<< /BLOCK footer