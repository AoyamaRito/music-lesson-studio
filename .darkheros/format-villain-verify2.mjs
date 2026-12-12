// >>> BLOCK header type=header
// 形式悪役 — 入力形式歪め攻撃の実証スクリプト
import { validateEvent, EVENT_TYPES } from '../src/events/schema.js';
import { EventStore, newEventId } from '../src/events/store.js';
import * as api from '../src/api.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const results = [];
// <<< /BLOCK header
// >>> BLOCK attack type=function
function attack(name, fn) {
  try {
    const out = fn();
    results.push({ name, result: 'PASSED-THROUGH', out: JSON.stringify(out).slice(0, 200) });
  } catch (e) {
    results.push({ name, result: 'REJECTED', err: String(e.message).slice(0, 120) });
  }
}
// <<< /BLOCK attack
// >>> BLOCK tmpStore type=function
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-'));
  return new EventStore(path.join(dir, 'ev.jsonl'));
}
// <<< /BLOCK tmpStore
// >>> BLOCK section_3 type=module

// --- A1: NFKC同形別バイト studentId（fullwidth Ｓ-１ vs S-1） ---
attack('A1 fullwidth studentId で残数照会が取り違え', () => {
  const st = tmpStore();
  st.append({ eventId: 'e1', type: EVENT_TYPES.ENROLL, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '入会', payload: { studentId: 'S-1', feeBasisId: 'F1' } });
  st.append({ eventId: 'e2', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:01+09:00', actor: 'teacher', reason: '入金', payload: { studentId: 'S-1', minutes: 60, grantId: 'G1', feeBasisId: 'F1' } });
  const r1 = api.getRemaining(st, 'S-1');
  const r2 = api.getRemaining(st, 'Ｓ-１'); // NFKC で S-1 に正規化される別バイト列
  return { S1: r1.remaining, full: r2.remaining };
});

// --- A2: fullwidth PIIキーでホワイトリスト回避 ---
attack('A2 fullwidth "ｍｅｍｏ" でPII検証回避', () => {
  return validateEvent({ eventId: 'e1', type: EVENT_TYPES.SUSPEND, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '休会', payload: { studentId: 'S-1', 'ｍｅｍｏ': '山田太郎 090-xxxx' } });
});
attack('A2b 零幅文字入り "e\u200Bmail" でPII検証回避', () => {
  return validateEvent({ eventId: 'e2', type: EVENT_TYPES.SUSPEND, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '休会', payload: { studentId: 'S-1', 'e\u200Bmail': 'yamada@example.com' } });
});

// --- A3: reason が空白・不可視のみ ---
attack('A3 reason="\\u00A0\\t" (不可視空白のみ) が通る', () => {
  return validateEvent({ eventId: 'e3', type: EVENT_TYPES.WITHDRAW, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '\u00A0\t ', payload: { studentId: 'S-1' } });
});

// --- A4: ISO正規表現は合うが実在しない日時 ---
attack('A4 occurredAt "2025-13-99T99:99:99Z" が形式検証を通る', () => {
  return validateEvent({ eventId: 'e4', type: EVENT_TYPES.WITHDRAW, occurredAt: '2025-13-99T99:99:99Z', actor: 'teacher', reason: '退会', payload: { studentId: 'S-1' } });
});

// --- A5: idempotencyKey の末尾空白で二重入金 ---
attack('A5 providerTxId 末尾空白別（"TX-1" vs "TX-1 ") 二重登録', () => {
  const st = tmpStore();
  const base = { occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher' };
  st.append({ ...base, eventId: 'p1', type: EVENT_TYPES.INVOICE, reason: '請求', payload: { studentId: 'S-1', invoiceId: 'INV-1', month: '2025-05', amount: 1000 } });
  const r1 = api.recordPayment(st, { invoiceId: 'INV-1', amount: 1000, providerTxId: 'TX-1' }, { at: '2025-05-02T00:00:00+09:00' });
  const r2 = api.recordPayment(st, { invoiceId: 'INV-1', amount: 1000, providerTxId: 'TX-1 ' }, { at: '2025-05-02T00:01:00+09:00' }); // トリムで同ID
  return { first: r1.idempotent || 'appended', second: r2.idempotent || 'appended', count: st.count };
});

// --- A6: NaN amount（"1,000"→NaN は number 型を通過） ---
attack('A6 amount:"1,000"→Number→NaN がイベントに刻まれる', () => {
  const st = tmpStore();
// <<< /BLOCK section_3
// >>> BLOCK apiLike type=function
  const apiLike = (body) => {
    const ev = { eventId: newEventId(), type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { studentId: body.studentId, invoiceId: 'INV-X', month: body.month, amount: Number(body.amount) } };
    st.append(ev); // validateEvent が amount:'number' として NaN を通すか
    return JSON.stringify(ev.payload);
  };
// <<< /BLOCK apiLike
// >>> BLOCK footer type=footer
  return apiLike({ studentId: 'S-1', month: '2025-05', amount: '1,000' });
});

// --- A7: 候補日時 "T10:00" 秒省略で slotKey 切り詰め衝突 ---
attack('A7 秒省略候補2件 ("10:00"/"10:45") が同一 slotKey になる', () => {
  const a = '2025-05-20T10:00+09:00', b = '2025-05-20T10:45+09:00';
  const okA = !Number.isNaN(Date.parse(a)), okB = !Number.isNaN(Date.parse(b));
  return { isoOK: [okA, okB], slotKeys: [a.slice(0, 16), b.slice(0, 16)] };
});

// --- A8: 見た目同一の日時でSet重複除去が効かない（+09:00 vs +0900は拒否されるが Z vs +09:00 は同時刻別文字列） ---
attack('A8 同一瞬間の別表記 (Z表記 vs +09:00) が候補2件として数えられる', () => {
  const st = tmpStore();
  const r = api.submitReservation(st, {
    studentId: 'S-1', submissionId: 'SUB-1',
    candidateDatetimes: ['2025-05-20T01:00:00Z', '2025-05-20T10:00:00+09:00'], // 同一瞬间
    hopeCount: 2,
  }, { at: '2025-05-18T00:00:00+09:00' });
  return { events: r.events.length, payload: JSON.stringify(r.events[0]?.payload) };
});

// --- A9: month に改行・fullwidth ---
attack('A9 month "2025-05\\n" が請求に刻まれ、ソート/照合が崩れる', () => {
  const st = tmpStore();
  st.append({ eventId: 'i1', type: EVENT_TYPES.INVOICE, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { studentId: 'S-1', invoiceId: 'INV-1', month: '2025-05\n', amount: 1000 } });
  const view = api.buildView(st);
  return JSON.stringify(view.invoicing.byInvoice['INV-1']?.month);
});

// --- A10: BOM付き studentId 先頭 ---
attack('A10 studentId 先頭に BOM (\\uFEFF) した参照が他人扱い/無視される', () => {
  const st = tmpStore();
  st.append({ eventId: 'g1', type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T00:00:00+09:00', actor: 'teacher', reason: '入金', payload: { studentId: 'S-1', minutes: 60, grantId: 'G1', feeBasisId: 'F1' } });
  const r = api.getRemaining(st, '\uFEFFS-1');
  return r.remaining;
});

for (const r of results) {
  console.log(`[${r.result}] ${r.name}`);
  if (r.out) console.log('   out:', r.out);
  if (r.err) console.log('   err:', r.err);
}

// <<< /BLOCK footer