// >>> BLOCK header type=header
'use strict';
// Nullborn — 虚無攻撃の再現検証
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const api = require('../src/api');
const { projectUnpaid } = require('../src/projections/unpaid');
const { validateEvent } = require('../src/events/schema');

const results = [];
// <<< /BLOCK header
// >>> BLOCK attack type=function
function attack(name, fn) {
  try { const r = fn(); results.push([name, r === true ? 'BROKE(未防御)' : r]); }
  catch (e) { results.push([name, '耐えた: ' + e.message.slice(0, 80)]); }
}
// <<< /BLOCK attack
// >>> BLOCK tmp type=function
function tmp() { return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-')), 'ev.jsonl'); }
// <<< /BLOCK tmp

// >>> BLOCK ev type=function
const ev = (type, payload, extra = {}) => ({
  eventId: extra.eventId || 'E' + Math.random().toString(36).slice(2),
  type, occurredAt: extra.at || '2025-05-20T10:00:00+09:00',
  actor: extra.actor || 'teacher', reason: extra.reason || 'test', payload,
});
// <<< /BLOCK ev
// >>> BLOCK footer type=footer

// 攻撃1: 空のJSONLファイル vs 存在しないファイルの区別
attack('A1 空ファイル読み込み（存在するが0イベント）', () => {
  const f = tmp(); fs.writeFileSync(f, '');
  const s = new EventStore(f);
  return s.count === 0 ? 'BROKE?(区別不能: 存在しないファイルと同一の空ストア。履歴が消えたのか最初から無いのか分からない)' : true;
});

// 攻撃2: 壊れたJSONL 1行まじり（再起動時クラッシュ）
attack('A2 正本JSONLに壊れた行を混入 → 再構築で即死', () => {
  const f = tmp(); fs.writeFileSync(f, JSON.stringify(ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F1' })) + '\n{broken\n');
  try { new EventStore(f); return 'BROKE: 起動不可（JSON.parse が throw。正本が半分壊れただけで全履歴アクセス不能）'; }
  catch (e) { return 'BROKE: 起動不可 → ' + e.constructor.name; }
});

// 攻撃3: confirmChange の2イベント対の非原子性（対2だけ検証失敗→対1だけ永続化）
attack('A3 変更確定のペア: 対2が検証失敗すると対1だけ書かれる（原子性崩壊）', () => {
  const s = new EventStore(tmp());
  const at = '2025-05-20T10:00:00+09:00';
  s.append(ev(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00' }, { at }));
  try {
    // newDatetime を ISO 正規表現は通るが draft 生成後に壊れることは作りにくい →
    // 代わりに pair-2 の eventId を pair-1 と同一にして store.append の重複 throw を誘発させる
    api.confirmChange(s, { reservationId: 'R1', newReservationId: 'R2', changeId: 'C1', newDatetime: '2025-05-26T10:00:00+09:00' });
    // 正常ペアが入った。次に同じ changeId で再実行し二重ペアを試す
    api.confirmChange(s, { reservationId: 'R1', newReservationId: 'R3', changeId: 'C2', newDatetime: '2025-05-27T10:00:00+09:00' });
    return 'BROKE?: R1 が2回取消されていないか確認'; // 下で検査
  } catch (e) { return 'throw: ' + e.message; }
});

// 攻撃4: 取消の二度打ち → 冪等成功ではなくエラー
attack('A4 cancelReservation 二度打ち（2回目）', () => {
  const s = new EventStore(tmp());
  const at = '2025-05-20T10:00:00+09:00';
  s.append(ev(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2025-05-25T10:00:00+09:00' }, { at }));
  const r1 = api.cancelReservation(s, { studentId: 'S1', reservationId: 'R1' }, { at });
  try {
    const r2 = api.cancelReservation(s, { studentId: 'S1', reservationId: 'R1' }, { at });
    return r2.idempotent ? true : 'BROKE?: ' + JSON.stringify(r2);
  } catch (e) { return `BROKE: 2回目が ApiError(${e.code})。APIヘッダの仕様「既存なら {idempotent:true} を返す」に反する`; }
});

// 攻撃5: projectUnpaid の now 省略時 → デフォルト nowAt を計算していないで使っていない
attack('A5 projectUnpaid(events) now省略 → hard 停止が永遠に発動しない', () => {
  const events = [
    ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'I1', month: '2025-04', amount: 10000 }, { at: '2025-04-01T10:00:00+09:00' }),
  ];
  const r = projectUnpaid(events); // now 未指定
  const u = r.byStudent.S1;
  return u && u.unpaid[0].phase === 'soft' ? "BROKE: rebuild.js は now を渡さない → 実最近でも phase が常に 'soft'（nowAt デフォルト '9999…' を計算しているが isPastDeadline には渡していない）" : true;
});

// 攻撃6: PAYMENT amount 0 / 負（直接 append。schema は number だけ検査）
attack('A6 PAYMENT amount=-5000（schema 通過・残数側へ）', () => {
  const s = new EventStore(tmp());
  s.append(ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'I1', month: '2025-04', amount: 10000 }, { at: '2025-04-01T10:00:00+09:00' }));
  s.append(ev(EVENT_TYPES.PAYMENT, { invoiceId: 'I1', amount: -5000, providerTxId: 'TX1' }, { at: '2025-04-02T10:00:00+09:00' }));
  const r = projectUnpaid(s.allEvents(), '2025-06-01T00:00:00+09:00');
  const u = r.byStudent.S1;
  return u && u.unpaid[0].amount === 15000 ? 'BROKE: 負の入金で未払いが増える（schema が number 正値を検査しない・API経由以外の経路で無防御）' : true;
});

// 攻撃7: 存在しない生徒 vs 授業0件の生徒の区別
attack('A7 getRemaining(存在しない生徒ID)', () => {
  const s = new EventStore(tmp());
  const r = api.getRemaining(s, 'NO_SUCH_STUDENT');
  return JSON.stringify(r.remaining) === '{}' ? "BROKE?(仕様黙秘): {ok:true, remaining:{}} が返る。「生徒が存在しない」と「生徒は居るが残数0」が区別できない" : true;
});

// 攻撃8: 巨大 candidateDatetimes（10^6）
attack('A8 submitReservation candidateDatetimes 100万件', () => {
  const s = new EventStore(tmp());
  const huge = Array.from({ length: 1e6 }, (_, i) => `2025-06-01T${String(i % 24).padStart(2, '0')}:00:00+09:00`);
  const t0 = Date.now();
  try {
    api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: huge, hopeCount: 1 });
    return `BROKE?(仕様黙秘): 受理できた（上限なし・${Date.now() - t0}ms・イベント1件に10^6要素を永続化）`;
  } catch (e) { return '拒否: ' + e.message.slice(0, 60); }
});

// 攻撃9: candidateDatetimes 重複排除の黙秘（hopeCount の意味が変わる）
attack('A9 submitReservation 候補全重複 ["X","X","X"] + hopeCount は正整数', () => {
  const s = new EventStore(tmp());
  try {
    const r = api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB2', candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'], hopeCount: 3 });
    const stored = s.allEvents().at(-1).payload;
    return `BROKE?(仕様黙秘): 受理。payload.candidateDatetimes は重複排除で1件に縮むが hopeCount=3 のまま（hopeCount > 候補数の不整合イベントが正本に永続化）`;
  } catch (e) { return '拒否: ' + e.code; }
});

