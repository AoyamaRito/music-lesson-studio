// >>> BLOCK header type=header
'use strict';
// 虚無系攻撃: 空ゼロ複数・null・重複・二度打ち
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore, newEventId } = require('../src/events/store');
const api = require('../src/api');
// <<< /BLOCK header
// >>> BLOCK T type=function
const T = (n, fn) => { try { const r = fn(); console.log(`[${n}] OK ->`, JSON.stringify(r)?.slice(0, 200)); } catch (e) { console.log(`[${n}] THROW ${e.code || ''} ${e.message.slice(0, 140)}`); } };
// <<< /BLOCK T

// >>> BLOCK tmp type=function
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vb-'));
// <<< /BLOCK tmp
// >>> BLOCK section_4 type=module
const T0 = '2025-05-20T10:00:00+09:00';

// A1: 完全に空のstore（ファイルすら無い）に対する全照会
{
  const d = tmp(); const s = new EventStore(path.join(d, 'none.jsonl'));
  T('A1 空store.getRemaining', () => api.getRemaining(s, 's1'));
  T('A1 空store.getMyInvoices', () => api.getMyInvoices(s, 's1'));
  T('A1 空store.getMyReservations(空文字)', () => api.getMyReservations(s, ''));
  T('A1 空store.dailyExecuteAll', () => api.dailyExecuteAll(s, { at: T0 }));
}
// A2: commit に空配列 → 虚無コミット
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  T('A2 commit([])', () => api.commit(s, []));
  T('A2 その後 count', () => s.count);
}
// A3: 候補重複 + hopeCount の食い違い（重複除去後の数で検証されるか）
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  T('A3 候補3件中2重複/hopeCount=3', () => api.submitReservation(s, {
    studentId: 's1', submissionId: 'sub1',
    candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00', '2025-06-02T10:00:00+09:00'],
    hopeCount: 3,
  }));
}
// A4: 二度打ち（同一submissionIdで2回submit）→ idempotent
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  const p = { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-06-01T10:00:00+09:00'], hopeCount: 1 };
  api.submitReservation(s, p, { at: T0 });
  T('A4 submit二度打ち', () => api.submitReservation(s, p, { at: T0 }));
}
// A5: ペアの非原子性 — confirmChange の2本目が重複で落ちたら1本目だけ書かれるか
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  api.commit(s, [{ eventId: newEventId(), type: 'GRANT', occurredAt: T0, actor: 'x', reason: 'r',
    payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1', expiresAt: '2025-12-31' } }]);
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-06-01T10:00:00+09:00' }, { at: T0 });
  // 先に newReservationId=r2 を確定済みにしておく（confirmキー衝突を作る）
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r2', minutes: 60, datetime: '2025-06-08T10:00:00+09:00' }, { at: T0 });
  const before = s.count;
  T('A5 confirmChange(衝突あり)', () => api.confirmChange(s, { reservationId: 'r1', newReservationId: 'r2', changeId: 'c1', newDatetime: '2025-06-15T10:00:00+09:00' }, { at: T0 }));
  console.log(`[A5] count before=${before} after=${s.count}（+1 ならペア破壊）`);
}
// A6: 壊れたJSONL 1行（空行は無視、中途半端な行）
{
  const d = tmp(); const f = path.join(d, 'e.jsonl');
  fs.writeFileSync(f, '{"eventId":"e1","type":"SUSPEND","occurredAt":"2025-05-20T10:00:00+09:00","actor":"a","reason":"r","payload":{"studentId":"s1"}}\n{"eventId":"e2"');
  try { new EventStore(f); console.log('[A6 壊行] 読込OK'); } catch (e) { console.log(`[A6 壊行] THROW ${e.message.slice(0, 120)}`); }
}
// A7: 10^6 イベント読込
{
  const d = tmp(); const f = path.join(d, 'big.jsonl');
  const lines = [];
  for (let i = 0; i < 1e6; i++) lines.push(`{"eventId":"e${i}","type":"SUSPEND","occurredAt":"2025-05-20T10:00:00+09:00","actor":"a","reason":"r","payload":{"studentId":"s${i}"}}`);
  fs.writeFileSync(f, lines.join('\n'));
  const t = Date.now();
  const s = new EventStore(f);
  console.log(`[A7 10^6件] 読込 ${(Date.now() - t)}ms count=${s.count}`);
}
// A8: getMyReservations は studentId 未検査（null/非文字でも動く）
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  T('A8 getMyReservations(null)', () => api.getMyReservations(s, null));
  T('A8 getRemaining(null)', () => api.getRemaining(s, null));
}
// A9: confirmReservation reservationId 空文字
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  T('A9 confirm(空reservationId)', () => api.confirmReservation(s, { studentId: 's1', reservationId: '', minutes: 60, datetime: '2025-06-01T10:00:00+09:00' }, { at: T0 }));
}
// A10: 同一コミット内で eventId 重複（手draft 2件同一ID）
{
  const d = tmp(); const s = new EventStore(path.join(d, 'e.jsonl'));
  const id = newEventId();
// <<< /BLOCK section_4
// >>> BLOCK mk type=function
  const mk = () => ({ eventId: id, type: 'SUSPEND', occurredAt: T0, actor: 'a', reason: 'r', payload: { studentId: 's1' } });
// <<< /BLOCK mk
// >>> BLOCK footer type=footer
  T('A10 同一eventId2件commit', () => api.commit(s, [mk(), mk()]));
  console.log(`[A10] count=${s.count}`);
}

// <<< /BLOCK footer