// >>> BLOCK header type=header
// Nullborn — 虚無を奉じる者: 存在しない/空/ゼロ/巨大/二度打ち の攻撃
import { EventStore } from '../src/events/store.js';
import api from '../src/api.js';
import fs from 'fs';

const A = api;
const results = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
function rec(name, fn, expect) {
  try {
    const out = fn();
    results.push({ name, expect, got: JSON.stringify(out).slice(0, 160), verdict: 'ok?' });
  } catch (e) {
    results.push({ name, expect, got: `${e.name}: ${e.message}`.slice(0, 160), verdict: 'threw' });
  }
}
// <<< /BLOCK rec
// >>> BLOCK footer type=footer

// ---- 虚無1: 空ストア（イベント0件）での照会
{
  const s = new EventStore('/tmp/nb-store1.jsonl');
  fs.existsSync('/tmp/nb-store1.jsonl') || fs.writeFileSync('/tmp/nb-store1.jsonl', '');
  rec('空ストア getRemaining', () => A.getRemaining(s, 'stu-1'), 'remaining:{} で静かに空');
  rec('空ストア getMyReservations', () => A.getMyReservations(s, 'stu-1'), '空配列');
  rec('空ストア getMyInvoices', () => A.getMyInvoices(s, 'stu-1'), '空配列');
  rec('空ストア dailyExecuteAll', () => A.dailyExecuteAll(s, { at: '2026-01-10T20:00:00+09:00' }), 'NO_TARGET 拒否が望ましい');
  rec('空ストア 存在しない生徒 getRemaining', () => A.getRemaining(s, 'nobody'), '空（存在しない vs 空 の区別）');
}

// ---- 虚無2: 空ファイル/壊れたJSONLからの復元
{
  fs.writeFileSync('/tmp/nb-empty.jsonl', '');
  rec('0バイトファイル読込', () => { new EventStore('/tmp/nb-empty.jsonl'); return 'loaded, count=0'; }, 'エラーなく0件');
  fs.writeFileSync('/tmp/nb-null.jsonl', '{}\n');
  rec('空オブジェクト1行のJSONL', () => { new EventStore('/tmp/nb-null.jsonl'); return 'loaded'; }, '検証するか拒否するか（読込時は無検証→黙って受入？）');
  fs.writeFileSync('/tmp/nb-trunc.jsonl', '{"eventId":"x","type":"RESERVATION_SUBMITTED"}');
  rec('途中切れJSON1行（最終行破損）', () => { new EventStore('/tmp/nb-trunc.jsonl'); return 'loaded'; }, '壊れ行の取り扱い仕様は黙っている');
}

// ---- 虚無3: submitReservation の空・重複・巨大
{
  const s = new EventStore('/tmp/nb-store2.jsonl');
  rec('候補0件の予約申請', () => A.submitReservation(s, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [], hopeCount: 0 }, { at: '2026-01-01T00:00:00+09:00' }), 'NO_CANDIDATES 拒否（実装あり）');
  rec('候補重複（同一日時2件）+hopeCount2', () => A.submitReservation(s, { studentId: 's1', submissionId: 'sub2', candidateDatetimes: ['2026-02-01T10:00:00+09:00', '2026-02-01T10:00:00+09:00'], hopeCount: 2 }, { at: '2026-01-01T00:00:00+09:00' }), 'Setで重複除去→実質1件で hopeCount>候補数 で壊れないか');
  rec('候補10^5件の巨大申請', () => A.submitReservation(s, { studentId: 's1', submissionId: 'sub3', candidateDatetimes: Array.from({ length: 100000 }, (_, i) => `2026-03-${String((i % 27) + 1).padStart(2, '0')}T10:00:00+09:00`), hopeCount: 100000 }, { at: '2026-01-01T00:00:00+09:00' }), '上限なしで通る？');
  // 同じ申請の二度打ち（冪等）
  const p = { studentId: 's1', submissionId: 'sub4', candidateDatetimes: ['2026-02-02T10:00:00+09:00'], hopeCount: 1 };
  const r1 = A.submitReservation(s, p, { at: '2026-01-01T00:00:00+09:00' });
  const r2 = A.submitReservation(s, p, { at: '2026-01-01T00:00:00+09:00' });
  results.push({ name: '同一申請の二度打ち', expect: '2回目 idempotent:true, イベント1件のまま', got: JSON.stringify({ r2, count: s.count }), verdict: 'ok?' });
}

// ---- 虚無4: null/空文字の必須フィールド
{
  const s = new EventStore('/tmp/nb-store3.jsonl');
  rec('studentId=null', () => A.getRemaining(s, null), 'INVALID_INPUT 拒否');
  rec('recordPayment amount=null', () => A.recordPayment(s, { invoiceId: 'i1', providerTxId: 'tx1', amount: null }), 'INVALID_INPUT 拒否');
  rec('recordPayment amount=0', () => A.recordPayment(s, { invoiceId: 'i1', providerTxId: 'tx1', amount: 0 }), '正の数条件で拒否されるはず');
  rec('providerTxId="" 空文字', () => A.recordPayment(s, { invoiceId: 'i1', providerTxId: '', amount: 100 }), 'reqStrで拒否されるはず');
}