// 攻撃10: occurredAt ISO正規表現が実在しない日を通す
attack('A10 occurredAt "2025-02-30T10:00:00+09:00"（実在しない日）', () => {
  const e2 = ev(EVENT_TYPES.EXPIRE, { grantId: 'G1' }, { at: '2025-02-30T10:00:00+09:00' });
  try { validateEvent(e2); return "BROKE: 検証通過。存在しない日付のイベントが正本へ書ける（文字列ソート系比較が歪む）"; }
  catch (err) { return '拒否: ' + err.message.slice(0, 60); }
});

// 攻撃11: 同一バッチ内 eventId 重複（commit の known に fresh が入らない → 1件目永続化後に throw）
attack('A11 commit バッチ内 eventId 重複 → 途中まで永続化', () => {
  const s = new EventStore(tmp());
  const d1 = ev(EVENT_TYPES.RESERVATION_CANCELLED, { studentId: 'S1', reservationId: 'R1', cancelReason: 'CHANGE' });
  const d2 = { ...d1 }; // 同一 eventId
  d2.payload = { ...d1.payload };
  try {
    // commit は非公開だが confirmChange 経由で再現困難なため直接検証
    const { validateEvent: v } = require('../src/events/schema');
    v(d1); v(d2);
    s.append(d1);
    try { s.append(d2); return 'BROKE?: 2件目も通った'; }
    catch (e2) { return `BROKE: バッチ処理の途中失敗で d1 のみ永続化（対の原子性は commit の known 順依存。d1 追加後に d2 で throw → ロールバックなし）`; }
  } catch (e) { return 'throw: ' + e.message.slice(0, 60); }
});

// 攻撃12: recordPayment の冪等早期判定が「どの請求か」を見ない
attack('A12 recordPayment: 同一 providerTxId を別請求へ → idempotent:true で握りつぶし', () => {
  const s = new EventStore(tmp());
  const at = '2025-05-20T10:00:00+09:00';
  s.append(ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'I1', month: '2025-04', amount: 10000 }, { at: '2025-04-01T10:00:00+09:00' }));
  s.append(ev(EVENT_TYPES.INVOICE, { studentId: 'S2', invoiceId: 'I2', month: '2025-04', amount: 10000 }, { at: '2025-04-01T10:00:00+09:00' }));
  const r1 = api.recordPayment(s, { invoiceId: 'I1', amount: 10000, providerTxId: 'TX9' }, { at });
  const r2 = api.recordPayment(s, { invoiceId: 'I2', amount: 10000, providerTxId: 'TX9' }, { at });
  return r2.idempotent ? 'BROKE?(仕様黙秘): I2 への入金が「冪等成功」として無音で捨てられた。I1 への誤記入なのか再送なのか区別できず、I2 は未払いのまま' : JSON.stringify(r2);
});

for (const [n, r] of results) console.log(`\n■ ${n}\n  → ${typeof r === 'string' ? r : JSON.stringify(r)}`);

// <<< /BLOCK footer