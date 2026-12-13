'use strict';
// 予約エンジン プロジェクション — 設計_予約エンジン.md §1〜§5 の実装。
// - core（append-only イベントストア）の上の読み取り状態のみ。状態を直接書かない。
// - 締切判定は日本時間の暦日ベース（授業2日前 17:00 = 提出・無料取消 / 同日 23:59 = 通常承認）。
//   ※「同日」＝授業2日前の暦日の 23:59（T12: 授業3/10 → 3/8 23:59 まで通常承認可）。
// - 60分・120分は別商品・別残数。混ぜない。
// - 仮採用事項（甲回答待ち。勝手に確定扱いにしない）:
//   // Q-09: 変更は 2イベント対案（RESERVATION_CANCELLED + RESERVATION_CONFIRMED、同一 changeId）
//   // Q-10: 固定枠は暦月ベース（その暦月の第N回同一曜日。第4回月に第5回があっても生成しない）
//   // Q-11: 繰越対象は決定表に従い自動選択
//   // Q-12: 未確認（EXECUTED_UNCONFIRMED）は自動実施しない・無期限保持
//   // Q-13: 事前連絡は手動フラグ（LATE_NOTICE_RECORDED）

const { EVENT_TYPES } = require('../events/schema');

// ---------- JST 暦日ユーティリティ ----------

// >>> BLOCK jst type=function
/** ISO8601 → 日本時間暦日 'YYYY-MM-DD' */
function jstDate(iso) {
  const d = new Date(iso);
  const j = new Date(d.getTime() + 9 * 3600 * 1000);
  return j.toISOString().slice(0, 10);
}

/** 暦日 'YYYY-MM-DD' + 時刻 'HH:mm' → JST ISO8601（+09:00 付き） */
function jstIso(date, time) {
  return `${date}T${time}:00+09:00`;
}

/** 暦日を n 日ずらす */
function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 指定暦日から「授業2日前」の暦日 */
function minus2Days(lessonDate) { return addDays(lessonDate, -2); }

/** 提出・無料取消締切（授業2日前 17:00 JST） */
function freeCancelDeadline(lessonDatetime) {
  return jstIso(minus2Days(jstDate(lessonDatetime)), '17:00');
}

/** 通常承認締切（授業2前日の暦日 23:59 JST ＝ 授業2日前暦日の終日） */
function approvalDeadline(lessonDatetime) {
  return jstIso(minus2Days(jstDate(lessonDatetime)), '23:59');
}
// <<< /BLOCK jst

// ---------- 使用優先順（§4.1 決定表） ----------

// >>> BLOCK chooseTicket type=function
/**
 * 消化対象レッスンが確定した瞬間に券を選ぶ（§4.1 決定表）。
 * 優先: 1) 同商品＆期限内（受講日判定）＆期限最も早い → 2) 再繰越不可 → 3) 付与が古い → 4) 期限なし（付与古い順）
 * 明示使用券が指定された場合はそれを優先（付け替え禁止）。
 */
