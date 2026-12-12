// >>> BLOCK header type=header
'use strict';
// Nullborn 実射撃: 空ファイル・空文字・null・0要素・1要素・10^6・重複キー・二度打ち
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventStore } = require('../src/events/store');
const api = require('../src/api');

const results = [];
// <<< /BLOCK header
// >>> BLOCK atk type=function
function atk(name, fn) {
  try {
    const r = fn();
    results.push({ name, ok: true, out: typeof r === 'string' ? r : JSON.stringify(r)?.slice(0, 300) });
  } catch (e) {
    results.push({ name, ok: false, err: `${e.code || ''} ${String(e.message).slice(0, 200)}` });
  }
}
// <<< /BLOCK atk
// >>> BLOCK section_2 type=module

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nullborn-'));
// <<< /BLOCK section_2
// >>> BLOCK jp type=function
const jp = (n) => path.join(dir, n);
// <<< /BLOCK jp
// >>> BLOCK section_4 type=module

// ── 攻撃1: 空のJSONL（0バイトファイル。存在するが空）
atk('A1 空JSONL(0バイト)からEventStore生成→API照会', () => {
  fs.writeFileSync(jp('empty.jsonl'), '');
  const s = new EventStore(jp('empty.jsonl'));
  const r = api.getRemaining(s, 'S1');
  return `count=${s.count} remaining=${JSON.stringify(r.remaining)}`;
});

// ── 攻撃2: 改行のみのファイル（空白行だらけ）
atk('A2 改行・空白のみのJSONL', () => {
  fs.writeFileSync(jp('blank.jsonl'), '\n\n   \n\t\n');
  const s = new EventStore(jp('blank.jsonl'));
  return `count=${s.count}`;
});

// ── 攻撃3: 空文字列 studentId / null payload 系
atk('A3 getRemainingに空文字列studentId', () => {
  const s = new EventStore(jp('a3.jsonl'));
  return JSON.stringify(api.getRemaining(s, ''));
});

// ── 攻撃4: submitReservation に candidateDatetimes: []（0要素）→ 仕様どおり拒否か
atk('A4 候補0件の予約申請', () => {
  const s = new EventStore(jp('a4.jsonl'));
  return JSON.stringify(api.submitReservation(s, { studentId: 'S1', submissionId: 'sub1', candidateDatetimes: [], hopeCount: 1 }));
});

// ── 攻撃5: 同じ候補日時を重複指定（重複キー）→ Setで潰されるがhopeCountとの整合は？
atk('A5 重複候補 ["D1","D1"] hopeCount=2', () => {
  const s = new EventStore(jp('a5.jsonl'));
  return JSON.stringify(api.submitReservation(s, { studentId: 'S1', submissionId: 'sub1', candidateDatetimes: ['2025-01-10T10:00:00+09:00', '2025-01-10T10:00:00+09:00'], hopeCount: 2 }));
});

// ── 攻撃6: 同一操作の二度打ち（冪等）— submitReservationを完全同引数で2回
atk('A6 予約申請の二度打ち(同一submissionId)', () => {
  const s = new EventStore(jp('a6.jsonl'));
  const p = { studentId: 'S1', submissionId: 'subX', candidateDatetimes: ['2025-01-10T10:00:00+09:00'], hopeCount: 1 };
  const r1 = api.submitReservation(s, p, { at: '2025-01-01T00:00:00+09:00' });
  const r2 = api.submitReservation(s, p, { at: '2025-01-01T00:00:00+09:00' });
  return `1st=${r1.events?.length} 2nd=${r2.events?.length} idempotent=${r2.idempotent}`;
});

