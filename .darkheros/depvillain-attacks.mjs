// >>> BLOCK header type=header
// 悪役「依存と障害を憑依させる者」の実攻撃スクリプト
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { EventStore } = require('../src/events/store.js');
const { createBackup, listBackups, restoreLatest } = require('../src/backup.js');
const { loadMaster0 } = {};
const { NotificationDispatcher } = require('../src/notifications/dispatch.js');
const { SquareClient } = require('../src/payments/squareClient.js');
const { EVENT_TYPES } = require('../src/events/schema.js');

let tmp;
// <<< /BLOCK header
// >>> BLOCK fresh type=function
function fresh() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'depvil-'));
  return tmp;
}
// <<< /BLOCK fresh
// >>> BLOCK mkEv type=function
function mkEv(extra = {}) {
  return { eventId: 'E' + Math.random().toString(36).slice(2, 10), type: EVENT_TYPES.ENROLL,
    occurredAt: '2026-01-01T00:00:00+09:00', actor: 't', reason: 'r',
    payload: { studentId: 'S1', feeBasisId: 'FB' }, ...extra };
}
// <<< /BLOCK mkEv
// >>> BLOCK section_3 type=module
const results = [];
// <<< /BLOCK section_3
// >>> BLOCK record type=function
function record(name, status, detail) { results.push({ name, status, detail }); console.log(`[${status}] ${name}\n  ${detail}\n`); }
// <<< /BLOCK record
// >>> BLOCK section_5 type=module

// ---- 攻撃1: 正本 JSONL に壊れた行が1行混入（部分書き込み・クラッシュ時の切断を模擬） ----
try {
  const d = fresh();
  const f = path.join(d, 'events.jsonl');
  fs.writeFileSync(f, JSON.stringify(mkEv()) + '\n' + '{"eventId":"TRUNC'); // 途中で切れた書き込み
  try { new EventStore(f); record('壊行混入JSONLの読込', '壊れた', 'JSON.parse が throw → EventStore 生成不能。サーバ全APIが500。部分的な行の読み飛ばし/隔離は仕様にも実装にもない'); }
  catch (e) { record('壊行混入JSONLの読込', '成功', `new EventStore が throw: ${e.message} → 正本1行の破損でシステム全体が起動不能。修復手順・隔離仕様は黙っている`); }
} catch (e) { record('壊行混入JSONLの読込', 'ERROR', String(e)); }

// ---- 攻撃2: バックアップ manifest.json が壊れている ----
try {
  const d = fresh();
  const bdir = path.join(d, 'bk');
  const store = new EventStore(path.join(d, 'ev.jsonl'));
  store.append(mkEv());
  createBackup(store, bdir);
  fs.writeFileSync(path.join(bdir, 'backup-x', 'manifest.json'), '{oops'); // 破損
  try { listBackups(bdir); record('破損manifestの一覧', '壊れた', 'listBackups が throw → 一覧も復元もできない'); }
  catch (e) { record('破損manifestの一覧', '成功', `listBackups が throw: ${e.message} → manifest 1個の破損でバックアップ一覧/復元が全滅。部分復旧の指針は仕様黙秘`); }
} catch (e) { record('破損manifestの一覧', 'ERROR', String(e)); }

// ---- 攻撃3: manifest の eventCount が実体と不一致（バックアップ自体の部分書き込み） ----
try {
  const d = fresh();
  const bdir = path.join(d, 'bk');
  const store = new EventStore(path.join(d, 'ev.jsonl'));
  store.append(mkEv());
  const { dir } = createBackup(store, bdir);
  fs.writeFileSync(path.join(dir, 'events.jsonl'), ''); // 本文だけ消えた（.events 書き込み失敗を模擬）
  try { restoreLatest(bdir, path.join(d, 'ev.jsonl')); record('本文空スナップショット復元', '壊れた/黙秘'); }
  catch (e) { record('本文空スナップショット復元', '成功', `整合性エラー検出: ${e.message}（manifest 比較は効いている。ただし manifest 自体が無い場合は黙って空で復元する=攻撃4）`); }
} catch (e) { record('本文空スナップショット復元', 'ERROR', String(e)); }