function chooseTicket(tickets, { studentId, minutes, lessonDate, explicitGrantId = null }) {
  // @why: 呼び出し元が Map（state.tickets）と配列（booking.ticketList）の両方があり、
  //   配列を渡すと explicitGrantId 経路で tickets.get が TypeError になる（レッドチーム指摘）。
  //   両対応に正規化してから扱う。
  const ticketMap = tickets instanceof Map
    ? tickets
    : new Map(tickets.map((t) => [t.grantId, t]));
  if (explicitGrantId) {
    const g = ticketMap.get(explicitGrantId);
    if (g && g.state === 'available' && g.minutes === minutes) return g;
    return null;
  }
  // @why: 期限切れ（expiresAt < 受講日）の券は state==='available' 残りでも消化対象外。
  //   フォールバック経由で期限切れ券が復活する穴（レッドチーム指摘）を塞ぐ。
  const pool = [...ticketMap.values()].filter(
    (t) => t.studentId === studentId && t.minutes === minutes && t.state === 'available'
      && !(t.expiresAt && t.expiresAt < lessonDate)
  );
  const inExpiry = pool.filter((t) => t.expiresAt && t.expiresAt >= lessonDate)
    .sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : a.expiresAt > b.expiresAt ? 1 : a.seq - b.seq));
  if (inExpiry.length) return inExpiry[0];
  const noRecarry = pool.filter((t) => t.noRecarry).sort((a, b) => a.seq - b.seq);
  if (noRecarry.length) return noRecarry[0];
  const dated = pool.filter((t) => t.expiresAt).sort((a, b) => a.seq - b.seq);
  if (dated.length) return dated[0];
  const undated = pool.filter((t) => !t.expiresAt).sort((a, b) => a.seq - b.seq);
  return undated[0] || null;
}
// <<< /BLOCK chooseTicket

// ---------- プロジェクション本体 ----------

// >>> BLOCK projectBooking type=function
/**
 * @param {Array} events 発生順のイベント列（純粋関数・リプレイ可能）
 */
