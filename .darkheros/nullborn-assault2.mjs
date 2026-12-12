// >>> BLOCK header type=header
// Nullborn assault — 虚無・ゼロ・複数・冪等攻撃
import { projectRemaining } from '../src/projections/remaining.js';
import { projectInvoicing, projectReceipts } from '../src/projections/invoicing.js';
import { EventStore, newEventId } from '../src/events/store.js';
import { commit, getRemaining, getMyReservations } from '../src/api.js';
import { EVENT_TYPES } from '../src/events/schema.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

const R = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
const rec = (name, obs, verdict) => R.push({ name, obs, verdict });
// <<< /BLOCK rec
// >>> BLOCK tmp type=function
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
// <<< /BLOCK tmp
// >>> BLOCK section_3 type=module

// A1: 空配列
let v = projectRemaining([]);
rec('projectRemaining(空配列)', JSON.stringify(v), Object.keys(v.byStudent).length === 0 ? '耐えた' : '壊れた');

// A2: null イベント列
try { projectRemaining(null); rec('projectRemaining(null)', 'throwしない', '耐えた?'); }
catch (e) { rec('projectRemaining(null)', `TypeError: ${e.message}`, '実装が間違っている(仕様黙秘)');

// A3: payload なしイベント
try {
  const v3 = projectRemaining([{ type: EVENT_TYPES.GRANT, occurredAt: '2025-01-01T00:00:00+09:00' }]);
  rec('GRANT(payload無し)', JSON.stringify(v3.byStudent), 'undefinedキー生成なら壊れ');
  console.log('A3 byStudent:', JSON.stringify(v3.byStudent));
} catch (e) { rec('GRANT(payload無し)', 'throw: ' + e.message, ''); }

// <<< /BLOCK section_3
// >>> BLOCK ev type=function
// A4: 同一 grantId で異なる minutes の GRANT 二重登録
const ev = (type, payload, i = 0) => ({ eventId: 'E' + i, type, occurredAt: '2025-01-01T00:00:0' + i + ':00+09:00', payload });
// <<< /BLOCK ev
// >>> BLOCK section_5 type=module
const v4 = projectRemaining([
  ev(EVENT_TYPES.GRANT, { grantId: 'g1', studentId: 's1', minutes: 60 }, 1),
  ev(EVENT_TYPES.GRANT, { grantId: 'g1', studentId: 's1', minutes: 120 }, 2),
]);
const keys4 = Object.values(v4.byStudent.s1 || {}).map((m) => Object.keys({}).concat()).flat();
console.log('A4 byStudent:', JSON.stringify(v4.byStudent));
rec('GRANT重複(同grantId異minutes)', JSON.stringify(v4.byStudent), '先着勝ち・2件目黙って無視なら仕様黙秘');

// <<< /BLOCK section_5
// >>> BLOCK inv type=function
// A5: PAYMENT providerTxId undefined の別請求2件
const inv = (id, amount) => ev(EVENT_TYPES.INVOICE, { invoiceId: id, studentId: 's1', month: '2025-01', amount }, id);
// <<< /BLOCK inv
// >>> BLOCK pay type=function
const pay = (invoiceId, amount, tx) => ev(EVENT_TYPES.PAYMENT, { invoiceId, amount, providerTxId: tx }, 'p' + invoiceId + amount);
// <<< /BLOCK pay
// >>> BLOCK footer type=footer
const v5 = projectInvoicing([inv('i1', 1000), inv('i2', 1000), pay('i1', 500, undefined), pay('i2', 500, undefined)]);
console.log('A5:', v5.byInvoice.i1.paidAmount, v5.byInvoice.i2.paidAmount);
rec('providerTxId欠如の入金が別請求でも冪等衝突', `i1=${v5.byInvoice.i1.paidAmount} i2=${v5.byInvoice.i2.paidAmount}`,
  v5.byInvoice.i2.paidAmount === 0 ? '壊れた: undefinedがseenTxで共有される' : '耐えた');

// A6: amount 0 の請求 + amount 0 の入金
const v6 = projectInvoicing([inv('i0', 0), pay('i0', 0, 'tx0')]);
rec('amount=0請求+0入金', `status=${v6.byInvoice.i0.status}`, 'paid即時ならゼロ金額耐性の仕様黙秘');

// A7: amount undefined → NaN
const v7 = projectInvoicing([inv('i3', undefined), pay('i3', 300, 'tx3')]);
console.log('A7 paidAmount:', v7.byInvoice.i3.paidAmount);
rec('INVOICE.amount欠如', `paidAmount=${v7.byInvoice.i3.paidAmount} status=${v7.byInvoice.i3.status}`,
  Number.isNaN(v7.byInvoice.i3.paidAmount) ? '壊れた: NaN汚染' : '耐えた');

// A8: 10^6 GRANT の投影時間
{
  const big = [];
  for (let i = 0; i < 1e6; i++) big.push({ eventId: 'x' + i, type: EVENT_TYPES.GRANT, occurredAt: '2025-01-01T00:00:00+09:00', payload: { grantId: 'g' + i, studentId: 's' + (i % 1000), minutes: 60 } });
  const t0 = Date.now();
  const vb = projectRemaining(big);
  const dt = Date.now() - t0;
  rec('10^6イベント投影', `${dt}ms, students=${Object.keys(vb.byStudent).length}`, dt > 5000 ? '重い' : '許容');
}

// B1: commit([]) 空ドラフト
{
  const dir = tmp();
  const store = new EventStore(path.join(dir, 'ev.jsonl'));
  const r = commit(store, []);
  rec('commit(空配列)', JSON.stringify(r), r.ok && r.events.length === 0 ? 'ok扱い(仕様黙秘)' : '');
}

// B2: commit 複数件の2件目が無効 → 部分書き込み(非原子性)
{
  const dir = tmp();
  const store = new EventStore(path.join(dir, 'ev.jsonl'));
  const good = { eventId: newEventId(), type: EVENT_TYPES.GRANT, occurredAt: '2025-01-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { grantId: 'g', studentId: 's', minutes: 60 } };
  const bad = { eventId: newEventId(), type: '存在しない型', occurredAt: '2025-01-01T00:00:00+09:00', payload: {} };
  let threw = false;
  try { commit(store, [good, bad]); } catch (e) { threw = true; }
  rec('commit複数件2件目無効→部分append', `throw=${threw} store.count=${store.count} 再起動後も残るか確認`,
    store.count === 1 ? '壊れた: 非原子(1件目のみ永続化)' : '耐えた');
  const store2 = new EventStore(path.join(dir, 'ev.jsonl'));
  console.log('B2 再読込 count:', store2.count);
}

// B3: commit 同一呼び出し内 eventId 重複
{
  const dir = tmp();
  const store = new EventStore(path.join(dir, 'ev.jsonl'));
  const d = { eventId: 'DUP1', type: EVENT_TYPES.GRANT, occurredAt: '2025-01-01T00:00:00+09:00', payload: { grantId: 'g', studentId: 's', minutes: 60 } };
  let threw = false;
  try { commit(store, [d, { ...d }]); } catch (e) { threw = true; }
  rec('commit同一呼び出し内eventId重複', `throw=${threw} count=${store.count}`,
    threw && store.count === 1 ? '壊れた: 部分書き込み' : threw ? 'throwするが1件目は書かれた?' : '耐えた');
}

// B4: 破損JSONL（最終行切断）でストア再構築
{
  const dir = tmp();
  const f = path.join(dir, 'ev.jsonl');
  fs.writeFileSync(f, JSON.stringify({ eventId: 'A1', type: EVENT_TYPES.GRANT, occurredAt: '2025-01-01T00:00:00+09:00', payload: {} }) + '\n{"eventId":"A2"');
  try { new EventStore(f); rec('切断JSONL読込', 'throwしない', '耐えた?'); }
  catch (e) { rec('切断JSONL読込', `SyntaxError: 起動不能`, '壊れた: 1行の破損で全システム起動不能(仕様黙秘)'); }
}

// B5: 空ファイル
{
  const dir = tmp();
  const f = path.join(dir, 'ev.jsonl');
  fs.writeFileSync(f, '');
  try { const s = new EventStore(f); rec('空ファイル読込', `count=${s.count}`, s.count === 0 ? '耐えた' : ''); }
  catch (e) { rec('空ファイル読込', 'throw: ' + e.message, '壊れた'); }
}

// B6: RESERVE を存在しない grantId に打つ（残数側は黙って無視）
{
  const v8 = projectRemaining([ev(EVENT_TYPES.RESERVE, { grantId: '無い', reservationId: 'r1' }, 1)]);
  rec('RESERVE(存在しないgrantId)', JSON.stringify(v8.byStudent), '黙って無視 — 存在しない/空の区別なし(仕様黙秘)');
}

// B7: 同一 eventId だが payload が異なる append
{
  const dir = tmp();
  const store = new EventStore(path.join(dir, 'ev.jsonl'));
  const d1 = { eventId: 'X1', type: EVENT_TYPES.GRANT, occurredAt: '2025-01-01T00:00:00+09:00', payload: { grantId: 'g1', studentId: 's1', minutes: 60 } };
  const d2 = { ...d1, payload: { grantId: 'g2', studentId: 's2', minutes: 120 } };
  let msg = '';
  try { store.append(d1); store.append(d2); msg = '両方受理(!)'; }
  catch (e) { msg = '拒否: ' + e.message; }
  rec('同eventId異payload二度打ち', msg, msg.startsWith('拒否') ? '耐えた(内容不一致は検出しない)' : '壊れた');
}

// B8: getRemaining に存在しない生徒
{
  const dir = tmp();
  const store = new EventStore(path.join(dir, 'ev.jsonl'));
  const r = getRemaining(store, '存在しない生徒');
  rec('getRemaining(存在しない生徒)', JSON.stringify(r.remaining), Object.keys(r.remaining).length === 0 ? '耐えた(空 vs 未登録の区別なし)' : '');
}

for (const r of R) console.log(`\n### ${r.name}\n観測: ${r.obs}\n判定: ${r.verdict}`);

// <<< /BLOCK footer