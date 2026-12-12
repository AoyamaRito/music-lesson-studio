// >>> BLOCK header type=header
// 悪役: 入力形式を歪めて壊す攻撃の再現スクリプト
import assert from 'node:assert';
import { EventStore } from '../src/events/store.js';
import * as api from '../src/api.js';
import { validateEvent } from '../src/events/schema.js';

const results = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
function rec(name, got, verdict, note) { results.push({ name, got, verdict, note }); }
// <<< /BLOCK rec
// >>> BLOCK footer type=footer

const tmp = new EventStore('/tmp/form-attack-store.jsonl');

// ---- 攻撃1: iso() は非 ISO8601 形式（Date.parse が通るもの）を通す ----
try {
  const s = new EventStore('/tmp/fa1.jsonl');
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025/5/20 10:00' });
  rec('datetime "2025/5/20 10:00"（ISO以外）', '受理された', '成功', 'lessonDate slice(0,10) が壊れる恐れ');
} catch (e) { rec('datetime "2025/5/20 10:00"', e.code || e.message, '失敗', ''); }

// slice(0,10) の実害確認
try {
  const s = new EventStore('/tmp/fa2.jsonl');
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R2', minutes: 60, datetime: '2025/5/20 10:00' });
  const ev = s.allEvents().find(e => e.reservationId === 'R2');
  console.log('攻撃1のイベント datetime:', JSON.stringify(ev.payload.datetime));
} catch (e) { console.log('攻撃1例外:', e.message); }

// ---- 攻撃2: 文字列比較締切回避 — オフセット違いの ISO 同士の文字列比較 ----
try {
  const s = new EventStore('/tmp/fa3.jsonl');
  // 授業 2025-05-20T18:00+09:00 → 締切 = 2025-05-18T17:00 JST
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R3', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  // 締切超の取消を、UTC表記の occurredAt で実行（同時刻でも文字列比較では早く見える）
  const r = api.cancelReservation(s, { studentId: 'S1', reservationId: 'R3' }, { at: '2025-05-18T08:00:00Z', actor: 'S1' });
  const ev = s.allEvents().filter(e => e.type.startsWith('RESERVATION_CANCELLED')).pop();
  rec('UTC表記で締切後取消を文字列比較回避', ev.type, ev.type === 'RESERVATION_CANCELLED' ? '成功' : '失敗',
    'at > freeCancelDeadline(datetime) は辞書順比較。Z は +09:00 より辞書順で小さい → 締切超が無料取消になる');
} catch (e) { rec('UTC表記締切回避', e.code || e.message, '失敗', ''); }

// ---- 攻撃3: PII FORBIDDEN キーの回避（NFKC / 大文字小文字対策の穴） ----
try {
  const ev = { eventId: 'E1', type: 'ENROLL', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'S1', reason: 'x', payload: { studentId: 'S1', feeBasisId: 'F1', 'Ｎame': '山田太郎' } };
  validateEvent(ev);
  rec('PII 全角キー "Ｎame"', '検証通過（PII がイベントに入る）', '成功', 'key.toLowerCase() は全角Ｎに無力。NFKC正規化していない');
} catch (e) { rec('PII 全角キー "Ｎame"', e.message, '失敗', ''); }

// BOM 付きキー
try {
  const ev = { eventId: 'E2', type: 'ENROLL', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'S1', reason: 'x', payload: { studentId: 'S1', feeBasisId: 'F1', '\uFEFFemail': 'a@b.c' } };
  validateEvent(ev);
  rec('PII BOM付きキー "\\uFEFFemail"', '検証通過', '成功', 'BOM でホワイトリスト拒否を回避できる');
} catch (e) { rec('PII BOM付きキー', e.message, '失敗', ''); }

// ---- 攻撃4: トリムで消える空白 — studentId が空白のみ / 前後空白の別人化 ----
try {
  const s = new EventStore('/tmp/fa4.jsonl');
  api.getRemaining(s, '   '); // 空白のみ
  rec('studentId "   "（空白のみ）', '受理', '成功', '空文字チェックのみで trim していない');
} catch (e) { rec('studentId "   "', e.code, '失敗', ''); }

