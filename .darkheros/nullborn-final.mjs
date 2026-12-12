// 虚無の悪役 — 最終攻撃ラン
import { EventStore, newEventId } from '../src/events/store.js';
import * as api from '../src/api.js';
import { projectBooking } from '../src/projections/booking.js';
import { projectInvoicing } from '../src/projections/invoicing.js';
import { EVENT_TYPES as T } from '../src/events/schema.js';
import fs from 'fs'; import os from 'os'; import path from 'path';

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `nullborn-${n}-`));
const results = [];
const rec = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'SUCCESS' : 'fail   '} | ${name} | ${detail}`); };

// A1: 同一バッチ内で eventId 重複 → 片だけ書かれる（部分書き込み）
{
  const store = new EventStore(path.join(tmp('a1'), 'e.jsonl'));
  const mk = (i) => ({ eventId: 'DUP-1', type: T.GRANT, occurredAt: '2025-05-20T10:00:00+09:00', actor: 'x', reason: 'r',
    payload: { studentId: 's1', minutes: i === 0 ? 60 : 120, grantId: 'g' + i, feeBasisId: 'f' } });
  let threw = false;
  try { api.commit(store, [mk(0), mk(1)]); } catch (e) { threw = true; }
  const after = store.count;
  rec('A1 バッチ内eventId重複→部分書き込み', threw && after === 1, `throw=${threw} store.count=${after}（原子性なら0件であるべき）`);
}

// A2: eventId が既存 idempotencyKey の "key:" 形と衝突 → 正規イベントが静かに捨てられる
{
  const store = new EventStore(path.join(tmp('a2'), 'e.jsonl'));
  store.append({ eventId: 'E1', type: T.PAYMENT, occurredAt: '2025-05-20T10:00:00+09:00', actor: 't', reason: 'r',
    payload: { invoiceId: 'i1', amount: 100, providerTxId: 'pay1' }, idempotencyKey: 'pay1' });
  const evil = { eventId: 'key:pay1', type: T.INVOICE, occurredAt: '2025-05-20T11:00:00+09:00', actor: 't', reason: 'r',
    payload: { studentId: 's1', invoiceId: 'i9', month: '2025-05', amount: 500 } };
  let out = null; let threw = false;
  try { out = api.commit(store, evil); } catch (e) { threw = true; }
  rec('A2 eventId="key:pay1"→誤冪等で事件消滅', !threw && out && out.idempotent === true && store.count === 1,
    `idempotent=${out && out.idempotent} count=${store.count}（正規請求イベントが追加されずに「成功」）`);
}

// A3: 候補重複で dedup 後に hopeCount > 候補数
{
  const store = new EventStore(path.join(tmp('a3'), 'e.jsonl'));
  let threw = false; let ev = null;
  try {
    const r = api.submitReservation(store, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'], hopeCount: 2 });
    ev = store.allEvents()[0];
  } catch (e) { threw = true; }
  const proj = projectBooking(store.allEvents());
  const sub = proj.submissions['sub1'];
  rec('A3 重複候補+hopeCount=2→dedup後1件で不整合', !threw && sub && sub.hopeCount === 2 && sub.candidates.length === 1,
    threw ? '拒否された' : `hopeCount=${sub.hopeCount} candidates=${sub.candidates.length}（事件は不整合のまま保存）`);
}

// A4: confirmChange で newReservationId === reservationId → 予約が消える
{
  const store = new EventStore(path.join(tmp('a4'), 'e.jsonl'));
  const at = '2025-05-20T10:00:00+09:00';
  api.commit(store, { eventId: 'g1', type: T.GRANT, occurredAt: at, actor: 't', reason: 'r',
    payload: { studentId: 's1', minutes: 60, grantId: 'G1', feeBasisId: 'f' } });
  api.confirmReservation(store, { studentId: 's1', reservationId: 'R1', minutes: 60, datetime: '2025-06-10T10:00:00+09:00' }, { at });
  let threw = false;
  try { api.confirmChange(store, { reservationId: 'R1', newReservationId: 'R1', changeId: 'C1', newDatetime: '2025-06-11T10:00:00+09:00' }, { at }); }
  catch (e) { threw = true; }
  const r = projectBooking(store.allEvents()).reservations['R1'];
  rec('A4 変更先ID=元ID→予約が静かに消失', !threw && r && r.status === 'CANCELLED',
    threw ? '拒否された' : `status=${r.status}（新しい確定は投影で無視され、取消だけが残った）`);
}

// A5: 金額0の請求+金額0の入金 → status 'paid'（schema は number だけ検査）
{
  const store = new EventStore(path.join(tmp('a5'), 'e.jsonl'));
  const at = '2025-05-20T10:00:00+09:00';
  store.append({ eventId: 'i0', type: T.INVOICE, occurredAt: at, actor: 't', reason: 'r',
    payload: { studentId: 's1', invoiceId: 'I0', month: '2025-05', amount: 0 } });
  store.append({ eventId: 'p0', type: T.PAYMENT, occurredAt: at, actor: 't', reason: 'r',
    payload: { invoiceId: 'I0', amount: 0, providerTxId: 'tx0' } });
  const inv = projectInvoicing(store.allEvents()).byInvoice['I0'];
  rec('A5 金額0請求が即paid', inv && inv.status === 'paid', `status=${inv.status} paidAmount=${inv.paidAmount}（請求0円・入金0円で「完納」）`);
}

// A6: 破損行1つでストアが起動不能
{
  const dir = tmp('a6');
  fs.writeFileSync(path.join(dir, 'e.jsonl'), JSON.stringify({ eventId: 'x', type: T.GRANT, occurredAt: '2025-05-20T10:00:00+09:00', actor: 'a', reason: 'r', payload: { studentId: 's', minutes: 60, grantId: 'g', feeBasisId: 'f' } }) + '\n{BROKEN\n');
  let threw = false;
  try { new EventStore(path.join(dir, 'e.jsonl')); } catch (e) { threw = true; }
  rec('A6 JSONL破損行1つで全システム起動不能', threw, `throw=${threw}（1行の破損が正本全体を道連れ。隔離・読飛ばしは仕様も実装も黙っている）`);
}

// A7: getMyReservations は studentId 未検査（null でも ok を返す）
{
  const store = new EventStore(path.join(tmp('a7'), 'e.jsonl'));
  let out = null; let threw = false;
  try { out = api.getMyReservations(store, null); } catch (e) { threw = true; }
  rec('A7 getMyReservations(null)→ok空配列', !threw && out && out.ok === true,
    threw ? '拒否された' : `ok=${out && out.ok}（他の照会APIは reqStr で拒否するのに、ここだけ無検査。空と無の区別もなし）`);
}

// A8: grantId 重複 GRANT（同一ID・別生徒）→ 2件目は静かに無視
{
  const store = new EventStore(path.join(tmp('a8'), 'e.jsonl'));
  const at = '2025-05-20T10:00:00+09:00';
  const mk = (sid) => ({ eventId: newEventId(), type: T.GRANT, occurredAt: at, actor: 't', reason: 'r',
    payload: { studentId: sid, minutes: 60, grantId: 'SAME', feeBasisId: 'f' } });
  store.append(mk('s1')); store.append(mk('s2'));
  const tl = projectBooking(store.allEvents()).ticketList;
  rec('A8 grantId重複(別生徒)→無視', tl.length === 1 && tl[0].studentId === 's1',
    `tickets=${tl.length}（s2 の券は登録されず、エラーも出ない。store は eventId が別なので受理）`);
}

// A9: 空ストアで各照会（虚無耐性）
{
  const store = new EventStore(path.join(tmp('a9'), 'e.jsonl'));
  let ok = true; let d = '';
  try {
    const r = api.getRemaining(store, 's1');
    ok = ok && r.ok && Object.keys(r.remaining).length === 0; d += `remaining.keys=0;`;
    const i = api.getMyInvoices(store, 's1');
    ok = ok && i.ok && i.invoices.length === 0; d += `invoices=0;`;
    api.dailyExecuteAll(store, { at: '2025-05-20T10:00:00+09:00' });
    ok = false; d += 'dailyExecuteAllが通った!';
  } catch (e) { d += `dailyExecuteAll→${e.code || e.message}`; }
  rec('A9 空ストア照会+全件0で「すべて実施」', ok, d);
}

// A10: 二度打ち冪等（正常系の確認=失敗させてよい攻撃）
{
  const store = new EventStore(path.join(tmp('a10'), 'e.jsonl'));
  const at = '2025-05-20T10:00:00+09:00';
  const arg = { studentId: 's1', submissionId: 'S1', candidateDatetimes: ['2025-06-01T10:00:00+09:00'], hopeCount: 1 };
  api.submitReservation(store, arg, { at });
  const r2 = api.submitReservation(store, arg, { at });
  rec('A10 申請二度打ち→idempotent', r2.idempotent === true && store.count === 1, `count=${store.count}`);
}
const okN = results.filter(r => r.ok).length;
console.log(`\n成功 ${okN} / 失敗 ${results.length - okN}`);