// ---- 虚無5: recordPayment 冪等の二度打ち
{
  const s = new EventStore('/tmp/nb-store4.jsonl');
  // 請求を作る: イベント直接
  s.append({ eventId: 'e1', type: 'INVOICE_ISSUED', occurredAt: '2026-01-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { invoiceId: 'inv1', studentId: 's1', month: '2026-01', amount: 10000 } });
  const pay = { invoiceId: 'inv1', providerTxId: 'TX-1', amount: 10000 };
  const a1 = A.recordPayment(s, pay, { at: '2026-01-05T00:00:00+09:00' });
  const a2 = A.recordPayment(s, pay, { at: '2026-01-05T00:00:00+09:00' });
  results.push({ name: '同一TxID入金の二度打ち', expect: '2回目 idempotent:true', got: JSON.stringify({ a2, count: s.count }), verdict: 'ok?' });
  // 異なるTxIDで過入金
  rec('過入金（残10000に10000を二重TxID）', () => A.recordPayment(s, { invoiceId: 'inv1', providerTxId: 'TX-2', amount: 10000 }, { at: '2026-01-06T00:00:00+09:00' }), 'OVERPAYMENT 拒否');
  // 存在しない請求
  rec('存在しない請求への入金', () => A.recordPayment(s, { invoiceId: 'inv-VOID', providerTxId: 'TX-3', amount: 100 }, { at: '2026-01-06T00:00:00+09:00' }), 'NOT_FOUND');
  // 存在しない請求への null amount → どちらのエラーが先か
  rec('存在しない請求+amount null', () => A.recordPayment(s, { invoiceId: 'inv-VOID', providerTxId: 'TX-4', amount: null }), 'INVALID_INPUT（検査順）');
}

// ---- 虚無6: 領収書の重複発行・存在しない請求
{
  const s = new EventStore('/tmp/nb-store5.jsonl');
  s.append({ eventId: 'e1', type: 'INVOICE_ISSUED', occurredAt: '2026-01-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { invoiceId: 'inv1', studentId: 's1', month: '2026-01', amount: 1000 } });
  rec('未入金請求への領収書発行', () => A.issueReceipt(s, { invoiceId: 'inv1', receiptId: 'rc1' }), 'NOT_PAID 拒否');
}

// ---- 虚無7: cancelReservation の二度打ち（冪等か、それとも NOT_CANCELLABLE か）
{
  const s = new EventStore('/tmp/nb-store6.jsonl');
  s.append({ eventId: 'g1', type: 'GRANT_ISSUED', occurredAt: '2026-01-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { grantId: 'gr1', studentId: 's1', minutes: 60, count: 4, expiresOn: '2026-12-31' } });
  s.append({ eventId: 'c1', type: 'RESERVATION_CONFIRMED', occurredAt: '2026-02-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { reservationId: 'r1', studentId: 's1', minutes: 60, datetime: '2026-02-10T10:00:00+09:00', grantId: 'gr1' } });
  const c1 = A.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, { at: '2026-02-02T10:00:00+09:00' });
  rec('取消済み予約の再取消（二度打ち）', () => A.cancelReservation(s, { studentId: 's1', reservationId: 'r1' }, { at: '2026-02-03T10:00:00+09:00' }), 'idempotent:true か NOT_CANCELLABLE か（key は cancel:r1 固定なので commit が拾うはず）');
}

// ---- 虚無8: approveSubmission の空配列・存在しない候補
{
  const s = new EventStore('/tmp/nb-store7.jsonl');
  rec('承認候補空配列', () => A.approveSubmission(s, { submissionId: 'sub1', approvedCandidateIds: [] }), 'NO_CANDIDATES 拒否');
  rec('存在しない申請の承認', () => A.approveSubmission(s, { submissionId: 'VOID', approvedCandidateIds: ['c1'] }), 'NOT_FOUND');
  // 重複候補ID承認
  s.append({ eventId: 's1', type: 'RESERVATION_SUBMITTED', occurredAt: '2026-01-01T00:00:00+09:00', actor: 's', reason: 'r', payload: { studentId: 's1', submissionId: 'subA', candidateDatetimes: ['2026-03-01T10:00:00+09:00'], hopeCount: 1 } });
  rec('同一候補IDの重複承認', () => A.approveSubmission(s, { submissionId: 'subA', approvedCandidateIds: ['cand-1', 'cand-1'] }), '二重承認は防がれるか');
}

console.log(JSON.stringify(results, null, 1));

// <<< /BLOCK footer