// >>> BLOCK header type=header
'use strict';
// 虚無攻撃 ラウンド3 — 存在しないもの・ゼロ・複数・冪等性
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore, newEventId } = require('../../src/events/store');
const api = require('../../src/api');
const { projectBooking } = require('../../src/projections/booking');
const { validateEvent } = require('../../src/events/schema');

const results = [];
// <<< /BLOCK header
// >>> BLOCK atk type=function
function atk(name, fn) {
  try {
    const r = fn();
    results.push({ name, ok: false, note: typeof r === 'string' ? r : JSON.stringify(r)?.slice(0, 300) });
  } catch (e) {
    results.push({ name, ok: true, note: `${e.code || ''} ${e.message}`.slice(0, 200) });
  }
}
// <<< /BLOCK atk
// >>> BLOCK t0 type=function
function t0() { return '2025-05-20T10:00:00+09:00'; }
// <<< /BLOCK t0
// >>> BLOCK tmp type=function
function tmp(name) { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vb-')), name); }
// <<< /BLOCK tmp
// >>> BLOCK baseStore type=function
function baseStore(file) {
  const s = new EventStore(file);
  s.append({ eventId: 'E1', type: 'ENROLL', occurredAt: t0(), actor: 'system', reason: '入会', payload: { studentId: 's1', feeBasisId: 'f1' } });
  s.append({ eventId: 'E2', type: 'GRANT', occurredAt: t0(), actor: 'teacher', reason: '付与', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1', expiresAt: '2025-12-31' } });
  return s;
}
// <<< /BLOCK baseStore
// >>> BLOCK section_5 type=module

// A1: 空JSONLファイル（存在するが空）の読み込み
atk('A1 空JSONLファイル読込', () => {
  const f = tmp('empty.jsonl');
  fs.writeFileSync(f, '');
  const s = new EventStore(f);
  return s.count === 0 ? 'FELL: count=0 で正常初期化（壊れず。壊れろ系としては失敗だが区別は曖昧）' : 'count=' + s.count;
});

// A2: 破損行（空文字列とnullの中間: 不正JSON断片）を含むJSONL
atk('A2 破損JSONL行でコンストラクタ爆死', () => {
  const f = tmp('broken.jsonl');
  fs.writeFileSync(f, JSON.stringify({ eventId: 'E1', type: 'ENROLL', occurredAt: t0(), actor: 'x', reason: 'r', payload: { studentId: 's1', feeBasisId: 'f1' } }) + '\n{broken json\n');
  new EventStore(f);
  return 'FELL: 破損行で SyntaxError も何も出ず読めた？→';
});

// A3: 破損だが JSON としては妥当な行（null / 数値 / 空オブジェクト）
atk('A3 JSONL行が null', () => {
  const f = tmp('nullline.jsonl');
  fs.writeFileSync(f, 'null\n');
  const s = new EventStore(f);
  return 'FELL: null行が静かにindexされた count=' + s.count + ' first=' + JSON.stringify(s.allEvents()[0]);
});
atk('A3b JSONL行が 42 / "str" / {}', () => {
  const f = tmp('scalars.jsonl');
  fs.writeFileSync(f, '42\n"str"\n{}\n');
  const s = new EventStore(f);
  return `FELL: count=${s.count} ev0=${JSON.stringify(s.allEvents()[0])} ev2=${JSON.stringify(s.allEvents()[2])}`;
});

// A4: 読み込み時は再検証しない → 破損イベントが投影へ直行
atk('A4 検証不能イベントが正本を通って投影へ', () => {
  const bad = { eventId: 'X', type: 'RESERVATION_CONFIRMED', occurredAt: 'not-iso', actor: '', reason: '', payload: { datetime: null, minutes: '60' } };
  const f = tmp('novalidate.jsonl');
  fs.writeFileSync(f, JSON.stringify(bad) + '\n');
  const s = new EventStore(f);
  const view = projectBooking(s.allEvents());
  return 'FELL: occurredAt="not-iso"・datetime=null の予約が投影され reservations=' + JSON.stringify(Object.keys(view.reservations));
});

// A5: validateEvent(null) / undefined / 配列 / 数値
atk('A5 validateEvent(null|undefined|[1]|42|"x")', () => {
  for (const v of [null, undefined, [1], 42, 'x']) validateEvent(v);
  return 'FELL: 全部通った';
});

// A6: payload の数値フィールドに NaN / Infinity / -1 / 1e15（schema は typeof のみ検査）
atk('A6 GRANT minutes=NaN/Infinity/-1', () => {
  const f = tmp('nan.jsonl');
  const s = new EventStore(f);
  for (const minutes of [NaN, Infinity, -1, 1e15]) {
    s.append({ eventId: 'E' + minutes, type: 'GRANT', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's1', minutes, grantId: 'g' + minutes, feeBasisId: 'f1' } });
  }
  const v = projectBooking(s.allEvents());
  return `FELL: NaN/Infinity/-1/1e15 の券が4枚通過 tickets=${v.ticketList.length} minutes0=${v.ticketList[0].minutes} minutes1=${v.ticketList[1].minutes} minutes2=${v.ticketList[2].minutes}`;
});

// A7: commit([]) — ゼロイベントコミット
atk('A7 commit(store, []) が静かに ok', () => {
  const s = baseStore(tmp('a7.jsonl'));
  const r = api.buildView ? null : null;
  const mod = require('../../src/api');
  const res = mod.commit ? mod.commit(s, []) : 'no-commit-export';
  return res && res.ok ? 'FELL: commit([]) → {ok:true} ゼロ件書き込みが成功扱い' : JSON.stringify(res);
});

// A8: 複数ドラフトの2件目だけ既存（commit がバッチ全体を idempotent 扱いにする）
atk('A8 バッチ片方既存で全体が無視される', () => {
  const s = baseStore(tmp('a8.jsonl'));
  const fresh = { eventId: 'FRESH-1', type: 'SUSPEND', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's1' } };
  const already = { eventId: 'E1', type: 'ENROLL', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's1', feeBasisId: 'f1' } };
  const mod = require('../../src/api');
  const r = mod.commit(s, [already, fresh]);
  return r.idempotent ? 'FELL: fresh(FRESH-1)を含むバッチが idempotent:true で丸ごと捨てられた' : JSON.stringify(r).slice(0, 120);
});

