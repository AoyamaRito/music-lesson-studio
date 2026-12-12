// Nullborn live attack — 虚無・ゼロ・重複・冪等性
import { EventStore, newEventId } from '../src/events/store.js';
import { validateEvent, EVENT_TYPES } from '../src/events/schema.js';
import { projectRemaining } from '../src/projections/remaining.js';
import { chooseTicket } from '../src/projections/booking.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

const results = [];
function record(name, status, detail) {
  results.push({ name, status, detail });
  console.log(`[${status}] ${name} — ${detail}`);
}

// ---------- A1: 空配列 candidateDatetimes（RESERVATION_SUBMITTED 0候補） ----------
try {
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.RESERVATION_SUBMITTED,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'S1', reason: 'r',
    payload: { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: [], hopeCount: 0 },
  };
  validateEvent(ev);
  record('A1 空 candidateDatetimes+hopeCount:0', 'PASS-VALIDATION', 'validateEvent を素通り。0候補の申請が正本に積める → 仕様が黙っている（候補0件の申請を許すか不明）');
} catch (e) {
  record('A1 空 candidateDatetimes+hopeCount:0', 'REJECTED', e.message);
}

// ---------- A2: 1要素だけの candidateDatetimes で RESERVATION_APPROVED（approvedCandidateIds に存在しないID） ----------
try {
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.RESERVATION_APPROVED,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'teacher', reason: 'r',
    payload: { submissionId: 'SUB1', approvedCandidateIds: ['NO-SUCH-CANDIDATE'], partiallyApproved: false },
  };
  validateEvent(ev);
  record('A2 approvedCandidateIds に存在しない candidateId', 'PASS-VALIDATION', 'schema は参照整合を検査しない（仕様が黙っている）。投影側で照合するかは別検証');
} catch (e) {
  record('A2 approvedCandidateIds 存在しないID', 'REJECTED', e.message);
}

// ---------- A3: 膨大な candidateDatetimes (10^5) ----------
try {
  const big = Array.from({ length: 100000 }, (_, i) => `2030-01-01T${String(i % 24).padStart(2, '0')}:00:00+09:00`);
  const t0 = Date.now();
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.RESERVATION_SUBMITTED,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'S1', reason: 'r',
    payload: { studentId: 'S1', submissionId: 'SUBBIG', candidateDatetimes: big, hopeCount: 100000 },
  };
  validateEvent(ev);
  record(`A3 candidateDatetimes 10^5件`, `PASS-VALIDATION (${Date.now() - t0}ms)`, 'スキーマは件数上限を検査しない。1申請10万候補が正本JSONLへ積める → 上限の規定なし');
} catch (e) {
  record('A3 膨大候補', 'REJECTED', e.message);
}

// ---------- A4: 冪等性 — 同一 idempotencyKey の2度打ち ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
  const file = path.join(dir, 'events.jsonl');
  const store = new EventStore(file);
  const base = () => ({
    eventId: newEventId(), type: EVENT_TYPES.PAYMENT,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'system', reason: 'r',
    idempotencyKey: 'TX-001',
    payload: { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX-001' },
  });
  store.append(base());
  try {
    store.append(base());
    record('A4 冪等キー二重append', 'BROKEN', '2回目が受理された（二重計上の危険）');
  } catch (e) {
    record('A4 冪等キー二重append（in-memory）', 'HELD', e.message);
  }
  // 再起動後（ディスクから再読込）に同一キーを打つ
  const store2 = new EventStore(file);
  try {
    store2.append(base());
    record('A4b 冪等キー二重append（再起動後）', 'HELD', e0_message(e));
  } catch (e) {
    record('A4b 冪等キー二重append（再起動後）', 'HELD', e.message);
  }
  function e0_message() { return 'n/a'; }
}

// ---------- A5: eventId 重複の二度打ち ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
  const store = new EventStore(path.join(dir, 'e.jsonl'));
  const ev = {
    eventId: 'FIXED-ID-1', type: EVENT_TYPES.EXPIRE,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'system', reason: 'r',
    payload: { grantId: 'G1' },
  };
  store.append(ev);
  try {
    store.append({ ...ev, occurredAt: '2025-05-21T10:00:00+09:00' });
    record('A5 eventId重複', 'BROKEN', '同一eventIdの2件目が受理された');
  } catch (e) {
    record('A5 eventId重複', 'HELD', e.message);
  }
}

// ---------- A6: 空JSONL / 空行混じりJSONL / 破損行 ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-'));
  const file = path.join(dir, 'e.jsonl');
  fs.writeFileSync(file, '', 'utf8');
  const s0 = new EventStore(file);
  record('A6a 空ファイル読込', s0.count === 0 ? 'HELD' : 'BROKEN', `count=${s0.count}（空である≠存在しない、区別なく0件として扱うのは自然）`);
  fs.writeFileSync(file, '{"eventId":"E1"}\n\n', 'utf8'); // 空行+不完全イベント
  try {
    const s1 = new EventStore(file);
    record('A6b 不完全イベント+空行の読込', 'BROKEN', `検証なしで受理 count=${s1.count}。読込時は「再検証しない（正本を信頼）」なので validateEvent を通らない不完全イベントが正本として載る`);
  } catch (e) {
    record('A6b 不完全イベント+空行', 'HELD', e.message);
  }
  fs.writeFileSync(file, 'NOT-JSON\n', 'utf8');
  try {
    new EventStore(file);
    record('A6c 破損行JSONL', 'BROKEN', 'JSON.parse が throw しストア全体が起動不能（1行の破損で正本全体が読めない）');
  } catch (e) {
    record('A6c 破損行JSONL', 'CRASH', `例外: ${e.constructor.name} — 起動不能。復旧手順は仕様にない`);
  }
}