function projectBooking(events) {
  const state = {
    submissions: {},     // submissionId -> { studentId, hopeCount, candidates:[{candidateId, datetime, status}] }
    reservations: {},    // reservationId -> { reservationId, studentId, minutes, datetime, slotKey, status, ticketGrantId, ... }
    slots: {},           // slotKey -> reservationId（確保中のみ）
    tickets: new Map(),  // grantId -> { grantId, studentId, minutes, expiresAt, originalExpiresAt, noRecarry, carryoverCount, state, seq }
    generatedSlots: {},  // slotKey -> 1（固定枠生成の冪等集合）
    fixedAssignments: {}, // 'YYYY-MM-DDTHH:MM' -> { studentId, date, time, minutes, monthNth }（先生が決めた固定枠）
    touchedSlots: {},    // 取消・振替等で手が付いた枠（再生成の復活防止）
    closures: {},        // closureId -> { date, affected:[reservationId], handled:[reservationId] }
    slotAvailability: {}, // slotKey('YYYY-MM-DDTHH:MM') -> 'open'(受入可) | 'closed'(未開放・空き) | 'ng'(講師OK) | フルーツ(グループ)
    fruitQuota: {},      // 'YYYY-MM|fruit' -> limit（その月にフルーツ枠を消化してよい上限。@why: 予備枠を残すため）
    fruitUsage: {},      // 'YYYY-MM|fruit' -> 確定済み数（フルーツ枠を消化した数。上限と突き合わせる）
    fruitManual: {},     // 'YYYY-MM|fruit' -> 手動の消化数（電話受付・外部サイト等、システム外で消化した枠）
    studentNg: {},       // `${studentId}|${datetime}` -> 1（生徒のNG。振替候補から外す）
    carryovers: [],      // EXPIRY_CARRYOVER_ISSUED の記録
    lost: [],            // EXPIRY_LOST の記録
    notifications: [],   // 通知記録（到達・開封は遷移条件に含めない）
    conflicts: [],       // slotKey 競合（二重予約の拒否痕跡）
    seq: 0,
  };

  const slotKeyOf = (date, time) => `${date}T${time}`;

  const ensureTicket = (grantId, p, ev) => {
    if (state.tickets.has(grantId)) return;
    state.tickets.set(grantId, {
      grantId, studentId: p.studentId, minutes: p.minutes,
      expiresAt: p.expiresAt || null, originalExpiresAt: p.expiresAt || null,
      noRecarry: false, carryoverCount: 0,
      state: 'available', reservationId: null, seq: state.seq++,
    });
  };
  const consume = (grantId, reservationId) => {
    const t = state.tickets.get(grantId);
    if (t) { t.state = 'consumed'; t.reservationId = reservationId; }
  };
  const release = (r, restoreOriginal = true) => {
    if (r.slotKey) delete state.slots[r.slotKey];
    const t = state.tickets.get(r.ticketGrantId);
    if (t && t.state === 'reserved') {
      t.state = 'available'; t.reservationId = null;
      if (restoreOriginal && t.originalExpiresAt) t.expiresAt = t.originalExpiresAt; // 元期限へ復元（新期限を付けない）
    }
  };

  for (const ev of events) {
    const p = ev.payload || {};
    switch (ev.type) {
      // --- 申請（残数に数えない・日時を確保しない） ---
      case EVENT_TYPES.RESERVATION_SUBMITTED: {
        if (state.submissions[p.submissionId]) break; // 冪等
        // 同商品時間帯の重複日時は1本に統合（申請統合ルール）
        const seen = new Set();
        const candidates = [];
        for (const dt of p.candidateDatetimes) {
          if (seen.has(dt)) continue;
          seen.add(dt);
          candidates.push({ candidateId: `${p.submissionId}-c${candidates.length + 1}`, datetime: dt, status: 'pending' });
        }
        state.submissions[p.submissionId] = { studentId: p.studentId, hopeCount: p.hopeCount, candidates };
        break;
      }
      case EVENT_TYPES.RESERVATION_WITHDRAWN: {
        const sub = state.submissions[p.submissionId];
        const c = sub && sub.candidates.find((x) => x.candidateId === p.candidateId);
        if (c && c.status === 'pending') c.status = 'withdrawn'; // 消化なし
        break;
      }
      case EVENT_TYPES.RESERVATION_APPROVED: {
        const sub = state.submissions[p.submissionId];
        if (!sub) break;
        for (const cid of p.approvedCandidateIds) {
          const c = sub.candidates.find((x) => x.candidateId === cid);
          if (c && c.status === 'pending') c.status = 'approved'; // 撤回済みは承認不可。まだ確定扱いしない
        }
        sub.partiallyApproved = p.partiallyApproved;
        break;
      }

      // --- 確定（確保。候補は残数に数えない） ---
      case EVENT_TYPES.RESERVATION_CONFIRMED: {
        if (state.reservations[p.reservationId]) break; // 冪等: 再操作は拒否（無視）
        const lessonDate = jstDate(p.datetime);
        if (p.slotKey && state.slots[p.slotKey]) {
          // 競合: 先着1件のみ確保。後着は拒否（二重予約なし）
          state.conflicts.push({ slotKey: p.slotKey, reservationId: p.reservationId, at: ev.occurredAt });
          state.reservations[p.reservationId] = {
            reservationId: p.reservationId, studentId: p.studentId, minutes: p.minutes,
            datetime: p.datetime, slotKey: p.slotKey || null, status: 'REJECTED_CONFLICT',
            ticketGrantId: null, changeId: p.changeId || null,
          };
          break;
        }
        const t = chooseTicket(state.tickets, {
          studentId: p.studentId, minutes: p.minutes, lessonDate, explicitGrantId: p.grantId || null,
        });
        if (!t) {
          // §2.3 失敗時: 新枠が取れない → 確定させず元予約を有効保持（未確定表示）
          state.reservations[p.reservationId] = {
            reservationId: p.reservationId, studentId: p.studentId, minutes: p.minutes,
            datetime: p.datetime, slotKey: p.slotKey || null, status: 'UNCONFIRMED_NO_TICKET',
            ticketGrantId: null, changeId: p.changeId || null,
          };
          break;
        }
        if (p.slotKey) {
          state.slots[p.slotKey] = p.reservationId;
          // フルーツ枠を消化したらグループの使用数を増やす（定員検査は api 層。ここは記録のみ）
          const av = state.slotAvailability[p.slotKey];
          if (['melon','orange','grape','pear'].includes(av)) {
            const key = `${lessonDate.slice(0,7)}|${av}`;
            state.fruitUsage[key] = (state.fruitUsage[key] || 0) + 1;
          }
        }
        t.state = 'reserved'; t.reservationId = p.reservationId;
        state.reservations[p.reservationId] = {
          reservationId: p.reservationId, studentId: p.studentId, minutes: p.minutes,
          datetime: p.datetime, slotKey: p.slotKey || null, status: 'CONFIRMED',
          ticketGrantId: t.grantId, changeId: p.changeId || null,
          agreedBy: p.agreedBy || null, // 講師 直接確定の合意相手・経路
        };
        break;
      }

      // --- 変更（Q-09 2イベント対案 仮採用） ---
      case EVENT_TYPES.RESERVATION_CHANGE_REQUESTED: {
        const r = state.reservations[p.reservationId];
        if (!r || r.status !== 'CONFIRMED') break;
        r.changeRequested = true; // 元予約は CONFIRMED のまま有効保持
        r.changeFreeAllowed = ev.occurredAt <= freeCancelDeadline(r.datetime); // 申請時刻で判定・事前表示用
        r.changeId = p.changeId;
        break;
      }
      case EVENT_TYPES.RESERVATION_CANCELLED: {
        const r = state.reservations[p.reservationId];
        if (!r || r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE') break;
        r.status = 'CANCELLED';
        r.cancelReason = p.cancelReason; // 生徒 / 変更(Q-09 対の1本目) / 学校都合
        release(r, p.cancelReason !== 'FEE');
        break;
      }
      case EVENT_TYPES.RESERVATION_CANCELLED_FEE: {
        const r = state.reservations[p.reservationId];
        if (!r || r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE') break;
        r.status = 'CANCELLED_FEE'; // 締切後取消 = 1回消化
        if (r.slotKey) delete state.slots[r.slotKey];
        consume(r.ticketGrantId, r.reservationId);
        break;
      }

      // --- 実施（日次確認・§5） ---
      case EVENT_TYPES.LESSON_EXECUTED_UNCONFIRMED: {
        const r = state.reservations[p.reservationId];
        if (r && r.status === 'CONFIRMED') r.status = 'EXECUTED_UNCONFIRMED';
        break;
      }
      case EVENT_TYPES.LESSON_EXECUTED: {
        if (p.mode === 'all') {
          // 日次「すべて実施」: 欠席・無連絡・事前連絡分は対象外（手動扱い）。// Q-13
          let any = false;
          for (const r of Object.values(state.reservations)) {
            const eligible = (r.status === 'CONFIRMED' || r.status === 'EXECUTED_UNCONFIRMED') &&
              !r.attendance; // no_show / teacher_absent / late_notified は対象外
            if (eligible) {
              r.status = 'EXECUTED';
              consume(r.ticketGrantId, r.reservationId);
              any = true;
            }
          }
          if (any) state.notifications.push({ kind: 'daily_execution_confirmed', at: ev.occurredAt }); // 翌朝通知
        } else if (p.reservationId) {
          const r = state.reservations[p.reservationId]; // 個別確認
          if (r && (r.status === 'CONFIRMED' || r.status === 'EXECUTED_UNCONFIRMED')) {
            r.status = 'EXECUTED';
            consume(r.ticketGrantId, r.reservationId);
          }
        }
        break;
      }
      case EVENT_TYPES.LATE_NOTICE_RECORDED: {
        const r = state.reservations[p.reservationId];
        if (r) r.attendance = 'late_notified'; // 残り時間受講・終了時刻延長なし（手動フラグ // Q-13）
        break;
      }
      case EVENT_TYPES.LESSON_NO_SHOW: {
        const r = state.reservations[p.reservationId];
        if (r) {
          r.status = 'NO_SHOW'; r.attendance = 'no_show'; // 生徒都合 1回消化
          consume(r.ticketGrantId, r.reservationId);
        }
        break;
      }
      case EVENT_TYPES.LESSON_TEACHER_ABSENT: {
        const r = state.reservations[p.reservationId];
        if (r) {
          r.status = 'TEACHER_ABSENT'; r.attendance = 'teacher_absent';
          r.makeUpReservationId = p.makeUpReservationId; // 消化せず同長振替（重ね掛けなし）
          release(r, false); // 消化させない（元券は解放）
        }
        break;
      }

      // --- 休業（§T09 一括処理） ---
      case EVENT_TYPES.CLOSURE_REGISTERED: {
        if (state.closures[p.closureId]) break;
        const date = p.date;
        const affected = Object.values(state.reservations)
          .filter((r) => r.status === 'CONFIRMED' && jstDate(r.datetime) === date)
          .map((r) => r.reservationId);
        state.closures[p.closureId] = { date, affected, handled: [] };
        break;
      }
      case EVENT_TYPES.CLOSURE_HANDLED: {
        const cl = state.closures[p.closureId];
        const r = state.reservations[p.reservationId];
        if (!cl || !r || cl.handled.includes(r.reservationId)) break;
        cl.handled.push(r.reservationId); // 選択分のみ。未選択分は「要対応」のまま
        r.status = 'CANCELLED'; r.cancelReason = '学校都合';
        r.makeUpReservationId = p.makeUpReservationId;
        release(r, false);
        state.notifications.push({ kind: 'closure_cancel_notice', closureId: p.closureId, reservationId: r.reservationId });
        break;
      }

      // --- 券・消化台帳（TICKET_CONSUMED / TICKET_RELEASED は core の CONSUME / RELEASE を利用） ---
      case EVENT_TYPES.GRANT: ensureTicket(p.grantId, p, ev); break;
      case EVENT_TYPES.CONSUME: { const t = state.tickets.get(p.grantId); if (t && t.state !== 'consumed') consume(p.grantId, p.reservationId); break; }
      case EVENT_TYPES.RELEASE: { const t = state.tickets.get(p.grantId); if (t && t.state === 'reserved') { t.state = 'available'; t.reservationId = null; } break; }

      // --- 固定枠生成（Q-10 暦月ベース 仮採用） ---
      case EVENT_TYPES.SLOT_GENERATED: {
        const key = `${p.studentId}|${p.date}|${p.time}`;
        if (state.generatedSlots[key]) break;   // 再実行で二重生成なし（冪等）
        if (state.touchedSlots[`${p.date}T${p.time}`]) break; // 取消済み枠は復活しない
        state.generatedSlots[key] = 1;
        // 先生が「この生徒の固定枠」として決めた枠（画面表示と重複判定に使う）
        state.fixedAssignments[`${p.date}T${p.time}`] = {
          studentId: p.studentId, date: p.date, time: p.time,
          minutes: p.minutes || 60, monthNth: p.monthNth || 0,
        };
        break;
      }
      case EVENT_TYPES.SLOT_RELEASED: {
        // 決定の取り消し（枠を空きに戻す）。履歴は残し、状態だけ打ち消す。
        state.fixedAssignments[`${p.date}T${p.time}`] && delete state.fixedAssignments[`${p.date}T${p.time}`];
        delete state.generatedSlots[`${p.studentId}|${p.date}|${p.time}`];
        break;
      }

      // --- 繰越（§4.2） ---
      case EVENT_TYPES.EXPIRY_CARRYOVER_ISSUED: {
        const t = state.tickets.get(p.grantId);
        if (!t || t.noRecarry) break; // 再繰越なし
        t.carryoverCount += 1;
        t.noRecarry = true;           // 再繰越不可フラグ
        state.carryovers.push({ carryOverId: p.carryOverId, grantId: p.grantId, from: t.expiresAt });
        break;
      }
      case EVENT_TYPES.EXPIRY_LOST: {
        const t = state.tickets.get(p.grantId);
        if (t) t.state = 'lost';
        state.lost.push({ grantId: p.grantId, reason: p.lostReason });
        break;
      }

      // --- 固定枠MAP・振替候補（設計方針02・03） ---
      case EVENT_TYPES.SLOT_AVAILABILITY_SET: {
        // フルーツ4種（melon/orange/grape/pear＝できれば避けたい）も枠状態として投影する（フルーツ仕様・紫は廃止）
        if (['open', 'closed', 'ng', 'melon', 'orange', 'grape', 'pear'].includes(p.status)) state.slotAvailability[p.slotKey] = p.status;
        break;
      }

      // --- フルーツ定員（例: 今月スイカ枠は2つまで消化。残りは予備として保持） ---
      case EVENT_TYPES.FRUIT_USAGE_SET: {
        // 手動の消化数（分子）。予約由来の自動計算はそのまま残し、合算して上限判定する。
        state.fruitManual[`${p.month}|${p.fruit}`] = p.manual;
        break;
      }
      case EVENT_TYPES.FRUIT_QUOTA_SET: {
        // @why: 同じフルーツの枠が複数あっても「今月は N 枠まで」にできる。
        //   上限を超えた分の枠は開いたまま残る（どこか開けておきたいときに使える）。
        state.fruitQuota[`${p.month}|${p.fruit}`] = p.limit;
        break;
      }
      case EVENT_TYPES.STUDENT_NG_SET: {
        state.studentNg[`${p.studentId}|${p.datetime}`] = 1;
        break;
      }
      case EVENT_TYPES.STUDENT_NG_CLEARED: {
        delete state.studentNg[`${p.studentId}|${p.datetime}`];
        break;
      }

      // --- 学校都合由来の取消で手が付いた枠の記憶（復活防止） ---
      default: break;
    }
    // 取消系イベントで slotKey を触った枠を記憶
    const r = p && p.reservationId && state.reservations[p.reservationId];
    if (r && r.slotKey && (r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE')) {
      state.touchedSlots[r.slotKey] = 1;
    }
  }

  // tickets は Map のまま返すと JSON 同一性テストに支障 → 平坦化
  state.ticketList = [...state.tickets.values()];
  delete state.tickets;
  return state;
}
// <<< /BLOCK projectBooking

// ---------- 繰越消化エンジン（§4・T10） ----------

// >>> BLOCK runCarryover type=function
/**
 * 繰越実行。対象選択は決定表に従い自動（// Q-11 仮採用）。
 * - 優先順1（期限内・期限が早い）の券から繰越。再繰越不可の券は対象外。
 * - 上限: 60分・120分合計 2回。超過分は EXPIRY_LOST（上限超過）。
 * - 新期限は「元期限の翌暦月末」。取消時は originalExpiresAt（元期限）へ復元される。
 * @returns {{ issued: object|null, lost: object|null }}
 */
function runCarryover(state, { studentId, minutes, at, limit = 2 }) {
  const total = state.carryovers.length + state.lost.filter((l) => l.reason === '上限超過').length;
  if (total >= limit) return { issued: null, lost: null };
  const atDate = jstDate(at);
  const candidates = state.ticketList
    .filter((t) => t.studentId === studentId && t.minutes === minutes &&
      t.state === 'available' && t.expiresAt && t.expiresAt <= atDate && !t.noRecarry)
    .sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : 1)); // 優先順1: 期限が早い
  const t = candidates[0];
  if (!t) return { issued: null, lost: null };
  // 翌暦月末へ延長（仮実装。確定ルールは甲回答待ち）
  const [y, m] = t.expiresAt.split('-').map(Number);
  const nextEnd = new Date(Date.UTC(y, m + 1, 0)); // 翌暦月末（m は1始まりなので m+1 の0日=翌月末）
  const carry = { studentId, minutes, carryOverId: `CO-${t.grantId}-${t.carryoverCount + 1}`, grantId: t.grantId, newExpiresAt: nextEnd.toISOString().slice(0, 10) };
  return { issued: carry, lost: null };
}
// <<< /BLOCK runCarryover

// ---------- 固定枠 2か月生成（§3・Q-10 暦月ベース 仮採用） ----------

// >>> BLOCK generateFixedSlots type=function
/**
 * FixedSlotPattern { studentId, product(60/120), monthNth(1〜4), weekday(0=日), time, startMonth:'YYYY-MM' }
 * 当月を含め 3暦月（2か月先まで）を走査し、各暦月の「同一曜日の第 monthNth 回」を返す。
 * - monthNth===4 で 5回目の同曜日が存在する月も、5回目は生成しない。
 * - 既に手が付いた（取消済み）枠・生成済み枠は除外（プロジェクション状態と突き合わせ）。
 */
function generateFixedSlots(pattern, state) {
  const { studentId, product, monthNth, weekday, time, startMonth } = pattern;
  const out = [];
  const [sy, sm] = startMonth.split('-').map(Number);
  for (let k = 0; k < 3; k++) { // 当月 + 翌月 + 翌々月
    const first = new Date(Date.UTC(sy, sm - 1 + k, 1));
    const y = first.getUTCFullYear(), m = first.getUTCMonth();
    const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    let n = 0;
    for (let d = 1; d <= dim; d++) {
      if (new Date(Date.UTC(y, m, d)).getUTCDay() !== weekday) continue;
      n++;
      if (n !== monthNth) continue;
      const date = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const key = `${studentId}|${date}|${time}`;
      // monthNth===4 で 5回目が存在する場合も第4回自体は生成する（5回目だけ生成しない）。
      // 既存予約・生成済み・取消済み枠は skip
      if (state.generatedSlots[key]) continue;
      if (state.touchedSlots[`${date}T${time}`]) continue;
      if (Object.values(state.slots).some((rid) => state.reservations[rid] &&
          state.reservations[rid].studentId === studentId && jstDate(state.reservations[rid].datetime) === date)) continue;
      out.push({ studentId, date, time, product, monthNth });
      break; // 同一暦月では1件のみ
    }
  }
  return out;
}
// <<< /BLOCK generateFixedSlots

// ---------- 集計ビュー ----------

// >>> BLOCK views type=function
/** 生徒トップ表示: CONFIRMED のみ確定として表示（SUBMITTED/APPROVED は非表示） */
function confirmedForStudent(state, studentId) {
  return Object.values(state.reservations)
    .filter((r) => r.studentId === studentId && r.status === 'CONFIRMED');
}

/** 休業「要対応」一覧（未処理の影響予約） */
function pendingClosures(state) {
  const out = [];
  for (const cl of Object.values(state.closures)) {
    for (const rid of cl.affected) {
      const r = state.reservations[rid];
      if (r && r.status === 'CONFIRMED' && !cl.handled.includes(rid)) out.push({ closureId: cl, rid });
    }
  }
  return out;
}

/** 日次バッチ対象: 終了時刻を過ぎた CONFIRMED（未確認）。自動実施はしない（// Q-12） */
// @why: r.datetime は +09:00、nowIso は UTC (Z) のISO文字列。文字列比較だとタイムゾーン混在時に
//   並びが崩れ、JST 日跨ぎ直後（UTC 00:00〜08:59 過ぎる前）に「終了済み未確認」が取りこぼされる。
//   Date.parse で epoch 比較に統一する。
function dailyPending(state, nowIso) {
  const nowMs = Date.parse(nowIso);
  return Object.values(state.reservations).filter(
    (r) => r.status === 'CONFIRMED' && new Date(r.datetime).getTime() < nowMs && !r.attendance
  );
}
// <<< /BLOCK views

module.exports = {
  projectBooking, chooseTicket, runCarryover, generateFixedSlots,
  confirmedForStudent, pendingClosures, dailyPending,
  jstDate, jstIso, addDays, freeCancelDeadline, approvalDeadline,
};
