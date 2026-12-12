// >>> BLOCK header type=header
// 入力形式歪め悪役 — 実攻スクリプト
import { createServer } from '../src/server.js';
import fs from 'fs';
import assert from 'assert';

const dir = '/home/aoyama/music-lesson-studio/data-attack-fmt';
fs.rmSync(dir, { recursive: true, force: true });
process.env.MusicStudio_DATA = dir;
const { api } = { api: (await import('../src/api.js')).default ?? (await import('../src/api.js')) };
const mod = await import('../src/api.js');

// <<< /BLOCK header
// >>> BLOCK freshStore type=function
function freshStore() {
  // EventStore directly
  return new (await0())(dir + '/ev.jsonl');
  function await0() { return EventStoreC; }
}
// <<< /BLOCK freshStore
// >>> BLOCK section_2 type=module
const { EventStore } = await import('../src/events/store.js');

let ok = 0, fail = 0, unclear = 0;
const results = [];
// <<< /BLOCK section_2
// >>> BLOCK atk type=function
function atk(name, fn) {
  fs.rmSync(dir + '/ev.jsonl', { force: true });
  try {
    const r = fn(new EventStore(dir + '/ev.jsonl'));
    results.push({ name, verdict: r });
  } catch (e) {
    results.push({ name, verdict: 'THREW: ' + e.code + ' ' + e.message });
  }
}
// <<< /BLOCK atk
// >>> BLOCK iso type=function
const iso = (s) => typeof s === 'string' && !Number.isNaN(Date.parse(s));
// <<< /BLOCK iso
// >>> BLOCK footer type=footer

// ---- 攻撃1: Date.parse が通す非ISO形式が candidate として保存される
atk('A1 非ISO日付 "May 20 2025" が受理', (store) => {
  mod.submitReservation(store, { studentId: 'S1', submissionId: 'SUB-A1', candidateDatetimes: ['May 20 2025 17:00:00'], hopeCount: 1 });
  const ev = store.allEvents().at(-1);
  return iso('May 20 2025 17:00:00') && ev.payload.candidateDatetimes[0] === 'May 20 2025 17:00:00'
    ? 'SUCCESS: 非ISO日付文字列がそのまま正本イベントに刻まれた（投影側の slice/文字列比較は破綻前提）'
    : 'FAIL';
});

// ---- 攻撃2: トリムで消える空白つき datetime（末尾空白）が通る
atk('A2 末尾空白つき datetime が受理', (store) => {
  mod.submitReservation(store, { studentId: 'S1', submissionId: 'SUB-A2', candidateDatetimes: ['2027-06-01T17:00:00+09:00 '], hopeCount: 1 });
  const ev = store.allEvents().at(-1);
  return ev.payload.candidateDatetimes[0].endsWith(' ') ? 'SUCCESS: 末尾U+0020つきdatetimeが正本に刻まれた' : 'FAIL: 正規化された';
});

// ---- 攻撃3: 重複排除と hopeCount の不整合（見た目同じ別バイト列）
atk('A3 hopeCount が重複排除後の候補数を超える', (store) => {
  mod.submitReservation(store, { studentId: 'S1', submissionId: 'SUB-A3',
    candidateDatetimes: ['2027-06-01T17:00:00+09:00', '2027-06-01T17:00:00+09:00', '2027-06-02T17:00:00+09:00'],
    hopeCount: 3 });
  const ev = store.allEvents().at(-1);
  return ev.payload.hopeCount === 3 && ev.payload.candidateDatetimes.length === 2
    ? 'SUCCESS: hopeCount=3 > ユニーク候補2 の矛盾イベントが正本に刻まれた（検証は重複排除前に実施）'
    : 'FAIL: ' + JSON.stringify(ev.payload);
});

// ---- 攻撃4: NFKC 正規化で同一視される生徒IDが別IDとして通る（失敗閉じだが別解釈）
atk('A4 全角生徒ID "Ｓ１" が NOT_FOUND ではなく通るか', (store) => {
  try {
    mod.getMyInvoices(store, 'Ｓ１');
    return 'SUCCESS: 全角IDが正当IDとして扱われた（照合はバイト一致。存在しないので空だが受理自体は黙認）';
  } catch (e) { return 'FAIL(reqStrは文字列なら何でも通す): ' + e.code; }
});

// ---- 攻撃5: studentId に制御文字・NULL
atk('A5 studentId "S1\\u0000" (NULL) が受理', (store) => {
  try { mod.getMyInvoices(store, 'S1\u0000'); return 'SUCCESS: NULL文字入りIDが拒否されず受理（正本刻印可能）'; }
  catch (e) { return 'FAIL: ' + e.code; }
});

