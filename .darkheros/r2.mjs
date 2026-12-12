// >>> BLOCK header type=header
// 時間と順序の悪役 — 検証スクリプト
import { EventStore } from '../src/events/store.js';
import * as api from '../src/api.js';
import { projectBooking, freeCancelDeadline } from '../src/projections/booking.js';
import fs from 'fs';

let pass = 0, fail = 0;
// <<< /BLOCK header
// >>> BLOCK store type=function
const store = (f) => { try { fs.unlinkSync(f); } catch {} return new EventStore(f); };
// <<< /BLOCK store
// >>> BLOCK GRANT type=function
const GRANT = (s, gid, min, exp) => ({ eventId: gid, type: 'GRANT', occurredAt: '2025-05-01T09:00:00+09:00', actor: 'teacher', reason: '付与', payload: { grantId: gid, studentId: s, minutes: min, expiresAt: exp, feeBasisId: 'FB' } });
// <<< /BLOCK GRANT
// >>> BLOCK footer type=footer

// === 攻撃1: 締切判定の文字列比較（タイムゾーン混在） ===
{
  const st = store('/tmp/atk1.jsonl');
  st.append(GRANT('s1', 'g1', 60, null));
  api.confirmReservation(st, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  const dl = freeCancelDeadline('2025-05-20T18:00:00+09:00'); // 2025-05-18T17:00:00+09:00
  // 実際の締切は 5/18 17:00 JST = 5/18 08:00 UTC。5/18 20:00 JST (=11:00Z) は締切後 → 有料のはず
  const at = '2025-05-18T11:00:00Z'; // JST 5/18 20:00 — 締切後
  const afterDeadline = at > dl; // 文字列比較がコードと同じ
  const r = api.cancelReservation(st, { studentId: 's1', reservationId: 'r1' }, { at, actor: 's1' });
  const view = api.buildView(st);
  const status = view.booking.reservations.r1.status;
  console.log('ATK1 deadline=', dl, 'stringAfter=', afterDeadline, 'result=', status,
    status === 'CANCELLED_FEE' ? '→ 正しい(有料)' : '→ ★無料取消に逃げた(Z形式の文字列比較)');
  status === 'CANCELLED_FEE' ? fail++ : pass++;
}
// === 攻撃1b: スラッシュ日付 ===
{
  const st = store('/tmp/atk1b.jsonl');
  st.append(GRANT('s1', 'g1', 60, null));
  api.confirmReservation(st, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  const at = '2025/05/15 10:00'; // Date.parse は通る。文字列比較では 2025/ > 2025-
  const beforeDeadline = at > freeCancelDeadline('2025-05-20T18:00:00+09:00');
  console.log('ATK1b slashDate: at>', 'deadline →', beforeDeadline, '(trueなら締切前に有料取消へ誘導)');
  beforeDeadline ? pass++ : fail++;
}
// === 攻撃2: イベント順序逆転（取消→確定） ===
{
  const st = store('/tmp/atk2.jsonl');
  st.append(GRANT('s1', 'g1', 60, null));
  // 先に取消イベントだけ手で追加（APIはCONFIRMED前提で拒むため直接append）
  st.append({ eventId: 'e-c', type: 'RESERVATION_CANCELLED', occurredAt: '2025-05-10T09:00:00+09:00', actor: 's1', reason: '取消', payload: { studentId: 's1', reservationId: 'r1', cancelReason: 'STUDENT' } });
  api.confirmReservation(st, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  const v = api.buildView(st);
  console.log('ATK2 out-of-order cancel→confirm:', v.booking.reservations.r1.status,
    v.booking.reservations.r1.status === 'CONFIRMED' ? '→ ★取消が消滅( occurredAt 逆順でも投影は追付順 )' : '→ 耐えた');
  v.booking.reservations.r1.status === 'CONFIRMED' ? pass++ : fail++;
}
// === 攻撃3: confirmChange の部分コミット（対の非原子性） ===
{
  const st = store('/tmp/atk3.jsonl');
  st.append(GRANT('s1', 'g1', 60, null));
  api.confirmReservation(st, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  try {
    api.confirmChange(st, { reservationId: 'r1', newReservationId: 'r1', changeId: 'c1', newDatetime: '2025-05-22T18:00:00+09:00' });
  } catch (e) { console.log('ATK3 threw:', e.code); }
  const v = api.buildView(st);
  console.log('ATK3 partial commit:', v.booking.reservations.r1.status,
    '(cancelだけ流れてCONFIRMEDが消えたら★非原子)');
  v.booking.reservations.r1.status === 'CONFIRMED' ? fail++ : pass++;
}
// === 攻撃4: 変更先が券期限超過でもreuseで期限検査を素通り ===
{
  const st = store('/tmp/atk4.jsonl');
  st.append(GRANT('s1', 'g1', 60, '2025-05-21'));
  api.confirmReservation(st, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  try {
    api.confirmChange(st, { reservationId: 'r1', newReservationId: 'r2', changeId: 'c1', newDatetime: '2025-06-20T18:00:00+09:00' }); // 期限 5/21 超え
    const v = api.buildView(st);
    console.log('ATK4 change past expiry:', v.booking.reservations.r2.status,
      v.booking.reservations.r2.status === 'CONFIRMED' ? '→ ★期限切れ券で6月授業が確定' : '→ 耐えた');
    v.booking.reservations.r2.status === 'CONFIRMED' ? pass++ : fail++;
  } catch (e) { console.log('ATK4 threw:', e.code, '→ 耐えた'); fail++; }
}
// === 攻撃5: 繰越上限が全生徒共有 ===
{
  const st = store('/tmp/atk5.jsonl');
  st.append(GRANT('s1', 'g1', 60, '2025-04-30'));
  st.append(GRANT('s2', 'g2', 60, '2025-04-30'));
  st.append({ eventId: 'co1', type: 'EXPIRY_CARRYOVER_ISSUED', occurredAt: '2025-05-01T09:00:00+09:00', actor: 'system', reason: '繰越', payload: { carryOverId: 'co1', grantId: 'g1' } });
  let proj = projectBooking(st.allEvents());
  // s2 の繰越を試みる
  st.append({ eventId: 'co2', type: 'EXPIRY_CARRYOVER_ISSUED', occurredAt: '2025-05-01T09:01:00+09:00', actor: 'system', reason: '繰越', payload: { carryOverId: 'co2', grantId: 'g2' } });
  proj = projectBooking(st.allEvents());
  const g2 = proj.ticketList.find(t => t.grantId === 'g2');
  console.log('ATK5 carryover limit shared:', g2.carryoverCount,
    g2.carryoverCount > 0 ? '→ ★上限2は生徒横断で数えられる仕様黙り(生徒ごと2回なら圧縮可能)' : 'per-student');
  // runCarryover 側も確認
  const { runCarryover } = await import('../src/projections/booking.js');
  const r = runCarryover(proj, { studentId: 's2', minutes: 60, at: '2025-05-05T00:00:00+09:00' });
  console.log('ATK5b runCarryover(s2):', JSON.stringify(r), '→ total=生徒横断で1消費済');
}
// === 攻撃6: 未来日時の取消/実施（時刻の妥当性未検査） ===
{
  const st = store('/tmp/atk6.jsonl');
  st.append(GRANT('s1', 'g1', 60, null));
  api.confirmReservation(st, { studentId: 's1', reservationId: 'r1', minutes: 60, datetime: '2025-05-20T18:00:00+09:00' });
  // occurredAt が授業より未来（2030年）の「実施」
  st.append({ eventId: 'ex1', type: 'LESSON_EXECUTED', occurredAt: '2030-01-01T00:00:00+09:00', actor: 'teacher', reason: '実施', payload: { reservationId: 'r1' } });
  const v = api.buildView(st);
  console.log('ATK6 future occurredAt execute:', v.booking.reservations.r1.status,
    v.booking.reservations.r1.status === 'EXECUTED' ? '→ ★授業前に未来時刻で実施確定(仕様黙り)' : '→ 耐えた');
  v.booking.reservations.r1.status === 'EXECUTED' ? pass++ : fail++;
}
// === 攻撃7: carryover の新期限を過去へ巻き戻し（古い状態への書き戻し） ===
{
  const st = store('/tmp/atk7.jsonl');
  st.append(GRANT('s1', 'g1', 60, '2025-01-31'));
  st.append({ eventId: 'co1', type: 'EXPIRY_CARRYOVER_ISSUED', occurredAt: '2025-02-01T09:00:00+09:00', actor: 'system', reason: '繰越', payload: { carryOverId: 'co1', grantId: 'g1' } });
  const proj = projectBooking(st.allEvents());
  const g = proj.ticketList.find(t => t.grantId === 'g1');
  console.log('ATK7 after carryover expiresAt=', g.expiresAt, 'noRecarry=', g.noRecarry,
    '(EXPIRY_CARRYOVER_ISSUED だけでは expiresAt が更新されない → 新期限は呼び出し側任せ = 仕様黙り)');
}
console.log(`\n破壊成功候補 ${pass} / 耐えた ${fail}`);

// <<< /BLOCK footer