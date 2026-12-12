// >>> BLOCK header type=header
// 悪役「時を狂わせるもの」検証スクリプト
const { EventStore } = require('/home/aoyama/music-lesson-studio/src/events/store');
const api = require('/home/aoyama/music-lesson-studio/src/api');
const { projectBooking } = require('/home/aoyama/music-lesson-studio/src/projections/booking');

// <<< /BLOCK header
// >>> BLOCK fresh type=function
function fresh() {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-'));
  return new EventStore(path.join(dir, 'ev.jsonl'));
}
// <<< /BLOCK fresh
// >>> BLOCK seed type=function
const seed = (s) => {
  api.buildView; // noop
  s.append({ eventId: 'E1', type: 'ENROLL', occurredAt: '2026-12-01T00:00:00Z', actor: 'teacher', reason: 'r', payload: { studentId: 'S1', feeBasisId: 'FB' } });
  s.append({ eventId: 'E2', type: 'GRANT', occurredAt: '2026-12-01T00:01:00Z', actor: 'system', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB', expiresAt: '2027-12-31' } });
  s.append({ eventId: 'E3', type: 'RESERVATION_CONFIRMED', occurredAt: '2026-12-10T00:00:00Z', actor: 'teacher', reason: 'r', payload: { studentId: 'S1', reservationId: 'R1', minutes: 60, datetime: '2026-12-15T17:00:00+09:00', slotKey: 'k1' } });
};
// <<< /BLOCK seed
// >>> BLOCK footer type=footer

// A1: 締切後なのに文字列比較で無料取消できる(Z vs +09:00 比較)
{
  const s = fresh(); seed(s);
  const at = '2026-12-13T09:30:00.000Z'; // = JST 12/13 18:30 — 締切(12/13 17:00 JST)超
  try {
    const out = api.cancelReservation(s, { studentId: 'S1', reservationId: 'R1' }, { at });
    const st = projectBooking(s.allEvents()).reservations.R1;
    console.log('A1 締切後取消:', out.ok, 'status=', st.status, '→', st.status === 'CANCELLED' ? '【成功: 無料取消されてしまう】' : '耐えた');
  } catch (e) { console.log('A1 拒否:', e.code); }
}

// A2: occurredAt を過去に偽造して締切後取消を無料化
{
  const s = fresh(); seed(s);
  const at = '2026-12-01T00:00:00Z'; // 本当は12/20に操作したが過去時刻を渡す
  try {
    const out = api.cancelReservation(s, { studentId: 'S1', reservationId: 'R1' }, { at });
    console.log('A2 過去時刻偽造:', out.ok, '→ 仕様が黙っている(occurredAt 検証なし)');
  } catch (e) { console.log('A2 拒否:', e.code); }
}

// A3: 日次「すべて実施」が未来の予約まで消化する(mode:'all' が datetime 無関係に全消費)
{
  const s = fresh(); seed(s);
  s.append({ eventId: 'E4', type: 'RESERVATION_CONFIRMED', occurredAt: '2026-12-10T01:00:00Z', actor: 'teacher', reason: 'r', payload: { studentId: 'S1', reservationId: 'R-FUTURE', minutes: 60, datetime: '2026-12-25T17:00:00+09:00', slotKey: 'k2' } });
  s.append({ eventId: 'E5', type: 'RESERVATION_CONFIRMED', occurredAt: '2026-12-10T02:00:00Z', actor: 'teacher', reason: 'r', payload: { studentId: 'S1', reservationId: 'R-PAST', minutes: 60, datetime: '2026-12-12T17:00:00+09:00', slotKey: 'k3' } });
  try {
    const out = api.dailyExecuteAll(s, { at: '2026-12-12T10:00:00Z' }); // 12/12 の1件だけ対象のはず
    const st = projectBooking(s.allEvents()).reservations;
    console.log('A3 all実施:', out.ok, 'R-FUTURE=', st['R-FUTURE'].status, '→', st['R-FUTURE'].status === 'EXECUTED' ? '【成功: 未来の予約まで消化】' : '耐えた');
  } catch (e) { console.log('A3 拒否:', e.code); }
}

// A4: 承認締切(授業2日前23:59)超の承認が通る
{
  const s = fresh();
  s.append({ eventId: 'F1', type: 'ENROLL', occurredAt: '2026-12-01T00:00:00Z', actor: 't', reason: 'r', payload: { studentId: 'S1', feeBasisId: 'FB' } });
  s.append({ eventId: 'F2', type: 'GRANT', occurredAt: '2026-12-01T00:01:00Z', actor: 'system', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB', expiresAt: '2027-12-31' } });
  api.submitReservation(s, { studentId: 'S1', submissionId: 'SUB1', candidateDatetimes: ['2026-12-15T17:00:00+09:00'], hopeCount: 1 }, { at: '2026-12-05T00:00:00Z' });
  try {
    const out = api.approveSubmission(s, { submissionId: 'SUB1', approvedCandidateIds: ['SUB1-c1'] }, { at: '2026-12-14T00:00:00Z' }); // 授業前日 — 締切超
    console.log('A4 締切後承認:', out.ok, '→ 仕様は締切23:59と定義、実装は検査なし = 【成功】');
  } catch (e) { console.log('A4 拒否:', e.code); }
}

// A5: 同一枠への同時確定（コミット前の検査とコミットの間に穴）→ 逐次なら耐えるが同時実行で
{
  const s = fresh(); seed(s);
  s.append({ eventId: 'H1', type: 'RESERVATION_CONFIRMED', occurredAt: '2026-12-10T03:00:00Z', actor: 't', reason: 'r', payload: { studentId: 'S1', reservationId: 'R2', minutes: 60, datetime: '2026-12-16T17:00:00+09:00', slotKey: 'k4' } });
  // 同じスロット k1 は既存。別 store で同じ状態から2つ同時に confirm する想定
  const s1 = fresh(); seed(s1); const s2 = fresh(); seed(s2);
  try { api.confirmReservation(s1, { studentId: 'S1', reservationId: 'RX', minutes: 60, datetime: '2026-12-20T17:00:00+09:00', slotKey: 'k9' }, { at: '2026-12-11T00:00:00Z' }); } catch (e) { console.log('A5a', e.code); }
  try { api.confirmReservation(s2, { studentId: 'S1', reservationId: 'RY', minutes: 60, datetime: '2026-12-20T17:00:00+09:00', slotKey: 'k9' }, { at: '2026-12-11T00:00:00Z' }); } catch (e) { console.log('A5b', e.code); }
  // 両方とも成功した場合、ファイルマージ時に枠二重確保
  console.log('A5 同時confirm(別ストア): 両方成功=', s1.count > 3 && s2.count > 3, '→ マージ時 SLOT_CONFLICT 検査なしで二重確保');
}

// A6: 過去日時への変更確定（newDatetime 過去可・期限切れ券を消化）
{
  const s = fresh(); seed(s);
  s.append({ eventId: 'I1', type: 'GRANT', occurredAt: '2026-12-01T00:02:00Z', actor: 'system', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'G-EXP', feeBasisId: 'FB', expiresAt: '2026-12-10' } });
  try {
    const out = api.confirmReservation(s, { studentId: 'S1', reservationId: 'R-P2', minutes: 60, datetime: '2026-12-01T17:00:00+09:00' }, { at: '2026-12-20T00:00:00Z' }); // 過去の授業を今確定
    const st = projectBooking(s.allEvents());
    const t = st.ticketList.find((x) => x.grantId === (st.reservations['R-P2'].ticketGrantId));
    console.log('A6 過去授業の確定:', out.ok, '消費券=', t && t.grantId, t && t.state, '→ 過去日時検証なし = 仕様が黙っている');
  } catch (e) { console.log('A6 拒否:', e.code); }
}

// A7: うるう年跨ぎの繰越
{
  const { runCarryover } = require('/home/aoyama/music-lesson-studio/src/projections/booking');
  const s = fresh();
  s.append({ eventId: 'J1', type: 'GRANT', occurredAt: '2024-01-01T00:00:00Z', actor: 'system', reason: 'r', payload: { studentId: 'S1', minutes: 60, grantId: 'G-L', feeBasisId: 'FB', expiresAt: '2024-01-31' } });
  const st = projectBooking(s.allEvents());
  const r = runCarryover(st, { studentId: 'S1', minutes: 60, at: '2024-02-01T00:00:00Z' });
  console.log('A7 うるう年繰越:', r.issued ? r.issued.newExpiresAt : 'なし', '(2024-02-29 が正/03-02 などならズレ)');
}

// <<< /BLOCK footer