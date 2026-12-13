// >>> BLOCK util type=file
// @why: [2026-12-12] 2度目の実装（テストベッド）。既存 src/projections/booking.js に依存しない
//   純粋な再実装。仕様（設計_予約エンジン.md §1〜§5 + フルーツ予約仕様）だけを読んで書く。
//   既存実装との等価性を test で検証するために存在する（框架テスト: 同じ仕様を2回書いて照合する）。
// @tags: SPEC, AMATERASU_V10, CHIP2, TESTBED

/** ISO8601 → JST 暦日 'YYYY-MM-DD' */
export function jstDate(iso) {
  return new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
/** JST 暦日 + 時刻 → JST ISO 文字列 */
export function jstIso(date, time = '00:00') {
  return new Date(`${date}T${time}:00+09:00`).toISOString();
}
export function addDays(date, n) {
  return new Date(new Date(`${date}T00:00:00+09:00`).getTime() + n * 86400000).toISOString().slice(0, 10);
}
export function freeCancelDeadline(lessonDatetime) {
  return jstIso(addDays(jstDate(lessonDatetime), -2), '17:00');
}

/**
 * 券の選択（§4.1 決定表の再実装）。
 * 優先: 同商品＆期限内&期限最短 → 再繰越不可 → 付与が古い → 期限なし（古い順）
 * 期限切れ（expiresAt < 受講日）は対象外。explicitGrantId 指定時はそれのみ。
 * tickets: Map(grantId -> ticket)
 */
export function chooseTicket(tickets, { studentId, minutes, lessonDate, explicitGrantId = null }) {
  if (explicitGrantId) {
    const g = tickets.get(explicitGrantId);
    return g && g.state === 'available' && g.minutes === minutes ? g : null;
  }
  const usable = [...tickets.values()].filter((t) =>
    t.studentId === studentId && t.minutes === minutes && t.state === 'available'
    && !(t.expiresAt && t.expiresAt < lessonDate));
  const byExpiry = usable.filter((t) => t.expiresAt)
    .sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : a.expiresAt > b.expiresAt ? 1 : a.seq - b.seq));
  if (byExpiry.length) return byExpiry[0];
  const noRecarry = usable.filter((t) => t.noRecarry).sort((a, b) => a.seq - b.seq);
  if (noRecarry.length) return noRecarry[0];
  const undated = usable.filter((t) => !t.expiresAt).sort((a, b) => a.seq - b.seq);
  return undated[0] || null;
}

/**
 * 予約ライフサイクル投影（再実装）。
 * 既存 projectBooking と同じ入出力・同じ状態名。イベント列 → 純粋な状態。
 */
