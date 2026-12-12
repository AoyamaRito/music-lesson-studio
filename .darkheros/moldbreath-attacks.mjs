// >>> BLOCK header type=header
// 攻撃スクリプト — 「入力の形式を歪めて壊す悪役」
import { validateEvent, EVENT_TYPES } from '../src/events/schema.js';
import * as api from '../src/api.js';

const R = [];
// <<< /BLOCK header
// >>> BLOCK t type=function
function t(name, fn) {
  try { const out = fn(); R.push({ name, result: out }); }
  catch (e) { R.push({ name, result: 'REJECTED: ' + e.message }); }
}
// <<< /BLOCK t

// >>> BLOCK base type=function
const base = (over) => ({
  eventId: 'E1', type: EVENT_TYPES.ENROLL, occurredAt: '2025-05-20T10:00:00+09:00',
  actor: 'teacher', reason: '入会', payload: { studentId: 'S1', feeBasisId: 'FB1' }, ...over,
});
// <<< /BLOCK base
// >>> BLOCK section_4 type=module

// A1: 全角 PII キー（NFKC で email になる）→ toLowerCase は半角化しない
t('A1 fullwidth EMAIL key', () => {
  const ev = base({ payload: { studentId: 'S1', feeBasisId: 'FB1', 'ｅｍａｉｌ': 'x@y.z' } });
  validateEvent(ev); return 'ACCEPTED';
});
// A2: ゼロ幅空白入り name キー
t('A2 name+ZWSP key', () => {
  const ev = base({ payload: { studentId: 'S1', feeBasisId: 'FB1', 'na\u200bme': '山田太郎' } });
  validateEvent(ev); return 'ACCEPTED';
});
// A3: NFKC で name になる合成（ｎａｍｅ）
t('A3 fullwidth NAME key', () => {
  const ev = base({ payload: { studentId: 'S1', feeBasisId: 'FB1', 'ｎａｍｅ': '山田' } });
  validateEvent(ev); return 'ACCEPTED';
});
// A4: reason が空白のみ / 制御文字のみ
t('A4 reason = " " (space only)', () => { validateEvent(base({ reason: ' ' })); return 'ACCEPTED'; });
t('A5 reason = "\\t\\n"', () => { validateEvent(base({ reason: '\t\n' })); return 'ACCEPTED'; });
// A6: occurredAt が ISO regex は通るが実在しない日時
t('A6 occurredAt 2025-13-99T99:99:99Z', () => { validateEvent(base({ occurredAt: '2025-13-99T99:99:99Z' })); return 'ACCEPTED'; });
t('A7 occurredAt 2025-02-30T00:00:00Z', () => { validateEvent(base({ occurredAt: '2025-02-30T00:00:00Z' })); return 'ACCEPTED'; });
// A8: eventId に制御文字 / BOM / 絵文字
t('A8 eventId with \\u0000', () => { validateEvent(base({ eventId: 'E\u00001' })); return 'ACCEPTED'; });
t('A9 eventId with BOM+emoji', () => { validateEvent(base({ eventId: '\uFEFF🎉E' })); return 'ACCEPTED'; });
// A10: actor の前後空白（トリムで消えるが残る）
t('A10 actor " teacher "', () => { validateEvent(base({ actor: ' teacher ' })); return 'ACCEPTED'; });

