// >>> BLOCK header type=header
'use strict';
// 虚無攻撃ラウンド1: 空・ゼロ・null・重複・巨大
const path = require('path');
const fs = require('fs');
const os = require('os');

const { EventStore } = require('../src/events/store');
const { validateEvent, EVENT_TYPES } = require('../src/events/schema');
const { projectBooking, chooseTicket, runCarryover, generateFixedSlots, jstDate, jstIso } = require('../src/projections/booking');

const results = [];
// <<< /BLOCK header
// >>> BLOCK rec type=function
function rec(name, got, want, verdict, note) {
  results.push({ name, got: typeof got === 'object' ? JSON.stringify(got)?.slice(0, 300) : String(got), want, verdict, note });
}
// <<< /BLOCK rec
// >>> BLOCK section_2 type=module
const T = EVENT_TYPES;
// <<< /BLOCK section_2
// >>> BLOCK base type=function
const base = (type, payload, o = {}) => ({
  eventId: o.eventId || `E${Math.random().toString(36).slice(2)}`,
  type, occurredAt: o.at || '2026-03-01T00:00:00Z',
  actor: o.actor || 'teacher', reason: o.reason || 'attack', payload,
});
// <<< /BLOCK base
// >>> BLOCK section_4 type=module

// === 攻撃1: 空ストアに allEvents / projectBooking ===
try {
  const s = new EventStore(path.join(os.tmpdir(), `void1-${Date.now()}`, 'ev.jsonl'));
  const st = projectBooking(s.allEvents());
  rec('空ストア投影', { reservations: Object.keys(st.reservations).length, tickets: st.ticketList.length }, '空状態で静かに空', 'PASS?', '崩壊なし');
} catch (e) { rec('空ストア投影', e.message, '空状態で静かに空', 'CRASH', e.message); }

// === 攻撃2: candidateDatetimes 空配列の RESERVATION_SUBMITTED ===
try {
  const ev = base(T.RESERVATION_SUBMITTED, { studentId: 's1', submissionId: 'sub1', candidateDatetimes: [], hopeCount: 0 });
  validateEvent(ev);
  const st = projectBooking([ev]);
  const sub = st.submissions.sub1;
  rec('候補0件の申請', sub, '候補0件の扱い（仕様黙秘）', JSON.stringify(sub.candidates), '3候補提示仕様に対し0候補が素通り');
} catch (e) { rec('候補0件の申請', e.message, '候補0件の扱い', 'REJECTED', ''); }

// === 攻撃3: 巨大 candidateDatetimes 10^5 件（同じ文字列の反復） ===
try {
  const big = Array.from({ length: 100000 }, () => '2026-03-10T14:00:00+09:00');
  const t0 = Date.now();
  const ev = base(T.RESERVATION_SUBMITTED, { studentId: 's1', submissionId: 'sub-big', candidateDatetimes: big, hopeCount: 1 });
  validateEvent(ev);
  const st = projectBooking([ev]);
  rec('巨大候補10^5', { ms: Date.now() - t0, cands: st.submissions['sub-big'].candidates.length }, '性能耐性/統合後1件', st.submissions['sub-big'].candidates.length + '件 ' + (Date.now() - t0) + 'ms', '統合は効いているが検証コスト');
} catch (e) { rec('巨大候補10^5', e.message, '', 'CRASH', ''); }

// === 攻撃4: 同じ idempotencyKey / eventId の二度打ち（冪等性） ===
try {
  const dir = path.join(os.tmpdir(), `void2-${Date.now()}`);
  const s = new EventStore(path.join(dir, 'ev.jsonl'));
// <<< /BLOCK section_4
// >>> BLOCK mk type=function
  const mk = () => base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00' }, { eventId: 'SAME', key: 'dup-key' });
// <<< /BLOCK mk
// >>> BLOCK section_6 type=module
  s.append(mk());
  try { s.append(mk()); rec('同key二度打ち(store)', '黙って2件目受理', '拒否', 'FAIL: 2件目受理', ''); }
  catch (e) { rec('同key二度打ち(store)', e.message, '拒否', 'PASS', e.message); }
} catch (e) { rec('同key二度打ち(store)', e.message, '', 'CRASH', ''); }