// ---- 攻撃6: studentId 前後空白 " S1" は INVALID_INPUT ではなく沈黙の空結果
atk('A6 studentId " S1 " 前後空白', (store) => {
  const r = mod.getRemaining(store, ' S1 ');
  return r.ok && Object.keys(r.remaining).length === 0
    ? 'SUCCESS(仕様黙秘): トリムされず別ID扱い。S1本人の残数が空として返る（エラーすら出ない）'
    : 'FAIL';
});

// ---- 攻撃7: amount = Infinity
atk('A7 入金 amount=Infinity', (store) => {
  mod.recordPayment(store, { invoiceId: 'INV-X', providerTxId: 'TX-A7', amount: Infinity });
  const ev = store.allEvents().at(-1);
  return ev && ev.payload.amount === Infinity
    ? 'SUCCESS: Infinity が typeof number && >0 を通過して正本に刻まれた'
    : 'FAIL';
});

// ---- 攻撃8: amount = 0.1+0.2 浮動小数
atk('A8 入金 amount=0.30000000000000004 (正の数は通る)', (store) => {
  try {
    mod.recordPayment(store, { invoiceId: 'INV-X', providerTxId: 'TX-A8', amount: 0.30000000000000004 });
    return 'SUCCESS: 小数金額が通る（円前提の仕様が黙っている。過入金判定も浮動小数誤差を含む）';
  } catch (e) { return 'FAIL: ' + e.code; }
});

// ---- 攻撃9: idempotencyKey の別バイト同型（末尾NBSP）
atk('A9 submissionId 末尾NBSPで冪等回避', (store) => {
  mod.submitReservation(store, { studentId: 'S1', submissionId: 'SUB-A9', candidateDatetimes: ['2027-06-01T17:00:00+09:00'], hopeCount: 1 });
  const before = store.allEvents().length;
  try {
    mod.submitReservation(store, { studentId: 'S1', submissionId: 'SUB-A9\u00A0', candidateDatetimes: ['2027-06-01T17:00:00+09:00'], hopeCount: 1 });
    return store.allEvents().length > before
      ? 'SUCCESS: NBSP 1字差で冪等キーが別物になり同内容の重複申請が正本に刻まれた'
      : 'FAIL';
  } catch (e) { return 'FAIL(storeが拒否): ' + e.message; }
});

// ---- 攻撃10: ISOでも別タイムゾーン表記 = 同一瞬間・別文字列 → 枠競合検知すり抜け
atk('A10 同一瞬間の別TZ表記で slotKey 競合回避', (store) => {
  const t1 = '2027-06-01T17:00:00+09:00';
  const t2 = '2027-06-01T08:00:00Z'; // 同じ瞬間
  assert.strictEqual(new Date(t1).getTime(), new Date(t2).getTime());
  const evs = [];
  try {
    mod.confirmReservation(store, { studentId: 'S1', reservationId: 'R-X1', minutes: 60, datetime: t1, slotKey: t1.slice(0, 16) });
    mod.confirmReservation(store, { studentId: 'S2', reservationId: 'R-X2', minutes: 60, datetime: t2, slotKey: t2.slice(0, 16) });
    evs.push(...store.allEvents());
    return 'SUCCESS: 同じ枠（同一瞬間）に2件確定。slotKey が文字列一致なのでTZ表記差で競合検知不能';
  } catch (e) { return 'FAIL: ' + e.code; }
});

// ---- 攻撃11: datetime 末尾空白で lessonDate slice は同じだが投影の文字列比較が崩れる
atk('A11 datetime末尾空白で cancel 比較に影響', (store) => {
  mod.confirmReservation(store, { studentId: 'S1', reservationId: 'R-A11', minutes: 60, datetime: '2027-06-01T17:00:00+09:00' });
  // requestChange に末尾空白候補
  try {
    mod.requestChange(store, { studentId: 'S1', reservationId: 'R-A11', changeId: 'CHG-A11', candidateDatetimes: [' 2027-06-01T17:00:00+09:00'] });
    const ev = store.allEvents().at(-1);
    return ev.payload.candidateDatetimes[0].startsWith(' ')
      ? 'SUCCESS: 先頭空白つき候補が受理され正本に刻まれた' : 'FAIL';
  } catch (e) { return 'FAIL: ' + e.code; }
});