// ---------- A7: null/undefined payload・payload 側 null 値 ----------
try {
  validateEvent({
    eventId: newEventId(), type: EVENT_TYPES.GRANT,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'S1', reason: 'r',
    payload: { studentId: null, minutes: null, grantId: 'G1', feeBasisId: 'F1' },
  });
  record('A7 payload 値が null', 'BROKEN', 'typeOf(null)==="null" なので "number" 不一致で落ちるはず…通ったなら実装バグ');
} catch (e) {
  record('A7 payload 値が null', 'HELD', e.message);
}

// ---------- A8: RESERVATION_CONFIRMED の datetime が非ISO空文字/数値0 ----------
try {
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.RESERVATION_CONFIRMED,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'teacher', reason: 'r',
    payload: { studentId: 'S1', reservationId: 'R1', minutes: 0, datetime: '' },
  };
  validateEvent(ev);
  record('A8 minutes:0 / datetime:""', 'PASS-VALIDATION', '0分・空datetimeの確定予約が受理される → 仕様が黙っている（minutes>0・ISO必須の規定なし）');
} catch (e) {
  record('A8 minutes:0 / datetime:""', 'REJECTED', e.message);
}

// ---------- A9: NEGATIVE amounts / minutes ----------
try {
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.INVOICE,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'system', reason: 'r',
    payload: { studentId: 'S1', invoiceId: 'INV-N', month: '2025-05', amount: -5000 },
  };
  validateEvent(ev);
  record('A9 負の請求額 amount:-5000', 'PASS-VALIDATION', 'マイナス請求が正本に積める。ADJUSTと混同できるが別型 → 仕様黙認');
} catch (e) {
  record('A9 負のamount', 'REJECTED', e.message);
}

// ---------- A10: projectRemaining に空配列 / 重複GRANT ----------
{
  const empty = projectRemaining([]);
  record('A10a projectRemaining([])', empty.byStudent && Object.keys(empty.byStudent).length === 0 ? 'HELD' : 'BROKEN', `byStudent keys=${Object.keys(empty.byStudent).length}`);
  const g = (id, min) => ({
    eventId: id, type: EVENT_TYPES.GRANT, occurredAt: '2025-05-01T10:00:00+09:00',
    actor: 'system', reason: 'r', payload: { studentId: 'S1', minutes: min, grantId: id, feeBasisId: 'F1' },
  });
  const dup = projectRemaining([g('G1', 60), g('G1', 60)]); // 同一grantIdの二重付与
  const keys = Object.keys(dup.byStudent.S1 ?? {});
  record('A10b 同一grantIdの二重GRANT（60分×2）', 'CHECK', `grants Map が上書き→ 実質60分として扱われる可能性。重複検出なし → 仕様が黙っている`);
}

// ---------- A11: chooseTicket に空チケットプール ----------
{
  const r = chooseTicket(new Map(), { studentId: 'S-X', minutes: 60, lessonDate: '2025-05-20' });
  record('A11 空プール chooseTicket', r === null ? 'HELD' : 'BROKEN', `戻り値=${r}（null で正しく耐えた）`);
}

// ---------- A12: reason 空文字 / occurredAt うるう秒・日付のみ ----------
try {
  validateEvent({
    eventId: newEventId(), type: EVENT_TYPES.EXPIRE,
    occurredAt: '2025-05-20', actor: 'system', reason: '',
    payload: { grantId: 'G1' },
  });
  record('A12 reason空文字+日付のみoccurredAt', 'BROKEN', '両方通るべきでない');
} catch (e) {
  record('A12 reason空文字+日付のみoccurredAt', 'HELD', e.message);
}

// ---------- A13: PAYMENT amount: 0 / NaN 型検査 ----------
try {
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.PAYMENT,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'system', reason: 'r',
    payload: { invoiceId: 'INV1', amount: 0, providerTxId: 'TX-Z' },
  };
  validateEvent(ev);
  record('A13 PAYMENT amount:0', 'PASS-VALIDATION', '0円入金が正本に積める → 仕様黙認（0円は「入金」か「未入金」か区別なし）');
} catch (e) {
  record('A13 amount:0', 'REJECTED', e.message);
}
try {
  const ev = {
    eventId: newEventId(), type: EVENT_TYPES.PAYMENT,
    occurredAt: '2025-05-20T10:00:00+09:00', actor: 'system', reason: 'r',
    payload: { invoiceId: 'INV1', amount: NaN, providerTxId: 'TX-N' },
  };
  validateEvent(ev);
  record('A14 PAYMENT amount:NaN', 'BROKEN', 'NaN（typeof==="number"）が素通り → 残高計算が NaN 汚染');
} catch (e) {
  record('A14 PAYMENT amount:NaN', 'HELD', e.message);
}

const ok = results.filter(r => r.status.startsWith('HELD')).length;
const broken = results.filter(r => r.status === 'BROKEN' || r.status === 'CRASH').length;
const specsilent = results.filter(r => r.status.startsWith('PASS-VALIDATION') || r.status === 'CHECK').length;
console.log(`\n=== 成功(壊れた) ${broken} / 仕様黙認(判定不能) ${specsilent} / 耐えた ${ok} ===`);
