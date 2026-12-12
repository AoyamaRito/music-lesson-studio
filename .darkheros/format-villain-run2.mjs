// >>> BLOCK header type=header
// 入力形式歪め悪役 — 実攻その2
import fs from 'fs';
const { EventStore } = await import('../src/events/store.js');
const api = await import('../src/api.js');
const dir = '/home/aoyama/music-lesson-studio/data-attack-fv2';
fs.rmSync(dir, { recursive: true, force: true });

// <<< /BLOCK header
// >>> BLOCK fresh type=function
function fresh() { return new EventStore(dir + '/ev.jsonl'); }
// <<< /BLOCK fresh
// >>> BLOCK section_2 type=module
const R = [];
// <<< /BLOCK section_2
// >>> BLOCK atk type=function
function atk(name, fn) {
  const store = fresh();
  try { const out = fn(store); R.push([name, 'OK(耐えた)', JSON.stringify(out).slice(0, 140)]); }
  catch (e) { R.push([name, e.code ? '拒否' : 'CRASH', String(e.message).slice(0, 140)]); }
}
// <<< /BLOCK atk
// >>> BLOCK footer type=footer

// 攻撃1: iso() を通るスラッシュ日付で cancelReservation → 文字列比較で誤 FEE 判定
atk('A1 slash-date cancel → 誤FEE', (s) => {
  api.grantTicket ? null : null;
  // 60分券を GRANT 相当で用意する必要があるが cancel は券不要。まず confirm が必要 → 代わりに直接 cancel は CONFIRMED が必要。
  return 'setup-required';
});

