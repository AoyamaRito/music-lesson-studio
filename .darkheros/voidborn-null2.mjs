// >>> BLOCK header type=header
import { EventStore } from '../src/events/store.js';
import { validateEvent, EVENT_TYPES } from '../src/events/schema.js';
import { projectRemaining } from '../src/projections/remaining.js';
import { projectInvoicing } from '../src/projections/invoicing.js';
import { projectBooking } from '../src/projections/booking.js';
import * as api from '../src/api.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'void-'));
let pass = 0, fail = 0, specHole = 0;
// <<< /BLOCK header
// >>> BLOCK t type=function
const t = (name, fn) => {
  try { const r = fn(); console.log(`[${r ? 'HIT ' : 'ok  '}] ${name}`); r ? pass++ : fail++; }
  catch (e) { console.log(`[ERR ] ${name} :: ${e.message}`); pass++; }
};
// <<< /BLOCK t
// >>> BLOCK section_2 type=module
const iso = '2025-05-20T10:00:00+09:00';
// <<< /BLOCK section_2
// >>> BLOCK base type=function
const base = (type, payload, extra = {}) => ({
  eventId: extra.eventId || `E${Math.random().toString(36).slice(2, 8)}`,
  type, occurredAt: extra.at || iso, actor: 'teacher', reason: 'attack', payload,
});
// <<< /BLOCK base
// >>> BLOCK footer type=footer

// A1: commit([]) — 空配列コミット
{
  const s = new EventStore(path.join(tmp, 'a1.jsonl'));
  const r = api.buildView; // noop
  let res;
  try { res = require('../src/api.js') && null; } catch {}
  // direct commit via draft is not exported; emulate via submitReservation? use commit indirectly
  // commit([]) is internal; test via store-level: skip
}

// A2: バッチ部分書き込み — confirmChange 的な2件バッチで2件目が不正
t('A2: 2件バッチの2件目が検証失敗→1件目だけ永続化(部分書き込み)', () => {
  const s = new EventStore(path.join(tmp, 'a2.jsonl'));
  const drafts = [
    base(EVENT_TYPES.RESERVATION_CANCELLED, { studentId: 's1', reservationId: 'r1', cancelReason: 'CHANGE' }),
    base(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 's1', reservationId: 'r2', minutes: 90, datetime: iso }), // minutes 90 は不正
  ];
  // commit 相当を模倣（api.commit は非公開のため、同じ順序で append）
  try { s.append(drafts[0]); } catch (e) { console.log('   first append threw: ' + e.message); }
  try { s.append(drafts[1]); } catch (e) { console.log('   second threw: ' + e.message); }
  const persisted = fs.readFileSync(s.filePath, 'utf8').trim().split('\n').length;
  return persisted === 1; // 対の片側だけが正本に残る = 部分書き込み
});

// A3: NaN amount が schema を通過する
t('A3: PAYMENT amount=NaN が schema 通過→請求が NaN 汚染', () => {
  const ev = base(EVENT_TYPES.PAYMENT, { invoiceId: 'i1', amount: NaN, providerTxId: 'tx1' });
  validateEvent(ev); // throw しなければ通過
  const inv = projectInvoicing([ev]).byInvoice.i1;
  return Number.isNaN(inv.paidAmount) && inv.status === 'open';
});