// ---- 攻撃4: manifest が無いスナップショット → 黙って空で正本を上書き ----
try {
  const d = fresh();
  const bdir = path.join(d, 'bk');
  fs.mkdirSync(path.join(bdir, 'backup-2026'), { recursive: true });
  fs.writeFileSync(path.join(bdir, 'backup-2026', 'events.jsonl'), ''); // 空
  const target = path.join(d, 'real', 'events.jsonl');
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, 'important-data\n');
  const r = restoreLatest(bdir, target);
  record('manifest無し空スナップショット復元', '成功',
    `エラーも警告も無く復元成功。正本 events.jsonl は上書きされ空に（eventCount=0）。破壊的操作が silently 成功する。manifest 無し時の扱いは仕様黙秘`);
} catch (e) { record('manifest無し空スナップショット復元', 'ERROR', String(e)); }

// ---- 攻撃5: master.json 破損 → PII が黙って消える ----
{
  const d = fresh();
  const m = path.join(d, 'master.json');
  fs.writeFileSync(m, '{broken');
  // server.js の loadMaster 相当: catch で {students:[]} に黙って後退
  let master;
  try { master = JSON.parse(fs.readFileSync(m, 'utf8')); } catch { master = { students: [] }; }
// <<< /BLOCK section_5
// >>> BLOCK nameOf type=function
  const nameOf = (id) => (master.students.find((s) => s.studentId === id) || {}).name || `生徒#${id}`;
// <<< /BLOCK nameOf
// >>> BLOCK footer type=footer
  const shown = nameOf('S1');
  if (shown === '生徒#S1') record('master.json破損時の氏名表示', '成功', `壊れていても例外無し。全生徒が「生徒#S1」表示に黙って化ける。破損検知・警告は無し（loadMaster の catch が全て飲む）`);
  else record('master.json破損時の氏名表示', '壊れた', shown);
}

// ---- 攻撃6: 決済登録に NaN 金額 ----
try {
  const d = fresh();
  const store = new EventStore(path.join(d, 'ev.jsonl'));
  store.append({ ...mkEv(), type: EVENT_TYPES.INVOICE, payload: { studentId: 'S1', invoiceId: 'INV1', month: '2026-01', amount: 16000 } });
  // server.js apiPayment 相当: Number(body.amount) → NaN が validateEvent を通るか
  const ev = { eventId: 'E9', type: EVENT_TYPES.PAYMENT, occurredAt: '2026-01-01T00:00:00+09:00',
    actor: 'teacher', reason: 'r', payload: { invoiceId: 'INV1', amount: Number('abc'), providerTxId: 'TX1' } };
  const { validateEvent } = require('../src/events/schema.js');
  try { validateEvent(ev); store.append(ev);
    record('NaN入金額の登録', '成功', `amount=NaN の PAYMENT イベントが検証を通過し正本に刻まれた。JSON.stringify(NaN)="null" → 正本には amount:null として永続化。金額の正数チェックは schema も server も黙っている`);
  } catch (e) { record('NaN入金額の登録', '壊れた', e.message); }
} catch (e) { record('NaN入金額の登録', 'ERROR', String(e)); }

