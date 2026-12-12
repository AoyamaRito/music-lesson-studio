// >>> BLOCK header type=header
// 虚無攻撃ラウンド2 — 空的存在・ゼロ・複数・冪等を突く
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { EventStore } = require('../src/events/store.js');
const api = require('../src/api.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullborn2-'));
const jp = path.join(dir, 'events.jsonl');
// <<< /BLOCK header
// >>> BLOCK iso type=function
const iso = (d) => `2025-08-${String(d).padStart(2, '0')}T10:00:00+09:00`;
// <<< /BLOCK iso
// >>> BLOCK t type=function
const t = (name, fn) => {
  try { const r = fn(); console.log(`[${name}] OK ->`, JSON.stringify(r)?.slice(0, 220)); }
  catch (e) { console.log(`[${name}] THROW:`, (e.message || e).slice(0, 160)); }
};
// <<< /BLOCK t
// >>> BLOCK footer type=footer

// === 1. 存在しないファイル vs 空ファイル ===
t('1a: 存在しないファイルでnew', () => { const s = new EventStore(path.join(dir, 'nope.jsonl')); return { count: s.count }; });
t('1b: 空ファイルでnew', () => { fs.writeFileSync(jp, ''); const s = new EventStore(jp); return { count: s.count }; });
t('1c: 空白行のみのファイル', () => { fs.writeFileSync(jp, '\n\n   \n'); const s = new EventStore(jp); return { count: s.count }; });
t('1d: 壊れたJSONL行を含むファイル', () => { fs.writeFileSync(jp, '{"eventId":"A"}\nNOT JSON AT ALL\n'); const s = new EventStore(jp); return { count: s.count }; });
t('1e: BOM付き空っぽJSONL', () => { fs.writeFileSync(jp, '\uFEFF{"eventId":"B","type":"GRANT"}\n'); const s = new EventStore(jp); return { count: s.count }; });

// 正常ストアを用意
fs.rmSync(jp, { force: true });
const store = new EventStore(jp);

// === 2. 基本データ作成（生徒S1に券） ===
t('2: GRANT付与', () => store.append({ eventId: 'G1', type: 'GRANT', occurredAt: iso(1), actor: 'teacher', reason: '入金', payload: { studentId: 'S1', minutes: 60, grantId: 'GR1', expiresAt: '2025-12-31' } }));
t('2b: confirm', () => api.confirmReservation(store, { studentId: 'S1', reservationId: 'R1', datetime: '2025-08-20T10:00:00+09:00', minutes: 60 }, { at: iso(2) }));

// === 3. 空配列・null・重複 ===
t('3a: 候補10^6件のsubmit（巨大配列）', () => {
  const big = Array.from({ length: 1_000_000 }, (_, i) => `2025-09-01T${String(i % 24).padStart(2, '0')}:00:00+09:00`);
  return api.submitReservation(store, { studentId: 'S1', submissionId: 'SUBBIG', candidateDatetimes: big, hopeCount: 1 }, { at: iso(3) }).ok;
});
t('3b: 候補重複['X','X']+hopeCount2', () => api.submitReservation(store, { studentId: 'S1', submissionId: 'SUBDUP', candidateDatetimes: ['2025-09-02T10:00:00+09:00', '2025-09-02T10:00:00+09:00'], hopeCount: 2 }, { at: iso(3) }));
t('3c: hopeCount=true（Number.isInteger(false)系の穴。trueは?）', () => api.submitReservation(store, { studentId: 'S1', submissionId: 'SUBT', candidateDatetimes: ['2025-09-03T10:00:00+09:00'], hopeCount: true }, { at: iso(3) }));

// === 4. confirmChange の原子性攻撃（ペアの片割れだけ飛ぶ） ===
// newReservationId を既存ID 'R1' にして2本目を必ず失敗させる
t('4: confirmChange 2本目重複で1本目だけ通るか', () => {
  const before = store.count;
  try { api.confirmChange(store, { reservationId: 'R1', newReservationId: 'R1', changeId: 'CH1', newDatetime: '2025-08-21T10:00:00+09:00' }, { at: iso(4) }); }
  catch (e) { console.log('  caught:', e.message); }
  const types = store.allEvents().slice(before).map((e) => e.type);
  return { appended: types }; // CANCELLEDだけ入ってCONFIRMEDが無ければ非原子
});