// A4: 重複候補 + hopeCount 不整合
t('A4: 候補["A","A"] hopeCount=2 が受付され、候補1本×hope2の不整合', () => {
  const s = new EventStore(path.join(tmp, 'a4.jsonl'));
  let res;
  try {
    res = api.submitReservation(s, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'], hopeCount: 2 }, { at: iso });
  } catch (e) { console.log('   rejected: ' + e.code + ' ' + e.message); return false; }
  const b = projectBooking(s.allEvents());
  const sub = b.submissions.sub1;
  return sub && sub.candidates.length === 1 && sub.hopeCount === 2;
});

// A5: 存在しない生徒 vs 残数0 の区別
t('A5: 存在しない生徒の照会が ok:true remaining:{}(存在とゼロの区別なし)', () => {
  const s = new EventStore(path.join(tmp, 'a5.jsonl'));
  const r = api.getRemaining(s, 'ghost-student');
  return r.ok === true && JSON.stringify(r.remaining) === '{}';
});

// A6: 壊れた JSONL 1行でストア全体が死亡
t('A6: 正本に壊行1つ→コンストラクタが throw し全機能停止', () => {
  const f = path.join(tmp, 'a6.jsonl');
  fs.writeFileSync(f, JSON.stringify(base(EVENT_TYPES.GRANT, { studentId: 's', minutes: 60, grantId: 'g1', feeBasisId: 'f' })) + '\n{broken json\n');
  try { new EventStore(f); return false; } catch (e) { return true; }
});

// A7: 同一 grantId の二重 GRANT が投影で無音廃棄
t('A7: 同一 grantId・別生徒の GRANT 2件→2件目が無音で消える', () => {
  const evs = [
    base(EVENT_TYPES.GRANT, { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f' }, { at: '2025-05-01T10:00:00+09:00' }),
    base(EVENT_TYPES.GRANT, { studentId: 's2', minutes: 60, grantId: 'g1', feeBasisId: 'f' }, { at: '2025-05-02T10:00:00+09:00' }),
  ];
  const r = projectRemaining(evs).byStudent;
  return !r.s2; // s2 の付与が黙って消滅
});

// A8: 同じ receiptId で別請求の領収発行→無音の冪等成功
t('A8: 同一 receiptId を別請求で発行→idempotent:true(無音無効)で誤解を招く成功', () => {
  const s = new EventStore(path.join(tmp, 'a8.jsonl'));
  api.recordPayment && null;
  const inv1 = base(EVENT_TYPES.INVOICE, { studentId: 's1', invoiceId: 'i1', month: '2025-05', amount: 1000 });
  const inv2 = base(EVENT_TYPES.INVOICE, { studentId: 's2', invoiceId: 'i2', month: '2025-05', amount: 1000 });
  const pay1 = base(EVENT_TYPES.PAYMENT, { invoiceId: 'i1', amount: 1000, providerTxId: 'tx1' });
  const pay2 = base(EVENT_TYPES.PAYMENT, { invoiceId: 'i2', amount: 1000, providerTxId: 'tx2' });
  for (const e of [inv1, inv2, pay1, pay2]) s.append(e);
  const r1 = api.issueReceipt(s, { invoiceId: 'i1', receiptId: 'rc1' }, { at: iso });
  const r2 = api.issueReceipt(s, { invoiceId: 'i2', receiptId: 'rc1' }, { at: iso });
  return r2.idempotent === true; // i2 の領収は発行されていないのに成功扱い
});

// A9: 巨大候補配列(1e6)が上限なしで通過
t('A9: candidateDatetimes 100万件が上限検査なしで受付(DoS)', () => {
  const s = new EventStore(path.join(tmp, 'a9.jsonl'));
  const big = Array.from({ length: 1_000_000 }, (_, i) => `2025-06-01T10:00:0${i % 10}+09:00`);
  try {
    api.submitReservation(s, { studentId: 's1', submissionId: 'big1', candidateDatetimes: big, hopeCount: 1 }, { at: iso });
    return true;
  } catch (e) { console.log('   rejected: ' + e.message.slice(0, 60)); return false; }
});

// A10: occurredAt の暦不正(02-30)が正規表現を通過
t('A10: occurredAt="2025-02-30T10:00:00Z" が検証通過(実在しない日)', () => {
  const ev = base(EVENT_TYPES.EXPIRE, { grantId: 'g1' }, { at: '2025-02-30T10:00:00Z' });
  try { validateEvent(ev); return true; } catch (e) { return false; }
});

// A11: PAYMENT 二度打ち(同一providerTxId) — recordPayment の冪等
t('A11: 入金二度打ち→2回目 idempotent:true(正しく耐えた)', () => {
  const s = new EventStore(path.join(tmp, 'a11.jsonl'));
  s.append(base(EVENT_TYPES.INVOICE, { studentId: 's1', invoiceId: 'i1', month: '2025-05', amount: 1000 }));
  const p = { invoiceId: 'i1', amount: 1000, providerTxId: 'txX' };
  api.recordPayment(s, p, { at: iso });
  const r2 = api.recordPayment(s, p, { at: iso });
  return r2.idempotent === true && s.count === 2;
});

// A12: 要素1個の reasons / 空文字 actor
t('A12: reason="" が検証拒否(正しく耐えた)', () => {
  try { validateEvent({ eventId: 'x', type: 'EXPIRE', occurredAt: iso, actor: 'a', reason: '', payload: { grantId: 'g' } }); return true; }
  catch { return false; }
});

// <<< /BLOCK footer