// <<< /BLOCK section_4
// >>> BLOCK memStore type=function
// --- API 層（メモリストア） ---
function memStore() {
  const evs = [];
  return {
    allEvents: () => evs.slice(),
    append(e) { validateEvent(e); evs.push(e); return e; },
  };
}
// <<< /BLOCK memStore
// >>> BLOCK seedConfirmed type=function
// B1: 締切判定 — same instant, 異オフセット表記で文字列比較が破綻するか
// 授業 2025-05-20T18:00 JST → 締切 2025-05-18T17:00+09:00
// "2025-05-18T08:00:00Z" は同じ瞬間(JST 17:00)。`at > deadline` の文字列比較:
// "2025-05-18T08:00:00Z" < "2025-05-18T17:00:00+09:00" → afterDeadline=false（=無料取消）だが実際は締切ちょうど。境界。
// もっと露骨: 締切"超"の 17:01 JST = 08:01Z。文字列比較 "2025-05-18T08:01:00Z" vs "2025-05-18T17:00:00+09:00" → 08<17 → 無料取消と誤判定するはず
function seedConfirmed(store, dt) {
  store.append({ eventId: 'G1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'system', reason: '付与', payload: { studentId: 'S1', minutes: 60, grantId: 'G-S1', feeBasisId: 'FB1' } });
  store.append({ eventId: 'C1', type: EVENT_TYPES.RESERVATION_CONFIRMED, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '確定', payload: { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: dt } });
}
// <<< /BLOCK seedConfirmed
// >>> BLOCK footer type=footer
t('B1 cancel: 締切17:01 JST を Z 表記(08:01Z)で取消 → 無料取消に化けるか', () => {
  const st = memStore();
  seedConfirmed(st, '2025-05-20T18:00:00+09:00');
  const r = api.cancelReservation(st, { studentId: 'S1', reservationId: 'R1' }, { at: '2025-05-18T08:01:00Z', actor: 'S1' });
  return r.events.map(e => e.type).join(',');
});
t('B2 cancel: 同じ瞬間を +09:00 表記(17:01+09:00)で取消 → 1回消化になるか', () => {
  const st = memStore();
  seedConfirmed(st, '2025-05-20T18:00:00+09:00');
  const r = api.cancelReservation(st, { studentId: 'S1', reservationId: 'R1' }, { at: '2025-05-18T17:01:00+09:00', actor: 'S1' });
  return r.events.map(e => e.type).join(',');
});
// B3: 候補日時の重複 — 同一瞬間の別オフセット表記が Set で重複排除されず hopeCount 不整合
t('B3 submitReservation: 同一瞬間の別表記2件 + hopeCount:2', () => {
  const st = memStore();
  const r = api.submitReservation(st, {
    studentId: 'S1', submissionId: 'SUB1',
    candidateDatetimes: ['2025-05-20T10:00:00+09:00', '2025-05-20T01:00:00Z'],
    hopeCount: 2,
  }, { at: '2025-05-10T00:00:00+09:00' });
  const ev = r.events[0];
  return `kept=${ev.payload.candidateDatetimes.length} hopeCount=${ev.payload.hopeCount}`;
});
// B4: candidateDatetimes に Date.parse 可能だが ISO でない形式（タイムゾーンなし）
t('B4 submitReservation: タイムゾーンなし "2025-05-20T10:00:00"', () => {
  const st = memStore();
  const r = api.submitReservation(st, {
    studentId: 'S1', submissionId: 'SUB2', candidateDatetimes: ['2025-05-20T10:00:00'], hopeCount: 1,
  }, { at: '2025-05-10T00:00:00+09:00' });
  return 'ACCEPTED: ' + r.events[0].payload.candidateDatetimes[0];
});
// B5: confirmReservation の lessonDate = datetime.slice(0,10) — Z表記で暦日がずれる
// 授業 2025-05-21T02:00+09:00 = 2025-05-20T17:00Z。slice → "2025-05-20"（JST暦日は21）
t('B5 confirmReservation: Z表記で暦日ズレの ticket 選択/期限判定', () => {
  const st = memStore();
  seedConfirmed(st, '2025-05-20T18:00:00+09:00'); // G1 使われる?
  const r = api.confirmReservation(st, {
    studentId: 'S1', reservationId: 'R9', minutes: 60, datetime: '2025-05-20T17:00:00Z',
  }, { at: '2025-05-10T00:00:00+09:00', actor: 'teacher' });
  return 'ACCEPTED: datetime=' + r.events[0].payload.datetime;
});
// B6: month "2025-5"（月ゼロ埋めなし）が INVOICE として通るか — server 側は検証なし
t('B6 INVOICE month="2025-5" が schema を通るか', () => {
  validateEvent({ eventId: 'E9', type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { studentId: 'S1', invoiceId: 'I1', month: '2025-5', amount: 100 } });
  return 'ACCEPTED';
});
t('B7 INVOICE month="２０２５－０５"（全角数字）', () => {
  validateEvent({ eventId: 'E10', type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { studentId: 'S1', invoiceId: 'I2', month: '２０２５－０５', amount: 100 } });
  return 'ACCEPTED';
});
// B8: amount NaN / Infinity — Number 型は true
t('B8 PAYMENT amount=Infinity', () => {
  validateEvent({ eventId: 'E11', type: EVENT_TYPES.PAYMENT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '入金', payload: { invoiceId: 'I1', amount: Infinity, providerTxId: 'TX1' } });
  return 'ACCEPTED';
});
t('B9 api recordPayment amount=1e308*10 → Infinity 検査', () => {
  const st = memStore();
  st.append({ eventId: 'I1', type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { studentId: 'S1', invoiceId: 'I1', month: '2025-05', amount: 100 } });
  try { return JSON.stringify(api.recordPayment(st, { invoiceId: 'I1', amount: 1e308, providerTxId: 'TX9' }, { at: '2025-05-02T00:00:00+09:00' })); }
  catch (e) { return 'REJECTED: ' + e.code; }
});
// B10: studentId 前後空白 — " S1" は別人として扱われ残数照会が空になる
t('B10 getRemaining with " S1" (leading space)', () => {
  const st = memStore();
  seedConfirmed(st, '2025-05-20T18:00:00+09:00');
  const r = api.getRemaining(st, ' S1');
  return JSON.stringify(r.remaining);
});
// B11: idempotencyKey に見た目同じ別バイト列（NFC/NFD 混在）
t('B11 idempotencyKey NFC vs NFD（予約者TxID）', () => {
  const k1 = 'TX-cafe\u301C'; const k2 = 'TX-cafe\uFF5E'; // 波ダッシュ vs 全角チルダ
  return `keys differ: ${k1 !== k2}, but both look like TX-cafe〜`;
});
// B12: JSON 数値として hopeCount = 1.0 → Number.isInteger(1.0)=true OK。hopeCount = 1e0? OK。
// hopeCount に Number("2")文字列は拒否のはず:
t('B12 hopeCount "2" (string)', () => {
  const st = memStore();
  try {
    api.submitReservation(st, { studentId: 'S1', submissionId: 'SUB3', candidateDatetimes: ['2025-05-20T10:00:00+09:00'], hopeCount: '2' }, { at: '2025-05-10T00:00:00+09:00' });
    return 'ACCEPTED';
  } catch (e) { return 'REJECTED: ' + e.code; }
});
// B13: reason 重複キー攻撃ではなく重複 candidateDatetimes 完全一致文字列 → Set で落とされるが hopeCount が候補数超えで拒否されるか
t('B13 submit: 完全同一文字列2件 + hopeCount:2', () => {
  const st = memStore();
  try {
    api.submitReservation(st, { studentId: 'S1', submissionId: 'SUB4', candidateDatetimes: ['2025-05-20T10:00:00+09:00', '2025-05-20T10:00:00+09:00'], hopeCount: 2 }, { at: '2025-05-10T00:00:00+09:00' });
    return 'ACCEPTED';
  } catch (e) { return 'REJECTED: ' + e.code + ' ' + e.message; }
});
// B14: occurredAt 大文字Z小文字 / +9:00 (1桁)
t('B14 occurredAt offset "+9:00" 1桁', () => { validateEvent(base({ occurredAt: '2025-05-20T10:00:00+9:00' })); return 'ACCEPTED'; });
// B15: providerTxId 空白違い → 冪等キーが別扱いになり二重入金
t('B15 providerTxId "TX1" vs " TX1" 二重入金', () => {
  const st = memStore();
  st.append({ eventId: 'I1', type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { studentId: 'S1', invoiceId: 'I1', month: '2025-05', amount: 100 } });
  const r1 = api.recordPayment(st, { invoiceId: 'I1', amount: 100, providerTxId: 'TX1' }, { at: '2025-05-02T00:00:00+09:00' });
  let r2;
  try { r2 = api.recordPayment(st, { invoiceId: 'I1', amount: 100, providerTxId: '\u0054X1\u200b' }, { at: '2025-05-02T00:01:00+09:00' }); return `r1=${r1.events?.length ?? 'idem'} r2=${r2.events?.length ?? 'idem'}`; }
  catch (e) { return 'r2 REJECTED: ' + e.code; }
});

for (const { name, result } of R) console.log(`${name} => ${typeof result === 'string' ? result : JSON.stringify(result)}`);

// <<< /BLOCK footer