export function projectReservations(events) {
  const state = {
    submissions: {}, reservations: {}, slots: {}, closures: {},
    generatedSlots: {}, fixedAssignments: {}, touchedSlots: {}, conflicts: [], notifications: [], seq: 0,
    fruitQuota: {}, fruitUsage: {}, fruitManual: {},
  };
  const tickets = new Map();
  const ensureTicket = (grantId, p) => {
    if (tickets.has(grantId)) return;
    tickets.set(grantId, {
      grantId, studentId: p.studentId, minutes: p.minutes,
      expiresAt: p.expiresAt || null, originalExpiresAt: p.expiresAt || null,
      noRecarry: false, carryoverCount: 0, state: 'available', reservationId: null, seq: state.seq++,
    });
  };
  const consume = (grantId, rid) => {
    const t = tickets.get(grantId);
    if (t && t.state !== 'consumed') { t.state = 'consumed'; t.reservationId = rid; }
  };
  const release = (r, restoreOriginal = true) => {
    if (r.slotKey) delete state.slots[r.slotKey];
    const t = tickets.get(r.ticketGrantId);
    if (t && t.state === 'reserved') {
      t.state = 'available'; t.reservationId = null;
      if (restoreOriginal && t.originalExpiresAt) t.expiresAt = t.originalExpiresAt;
    }
  };

  for (const ev of events) {
    const p0 = ev.payload || {};
    if (ev.type === 'SLOT_AVAILABILITY_SET') { state.__avail = state.__avail || {}; if (['open','closed','ng','melon','orange','grape','pear'].includes(p0.status)) state.__avail[p0.slotKey] = p0.status; }

    const p = ev.payload || {};
    switch (ev.type) {
      case 'GRANT': ensureTicket(p.grantId, p); break;
      case 'CONSUME': consume(p.grantId, p.reservationId); break;
      case 'RELEASE': {
        const t = tickets.get(p.grantId);
        if (t && t.state === 'reserved') { t.state = 'available'; t.reservationId = null; }
        break;
      }
      case 'RESERVATION_SUBMITTED': {
        if (state.submissions[p.submissionId]) break;
        const seen = new Set(); const candidates = [];
        for (const dt of p.candidateDatetimes) {
          if (seen.has(dt)) continue;
          seen.add(dt);
          candidates.push({ candidateId: `${p.submissionId}-c${candidates.length + 1}`, datetime: dt, status: 'pending' });
        }
        state.submissions[p.submissionId] = { studentId: p.studentId, hopeCount: p.hopeCount, candidates };
        break;
      }
      case 'RESERVATION_WITHDRAWN': {
        const sub = state.submissions[p.submissionId];
        const c = sub && sub.candidates.find((x) => x.candidateId === p.candidateId);
        if (c && c.status === 'pending') c.status = 'withdrawn';
        break;
      }
      case 'RESERVATION_APPROVED': {
        const sub = state.submissions[p.submissionId];
        if (!sub) break;
        for (const cid of p.approvedCandidateIds) {
          const c = sub.candidates.find((x) => x.candidateId === cid);
          if (c && c.status === 'pending') c.status = 'approved';
        }
        sub.partiallyApproved = p.partiallyApproved;
        break;
      }
      case 'RESERVATION_CONFIRMED': {
        if (state.reservations[p.reservationId]) break;
        const lessonDate = jstDate(p.datetime);
        if (p.slotKey && state.slots[p.slotKey]) {
          state.conflicts.push({ slotKey: p.slotKey, reservationId: p.reservationId, at: ev.occurredAt });
          state.reservations[p.reservationId] = {
            reservationId: p.reservationId, studentId: p.studentId, minutes: p.minutes,
            datetime: p.datetime, slotKey: p.slotKey || null, status: 'REJECTED_CONFLICT',
            ticketGrantId: null, changeId: p.changeId || null,
          };
          break;
        }
        const t = chooseTicket(tickets, { studentId: p.studentId, minutes: p.minutes, lessonDate, explicitGrantId: p.grantId || null });
        if (!t) {
          state.reservations[p.reservationId] = {
            reservationId: p.reservationId, studentId: p.studentId, minutes: p.minutes,
            datetime: p.datetime, slotKey: p.slotKey || null, status: 'UNCONFIRMED_NO_TICKET',
            ticketGrantId: null, changeId: p.changeId || null,
          };
          break;
        }
        if (p.slotKey) {
          state.slots[p.slotKey] = p.reservationId;
          // フルーツ枠を消化したら使用数を増やす（等価性: projections/booking.js と同じ）。
          // 枠状態はこのチップ内のキャッシュ（__avail）から引く。SLOT_AVAILABILITY_SET が
          // 予約より前に来る運用は正系投影と同じなので等価。
          const av = state.__avail ? state.__avail[p.slotKey] : undefined;
          if (['melon','orange','grape','pear'].includes(av)) {
            const key = `${lessonDate.slice(0,7)}|${av}`;
            state.fruitUsage[key] = (state.fruitUsage[key] || 0) + 1;
          }
        }
        t.state = 'reserved'; t.reservationId = p.reservationId;
        state.reservations[p.reservationId] = {
          reservationId: p.reservationId, studentId: p.studentId, minutes: p.minutes,
          datetime: p.datetime, slotKey: p.slotKey || null, status: 'CONFIRMED',
          ticketGrantId: t.grantId, changeId: p.changeId || null, agreedBy: p.agreedBy || null,
        };
        break;
      }
      case 'FRUIT_USAGE_SET': {
        // 手動の消化数（分子）。予約由来の自動計算は残し、合算して上限判定する（正系投影と同じ）。
        state.fruitManual[`${p.month}|${p.fruit}`] = p.manual;
        break;
      }
      case 'FRUIT_QUOTA_SET': {
        // @why: フルーツ（プライベート確保枠）の月の定員。同じフルーツの枠が複数あっても
        //   「今月 N 枠まで」にでき、上限を超えた分は開いたまま残る（先生の時間として確保）。
        state.fruitQuota[`${p.month}|${p.fruit}`] = p.limit;
        break;
      }
      case 'RESERVATION_CHANGE_REQUESTED': {
        const r = state.reservations[p.reservationId];
        if (!r || r.status !== 'CONFIRMED') break;
        r.changeRequested = true;
        r.changeFreeAllowed = ev.occurredAt <= freeCancelDeadline(r.datetime);
        r.changeId = p.changeId;
        break;
      }
      case 'RESERVATION_CANCELLED': {
        const r = state.reservations[p.reservationId];
        if (!r || r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE') break;
        r.status = 'CANCELLED'; r.cancelReason = p.cancelReason;
        release(r, p.cancelReason !== 'FEE');
        break;
      }
      case 'RESERVATION_CANCELLED_FEE': {
        const r = state.reservations[p.reservationId];
        if (!r || r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE') break;
        r.status = 'CANCELLED_FEE';
        if (r.slotKey) delete state.slots[r.slotKey];
        consume(r.ticketGrantId, r.reservationId);
        break;
      }
      case 'LESSON_EXECUTED_UNCONFIRMED': {
        const r = state.reservations[p.reservationId];
        if (r && r.status === 'CONFIRMED') r.status = 'EXECUTED_UNCONFIRMED';
        break;
      }
      case 'LESSON_EXECUTED': {
        const r = state.reservations[p.reservationId];
        if (r && (r.status === 'CONFIRMED' || r.status === 'EXECUTED_UNCONFIRMED')) {
          r.status = 'EXECUTED'; consume(r.ticketGrantId, r.reservationId);
        }
        break;
      }
      case 'LATE_NOTICE_RECORDED': {
        const r = state.reservations[p.reservationId];
        if (r) r.attendance = 'late_notified';
        break;
      }
      case 'LESSON_NO_SHOW': {
        const r = state.reservations[p.reservationId];
        if (r) { r.status = 'NO_SHOW'; r.attendance = 'no_show'; consume(r.ticketGrantId, r.reservationId); }
        break;
      }
      case 'LESSON_TEACHER_ABSENT': {
        const r = state.reservations[p.reservationId];
        if (r) {
          r.status = 'TEACHER_ABSENT'; r.attendance = 'teacher_absent';
          r.makeUpReservationId = p.makeUpReservationId;
          release(r, false);
        }
        break;
      }
      case 'CLOSURE_REGISTERED': {
        if (state.closures[p.closureId]) break;
        const affected = Object.values(state.reservations)
          .filter((r) => r.status === 'CONFIRMED' && jstDate(r.datetime) === p.date)
          .map((r) => r.reservationId);
        state.closures[p.closureId] = { date: p.date, affected, handled: [] };
        break;
      }
      case 'CLOSURE_HANDLED': {
        const cl = state.closures[p.closureId];
        const r = state.reservations[p.reservationId];
        if (!cl || !r || cl.handled.includes(r.reservationId)) break;
        cl.handled.push(r.reservationId);
        r.status = 'CANCELLED'; r.cancelReason = '学校都合';
        r.makeUpReservationId = p.makeUpReservationId;
        release(r, false);
        state.notifications.push({ kind: 'closure_cancel_notice', closureId: p.closureId, reservationId: r.reservationId });
        break;
      }
      case 'SLOT_RELEASED': {
        // 固定枠の決定を取り消す（正系投影と等価）
        if (state.fixedAssignments[`${p.date}T${p.time}`]) delete state.fixedAssignments[`${p.date}T${p.time}`];
        delete state.generatedSlots[`${p.studentId}|${p.date}|${p.time}`];
        break;
      }
      case 'SLOT_GENERATED': {
        const key = `${p.studentId}|${p.date}|${p.time}`;
        if (state.generatedSlots[key]) break;
        if (state.touchedSlots[`${p.date}T${p.time}`]) break;
        state.generatedSlots[key] = 1;
        state.fixedAssignments[`${p.date}T${p.time}`] = {
          studentId: p.studentId, date: p.date, time: p.time,
          minutes: p.minutes || 60, monthNth: p.monthNth || 0,
        };
        break;
      }
      // --- 繰越（§4.2）: 券状態は予約投影の1パス内でも追う（繰越後の選択に効くため） ---
      case 'EXPIRY_CARRYOVER_ISSUED': {
        const t = tickets.get(p.grantId);
        if (!t || t.noRecarry) break;
        t.carryoverCount += 1; t.noRecarry = true;
        break;
      }
      case 'EXPIRY_LOST': {
        const t = tickets.get(p.grantId);
        if (t) t.state = 'lost';
        break;
      }
      default: break;
    }
    const r = p && p.reservationId && state.reservations[p.reservationId];
    if (r && r.slotKey && (r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE')) {
      state.touchedSlots[r.slotKey] = 1;
    }
  }
  // tickets は Map のまま返すと JSON 同一性テストに支障 → 平坦化（既存実装と同じ出力形）
  state.ticketList = [...tickets.values()];
  return state;
}

/**
 * 枠状態・生徒NG・繰越の投影（再実装）。
 */
export function projectAvailability(events) {
  const state = { slotAvailability: {}, studentNg: {}, carryovers: [], lost: [] };
  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      case 'SLOT_AVAILABILITY_SET':
        if (['open', 'closed', 'ng', 'melon', 'orange', 'grape', 'pear'].includes(p.status)) {
          state.slotAvailability[p.slotKey] = p.status;
        }
        break;
      case 'STUDENT_NG_SET': state.studentNg[`${p.studentId}|${p.datetime}`] = 1; break;
      case 'STUDENT_NG_CLEARED': delete state.studentNg[`${p.studentId}|${p.datetime}`]; break;
      case 'EXPIRY_CARRYOVER_ISSUED': break; // 券状態は tickets チップで扱う
      case 'EXPIRY_LOST': state.lost.push({ grantId: p.grantId, reason: p.lostReason }); break;
      default: break;
    }
  }
  return state;
}

/**
 * 券台帳の投影（再実装）。GRANT/CONSUME/RELEASE/CARRYOVER/LOST のみを追う。
 */
export function projectTickets(events) {
  const tickets = new Map(); let seq = 0;
  const reserved = new Set();
  const reservedBy = (rid) => [...tickets.values()].find((t) => t.reservationId === rid && t.state === 'reserved');
  const ensure = (p) => {
    if (tickets.has(p.grantId)) return;
    tickets.set(p.grantId, {
      grantId: p.grantId, studentId: p.studentId, minutes: p.minutes,
      expiresAt: p.expiresAt || null, originalExpiresAt: p.expiresAt || null,
      noRecarry: false, carryoverCount: 0, state: 'available', reservationId: null, seq: seq++,
    });
  };
  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      case 'GRANT': ensure(p); break;
      case 'CONSUME': { const t = tickets.get(p.grantId); if (t && t.state !== 'consumed') { t.state = 'consumed'; t.reservationId = p.reservationId; } break; }
      case 'RELEASE': { const t = tickets.get(p.grantId); if (t && t.state === 'reserved') { t.state = 'available'; t.reservationId = null; } break; }
      case 'EXPIRY_CARRYOVER_ISSUED': {
        const t = tickets.get(p.grantId);
        if (!t || t.noRecarry) break;
        t.carryoverCount += 1; t.noRecarry = true;
        break;
      }
      case 'EXPIRY_LOST': { const t = tickets.get(p.grantId); if (t) t.state = 'lost'; break; }
      default: break;
    }
  }
  return [...tickets.values()];
}
// <<< /BLOCK util