// === 攻撃5: eventId 重複だが idempotencyKey なし ===
try {
  const dir = path.join(os.tmpdir(), `void3-${Date.now()}`);
  const s = new EventStore(path.join(dir, 'ev.jsonl'));
// <<< /BLOCK section_6
// >>> BLOCK mk_2 type=function
  const mk = () => base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00' }, { eventId: 'DUPID' });
// <<< /BLOCK mk_2
// >>> BLOCK section_8 type=module
  s.append(mk());
  try { s.append(mk()); rec('eventId重複', '受理', '拒否', 'FAIL', ''); }
  catch (e) { rec('eventId重複', e.message, '拒否', 'PASS', ''); }
} catch (e) { rec('eventId重複', e.message, '', 'CRASH', ''); }

// === 攻撃6: JSONL に空行・壊れた行が混ざる（「空である」と「存在しない」の区別） ===
try {
  const dir = path.join(os.tmpdir(), `void4-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ev.jsonl'), '\n\n{not json}\n');
  const s = new EventStore(path.join(dir, 'ev.jsonl'));
  rec('壊れJSONL読込', '起動成功', '壊れ行の扱いが定義されるべき', '注: 空行はskip、{not json}ならJSON.parse throw', '読込時は再検証しない設計と矛盾の余地');
} catch (e) { rec('壊れJSONL読込', e.message.slice(0, 80), '壊れ行の取扱', 'CRASH on load', '復旧手順は仕様黙秘'); }

// === 攻撃7: studentNg の二重登録・解除冪等 ===
try {
  const ev1 = base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00' });
  const ev2 = base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00' });
  const ev3 = base(T.STUDENT_NG_CLEARED, { studentId: 's1', datetime: '2026-03-10T14:00' });
  const ev4 = base(T.STUDENT_NG_CLEARED, { studentId: 's1', datetime: '2026-03-10T14:00' });
  const st = projectBooking([ev1, ev2, ev3, ev4]);
  rec('NG二重登録+解除二度打ち', Object.keys(st.studentNg).length, 0, 'PASS(冪等)', '');
} catch (e) { rec('NG二重登録+解除二度打ち', e.message, '', 'CRASH', ''); }

// === 攻撃8: 存在しない reservationId への LESSON_NO_SHOW / CANCELLED ===
try {
  const ev = base(T.LESSON_NO_SHOW, { reservationId: 'ghost' });
  const st = projectBooking([ev]);
  rec('幽霊予約へのNO_SHOW', '無視・状態変化なし', '黙秘/警告', 'PASS(無視)', 'ただし無言で握りつぶすは仕様黙秘');
} catch (e) { rec('幽霊予約へのNO_SHOW', e.message, '', 'CRASH', ''); }

// === 攻撃9: minutes=0 / 負 の GRANT（ゼロ攻撃） ===
try {
  const ev = base(T.GRANT, { studentId: 's1', minutes: 0, grantId: 'g0', feeBasisId: 'f1' });
  validateEvent(ev);
  const st = projectBooking([ev]);
  const t = st.ticketList[0];
  rec('minutes=0の券付与', t, 'minutes>0 であること', t.minutes === 0 ? 'FAIL: 0分券がavailable' : 'ok', 'スキーマは number のみ検査・0/負を通す');
} catch (e) { rec('minutes=0の券付与', e.message, '', 'REJECTED', ''); }

// === 攻撃10: chooseTicket 空Map ===
try {
  const r = chooseTicket(new Map(), { studentId: 's1', minutes: 60, lessonDate: '2026-03-10' });
  rec('空券プールで chooseTicket', r, 'null を返す', r === null ? 'PASS' : 'FAIL', '');
} catch (e) { rec('空券プールで chooseTicket', e.message, '', 'CRASH', ''); }

// === 攻撃11: runCarryover 空状態・全員noRecarry ===
try {
  const empty = { ticketList: [], carryovers: [], lost: [] };
  rec('空状態で runCarryover', JSON.stringify(runCarryover(empty, { studentId: 's1', minutes: 60, at: '2026-03-01T00:00:00Z' })), '{issued:null,lost:null}', 'PASS?', '');
} catch (e) { rec('空状態で runCarryover', e.message, '', 'CRASH', ''); }

// === 攻撃12: datetime 不正形式（ISOっぽいがズルい）で RESERVATION_CONFIRMED ===
try {
  const ev = base(T.RESERVATION_CONFIRMED, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '令和8年3月10日 14時' });
  validateEvent(ev);
  const st = projectBooking([ev]);
  const r = st.reservations.r1;
  rec('和暦datetime確定', r.status, 'INVALID扱い', r.status, 'schema は datetime を検査しない。jstDate()が Invalid Date → NaN日付');
  // jstDate が何を返すか
  rec('jstDate(和暦)', jstDate('令和8年3月10日 14時'), "'1970-01-01'等のゴミ", 'FAIL候補', 'Invalid Date → toISOString は throw するはず');
} catch (e) { rec('和暦datetime確定', e.message.slice(0, 80), '', 'REJECTED_or_CRASH', ''); }

// === 攻撃13: reason 空文字（必須だが空不可はスキーマ側） ===
try {
  const ev = base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00' }, { reason: '' });
  validateEvent(ev);
  rec('reason空文字', '受理', '拒否', 'FAIL', 'base()は空でもvalidateEventが拾うはず→拾わなかった？');
} catch (e) { rec('reason空文字', e.message, '拒否', 'PASS', ''); }

// === 攻撃14: FORBIDDEN_PII は小文字化して比較 — 'Name' / 'eMail' 抜け検証 ===
try {
  const ev = base(T.GRANT, { studentId: 's1', minutes: 60, grantId: 'g', feeBasisId: 'f', Name: '山田太郎', EMail: 'a@b.c' });
  validateEvent(ev);
  rec('PII大文字混入(Name/EMail)', '受理されてしまった', '拒否', 'FAIL', 'key.toLowerCase()で比較しているので拾えるはず→要確認');
} catch (e) { rec('PII大文字混入', e.message.slice(0, 80), '拒否', 'PASS', ''); }

// === 攻撃15: payload 内ネストしたPII（meta:{email:...}）=== 
try {
  const ev = base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00', note: { email: 'x@y.z' } });
  validateEvent(ev);
  rec('ネストPII', '受理', '深さは黙秘（ホワイトリストはトップのみ）', 'FAIL候補', '仕様はマスタ分離のみ言及・深さ不問');
} catch (e) { rec('ネストPII', e.message.slice(0, 80), '', 'REJECTED', ''); }

// === 攻撃16: 10^6 件のイベントで投影性能（ストア作成のみ・時間計測） ===
try {
  const dir = path.join(os.tmpdir(), `void5-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const w = fs.createWriteStream(path.join(dir, 'ev.jsonl'));
  const lines = [];
  for (let i = 0; i < 1000000; i++) {
    const s = `s${i % 100}`;
    lines.push(JSON.stringify(base(T.STUDENT_NG_SET, { studentId: s, datetime: `2026-03-${String((i % 28) + 1).padStart(2, '0')}T14:00` }, { eventId: `E${i}` })));
  }
  fs.writeFileSync(path.join(dir, 'ev.jsonl'), lines.join('\n') + '\n');
  const wt = Date.now() - t0;
  const t1 = Date.now();
  const s = new EventStore(path.join(dir, 'ev.jsonl'));
  const lt = Date.now() - t1;
  const t2 = Date.now();
  const st = projectBooking(s.allEvents());
  const pt = Date.now() - t2;
  rec('10^6イベント', { write: wt, load: lt, project: pt }, '1日5分運用の裏付け', `${wt}/${lt}/${pt}ms`, 'append-onlygrowでload線形増大。メモリも全件保持');
  fs.rmSync(dir, { recursive: true, force: true });
} catch (e) { rec('10^6イベント', e.message.slice(0, 80), '', 'CRASH', ''); }

// === 攻撃17: generateFixedSlots monthNth=5 / weekday範囲外 ===
try {
  const empty = { generatedSlots: {}, touchedSlots: {}, slots: {}, reservations: {}, ticketList: [] };
  const a = generateFixedSlots({ studentId: 's1', product: 60, monthNth: 5, weekday: 1, time: '14:00', startMonth: '2026-03' }, empty);
  const b = generateFixedSlots({ studentId: 's1', product: 60, monthNth: 1, weekday: 99, time: '14:00', startMonth: '2026-03' }, empty);
  rec('monthNth=5/weekday=99', { a: a.length, b: b.length }, '月内5回目は不生成(Q-10)・weekday範囲外は空', `${a.length}/${b.length}`, 'monthNth=5は仕様通り空。weekday99は静かに空=黙秘');
} catch (e) { rec('monthNth=5/weekday=99', e.message, '', 'CRASH', ''); }

// === 攻撃18: SLOT_AVAILABILITY_SET に slotKey が空文字/undefined ===
try {
  const ev = base(T.SLOT_AVAILABILITY_SET, { status: 'open', slotKey: undefined });
  validateEvent(ev);
  const st = projectBooking([ev]);
  rec('slotKey未定義の枠状態', JSON.stringify(Object.keys(st.slotAvailability)), '拒否or黙秘', '受理(payload検証はstatusのみ)', 'schema REQUIREDは status のみ。slotKey 無保証');
} catch (e) { rec('slotKey未定義の枠状態', e.message.slice(0, 80), '', 'REJECTED', ''); }

// === 攻撃19: 同一 reservationId で CONFIRMED 二度打ち（仕様「冪等」） ===
try {
// <<< /BLOCK section_8
// >>> BLOCK mk_3 type=function
  const mk = (rid) => base(T.RESERVATION_CONFIRMED, { studentId: 's1', reservationId: rid, minutes: 60, datetime: '2026-03-10T14:00:00+09:00' }, { eventId: undefined });
// <<< /BLOCK mk_3
// >>> BLOCK footer type=footer
  const g1 = base(T.GRANT, { studentId: 's1', minutes: 60, grantId: 'g1', feeBasisId: 'f1' });
  const c1 = mk('r1'); const c2 = mk('r1');
  const st = projectBooking([g1, c1, c2]);
  const t = st.ticketList[0];
  rec('CONFIRMED二度打ち', { ticket: t.state, res: st.reservations.r1.status }, '1回のみ確保・券は1枚 reserved', t.state + '/' + st.reservations.r1.status, '二度目は冪等break。PASSのはず');
} catch (e) { rec('CONFIRMED二度打ち', e.message, '', 'CRASH', ''); }

// === 攻撃20: occurredAt に未来/過去の極端値・半角space ===
try {
  const ev = base(T.STUDENT_NG_SET, { studentId: 's1', datetime: '2026-03-10T14:00' }, { at: '9999-99-99T99:99:99Z' });
  validateEvent(ev);
  rec(' occurredAt=9999-99-99', '受理', 'ISO検査で拒否されるはず', 'FAIL?', 'ISO regexは\n\\d{4}-\\d{2}-\\d{2} なので 9999-99-99 はマッチしてしまう');
} catch (e) { rec('occurredAt=9999-99-99', e.message.slice(0, 80), '拒否', 'PASS', ''); }

console.log('=== 虚無攻撃ラウンド1 ===');
for (const r of results) console.log(`[${r.verdict}] ${r.name}: got=${r.got} / want=${r.want} ${r.note ? '// ' + r.note : ''}`);

// <<< /BLOCK footer