// 攻撃1': slash-date の confirmReservation での lessonDate slice
atk('A1 confirm with "2026/03/20T10:00"', (s) => {
  s.append({ eventId: 'G1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 'teacher', reason: '付与', payload: { studentId: 'S1', minutes: 60, grantId: 'T1', feeBasisId: 'F1' } });
  return api.confirmReservation(s, { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026/03/20T10:00' });
});

// 攻撃2: hopeCount が重複除去後の候補数を超える
atk('A2 dup-candidates hopeCount=2/2', (s) => {
  return api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2026-04-01T10:00', '2026-04-01T10:00'], hopeCount: 2 });
});

// 攻撃3: 同一瞬間の別表記が重複候補として数える
atk('A3 "T10:00" vs "T10:00:00" 別候補扱い', (s) => {
  return api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2026-04-01T10:00', '2026-04-01T10:00:00+09:00'], hopeCount: 2 });
});

// 攻撃4: providerTxId 前後空白で二重入金
atk('A4 providerTxId " TX1" 二重', (s) => {
  s.append({ eventId: 'I1', type: 'INVOICE', occurredAt: '2026-03-01T00:00:00+09:00', actor: 'teacher', reason: '請求', payload: { invoiceId: 'INV1', studentId: 'S1', month: '2026-03', amount: 10000 } });
  const r1 = api.recordPayment(s, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1' });
  try {
    const r2 = api.recordPayment(s, { invoiceId: 'INV1', amount: 10000, providerTxId: ' TX1' });
    return { r1: r1.idempotent ?? 'appended', r2: r2.idempotent ?? 'appended!! 二重入金' };
  } catch (e) { return { r1: 'appended', r2: 'rejected: ' + e.code }; }
});

// 攻撃5: JSONL 先頭 BOM でストア起動クラッシュ
atk('A5 BOM in ev.jsonl', () => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/ev-bom.jsonl', '\uFEFF' + JSON.stringify({ eventId: 'E1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 't', reason: 'r', payload: {} }) + '\n', 'utf8');
  new EventStore(dir + '/ev-bom.jsonl');
  return '起動成功';
});

// 攻撃6: JSONL 途中に壊れた行（外部編集・切断想定）
atk('A6 broken line in ev.jsonl', () => {
  fs.writeFileSync(dir + '/ev-brk.jsonl', JSON.stringify({ eventId: 'E1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 't', reason: 'r', payload: {} }) + '\n{"eventId": "E2", ty\n', 'utf8');
  new EventStore(dir + '/ev-brk.jsonl');
  return '起動成功';
});

// 攻撃7: 制御文字入り studentId
atk('A7 studentId with \\u0000/NEL', (s) => {
  const r = api.submitReservation(s, { studentId: 'S1\u0000\u2028', submissionId: 'SUB\u00A0X', candidateDatetimes: ['2026-04-01T10:00'], hopeCount: 1 });
  return { accepted: r.ok, stored: s.allEvents()[0].payload.studentId };
});

// 攻撃8: NFKC 全角 "Ｓ１" と "S1" は別人
atk('A8 全角studentId別人扱い', (s) => {
  s.append({ eventId: 'G1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'T1', feeBasisId: 'F1' } });
  try {
    return api.confirmReservation(s, { studentId: 'Ｓ1', reservationId: 'R9', minutes: 60, datetime: '2026-03-20T10:00:00+09:00' });
  } catch (e) { return 'rejected: ' + e.code; }
});

// 攻撃9: amount = Infinity / 0.1 反復
atk('A9 amount=Infinity', (s) => {
  s.append({ eventId: 'I1', type: 'INVOICE', occurredAt: '2026-03-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { invoiceId: 'INV1', studentId: 'S1', month: '2026-03', amount: 10000 } });
  try { return api.recordPayment(s, { invoiceId: 'INV1', amount: Infinity, providerTxId: 'TXINF' }); }
  catch (e) { return 'rejected: ' + e.code; }
});

// 攻撃10: at に ISO でないparse可能文字列（dailyExecuteAll 冪等キー崩壊）
atk('A10 dailyExecuteAll at="2026/04/01"', (s) => {
  try { return api.dailyExecuteAll(s, { at: '2026/04/01' }); }
  catch (e) { return 'rejected: ' + e.code + ' ' + e.message.slice(0, 60); }
});

// 攻撃11: candidateDatetime に Date 様オブジェクト/数値
atk('A11 candidate as number', (s) => {
  try { return api.submitReservation(s, { studentId: 'S1', submissionId: 'S', candidateDatetimes: [1743488400000], hopeCount: 1 }); }
  catch (e) { return 'rejected: ' + e.code; }
});

// 攻撃12: トリムで消える空白のみの submissionId
atk('A12 submissionId="  "', (s) => {
  try { return api.submitReservation(s, { studentId: 'S1', submissionId: '  ', candidateDatetimes: ['2026-04-01T10:00'], hopeCount: 1 }); }
  catch (e) { return 'rejected: ' + e.code; }
});

// 攻撃13: reason:'SCHOOL' の大文字小文字・前後空白（生徒側で学校都合を偽装）
atk('A13 reason="school "/" SCHOOL"', (s) => {
  s.append({ eventId: 'C1', type: 'RESERVATION_CONFIRMED', occurredAt: '2026-04-01T00:00:00+09:00', actor: 'teacher', reason: 'r', payload: { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026-04-10T10:00:00+09:00', ticketGrantId: 'T1' } });
  s.append({ eventId: 'G1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 't', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'T1', feeBasisId: 'F1' } });
  for (const reason of ['school ', ' SCHOOL', 'School']) {
    try {
      const evs = s.allEvents().length;
      const r = api.cancelReservation(s, { studentId: 'S1', reservationId: 'R1', reason }, { at: '2026-04-09T10:00:00+09:00', actor: 'S1' });
      if (s.allEvents().length > evs) return { reason, result: s.allEvents().at(-1).type };
    } catch (e) { /* 次へ */ }
  }
  return 'all rejected';
});

// 攻撃14: event store 再読込時の idempotencyKey 型ゆらぎ（数値キー）
atk('A14 idempotencyKey=123 (number)', (s) => {
  s.append({ eventId: 'E1', type: 'GRANT', occurredAt: '2026-03-01T00:00:00+09:00', actor: 't', reason: 'r', payload: {}, idempotencyKey: 123 });
  const s2 = new EventStore(dir + '/ev.jsonl');
  return { keys: [...s2.allEvents().map(e => typeof e.idempotencyKey)] };
});

for (const [n, v, d] of R) console.log(`[${v}] ${n} :: ${d}`);

// <<< /BLOCK footer