// A9: 同一バッチ内で同じ eventId を2度（冪等性・部分書き込み）
atk('A9 同一eventId2度入りバッチで部分書き込み', () => {
  const s = new EventStore(tmp('a9.jsonl'));
// <<< /BLOCK section_5
// >>> BLOCK d type=function
  const d = () => ({ eventId: 'DUP-1', type: 'SUSPEND', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's1' } });
// <<< /BLOCK d
// >>> BLOCK footer type=footer
  const mod = require('../../src/api');
  try {
    mod.commit(s, [d(), d()]);
    return 'FELL: 重複2件が両方通った';
  } catch (e) {
    const after = new EventStore(s.filePath);
    return s.count === 1 ? `FELL: 1件目だけ書かれた部分書き込み（append-only正本に断片） count=${s.count} err=${e.message.slice(0,60)}` : `ok: ロールバック？ inMemory=${s.count} file=${after.count}`;
  }
});

// A10: recordPayment — 存在しない請求 + 既使用 providerTxId → 冪等成功が先に勝つ
atk('A10 存在しない請求への冪等短絡', () => {
  const f = tmp('a10.jsonl');
  const s = baseStore(f);
  const mod = require('../../src/api');
  mod.recordPayment(s, { invoiceId: 'inv-x', amount: 100, providerTxId: 'TX-1' }, { at: t0() });
  const r = mod.recordPayment(s, { invoiceId: 'DOES-NOT-EXIST', amount: 100, providerTxId: 'TX-1' }, { at: t0() });
  return r.idempotent ? 'FELL: 存在しない請求への入金要求が冪等成功(idempotent:true)として握り潰し' : JSON.stringify(r).slice(0, 100);
});

// A11: 存在しない生徒の残数照会 vs 空の生徒 — 区別なし
atk('A11 幽霊生徒の残数 = 空オブジェクト', () => {
  const s = baseStore(tmp('a11.jsonl'));
  const ghost = api.getRemaining(s, 'ghost-student');
  const empty = api.getRemaining(s, 's1-empty-holder');
  return ghost.remaining && JSON.stringify(ghost.remaining) === '{}' ? 'FELL: 幽霊生徒も券ゼロ生徒も {ok:true, remaining:{}} で全く同じ応答（区別不能）' : JSON.stringify(ghost);
});

// A12: candidateDatetimes 10^6 件
atk('A12 候補100万件の申請', () => {
  const s = new EventStore(tmp('a12.jsonl'));
  const dt = new Array(1e6).fill('2025-06-01T10:00:00+09:00');
  const t = Date.now();
  const r = api.submitReservation(s, { studentId: 's1', submissionId: 'sub-1', candidateDatetimes: dt, hopeCount: 1 }, { at: t0() });
  const ms = Date.now() - t;
  return `FELL: 100万候補(重複全て同一)が受理されました ms=${ms} →file=${fs.statSync(s.filePath).size}B`;
});

