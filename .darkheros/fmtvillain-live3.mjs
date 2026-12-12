// >>> BLOCK header type=header
// 悪役: 入力形式歪め屋 — live attack round 3
import { validateEvent, FORBIDDEN_PII_KEYS } from '../src/events/schema.js';
import { EventStore, newEventId } from '../src/events/store.js';
import * as api from '../src/api.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

const R = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
const rec = (name, result, detail) => R.push({ name, result, detail });
// <<< /BLOCK rec
// >>> BLOCK mkStore type=function
const mkStore = () => new EventStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fv-')), 'ev.jsonl'));
// <<< /BLOCK mkStore
// >>> BLOCK section_3 type=module

// A1: 全角 PII キーで PII 禁止をバイパスできるか
try {
  validateEvent({ eventId: 'E1', type: 'ENROLL', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'teacher', reason: 'x',
    payload: { studentId: 'S1', feeBasisId: 'FB', 'ＮＡＭＥ': '山田太郎' } });
  rec('A1 全角NAME PIIバイパス', 'SUCCESS', 'ＮＡＭＥ キーの個人情報が検証通過（toLowerCase は全角を畳まない）');
} catch (e) { rec('A1 全角NAME PIIバイパス', 'FAIL', e.message); }

// A2: 複合キー phoneNumber / e-mail
for (const k of ['phoneNumber', 'e-mail', 'mailAddress', '携帯番号']) {
  try {
    validateEvent({ eventId: 'E2', type: 'ENROLL', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'teacher', reason: 'x',
      payload: { studentId: 'S1', feeBasisId: 'FB', [k]: '090-0000-0000' } });
    rec(`A2 PII類似キー "${k}"`, 'SUCCESS', 'ホワイトリスト照合を通過してイベントに刻まれる');
  } catch (e) { rec(`A2 PII類似キー "${k}"`, 'FAIL', e.message); }
}

// A3: 存在しない日時が ISO regex を通る
for (const dt of ['2025-02-30T10:00:00Z', '2025-13-99T99:99:99Z', '2025-02-29T10:00:00Z']) {
  try {
    validateEvent({ eventId: 'E3', type: 'SUSPEND', occurredAt: dt, actor: 'x', reason: 'x', payload: { studentId: 'S1' } });
    rec(`A3 不正日時 "${dt}"`, 'SUCCESS', 'validateEvent 通過（regex は暦妥当性を見ない）');
  } catch (e) { rec(`A3 不正日時 "${dt}"`, 'FAIL', e.message); }
}

// A4: reason が制御文字・空白のみ
for (const r of [' \u3000 ', '\u0000\u0001', '\u202Ereverse']) {
  try {
    validateEvent({ eventId: 'E4', type: 'SUSPEND', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'x', reason: r, payload: { studentId: 'S1' } });
    rec(`A4 reason="${JSON.stringify(r)}"`, 'SUCCESS', '空文字チェックのみで通過');
  } catch (e) { rec(`A4 reason=${JSON.stringify(r)}`, 'FAIL', e.message); }
}

// A5: 同一時刻の別表記（Z vs +09:00）で文字列比較が破綻するか（cancelReservation の afterDeadline）
{
  const store = mkStore();
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-05-22T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  // 締切: 2025-05-20T17:00:00+09:00。同一瞬間を UTC 表記で渡すと…?
  try {
    const r = api.cancelReservation(store, { studentId: 'S1', reservationId: 'R1' }, { at: '2025-05-20T08:00:00Z' }); // == 17:00 JST 超え? ちょうど17:00 → 超ではない
    rec('A5 UTC表記の取消時刻', 'OK', '受付された: ' + JSON.stringify(r).slice(0, 80));
  } catch (e) { rec('A5 UTC表記の取消時刻', 'REJECTED', e.message); }
}

// A6: slotKey スライス破綻 — 同一瞬間の Z 表記で枠競合検知をすり抜ける
{
  const store = mkStore();
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'RA', minutes: 60, datetime: '2025-05-22T10:00:00+09:00', slotKey: 'auto' }, { at: '2025-05-20T10:00:00+09:00' });
  try {
    const r = api.confirmReservation(store, { studentId: 'S2', reservationId: 'RB', minutes: 60, datetime: '2025-05-22T01:00:00Z', slotKey: 'auto2' }, { at: '2025-05-20T10:00:00+09:00' });
    rec('A6 同一瞬間の別タイムゾーン二重予約', 'SUCCESS', 'slotKey は文字列スライスのみ。Z表記で同一枠に2件目が確定した: ' + JSON.stringify(r.events[0].payload.datetime));
  } catch (e) { rec('A6 同一瞬間の別タイムゾーン二重予約', 'FAIL', e.message); }
}

