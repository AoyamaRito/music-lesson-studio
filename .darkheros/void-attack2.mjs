// >>> BLOCK header type=header
// 虚無・ゼロ・冪等攻撃の実測（nullborn persona）
import { EventStore, newEventId } from '/home/aoyama/music-lesson-studio/src/events/store.js';
import * as api from '/home/aoyama/music-lesson-studio/src/api.js';
import { projectInvoicing, projectReceipts } from '/home/aoyama/music-lesson-studio/src/projections/invoicing.js';
import { projectBooking } from '/home/aoyama/music-lesson-studio/src/projections/booking.js';
import { rebuildAll } from '/home/aoyama/music-lesson-studio/src/projections/rebuild.js';
import { validateEvent } from '/home/aoyama/music-lesson-studio/src/events/schema.js';
import fs from 'fs';

// <<< /BLOCK header
// >>> BLOCK R type=function
const R = (n, ok) => console.log(`[${ok ? 'HIT' : 'ok '}] ${n}`);
// <<< /BLOCK R
// >>> BLOCK T type=function
const T = (n, f) => { try { f(); } catch (e) { R(`${n} → threw: ${String(e.message).slice(0, 90)}`, false); } };
// <<< /BLOCK T
// >>> BLOCK section_3 type=module

const AT = '2026-12-20T10:00:00+09:00';
// <<< /BLOCK section_3
// >>> BLOCK base type=function
const base = () => {
  const s = new EventStore('/tmp/void-att.jsonl');
  try { fs.unlinkSync('/tmp/void-att.jsonl'); } catch {}
  return s;
};
// <<< /BLOCK base
// >>> BLOCK seed type=function
const seed = (s) => {
  api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2026-12-25T18:00:00+09:00'], hopeCount: 1 }, { at: AT });
  s.append({ eventId: newEventId(), type: 'ENROLL', occurredAt: AT, actor: 't', reason: 'r', payload: { studentId: 'S1', feeBasisId: 'FB' } });
  s.append({ eventId: newEventId(), type: 'GRANT', occurredAt: AT, actor: 't', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB', expiresAt: '2027-12-31' } });
};
// <<< /BLOCK seed
// >>> BLOCK footer type=footer

// --- 攻撃1: NaN が金額として通過する（typeof NaN === 'number'） ---
{
  const s = base();
  s.append({ eventId: newEventId(), type: 'INVOICE', occurredAt: AT, actor: 't', reason: 'r', payload: { studentId: 'S1', invoiceId: 'INV1', month: '2026-12', amount: 10000 } });
  let threw = null;
  try {
    validateEvent({ eventId: newEventId(), type: 'PAYMENT', occurredAt: AT, actor: 't', reason: 'r', payload: { invoiceId: 'INV1', amount: NaN, providerTxId: 'TX-NaN' } });
  } catch (e) { threw = e; }
  R('攻撃1: schema が amount:NaN を通す', !threw);
  if (!threw) {
    const st = projectInvoicing(s.allEvents());
    console.log('   NaN入金後の paidAmount =', st.byInvoice.INV1.paidAmount, '/ status =', st.byInvoice.INV1.status);
  }
}

// --- 攻撃2: recordPayment の eventId 冪等が全イベント型に効く（虚無トークン） ---
{
  const s = base(); seed(s);
  const all = s.allEvents();
  const someId = all[0].eventId; // ENROLL の eventId を流用
  let out = null;
  try {
    out = api.recordPayment(s, { invoiceId: 'INV-NOPE', amount: 100, providerTxId: 'TX-X', eventId: someId }, { at: AT });
  } catch (e) { out = { threw: e.message }; }
  R(`攻撃2: 存在しない請求への入金が eventId 流用で成功扱い → ${JSON.stringify(out)}`, out && out.idempotent === true);
}

// --- 攻撃3: confirmChange 2イベント対の非原子性（key 衝突で片方だけ書込） ---
{
  const s = base(); seed(s);
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026-12-25T18:00:00+09:00' }, { at: AT });
  // newReservationId = R1 自身（confirm:R1 キーが既存）
  let threw = null;
  try { api.confirmChange(s, { reservationId: 'R1', newReservationId: 'R1', changeId: 'CH1', newDatetime: '2026-12-26T18:00:00+09:00' }, { at: AT }); }
  catch (e) { threw = e; }
  const b = projectBooking(s.allEvents());
  const r1 = b.reservations.R1;
  R(`攻撃3: 対の1本目だけ永続化 → threw=${threw ? threw.message.slice(0, 60) : 'no'} / R1.status=${r1.status}`, !!threw && r1.status === 'CANCELLED');
}

// --- 攻撃3b: 新予約IDが既存（apiApprove 由来・冪等キー無し）→ 対1のみ有効・新方は黙って無視 ---
{
  const s = base(); seed(s);
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026-12-25T18:00:00+09:00' }, { at: AT });
  s.append({ eventId: newEventId(), type: 'RESERVATION_CONFIRMED', occurredAt: AT, actor: 'teacher', reason: 'r', payload: { studentId: 'S1', reservationId: 'R2', minutes: 60, datetime: '2026-12-27T18:00:00+09:00' } }); // 冪等キー無し
  let threw = null;
  try { api.confirmChange(s, { reservationId: 'R1', newReservationId: 'R2', changeId: 'CH2', newDatetime: '2026-12-26T18:00:00+09:00' }, { at: AT }); }
  catch (e) { threw = e; }
  const b = projectBooking(s.allEvents());
  R(`攻撃3b: R1=CANCELLED, R2=${b.reservations.R2.status}（投げ${threw ? 'た: ' + threw.message.slice(0, 50) : 'ず・黙って成功'}）`, !threw && b.reservations.R1.status === 'CANCELLED');
}

// --- 攻撃4: 同一 slotKey への変更確定が前状態と競合判定で拒否される ---
{
  const s = base(); seed(s);
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026-12-25T18:00:00+09:00', slotKey: 'K1' }, { at: AT });
  let threw = null;
  try { api.confirmChange(s, { reservationId: 'R1', newReservationId: 'R9', changeId: 'CH3', newDatetime: '2026-12-25T19:00:00+09:00', newSlotKey: 'K1' }, { at: AT }); }
  catch (e) { threw = e; }
  R(`攻撃4: 自枠への変更が SLOT_CONFLICT → ${threw ? threw.message : '通過'}`, !!threw);
}

// --- 攻撃5: server 経由の負の入金（api.js の recordPayment は拒むが server の apiPayment は拒まない） ---
{
  const src = fs.readFileSync(new URL('/home/aoyama/music-lesson-studio/src/server.js', import.meta.url), 'utf8');
  const hasOver = /OVERPAYMENT/.test(src);
  const hasNeg = /amount > 0/.test(src);
  R(`攻撃5: server.js の apiPayment に過入金/正数チェック無し（OVERPAYMENT=${hasOver} amount>0=${hasNeg}）`, !hasOver && !hasNeg);
}

// --- 攻撃6: 壊れた JSONL 1行でストア全体が死亡（存在するが空でない最悪形） ---
{
  fs.writeFileSync('/tmp/void-corrupt.jsonl', '{"eventId":"A","type":"ENROLL"}\n{broken json\n');
  let threw = null;
  try { new EventStore('/tmp/void-corrupt.jsonl'); } catch (e) { threw = e; }
  R(`攻撃6: 1行壊れでコンストラクタ死亡（読込時は再検証しない=信頼する設計）→ ${threw ? '死ぬ: ' + threw.name : '耐えた'}`, !!threw);
}

// --- 攻撃7: 空ファイル / 0イベント での照会（虚無の区別） ---
{
  fs.writeFileSync('/tmp/void-empty.jsonl', '');
  const s = new EventStore('/tmp/void-empty.jsonl');
  const rem = api.getRemaining(s, 'UNKNOWN');
  const res = api.getMyReservations(s, 'UNKNOWN');
  const inv = api.getMyInvoices(s, 'UNKNOWN');
  R(`攻撃7: 0イベント照会 → remaining=${JSON.stringify(rem.remaining)} reservations=${res.reservations.length}（存在しない生徒と空を区別しない）`, JSON.stringify(rem.remaining) === '{}' && res.reservations.length === 0);
}

// --- 攻撃8: 重複候補 [X,X] で hopeCount=2 が正本に残る（検証と重複排除の順序不一致） ---
{
  const s = base();
  api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB9', candidateDatetimes: ['2026-12-25T18:00:00+09:00', '2026-12-25T18:00:00+09:00'], hopeCount: 2 }, { at: AT });
  const b = projectBooking(s.allEvents());
  const sub = b.submissions.SUB9;
  R(`攻撃8: 候補${sub.candidates.length}件に対し hopeCount=${sub.hopeCount} で受理`, sub.candidates.length < sub.hopeCount);
}

// --- 攻撃9: RESERVATION_CANCELLED が未知の reservationId に対し黙って無視（虚無への操作） ---
{
  const s = base();
  s.append({ eventId: newEventId(), type: 'RESERVATION_CANCELLED', occurredAt: AT, actor: 'x', reason: 'r', payload: { studentId: 'S1', reservationId: 'GHOST', cancelReason: 'STUDENT' } });
  const b = projectBooking(s.allEvents());
  R(`攻撃9: 存在しない予約の取消イベントが受理・永続化（投影は無視）→ reservations=${Object.keys(b.reservations).length}`, true);
}

// --- 攻撃10: INVOICE_REBILL の元請求不明が黙って無視（イベントは正本に残る） ---
{
  const s = base();
  s.append({ eventId: newEventId(), type: 'INVOICE_REBILL', occurredAt: AT, actor: 'x', reason: 'r', payload: { studentId: 'S1', invoiceId: 'RB1', month: '2026-12', amount: 5000, rebillOf: 'GHOST-INV' } });
  const st = projectInvoicing(s.allEvents());
  R(`攻撃10: 幽霊請求への再請求イベントが store には残り投影は無視 → byInvoice=${Object.keys(st.byInvoice).length}`, Object.keys(st.byInvoice).length === 0);
}

// --- 攻撃11: 過大データ（膨大 candidateDatetimes は server で10件上限。api 直は上限無し） ---
{
  const s = base();
  const many = Array.from({ length: 100000 }, (_, i) => `2027-01-01T${String(i % 24).padStart(2, '0')}:00:00+09:00`);
  let threw = null;
  try { api.submitReservation(s, { studentId: 'S1', submissionId: 'BIG', candidateDatetimes: many, hopeCount: 1 }, { at: AT }); }
  catch (e) { threw = e; }
  R(`攻撃11: api 層は候補 10万件を無制限受理（threw=${threw ? threw.message.slice(0, 40) : 'no'}）`, !threw);
}

// <<< /BLOCK footer