// A13: 10^6 イベントのリプレイ
atk('A13 イベント100万件リプレイ性能', () => {
  const events = [];
  for (let i = 0; i < 1e6; i++) {
    events.push({ eventId: 'X' + i, type: i % 3 === 0 ? 'GRANT' : 'SLOT_GENERATED', occurredAt: t0(), actor: 't', reason: 'r', payload: i % 3 === 0 ? { studentId: 's' + i, minutes: 60, grantId: 'g' + i, feeBasisId: 'f' } : { studentId: 's' + i, date: '2025-06-01', time: '10:00', monthNth: 1 } });
  }
  const t = Date.now();
  projectBooking(events);
  return `FELL(OOB): projectBooking 100万件 ${Date.now() - t}ms で完走（耐えた）`;
});

// A14: 同じ操作の二度打ち — cancelReservation 二連打
atk('A14 cancelReservation 二連打（冪等キー同一）', () => {
  const s = baseStore(tmp('a14.jsonl'));
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-06-10T10:00:00+09:00' }, { at: t0() });
  const opt = { at: t0() };
  const r1 = api.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, opt);
  const r2 = api.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, opt);
  return r1.ok && r2.ok && r2.idempotent ? 'ok: 二度打ちは idempotent:true' : JSON.stringify({ r1, r2 }).slice(0, 150);
});

// A15: 締切境界ゼロ距離 — 17:00:00.000 ちょうど
atk('A15 締切ちょうど17:00:00.000 の取消', () => {
  const s = baseStore(tmp('a15.jsonl'));
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-06-10T10:00:00+09:00' }, { at: t0() });
  // 授業2日前=2025-06-08 17:00 JST
  const r = api.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, { at: '2025-06-08T17:00:00.001+09:00' });
  const type = r.events[0] && r.events[0].type;
  return type === 'RESERVATION_CANCELLED_FEE' ? 'FELL: 17:00.001 で即 CANCELLED_FEE（1ミリ秒で1回分消化。境界の余裕は仕様黙認）' : 'type=' + type;
});

// A16: idempotencyKey に空文字列 / undefined / null
atk('A16 idempotencyKey null は黙って無視', () => {
  const s = new EventStore(tmp('a16.jsonl'));
  s.append({ eventId: 'E1', type: 'SUSPEND', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's1' }, idempotencyKey: null });
  s.append({ eventId: 'E2', type: 'SUSPEND', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's2' }, idempotencyKey: null });
  return 'FELL: idempotencyKey:null が2件とも通過（nullは「キー無し」扱い。空文字列は拒否されるのに一貫しない）';
});

// A17: reason 空文字列拒否の裏をかく空白のみ
atk('A17 reason="   "（空白のみ）', () => {
  validateEvent({ eventId: 'E1', type: 'SUSPEND', occurredAt: t0(), actor: 't', reason: '   ', payload: { studentId: 's1' } });
  return 'FELL: 空白のみ reason が通過（「空文字不可」の精神を空洞化）';
});

// A18: 重複 candidateDatetimes で hopeCount が実質不成立
atk('A18 重複候補で hopeCount>実質候補数', () => {
  const s = new EventStore(tmp('a18.jsonl'));
  const r = api.submitReservation(s, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'], hopeCount: 3 }, { at: t0() });
  return r.ok ? 'FELL: 実質1候補なのに hopeCount:3 が通る（重複統合後に検査しない）' : 'ok';
});

// A19: 撤回済み申請への 二度withdraw
atk('A19 撤回二連打', () => {
  const s = new EventStore(tmp('a19.jsonl'));
  api.submitReservation(s, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-06-01T10:00:00+09:00'], hopeCount: 1 }, { at: t0() });
  const o = { at: t0() };
  api.withdrawCandidate(s, { studentId: 's1', submissionId: 'sub1', candidateId: 'sub1-c1' }, o);
  const r = api.withdrawCandidate(s, { studentId: 's1', submissionId: 'sub1', candidateId: 'sub1-c1' }, o);
  return r.ok && r.idempotent ? 'ok: 二度目は idempotent' : JSON.stringify(r).slice(0, 100);
});

// A20: EventStore ファイルパスがディレクトリ / 存在しない親ディレクトリ
atk('A20 filePathがディレクトリ', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-dir-'));
  const store = new EventStore(dir); // 存在するディレクトリを指定
  store.append({ eventId: 'E1', type: 'SUSPEND', occurredAt: t0(), actor: 't', reason: 'r', payload: { studentId: 's1' } });
  return 'FELL: ディレクトリをJSONLとして読めている？';
});

for (const r of results) console.log(`${r.ok ? '[HIT ]' : '[miss]'} ${r.name}\n        ${r.note}`);

// <<< /BLOCK footer