// A7: studentId の前後空白・BOM・NFKC で別人扱い
{
  const store = mkStore();
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-05-22T10:00:00+09:00' }, { at: '2025-05-20T10:00:00+09:00' });
  const mine = api.getMyReservations(store, ' S1'); // トリムで消える空白
  const mine2 = api.getMyReservations(store, '\uFEFFS1'); // BOM
  const mine3 = api.getMyReservations(store, 'Ｓ１'); // NFKCで S1 になる
  rec('A7 studentId 形式揺れ', 'SUCCESS',
    ` " S1"=${mine.reservations.length}件, BOM=${mine2.reservations.length}件, 全角Ｓ１=${mine3.reservations.length}件（本人の予約が見えない）`);
}

// A8: 空白入りの studentId で残数付与 → 本体と分離
{
  const store = mkStore();
  store.append({ eventId: 'g1', type: 'GRANT', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'system', reason: 'x',
    payload: { studentId: 'S1 ', minutes: 60, grantId: 'G1', feeBasisId: 'FB' } });
  const rem = api.getRemaining(store, 'S1');
  rec('A8 末尾空白studentIdへの付与', rem.remaining['60分'] ? 'FAIL(不可視)' : 'SUCCESS', 'S1 から見えない残数が発生: ' + JSON.stringify(rem.remaining));
}

// A9: occurredAt 小数秒桁数過多 / 大文字Tでない区切り
for (const dt of ['2025-05-20T10:00:00.' + '0'.repeat(30) + 'Z', '2025-05-20t10:00:00Z', '2025-05-20T10:00:00+0900']) {
  try {
    validateEvent({ eventId: 'E9', type: 'SUSPEND', occurredAt: dt, actor: 'x', reason: 'x', payload: { studentId: 'S1' } });
    rec(`A9 occurredAt "${dt.slice(0, 40)}"`, dt.includes('t') || dt.includes('0900') ? 'FAIL' : 'SUCCESS', '検証通過');
  } catch (e) { rec(`A9 occurredAt "${dt.slice(0, 40)}"`, 'REJECTED', e.message); }
}

// A10: idempotencyKey の見た目同一・別バイト（全角コロン等は別キーとして二重通過）
{
  const store = mkStore();
// <<< /BLOCK section_3
// >>> BLOCK ev type=function
  const ev = (key) => ({ eventId: newEventId(), type: 'PAYMENT', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'teacher', reason: '入金',
    idempotencyKey: key, payload: { invoiceId: 'I1', amount: 1000, providerTxId: key } });
// <<< /BLOCK ev
// >>> BLOCK footer type=footer
  store.append(ev('tx:1'));
  try { store.append(ev('tx：1')); rec('A10 冪等キー見た目同一別バイト', 'SUCCESS', 'tx:1 と tx：1 が別キーとして二重入金通過'); }
  catch (e) { rec('A10 冪等キー見た目同一別バイト', 'FAIL', e.message); }
}

// A11: actor / eventId の巨大・制御文字（DoS/ログ汚染）
try {
  validateEvent({ eventId: 'E\u0007'.repeat(1) + 'X', type: 'SUSPEND', occurredAt: '2025-05-20T10:00:00+09:00', actor: '\u0000'.repeat(1000), reason: 'x', payload: { studentId: 'S1' } });
  rec('A11 actor制御文字1000個', 'SUCCESS', '長さ・文字種チェックなしで通過');
} catch (e) { rec('A11 actor制御文字', 'FAIL', e.message); }

// A12: 配列 candidateDatetimes 内の形式揺れ（Set による重複排除は文字列完全一致のみ）
try {
  const store = mkStore();
  const r = api.submitReservation(store, { studentId: 'S1', submissionId: 'SB1', hopeCount: 2,
    candidateDatetimes: ['2025-05-22T10:00:00+09:00', '2025-05-22T01:00:00Z'] }, { at: '2025-05-20T10:00:00+09:00' });
  rec('A12 同一瞬間の2候補', 'SUCCESS', 'NFKC/時刻正規化なしで「2候補」として受理: ' + r.events[0].payload.candidateDatetimes.length + '件');
} catch (e) { rec('A12 同一瞬間の2候補', 'FAIL', e.message); }

console.log(JSON.stringify(R, null, 1));
const s = R.filter(r => r.result === 'SUCCESS').length;
console.log(`\n成功 ${s} / 計 ${R.length}`);

// <<< /BLOCK footer