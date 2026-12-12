// >>> BLOCK header type=header
// 虚無攻撃 — 空ゼロ重複冪等
import { EventStore, newEventId } from '../src/events/store.js';
import * as api from '../src/api.js';
import { projectBooking } from '../src/projections/booking.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'void-'));
const out = [];
// <<< /BLOCK header
// >>> BLOCK log type=function
const log = (n, r) => { out.push(`### ${n}\n${r}\n`); console.log(`[${n}] ${r}`); };
// <<< /BLOCK log
// >>> BLOCK mk type=function
const mk = () => new EventStore(path.join(tmp, `ev-${Math.random().toString(36).slice(2)}.jsonl`));
// <<< /BLOCK mk
// >>> BLOCK T type=function
const T = (h) => `2025-06-10T${h}:00:00+09:00`;
// <<< /BLOCK T
// >>> BLOCK footer type=footer

// A1: 空ストア照会
try {
  const s = mk();
  const r1 = api.getRemaining(s, 's1');
  const r2 = api.getMyReservations(s, 's1');
  const r3 = api.getMyInvoices(s, 's1');
  log('A1 空ストア照会', `OK remaining=${JSON.stringify(r1.remaining)} reservations=${r2.reservations.length} invoices=${r3.invoices.length}（空であること=正常空応答）`);
} catch (e) { log('A1 空ストア照会', `CRASH ${e.message}`); }

// A2: 全重複候補 + hopeCount>統合後候補数
try {
  const s = mk();
  api.submitReservation(s, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [T('10:00'), T('10:00'), T('10:00')], hopeCount: 2 });
  const b = projectBooking(s.allEvents());
  const cands = b.submissions.sub1.candidates.length;
  log('A2 全重複候補+hopeCount2', `受理済み。統合後候補=${cands}件 / hopeCount=2 → 正本に「2希望なのに候補1件」の不整合が刻まれる${cands === 1 ? '（実装欠陥候補）' : ''}`);
} catch (e) { log('A2 全重複候補+hopeCount2', `拒否: ${e.code || ''} ${e.message}`); }

// A3: 10^6 候補
try {
  const s = mk();
  const arr = Array.from({ length: 1_000_000 }, (_, i) => `2099-01-01T${String(i % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00+09:00`);
  const t0 = Date.now();
  const r = api.submitReservation(s, { studentId: 's1', submissionId: 'big', candidateDatetimes: arr, hopeCount: 1000 });
  log('A3 10^6候補', `受理 ${Date.now() - t0}ms 保存バイト=${fs.statSync(s.filePath).size}`);
} catch (e) { log('A3 10^6候補', `拒否/CRASH: ${e.message}`); }

// A4: at 未指定（occurredAt undefined）
try {
  const s = mk();
  api.submitReservation(s, { studentId: 's1', submissionId: 'x', candidateDatetimes: [T('10:00')], hopeCount: 1 });
  log('A4 at未指定', `受理（occurredAt undefined?）`);
} catch (e) { log('A4 at未指定', `throw: ${e.constructor.name}/${e.code || '-'}: ${e.message}`); }

// A5: confirmChange 冪等衝突 → 対が片だけ追加されるか
try {
  const s = mk();
  api.submitReservation(s, { studentId: 's1', submissionId: 's1sub', candidateDatetimes: [T('10:00')], hopeCount: 1 });
  api.approveSubmission(s, { submissionId: 's1sub', approvedCandidateIds: ['s1sub-c1'] });
  // 券付与
  s.append({ eventId: newEventId(), type: 'GRANT', occurredAt: T('09:00'), actor: 'teacher', reason: '券', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: T('10:00') });
  // 変更先IDに既存 r1 を指定（eventId 重複は commit の known では捕捉できない→store.append で対2が落ちる）
  const evs = s.allEvents();
  const conflictingId = evs.find(e => e.type === 'GRANT').eventId; // 任意の既存eventIdを newReservationId に…IDは文字列なら何でも。store検証は reservationId 型のみ
  // より直接的: 対2の payload は有効で eventId が confirm:r2。対を壊すには対2の draft が validateEvent に落ちること。
  // newDatetime を ISO 外にすれば reqStr 通り…api は iso() 検査する。→ 別経路: newSlotKey 競合は ApiError で対1前なので安全。
  // ここでは「same eventId reuse」: 対2の idempotencyKey confirm:rNew が既存 → commit known なら全体無追加=安全。
  log('A5 confirmChange 対原子性', '直接破壊経路なし（api 前段検査が対1前に走る）→ A5b で低レベル検証');
} catch (e) { log('A5', `CRASH ${e.message}`); }

