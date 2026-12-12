// >>> BLOCK header type=header
// Nullborn 攻撃 — 実行証跡つき
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { EventStore } = require('../src/events/store.js');
const api = require('../src/api.js');

let pass = [], fail = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nullborn-'));

// <<< /BLOCK header
// >>> BLOCK fresh type=function
function fresh(jsonl) {
  const f = path.join(tmp, `ev-${Math.random().toString(36).slice(2)}.jsonl`);
  if (jsonl !== undefined) fs.writeFileSync(f, jsonl);
  return f;
}
// <<< /BLOCK fresh
// >>> BLOCK attempt type=function
function attempt(name, fn) {
  try { const r = fn(); fail.push(`${name}: 破れず → ${JSON.stringify(r).slice(0,120)}`); }
  catch (e) { pass.push(`${name}: → ${e.constructor.name}: ${String(e.message).slice(0,100)}`); }
}
// <<< /BLOCK attempt
// >>> BLOCK section_3 type=module

// V1: 空ファイル(0バイト) — 「存在するが空」
attempt('V1 空ファイル load+getRemaining', () => {
  const s = new EventStore(fresh(''));
  return api.getRemaining(s, 'S1');
});
// V2: 空白・空行のみのファイル
attempt('V2 空行/空白のみ', () => {
  const s = new EventStore(fresh('\n\n   \n\t\n'));
  return s.count;
});
// V3: 正本に "null" 行
attempt('V3 正本に null 行', () => { new EventStore(fresh('null\n')); });
// V4: 正本に "{}"（eventId 無しオブジェクト）
attempt('V4 正本に {} 行', () => {
  const f = fresh('{}\n'); const s = new EventStore(f);
  return s.allEvents().map(e => e.eventId);
});
// V5: 正本内の同一 eventId 重複行（二重記録）
attempt('V5 正本内 eventId 重複', () => {
  const line = JSON.stringify({ eventId:'E1', type:'TICKET_GRANTED', occurredAt:'2025-05-01T00:00:00+09:00', actor:'x', reason:'r', payload:{ studentId:'S1', minutes:60 } });
  const f = fresh(line + '\n' + line + '\n');
  const s = new EventStore(f);
  return s.count; // 2 なら二重計上
});
// V6: 正本内の同一 idempotencyKey 重複行
attempt('V6 正本内 idemKey 重複', () => {
  const line = JSON.stringify({ eventId:'E1', type:'PAYMENT', occurredAt:'2025-05-01T00:00:00+09:00', actor:'x', reason:'r', idempotencyKey:'TX1', payload:{ invoiceId:'I1', amount:100, providerTxId:'TX1' } });
  const f = fresh(line + '\n' + line.replace('E1','E2') + '\n');
  const s = new EventStore(f);
  return s.count;
});
// V7: payload null で API 呼び出し（reqStr が TypeError を吐くか）
attempt('V7 submitReservation(store, null)', () => {
  const s = new EventStore(fresh());
  api.submitReservation(s, null, { at: '2025-05-20T10:00:00+09:00' });
});
// V8: candidateDatetimes 10^6 件
attempt('V8 候補 10^6 件', () => {
  const s = new EventStore(fresh());
  const arr = Array.from({length:1e6}, (_,i)=>`2025-06-${String((i%28)+1).padStart(2,'0')}T10:00:00+09:00`);
  const r = api.submitReservation(s, { studentId:'S1', submissionId:'SUB1', candidateDatetimes: arr, hopeCount: 1 }, { at:'2025-05-20T10:00:00+09:00' });
  return { ok:r.ok, bytes: fs.statSync(s.filePath).size };
});
// V9: 同一 commit バッチ内の eventId 重複（部分書き込み）
attempt('V9 バッチ内重複 → 部分書き込み', () => {
  const s = new EventStore(fresh());
// <<< /BLOCK section_3
// >>> BLOCK d type=function
  const d = (id, key) => ({ eventId:id, type:'TICKET_GRANTED', occurredAt:'2025-05-01T00:00:00+09:00', actor:'x', reason:'r', ...(key?{idempotencyKey:key}:{}), payload:{ studentId:'S1', minutes:60 } });
// <<< /BLOCK d
// >>> BLOCK section_5 type=module
  try { api.commit(s, [d('A1'), d('A1')]); } catch(e) { return { thrown: e.message.slice(0,50), diskCount: fs.readFileSync(s.filePath,'utf8').trim().split('\n').length }; }
});
// V10: バッチ内 idempotencyKey 重複
attempt('V10 バッチ内冪等キー重複', () => {
  const s = new EventStore(fresh());
// <<< /BLOCK section_5
// >>> BLOCK d_2 type=function
  const d = (id, key) => ({ eventId:id, type:'TICKET_GRANTED', occurredAt:'2025-05-01T00:00:00+09:00', actor:'x', reason:'r', idempotencyKey:key, payload:{ studentId:'S1', minutes:60 } });
// <<< /BLOCK d_2
// >>> BLOCK section_7 type=module
  try { api.commit(s, [d('B1','K1'), d('B2','K1')]); } catch(e) { return { thrown: e.message.slice(0,60), disk: fs.readFileSync(s.filePath,'utf8').trim().split('\n').length }; }
});
// V11: commit バッチ「既存1件+新規1件」→ 新規が無音脱落
attempt('V11 バッチ既存混在で新規脱落', () => {
  const s = new EventStore(fresh());
// <<< /BLOCK section_7
// >>> BLOCK d_3 type=function
  const d = (id, key) => ({ eventId:id, type:'TICKET_GRANTED', occurredAt:'2025-05-01T00:00:00+09:00', actor:'x', reason:'r', idempotencyKey:key, payload:{ studentId:'S1', minutes:60 } });
// <<< /BLOCK d_3
// >>> BLOCK footer type=footer
  api.commit(s, d('C1','K1'));
  const r = api.commit(s, [d('C1','K1'), d('C2','K2')]); // 1つ目は既存→idempotent扱いでC2も無視されるか
  return { res:r, diskIds: fs.readFileSync(s.filePath,'utf8').trim().split('\n').length };
});
// V12: 生成済みでない存在しないファイルパス（ディレクトリ無し）
attempt('V12 存在しない深いパス', () => {
  const s = new EventStore(path.join(tmp, 'no','such','dir','ev.jsonl'));
  api.commit(s, { eventId:'Z1', type:'TICKET_GRANTED', occurredAt:'2025-05-01T00:00:00+09:00', actor:'x', reason:'r', payload:{ studentId:'S1', minutes:60 } });
  return fs.existsSync(s.filePath);
});
// V13: occurredAt / payload の省略（undefined で validateEvent を通るか）
attempt('V13 最小イベント(nullだらけ)', () => {
  const s = new EventStore(fresh());
  api.commit(s, { eventId:'N1', type:'TICKET_GRANTED', payload: null });
});

console.log('=== 成功した攻撃 ==='); pass.forEach(x=>console.log('- '+x));
console.log('=== 失敗（耐えた）==='); fail.forEach(x=>console.log('- '+x));
console.log(`成功 ${pass.length} / 失敗 ${fail.length}`);

// <<< /BLOCK footer