// ── 攻撃7: 異なる生徒が同一submissionIdを使う（衝突は他人に吸収されるか）
atk('A7 別生徒が同一submissionId再利用', () => {
  const s = new EventStore(jp('a7.jsonl'));
  api.submitReservation(s, { studentId: 'S1', submissionId: 'subQ', candidateDatetimes: ['2025-01-10T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-01-01T00:00:00+09:00' });
  const r = api.submitReservation(s, { studentId: 'S2', submissionId: 'subQ', candidateDatetimes: ['2025-01-11T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-01-01T00:00:00+09:00' });
  return `S2の申請→ ${r.idempotent ? '冪等として握りつぶされた(S2の申請が消滅)' : `events=${r.events?.length}`}`;
});

// ── 攻撃8: recordPayment に amount: 0 / null
atk('A8 入金 amount=0', () => {
  const s = new EventStore(jp('a8.jsonl'));
  return JSON.stringify(api.recordPayment(s, { invoiceId: 'INV1', providerTxId: 'TX1', amount: 0 }));
});
atk('A9 入金 amount=null', () => {
  const s = new EventStore(jp('a9.jsonl'));
  return JSON.stringify(api.recordPayment(s, { invoiceId: 'INV1', providerTxId: 'TX1', amount: null }));
});

// ── 攻撃10: 10^6要素の候補配列
atk('A10 candidateDatetimes 100万件', () => {
  const s = new EventStore(jp('a10.jsonl'));
  const big = Array.from({ length: 1_000_000 }, (_, i) => `20${25 + (i % 5)}-01-01T00:00:0${i % 10}Z`);
  const t0 = Date.now();
  const r = api.submitReservation(s, { studentId: 'S1', submissionId: 'subBig', candidateDatetimes: big, hopeCount: 1000000 }, { at: '2025-01-01T00:00:00+09:00' });
  return `受付成功 events=${r.events?.length} evサイズ=${JSON.stringify(r.events[0]).length}B ${Date.now() - t0}ms`;
});

// ── 攻撃11: draft の occurredAt 未指定（at を省略）→ occurredAt: undefined がJSON化どうなるか
atk('A11 at省略で occurredAt=undefined のままappend', () => {
  const s = new EventStore(jp('a11.jsonl'));
  const r = api.submitReservation(s, { studentId: 'S1', submissionId: 'subNoAt', candidateDatetimes: ['2025-01-10T10:00:00+09:00'], hopeCount: 1 });
  const ev = r.events[0];
  return `occurredAt in JSON: ${JSON.stringify(ev).includes('"occurredAt"')}, value=${JSON.stringify(ev.occurredAt)}`;
});

// ── 攻撃12: payload 内の省略フィールド — actor空文字
atk('A12 actor="" で承認', () => {
  const s = new EventStore(jp('a12.jsonl'));
  api.submitReservation(s, { studentId: 'S1', submissionId: 'subA', candidateDatetimes: ['2025-01-10T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-01-01T00:00:00+09:00' });
  const r = api.approveSubmission(s, { submissionId: 'subA', approvedCandidateIds: ['c1'] }, { at: '2025-01-02T00:00:00+09:00', actor: '' });
  return `actor=${JSON.stringify(r.events?.[0]?.actor)}`;
});

// ── 攻撃13: allEvents() の戻りはsliceだが要素は共有 — 外部から破壊可能か（防御の虚無）
atk('A13 allEvents()戻り値の外部改変が正本投影へ波及', () => {
  const s = new EventStore(jp('a13.jsonl'));
  api.submitReservation(s, { studentId: 'S1', submissionId: 'subM', candidateDatetimes: ['2025-01-10T10:00:00+09:00'], hopeCount: 1 }, { at: '2025-01-01T00:00:00+09:00' });
  const evs = s.allEvents();
  evs[0].type = 'RESERVATION_CONFIRMED'; // 外部から正本イベントを書き換え
  const view = api.buildView(s);
  return `改変後の投影上の予約: ${JSON.stringify(Object.keys(view.booking.reservations))} status=${view.booking.reservations && Object.values(view.booking.reservations)[0]?.status}`;
});

// ── 攻撃14: idempotencyKey に空文字 — falsyなのでMapに入らない→空文字キーは無限登録可能か
atk('A14 idempotencyKey="" の二度打ち', () => {
  const s = new EventStore(jp('a14.jsonl'));
// <<< /BLOCK section_4
// >>> BLOCK mk type=function
  const mk = (i) => ({ eventId: `E${i}`, type: 'PAYMENT', occurredAt: '2025-01-01T00:00:00Z', actor: 'teacher', reason: 'r', payload: { invoiceId: 'I1', amount: 100, providerTxId: `TX${i}` }, idempotencyKey: '' });
// <<< /BLOCK mk
// >>> BLOCK footer type=footer
  s.append(mk(1));
  s.append(mk(2)); // 同一空キー
  return `空文字キーで2件とも登録成功 count=${s.count}`;
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'THROW'} | ${r.name} | ${r.ok ? r.out : r.err}`);

// <<< /BLOCK footer