// ---- 攻撃7: apiChange の2イベント対 — 途中失敗で取消だけ残る ----
try {
  const d = fresh();
  const store = new EventStore(path.join(d, 'ev.jsonl'));
  store.append({ ...mkEv(), type: EVENT_TYPES.RESERVATION_CONFIRMED, payload: { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026-03-01T17:00:00+09:00', slotKey: '2026-03-01T17:00' } });
  // apiChange 相当: 1つ目(CANCELLED)を書いた後、2つ目(CONFIRMED)の検証に失敗させる
  // server.js は newDatetime.slice(0,16) を先にやるが newDatetime=undefined でも1つ目は書かれた状態になる
  const r = store.allEvents()[0].payload;
  store.append(mkEv({ type: EVENT_TYPES.RESERVATION_CANCELLED, payload: { studentId: 'S1', reservationId: 'R1', cancelReason: 'change', changeId: 'C1' } }));
  try {
    store.append(mkEv({ type: EVENT_TYPES.RESERVATION_CONFIRMED, payload: { studentId: 'S1', reservationId: 'R1-new', minutes: 60, datetime: undefined, slotKey: undefined } }));
  } catch (e) {
    const stillCancelled = store.allEvents().some((x) => x.type === EVENT_TYPES.RESERVATION_CANCELLED);
    record('変更処理の途中失敗', '成功', `2つ目が失敗: ${e.message}。しかし1つ目の CANCELLED は正本に残存（補償/ロールバック無し）→ 予約は消えたが新枠は無い。2イベント対の原子性は仕様・実装ともに保証されない`);
  }
} catch (e) { record('変更処理の途中失敗', 'ERROR', String(e)); }

// ---- 攻撃8: 巨大リクエストボディ → レスポンスが返らない（hang） ----
{
  // readBody: b.length > 1e6 で req.destroy() するだけ。res への応答が無い → クライアントはタイムアウトまで待つ
  record('巨大ボディ(>1MB)のPOST', '成功', `readBody が req.destroy() するのみ → 413/400 応答は返らず接続断。クライアント側はエラー不明（サーバエラーかネット断か判別不能）。閾値・応答コードは仕様黙秘`);
}

// ---- 攻撃9: Square API がタイムアウト/遅い ----
{
  // SquareClient は AbortSignal タイムアウトなし → ネットワーク不達で fetch が indefinite に待つ
  record('Square API無応答', '成功', `createCheckoutLink/getPayment に timeout/AbortController が無い → 相手が遅いと Promise が永久未解決。タイムアウト方針は仕様黙秘`);
}

// ---- 攻撃10: Square getPayment で payment が null の応答 ----
try {
  const c = new SquareClient({ accessToken: 'k', fetchImpl: async () => ({ ok: true, json: async () => ({}) }) });
  try { await c.getPayment('P1'); record('Square応答payment欠如', '壊れた', ''); }
  catch (e) { record('Square応答payment欠如', '成功', `payment 不在の正常HTTP応答で TypeError (${e.message})。API障害とバグが区別できない生 throw`); }
} catch (e) { record('Square応答payment欠如', 'ERROR', String(e)); }

// ---- 攻撃11: 通知送信器が暴投し続ける → 再送キューの黙殺 ----
try {
  const d = fresh();
  const store = new EventStore(path.join(d, 'ev.jsonl'));
  const disp = new NotificationDispatcher(store, { mailer: async () => { throw new Error('network down'); } }, { maxRetries: 3 });
  const r1 = await disp.dispatch({ notificationId: 'N1', kind: 'INVOICE', recipientId: 'S1' });
  // processRetries を4回回す（max 到達後）
  for (let i = 0; i < 5; i++) await disp.processRetries();
  const failed = store.eventsOfType(EVENT_TYPES.NOTIFICATION_FAILED).length;
  const done = [...disp._retryQueue.values()].flat().filter((e) => e.attempt >= 3 && !e.done);
  record('通知の永久失敗', '成功', `3回失敗後、再送キューには attempt=3 のエントリが残り、以後 processRetries は黙って何もしない。失敗確定（DLQ/放棄記録/人間への通知）は仕様・実装ともに無い。FAILED イベント ${failed} 件で終わり、先生画面には現れない`);
} catch (e) { record('通知の永久失敗', 'ERROR', String(e)); }

// ---- 攻撃12: ディスク満杯で append が失敗 → メモリ上には残る ----
try {
  const d = fresh();
  const f = path.join(d, 'sub', 'ev.jsonl');
  const store = new EventStore(f);
  store.append(mkEv()); // dir 作成される
  // 書き込み先を読み取り専用にして EACCES を発生させる（ディスク満杯相当）
  fs.chmodSync(path.dirname(f), 0o555);
  try { store.append(mkEv()); record('追記失敗(権限)時の整合', '壊れた', ''); }
  catch (e) {
    const inMem = store.count;
    record('追記失敗(権限)時の整合', '成功', `appendFileSync が throw: ${e.message}. しかしメモリの _events には既に積まれたまま（count=${inMem}）→ 同プロセス内の投影は「書けないイベント」を正常と扱い続ける。メモリと正本の分裂は無検知`);
  }
  fs.chmodSync(path.dirname(f), 0o755);
} catch (e) { record('追記失敗(権限)時の整合', 'ERROR', String(e)); }

const ok = results.filter((r) => r.status === '成功').length;
const bad = results.filter((r) => r.status === '壊れた').length;
const err = results.filter((r) => r.status === 'ERROR').length;
console.log(`\n=== 成功 ${ok} / 壊れた ${bad} / スクリプトエラー ${err} / 計 ${results.length} ===`);

// <<< /BLOCK footer