// === 5. 同一操作二度打ち（冪等性） ===
t('5a: cancelReservation を2回', () => {
  const r1 = api.cancelReservation(store, { studentId: 'S1', reservationId: 'R1' }, { at: iso(5) });
  let r2; try { r2 = api.cancelReservation(store, { studentId: 'S1', reservationId: 'R1' }, { at: iso(5) }); } catch (e) { r2 = `THROW ${e.code || e.message}`; }
  return { first: { ok: r1.ok, idem: !!r1.idempotent }, second: r2 };
});
t('5b: 別枠取消済み予約へのconfirmChange（cancel:key 残留で idempotent 誤爆）', () => {
  // R2を確定→取消済→confirmChangeで cancel:R2 キーが既存→commitが idempotent:true を返し何も起きない
  api.confirmReservation(store, { studentId: 'S1', reservationId: 'R2', datetime: '2025-08-22T10:00:00+09:00', minutes: 60 }, { at: iso(2) });
  api.cancelReservation(store, { studentId: 'S1', reservationId: 'R2' }, { at: iso(5) });
  const before = store.count;
  let r; try { r = api.confirmChange(store, { reservationId: 'R2', newReservationId: 'R2N', changeId: 'CH2', newDatetime: '2025-08-23T10:00:00+09:00' }, { at: iso(6) }); } catch (e) { r = `THROW ${e.code}: ${e.message}`; }
  return { result: r, appended: store.count - before };
});

// === 6. 入金の虚無 ===
t('6a: amount=Infinity（直接呼び）', () => {
  // 請求作成
  store.append({ eventId: 'I1', type: 'INVOICE', occurredAt: iso(1), actor: 'teacher', reason: '請求', payload: { invoiceId: 'INV1', studentId: 'S1', month: '2025-08', amount: 10000 } });
  let r; try { r = api.recordPayment(store, { invoiceId: 'INV1', amount: Infinity, providerTxId: 'TX-INF' }, { at: iso(7) }); } catch (e) { r = `THROW ${e.code || e.message}`; }
  return r;
});
t('6b: Infinity入金後のJSONL書き出しと再読込', () => {
  const raw = fs.readFileSync(jp, 'utf8');
  const line = raw.split('\n').find((l) => l.includes('TX-INF'));
  let reparse = 'n/a'; try { const s2 = new EventStore(jp); reparse = `reload ok, count=${s2.count}`; } catch (e) { reparse = `RELOAD FAIL: ${e.message.slice(0, 80)}`; }
  return { line: line ? line.slice(0, 140) : null, reparse };
});
t('6c: providerTxId 既存 + 別invoiceId で入金（冪等誤爆で別請求が未入金のままok）', () => {
  store.append({ eventId: 'I2', type: 'INVOICE', occurredAt: iso(1), actor: 'teacher', reason: '請求', payload: { invoiceId: 'INV2', studentId: 'S1', month: '2025-09', amount: 5000 } });
  const r = api.recordPayment(store, { invoiceId: 'INV2', amount: 1000, providerTxId: 'TX-INF' }, { at: iso(8) });
  return { ok: r.ok, idempotent: !!r.idempotent };
});
t('6d: amount=0', () => api.recordPayment(store, { invoiceId: 'INV2', amount: 0, providerTxId: 'TX-Z' }, { at: iso(8) }));
t('6e: 存在しない請求への入金', () => api.recordPayment(store, { invoiceId: 'NOPE', amount: 100, providerTxId: 'TX-N' }, { at: iso(8) }));

// === 7. 空ビュー・非存在と空の区別 ===
t('7a: getMyReservations(存在しない生徒)', () => api.getMyReservations(store, 'GHOST'));
t('7b: getMyReservations(undefined)', () => api.getMyReservations(store, undefined));
t('7c: getRemaining(存在しない生徒)', () => api.getRemaining(store, 'GHOST'));
t('7d: getMyInvoices(空文字)', () => api.getMyInvoices(store, ''));
t('7e: approveSubmission approvedCandidateIds に重複', () => {
  api.submitReservation(store, { studentId: 'S1', submissionId: 'SUB9', candidateDatetimes: ['2025-09-05T10:00:00+09:00', '2025-09-06T10:00:00+09:00'], hopeCount: 1 }, { at: iso(9) });
  const sub = api.buildView(store).booking.submissions.SUB9;
  const ids = sub.candidates.map((c) => c.candidateId);
  return api.approveSubmission(store, { submissionId: 'SUB9', approvedCandidateIds: [ids[0], ids[0]] }, { at: iso(9) });
});
t('7f: dailyExecuteAll 対象0件', () => api.dailyExecuteAll(store, { at: '2025-01-01T23:00:00+09:00' }));
console.log('\nfinal events:', store.count);

// <<< /BLOCK footer