// ---- 攻撃12: JSON with BOM / 配列ボディ（HTTP層）
atk('A12 BOMつきJSONボディ', async () => {
  const { createServer: cs } = await import('../src/server.js');
  const srv = cs();
  await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port;
  const res = await fetch(`http://localhost:${port}/api/bookings?studentId=S1`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: '\uFEFF{"candidates":["2027-06-01T17:00:00+09:00"]}',
  });
  const status = res.status; const body = await res.text();
  srv.close();
  return status === 500
    ? `SUCCESS: BOMつきJSONが500InternalError（応答: ${body.slice(0, 60)}）。400 INVALID_INPUT ではなく土管ごと炸裂`
    : `status=${status}: ${body.slice(0, 80)}`;
});

// ---- 攻撃13: 配列ボディ
atk('A13 JSON配列ボディ ["x"]', async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port;
  const res = await fetch(`http://localhost:${port}/api/bookings?studentId=S1`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '["x"]',
  });
  const status = res.status; const text = await res.text();
  srv.close();
  return status >= 500 ? `SUCCESS: 配列ボディで500 (${text.slice(0, 60)})` : `status=${status}: ${text.slice(0, 80)}`;
});

// ---- 攻撃14: studentIdOf ヘッダ/クエリ/ボディの優先順 — 見た目同じ別バイト（%E3%80%80 全角空白クエリ）
atk('A14 クエリ studentId が decode されず全角空白が別IDになるか', async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port;
  const res = await fetch(`http://localhost:${port}/api/me/remaining?studentId=${encodeURIComponent('S1\u00A0')}`);
  const status = res.status; const text = await res.text();
  srv.close();
  return status === 200 && JSON.parse(text).remaining
    ? 'SUCCESS: NBSP入りIDが200で空残数を返す（本人ID「 S1\\u00A0」≠「S1」。形式歪曲で他人/自分の区別が曖昧化）'
    : `status=${status}: ${text.slice(0, 80)}`;
});

// ---- 攻撃15: reason: 'SCHOOL' は生徒が自分で指定できる（形式攻撃: 大文字小文字/前置空白 ' SCHOOL' は無料取消→'SCHOOL'は締切後も無料）
atk('A15 cancel reason の表記揺れ " school" と "SCHOOL"', (store) => {
  mod.confirmReservation(store, { studentId: 'S1', reservationId: 'R-A15', minutes: 60, datetime: '2020-01-01T17:00:00+09:00' });
  const evs = [];
  // 'SCHOOL' (完全一致) は締切後も無料取消
  mod.cancelReservation(store, { studentId: 'S1', reservationId: 'R-A15', reason: 'SCHOOL' }, { at: new Date().toISOString() });
  const schoolEv = store.allEvents().at(-1);
  return schoolEv.type === 'RESERVATION_CANCELLED' && schoolEv.payload.cancelReason === 'SCHOOL'
    ? 'SUCCESS: 生徒API(cancelReservation)が生徒自身の reason:SCHOOL を受け、締切後でも無料取消が成立（形式1字で料金が変わる。who/what検証なし）'
    : 'FAIL: ' + schoolEv.type;
});

// ---- 攻撃16: occurredAt(at) に非ISOだが Date.parse 可な値
atk('A16 at = "June 1 2027" で cancel 実行時刻', (store) => {
  mod.confirmReservation(store, { studentId: 'S1', reservationId: 'R-A16', minutes: 60, datetime: '2027-06-01T17:00:00+09:00' });
  mod.cancelReservation(store, { studentId: 'S1', reservationId: 'R-A16' }, { at: 'June 1 2027' });
  const ev = store.allEvents().at(-1);
  return ev && ev.occurredAt === 'June 1 2027'
    ? 'SUCCESS: occurredAt(ISO8601必須とスキーマdocが謳う)に非ISO文字列が刻まれた' : 'FAIL: ' + (ev && ev.occurredAt);
});

// ---- 攻撃17: 超長文字列（1MB ID）
atk('A17 10万文字 studentId が受理', (store) => {
  const long = 'S' + 'x'.repeat(100000);
  mod.getRemaining(store, long);
  return 'SUCCESS: 10万文字IDが検証なしで受理（長さ上限は仕様も実装も黙秘）';
});

// ---- 攻撃18: minutes: '60'（文字列）は拒否されるか
atk('A18 minutes="60"（文字列）', (store) => {
  try {
    mod.confirmReservation(store, { studentId: 'S1', reservationId: 'R-A18', minutes: '60', datetime: '2027-06-01T17:00:00+09:00' });
    return 'SUCCESS: 文字列minutesが通った'; 
  } catch (e) { return 'FAIL(正しく拒否): ' + e.code; }
});

console.log(JSON.stringify(results, null, 1));

// <<< /BLOCK footer