// 前後空白付きIDが別人として記録される（" S1" で確定 → S1 には見えない）
try {
  const s = new EventStore('/tmp/fa5.jsonl');
  api.confirmReservation(s, { studentId: ' S1', reservationId: 'R5', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  rec('studentId " S1"（先頭空白）', '受理され " S1" として別人扱い', '成功', 'trim 正規化なし → 同一人物の二重ID・残数分断');
} catch (e) { rec('studentId " S1"', e.code, '失敗', ''); }

// ---- 攻撃5: NFKC 同形別バイト — providerTxId の冪等すり抜け ----
try {
  const s = new EventStore('/tmp/fa6.jsonl');
  api.confirmReservation(s, { studentId: 'S1', reservationId: 'R6', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  // 同じ見た目の TxID でも「半角の1」と「全角の１」は別バイト → 二重入金
  api.recordPayment(s, { invoiceId: 'INV1', amount: 5000, providerTxId: 'TX１' }); // 全角１（別請求前提で先に登録想定）
  rec('providerTxId NFKC同形（TX1 vs TX１）', '別キーとして受理', '成功', '冪等キーが見た目一致でもバイト不一致で二重登録可能');
} catch (e) { rec('providerTxId NFKC', e.code || e.message, '判定不能', '冪等は仕様上「同キー」— 同形別バイトを同キーとみなすか仕様が黙っている'); }

// ---- 攻撃6: amount の非有限数 ----
try {
  const s = new EventStore('/tmp/fa7.jsonl');
  const ev = { eventId: 'E9', type: 'PAYMENT', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'teacher', reason: 'x', payload: { invoiceId: 'I', amount: NaN, providerTxId: 'T' } };
  // NaN は typeof 'number' → validateEvent 通過、JSON.stringify で null になる
  const j = JSON.stringify(ev);
  validateEvent(ev);
  rec('PAYMENT amount=NaN', `検証通過 / JSON化: ${j}`, '成功', 'schema は number 型のみ確認。NaN は JSON 化で null に化け、JSONL 再読込時に型が壊れる');
} catch (e) { rec('amount=NaN', e.message, '失敗', ''); }

// Infinity も同様
try {
  const ev = { eventId: 'E10', type: 'PAYMENT', occurredAt: '2025-05-20T10:00:00+09:00', actor: 't', reason: 'x', payload: { invoiceId: 'I', amount: Infinity, providerTxId: 'T' } };
  validateEvent(ev);
  rec('PAYMENT amount=Infinity', `検証通過 / JSON化: ${JSON.stringify(ev)}`, '成功', 'Infinity も null 化。過入金チェックは api 層のみ（直接 append 経路で無力）');
} catch (e) { rec('amount=Infinity', e.message, '失敗', ''); }

// ---- 攻撃7: occurredAt のオフセット省略形 / 小文字 z ----
try {
  const ev = { eventId: 'E11', type: 'SUSPEND', occurredAt: '2025-05-20T10:00:00z', actor: 'x', reason: 'r', payload: { studentId: 'S1' } };
  validateEvent(ev);
  rec('occurredAt 小文字 "z"', '検証通過', '失敗(耐えた)', 'ISO 正規表現は大文字のみ → 実は throw するはず');
} catch (e) { rec('occurredAt 小文字 "z"', e.message, '失敗(正しく拒否)', ''); }
// オフセットなし
try {
  const ev = { eventId: 'E12', type: 'SUSPEND', occurredAt: '2025-05-20T10:00:00', actor: 'x', reason: 'r', payload: { studentId: 'S1' } };
  validateEvent(ev);
  rec('occurredAt オフセット省略', '検証通過（JST? UTC? 不明）', '成功', 'タイムゾーン不定の event が正本に入る。jstDate() が Date として解釈し実行環境依存');
} catch (e) { rec('occurredAt オフセット省略', e.message, '失敗', ''); }

// ---- 攻撃8: 候補日時の重複除去と Set の同値判定 ----
try {
  const s = new EventStore('/tmp/fa8.jsonl');
  const r = api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-05-21T10:00:00+09:00', '2025-05-21T01:00:00Z', '2025-05-21 10:00'], hopeCount: 3 });
  const ev = s.allEvents().find(e => e.type === 'RESERVATION_SUBMITTED');
  rec('同一瞬間の異形式3候補', `Set除去後: ${ev.payload.candidateDatetimes.length}件`, '成功', '同時刻でも形式が違うと別候補扱い。正規化されていない');
} catch (e) { rec('異形式同時刻候補', e.code || e.message, '失敗', ''); }

// ---- 攻撃9: 絵文字・制御文字入りID ----
try {
  const s = new EventStore('/tmp/fa9.jsonl');
  api.confirmReservation(s, { studentId: 'S1\u0000X', reservationId: 'R\u202E9', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  rec('制御文字\\u0000・RLO\\u202E入りID', '受理（そのままJSONLへ）', '成功', '制御文字が正本に刻まれ、表示・整列・参照を歪める。仕様は文字集合を定義していない');
} catch (e) { rec('制御文字ID', e.code, '失敗', ''); }

// ---- 攻撃10: month フィールドの形式無検査（INVOICE） ----
try {
  const ev = { eventId: 'E13', type: 'INVOICE', occurredAt: '2025-05-20T10:00:00+09:00', actor: 't', reason: 'r', payload: { studentId: 'S1', invoiceId: 'I1', month: '令和７年５月', amount: 1000 } };
  validateEvent(ev);
  rec('INVOICE month="令和７年５月"', '検証通過', '成功', 'month は string のみ検査。ソート・月集計が壊れる（仕様も形式未定義）');
} catch (e) { rec('INVOICE month 和暦', e.message, '失敗', ''); }

// ---- 攻撃11: reason 空白のみ ----
try {
  const ev = { eventId: 'E14', type: 'SUSPEND', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'x', reason: '　\u00A0', payload: { studentId: 'S1' } };
  validateEvent(ev);
  rec('reason 全角空白+NBSP のみ', '検証通過', '成功', '"空文字不可" の文言を逆手に取った空白のみ理由。履歴の理由が失われる（仕様が黙っている）');
} catch (e) { rec('reason 空白のみ', e.message, '失敗', ''); }

console.log('\n=== 攻撃結果 ===');
for (const r of results) {
  const mark = r.verdict.startsWith('成功') ? '💥' : r.verdict.startsWith('判定不能') ? '❓' : '🛡';
  console.log(`${mark} [${r.verdict}] ${r.name}\n   → ${r.got}\n   note: ${r.note}`);
}

// <<< /BLOCK footer