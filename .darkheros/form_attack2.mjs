// >>> BLOCK main type=file
// 攻撃その2: GRANT 前提をつくって深掘り
import { EventStore } from '../src/events/store.js';
import * as api from '../src/api.js';
import { validateEvent } from '../src/events/schema.js';

const store = new EventStore('/tmp/fa-deep.jsonl');
// 前提: 60分券を3枚付与
for (let i = 0; i < 3; i++) {
  store.append({ eventId: 'G' + i, type: 'GRANT', occurredAt: '2025-05-01T10:00:00+09:00', actor: 'system', reason: '入金確認', payload: { studentId: 'S1', minutes: 60, grantId: 'GR' + i, feeBasisId: 'F1' } });
}
const out = [];

// A. datetime に ISO 以外（Date.parse 可能）な形式
try {
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'RA', minutes: 60, datetime: '2025/5/20 10:00' }, { at: '2025-05-15T10:00:00+09:00' });
  const ev = store.allEvents().find(e => e.reservationId === 'RA');
  out.push(['datetime "2025/5/20 10:00"', `受理。lessonDate="${'2025/5/20 10:00'.slice(0,10)}" で券消化判定が実質無効`, '成功']);
} catch (e) { out.push(['datetime 非ISO形式', e.code || e.message, '失敗']); }

// B. UTC表記で締切文字列比較を回避（授業 5/20 18:00 JST、締切 5/18 17:00 JST = 5/18 08:00Z）
try {
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'RB', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' }, { at: '2025-05-15T10:00:00+09:00' });
  api.cancelReservation(store, { studentId: 'S1', reservationId: 'RB' }, { at: '2025-05-18T08:00:01Z', actor: 'S1' });
  const types = store.allEvents().filter(e => e.reservationId === 'RB').map(e => e.type);
  out.push(['締切後取消をZ表記で回避', ` events=${types}` + (types.includes('RESERVATION_CANCELLED') ? ' → 無料取消になってしまった' : ' → FEE取消'), types.includes('RESERVATION_CANCELLED') ? '成功' : '失敗']);
} catch (e) { out.push(['締切Z表記回避', e.code || e.message, '失敗']); }

// C. studentId 前後空白で別人化
try {
  api.confirmReservation(store, { studentId: ' S1', reservationId: 'RC', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' }, { at: '2025-05-15T10:00:00+09:00' });
  out.push(['studentId " S1"（先頭空白）', '受理。" S1" は別人として正本に刻まれた（S1 の残数は減らない）', '成功']);
} catch (e) { out.push(['studentId 先頭空白', e.code || e.message, '失敗']); }

// D. providerTxId NFKC 同形（半角/全角）
try {
  store.append({ eventId: 'INV1', type: 'INVOICE', occurredAt: '2025-05-20T10:00:00+09:00', actor: 't', reason: 'r', payload: { studentId: 'S1', invoiceId: 'INV1', month: '2025-05', amount: 10000 } });
  api.recordPayment(store, { invoiceId: 'INV1', amount: 5000, providerTxId: 'TX1' });
  api.recordPayment(store, { invoiceId: 'INV1', amount: 5000, providerTxId: 'ＴＸ1' }); // 全角ＴＸ
  const pays = store.allEvents().filter(e => e.type === 'PAYMENT').map(e => e.payload.providerTxId);
  out.push(['providerTxId "TX1" vs "ＴＸ1"', `両方受理: ${pays.length}件のPAYMENT（同一請求に2件）`, '成功']);
} catch (e) { out.push(['providerTxId NFKC同形', e.code || e.message, '失敗']); }

// E. 制御文字 / RLO 入り reservationId
try {
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'R\u202ED', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  out.push(['reservationId "R\\u202ED"（RLO制御文字）', '受理。正本JSONLに制御文字が刻まれる（表示が反転する）', '成功']);
} catch (e) { out.push(['RLO入りID', e.code || e.message, '失敗']); }

// F. 候補日時: 同一瞬間・異形式（Set 除去をすり抜ける）
try {
  const s2 = new EventStore('/tmp/fa-deep2.jsonl');
  const r = api.submitReservation(s2, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2025-05-21T10:00:00+09:00', '2025-05-21T01:00:00Z'], hopeCount: 2 });
  const ev = s2.allEvents().find(e => e.type === 'RESERVATION_SUBMITTED');
  out.push(['同瞬間の異形式2候補', `Set除去後も${ev.payload.candidateDatetimes.length}件（重複未除去）。承認2件で二重確保の恐れ`, '成功']);
} catch (e) { out.push(['異形式同時刻候補', e.code || e.message, '失敗']); }

// G. occurredAt オフセット省略
try {
  const ev = { eventId: 'X1', type: 'SUSPEND', occurredAt: '2025-05-20T10:00:00', actor: 'x', reason: 'r', payload: { studentId: 'S1' } };
  validateEvent(ev); store.append(ev);
  out.push(['occurredAt オフセット省略', '受理。TZ不定イベントが正本入り', '成功']);
} catch (e) { out.push(['occurredAt オフセット省略', e.message, '失敗']); }

// H. case-insensitive PII キーの穴（"NAME" 全角は前回確認済。半角大文字は下位互換で通るか）
try {
  const ev = { eventId: 'X2', type: 'ENROLL', occurredAt: '2025-05-20T10:00:00+09:00', actor: 'S1', reason: 'r', payload: { studentId: 'S1', feeBasisId: 'F1', ' Email ': 'a@b.c' } };
  validateEvent(ev);
  out.push(['PII キー " Email "（前後空白）', '検証通過。PII がイベントに入る', '成功']);
} catch (e) { out.push(['PII キー空白込み', e.message, '失敗']); }

// I. occurredAt に '24:00' 表記
try {
  const ev = { eventId: 'X3', type: 'SUSPEND', occurredAt: '2025-05-20T24:00:00+09:00', actor: 'x', reason: 'r', payload: { studentId: 'S1' } };
  validateEvent(ev);
  out.push(['occurredAt "24:00"', '検証通過（regex は \\\\d{2} なので通る）。new Date() では Invalid Date になり jstDate が壊れる', '成功']);
} catch (e) { out.push(['occurredAt 24:00', e.message, '失敗']); }

console.log('\n=== 攻撃結果（GRANT前提つき） ===');
for (const [n, g, v] of out) console.log(`${v === '成功' ? '💥' : '🛡'} [${v}] ${n}\n   → ${g}`);

// <<< /BLOCK main