// A5b: commit の部分追加 — drafts[1] のみ validateEvent 失敗
try {
  const s = mk();
  s.append({ eventId: newEventId(), type: 'GRANT', occurredAt: T('09:00'), actor: 'teacher', reason: '券', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  const d1 = { eventId: newEventId(), type: 'RESERVATION_CONFIRMED', occurredAt: T('09:30'), actor: 'teacher', reason: 'ok', payload: { studentId: 's1', reservationId: 'rA', minutes: 60, datetime: T('10:00') } };
  const d2 = { eventId: newEventId(), type: 'RESERVATION_CONFIRMED', occurredAt: T('09:30'), actor: 'teacher', reason: 'ok', payload: { studentId: 's1', reservationId: 'rB', minutes: 60, datetime: 'BAD' } }; // datetime string型は通る… occurredAt を壊す
  d2.occurredAt = 'not-iso'; // schema ISO 検査で落ちる
  try {
    api.commit(s, [d1, d2]);
    log('A5b commit部分追加', `追加された（対が片だけ）count=${s.count}`);
  } catch (e) {
    log('A5b commit部分追加', `throw 後 count=${s.count}（1件だけ入っていれば非対。0なら対保護）`);
  }
} catch (e) { log('A5b', `CRASH ${e.message}`); }

// A6: recordPayment に他人の eventId → 成功偽装
try {
  const s = mk();
  s.append({ eventId: 'E-OTHER', type: 'INVOICE', occurredAt: T('09:00'), actor: 'teacher', reason: '請求', payload: { studentId: 's1', invoiceId: 'i1', month: '2025-06', amount: 10000 } });
  const r = api.recordPayment(s, { invoiceId: 'i1', amount: 10000, providerTxId: 'tx1', eventId: 'E-OTHER' });
  const has = s.allEvents().some(e => e.type === 'PAYMENT');
  log('A6 他人eventIdで入金', `応答=${JSON.stringify(r)} PAYMENT記録=${has}${!has && r.ok ? ' ← 成功偽装（無記録ok）' : ''}`);
} catch (e) { log('A6', `throw ${e.code || ''}: ${e.message}`); }

// A7: 非ISOだが Date.parse 可能な datetime
try {
  const s = mk();
  s.append({ eventId: newEventId(), type: 'GRANT', occurredAt: T('09:00'), actor: 'teacher', reason: '券', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r9', minutes: 60, datetime: 'June 10, 2025 10:00 AM' });
  const r = s.allEvents().find(e => e.type === 'RESERVATION_CONFIRMED');
  log('A7 非ISO日時', `受理された datetime="${r?.payload.datetime}"`);
} catch (e) { log('A7 非ISO日時', `拒否 ${e.code || ''}: ${e.message}`); }

// A8: 同一 idempotencyKey・別内容
try {
  const s = mk();
  s.append({ eventId: newEventId(), type: 'GRANT', occurredAt: T('09:00'), actor: 'teacher', reason: '券', payload: { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' } });
  api.confirmReservation(s, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: T('10:00') });
  try {
    // 別予約・別生徒だが同じキーconfirm:r1 は付かない。直接低レベルで
    s.append({ eventId: newEventId(), type: 'INVOICE', occurredAt: T('09:00'), actor: 'x', reason: 'r', idempotencyKey: 'confirm:r1', payload: { studentId: 's2', invoiceId: 'i9', month: '2025-06', amount: 1 } });
    log('A8 同一冪等キー別内容', '受理されてしまった（キー衝突未検出）');
  } catch (e) { log('A8 同一冪等キー別内容', `拒否: ${e.message.slice(0, 60)}`); }
} catch (e) { log('A8', `CRASH ${e.message}`); }

// A9: 破損 JSONL 起動
try {
  const f = path.join(tmp, 'broken.jsonl');
  fs.writeFileSync(f, '{"eventId":"a","type":"GRANT"}\n{"eventId":"b", TRUNC\n');
  try { new EventStore(f); log('A9 破損JSONL', '起動した（黙って読み飛ばした?）'); }
  catch (e) { log('A9 破損JSONL', `起動不能: ${e.constructor.name}: ${String(e.message).slice(0, 60)} → 1行の破損で全システム停止`); }
} catch (e) { log('A9', `CRASH ${e.message}`); }

// A10: 10^6 イベントリプレイ
try {
  const evs = [];
  for (let i = 0; i < 1_000_000; i++) {
    evs.push({ eventId: 'E' + i, type: 'GRANT', occurredAt: T('09:00'), actor: 't', reason: 'r', payload: { studentId: 's' + (i % 100), minutes: 60, grantId: 'g' + i, feeBasisId: 'f' } });
  }
  const t0 = Date.now();
  projectBooking(evs);
  log('A10 10^6イベントリプレイ', `${Date.now() - t0}ms`);
} catch (e) { log('A10', `CRASH ${e.message}`); }

fs.writeFileSync(path.join(tmp, 'out.txt'), out.join('\n'));

// <<< /BLOCK footer