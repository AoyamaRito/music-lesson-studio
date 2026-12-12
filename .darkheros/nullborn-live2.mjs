// >>> BLOCK header type=header
// Nullborn（虚無を奉じる者）実弾攻撃 — 空不存在ゼロ単一巨大重複二度打ち
import assert from 'node:assert';
const A = await import('../src/api.js').then(m => m.default || m);
const api = await import('../src/api.js');
const storeMod = await import('../src/events/store.js');
const { ApiError } = api;

// <<< /BLOCK header
// >>> BLOCK mkStore type=function
function mkStore() {
  // store.js の内部を確認して生成
  const m = storeMod.default || storeMod;
  return m.createStore ? m.createStore({ /* memory */ }) : new m.EventStore({ /* memory */ });
}
// <<< /BLOCK mkStore
// >>> BLOCK section_2 type=module

let store;
try { store = mkStore(); } catch (e) { console.log('STORE_INIT_FALLBACK', e.message); }
if (!store) {
  // フォールバック: store モジュールの export を列挙
  console.log('store exports:', Object.keys(storeMod.default || storeMod));
  process.exit(2);
}

const attempts = [];
// <<< /BLOCK section_2
// >>> BLOCK try_ type=function
function try_(name, fn) {
  try { const r = fn(); attempts.push([name, 'OK', JSON.stringify(r).slice(0, 160)]); }
  catch (e) { attempts.push([name, e instanceof ApiError ? `ApiError:${e.code}` : `THROW:${e.constructor.name}`, e.message.slice(0, 120)]); }
}
// <<< /BLOCK try_
// >>> BLOCK JST type=function
const JST = (d) => d; // iso はパース可能なら通す
// <<< /BLOCK JST
// >>> BLOCK footer type=footer

// --- 攻撃1: 空文字 studentId の照会（getMyReservations は reqStr なし）
try_('A1 getMyReservations("") → 空？', () => api.getMyReservations(store, ''));
try_('A1b getMyReservations(undefined)', () => api.getMyReservations(store, undefined));
try_('A1c getMyInvoices("")', () => api.getMyInvoices(store, ''));

// --- 攻撃2: 候補重複 + hopeCount が raw 長基準で検査される
try_('A2 重複3件×hopeCount3', () => api.submitReservation(store, {
  studentId: 's1', submissionId: 'sub-dup',
  candidateDatetimes: ['2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00', '2025-06-01T10:00:00+09:00'],
  hopeCount: 3,
}));

// --- 攻撃3: 巨大候補（10^6 distinct）
try_('A3 候補10^6', () => api.submitReservation(store, {
  studentId: 's1', submissionId: 'sub-big',
  candidateDatetimes: Array.from({ length: 1e6 }, (_, i) => `2025-06-01T10:00:00.000Z${i}`.replace('Z' + i, `.${String(i).padStart(6,'0')}Z`)),
  hopeCount: 1,
}));

// --- 攻撃4: 存在しない予約の取消 / 空ストアでの dailyExecuteAll
try_('A4 cancel 存在しない予約', () => api.cancelReservation(store, { studentId: 's1', reservationId: 'nope' }, { at: '2025-06-01T00:00:00+09:00' }));
try_('A4b dailyExecuteAll 空ストア', () => api.dailyExecuteAll(store, { at: '2025-06-01T23:00:00+09:00' }));

// --- 攻撃5: at 未指定（occurredAt undefined）で confirm
try_('A5 submit at undefined', () => api.submitReservation(store, {
  studentId: 's1', submissionId: 'sub-noat',
  candidateDatetimes: ['2025-06-02T10:00:00+09:00'], hopeCount: 1,
}, {}));

// --- 攻撃6: うるう年不存在日 2025-02-30（Date.parse は繰り上げで通る）
try_('A6 datetime 2025-02-30', () => api.submitReservation(store, {
  studentId: 's1', submissionId: 'sub-feb30',
  candidateDatetimes: ['2025-02-30T10:00:00Z'], hopeCount: 1,
}));

// --- 攻撃7: 同一候補IDの二重承認（配列内重複）
try_('A7 承認候補重複', () => api.approveSubmission(store, { submissionId: 'sub-dup', approvedCandidateIds: ['x', 'x'] }));

// --- 攻撃8: amount に Infinity / 1e-300
try_('A8 recordPayment amount=Infinity', () => api.recordPayment(store, { invoiceId: 'inv1', providerTxId: 'tx1', amount: Infinity }));
try_('A8b amount=1e-300', () => api.recordPayment(store, { invoiceId: 'inv1', providerTxId: 'tx2', amount: 1e-300 }));

// --- 攻撃9: cancelReservation 二度打ち（同一 reservationId）
const st2 = mkStore();
try_('A9 二度取消 1回目', () => api.cancelReservation(st2, { studentId: 's1', reservationId: 'r1' }, { at: '2025-06-01T00:00:00+09:00' }));
try_('A9 二度取消 2回目', () => api.cancelReservation(st2, { studentId: 's1', reservationId: 'r1' }, { at: '2025-06-01T00:00:00+09:00' }));

for (const [n, s, m] of attempts) console.log(`${s.padEnd(22)} | ${n} | ${m}`);

// <<< /BLOCK footer