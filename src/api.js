'use strict';
// アプリケーションAPI層 — UI（先生/生徒）から使われる純粋なJSON API関数群。
// - HTTP は書かない。コマンドは必ずイベントを生成して store へ追加（append-only 厳守）。
// - 実行前の業務バリデーションを行い、違反は ApiError（拒否。イベントは生成しない）。
// - 冪等: 呼び出し側が eventId / idempotencyKey を渡した場合、既存なら追加せず { idempotent: true } を返す。
// - 締切ルール: 授業2日前 17:00（JST）超は無料取消不可 → 1回消化の RESERVATION_CANCELLED_FEE。
// // @tags: SPEC

const { EVENT_TYPES } = require('./events/schema');
const { newEventId } = require('./events/store');
const { projectBooking, chooseTicket, freeCancelDeadline, dailyPending, jstDate } = require('./projections/booking');
const { projectRemaining } = require('./projections/remaining');
const { projectInvoicing, projectReceipts } = require('./projections/invoicing');

// >>> BLOCK ApiError type=function
/** 業務バリデーション拒否。UI には { ok:false, code, message } 相当で伝える */
class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
// <<< /BLOCK ApiError

// >>> BLOCK helpers type=function
const iso = (s) => typeof s === 'string' && !Number.isNaN(Date.parse(s));

/** 必須文字列フィールド検査 */
function reqStr(obj, key, what) {
  let v = obj[key];
  if (typeof v !== 'string' || !v) throw new ApiError('INVALID_INPUT', `${what}(${key}) は空でない文字列であること`);
  // @why: 先頭 BOM（U+FEFF）や空白のみの ID は辞書比較・照合をすり抜け、二度押し対策や
  //   同一性判定を無効化する（レッドチーム指摘）。常識運用として trim と制御文字拒否をする。
  v = v.replace(/\uFEFF/g, '').trim();
  if (!v) throw new ApiError('INVALID_INPUT', `${what}(${key}) は空でない文字列であること`);
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new ApiError('INVALID_INPUT', `${what}(${key}) に制御文字は使えません`);
  return v;
}

/**
 * 予約候補・確定日時が「実行時点より未来」であることを検査する。
 * @why: [2026-12-13] 実証（200人生徒の12ヶ月運転）で「過去日でも 201 が返る」穴が出た。
 *   過去枠を確定できると、回数券が黙って消化され、カレンダーには来ない行だけが残る。
 *   生徒側からは「消えた」ように見え、先生側からは原因不明の残数不足になる＝現実では致命的。
 *   比較は瞬間（epoch ms）で行う（Z 表記と +09:00 表記の同一瞬間を別扱いにしない）。
 * @tags: SPEC, VALIDATION, PAST_DATETIME
 */
function assertNotPast(datetime, at, what) {
  const nowMs = iso(at) ? Date.parse(at) : Date.now();
  if (Date.parse(datetime) <= nowMs) {
    throw new ApiError('PAST_DATETIME', `${what}が過去の日時です（${datetime}）。未来の日時を指定してください`);
  }
}
/** 共通ビュー: 正本イベント列から各プロジェクションを組み立てる（読み取り専用） */
function buildView(store) {
  const events = store.allEvents();
  return {
    events,
    booking: projectBooking(events),
    remaining: projectRemaining(events),
    invoicing: projectInvoicing(events),
    receipts: projectReceipts(events),
  };
}

/**
 * コマンド共通: イベントを組み立てて store に追加する。
 * - eventId / idempotencyKey が既存なら追加せず冪等成功を返す。
 * @returns {{ ok: true, events: Array, idempotent?: boolean }}
 */
function commit(store, drafts) {
  const list = Array.isArray(drafts) ? drafts : [drafts];
  const known = new Set();
  for (const e of store.allEvents()) {
    known.add(e.eventId);
    if (e.idempotencyKey) known.add(`key:${e.idempotencyKey}`);
  }
  const fresh = [];
  for (const d of list) {
    if (known.has(d.eventId) || (d.idempotencyKey && known.has(`key:${d.idempotencyKey}`))) {
      return { ok: true, events: [], idempotent: true }; // 2回目の同一要求は無追加
    }
    fresh.push(d);
  }
  for (const d of fresh) store.append(d); // 検証失敗・重複は store が throw（append-only 厳守）
  return { ok: true, events: fresh };
}

/** コマンドイベントの雛形（共通エンベロープ） */
function draft(type, payload, { eventId, at, actor, reason, key }) {
  return {
    eventId: eventId || newEventId(),
    type,
    occurredAt: at,
    actor,
    reason,
    payload,
    ...(key ? { idempotencyKey: key } : {}),
  };
}
// <<< /BLOCK helpers

// ============================================================================
// ① 生徒 API
// ============================================================================

// >>> BLOCK studentQueries type=function
/** 残数照会: 生徒の商品別（60分/120分別）の予約可能枚数。正本は予約エンジン投影の回数券 */
function getRemaining(store, studentId) {
  if (typeof studentId !== 'string' || !studentId) throw new ApiError('INVALID_INPUT', 'studentId は必須');
  const { booking } = buildView(store);
  const out = {};
  for (const t of booking.ticketList) {
    if (t.studentId !== studentId) continue;
    const m = (out[t.minutes] ||= { bookable: 0, reserved: 0, consumed: 0, expired: 0 });
    if (t.state === 'available') m.bookable += 1;
    else if (t.state === 'reserved') m.reserved += 1;
    else if (t.state === 'consumed') m.consumed += 1;
    else m.expired += 1; // lost / expired
  }
  return { ok: true, studentId, remaining: out };
}

/** 生徒の確定予約一覧（変更申請中フラグ付き） */
function getMyReservations(store, studentId) {
  // @why: 存在しない学生（undefined/null）と空文字を区別する（検収レポート穴#5）。
  //   undefined は入力ミスなので INVALID_INPUT、空文字は「予約なし」として空配列を返す。
  if (studentId === undefined || studentId === null) throw new ApiError('INVALID_INPUT', 'studentId は必須');
  const { booking } = buildView(store);
  const list = Object.values(booking.reservations)
    .filter((r) => r.studentId === studentId)
    .map((r) => ({
      reservationId: r.reservationId, minutes: r.minutes, datetime: r.datetime,
      status: r.status, changeRequested: !!r.changeRequested,
      freeCancelDeadline: freeCancelDeadline(r.datetime),
    }))
    .sort((a, b) => (a.datetime < b.datetime ? -1 : 1));
  return { ok: true, reservations: list };
}

/** 生徒の請求一覧（自分宛のみ・入金状況付き）。PII は返さず studentId 参照のみ */
function getMyInvoices(store, studentId) {
  reqStr({ studentId }, 'studentId', '生徒ID');
  const { invoicing } = buildView(store);
  const invoices = Object.values(invoicing.byInvoice)
    .filter((inv) => inv.studentId === studentId)
    .map((inv) => ({
      invoiceId: inv.invoiceId, month: inv.month, amount: inv.amount,
      paidAmount: inv.paidAmount, status: inv.status,
      rebillOf: inv.rebillOf || null, cancelled: !!inv.cancelled,
    }))
    .sort((a, b) => (a.month < b.month ? -1 : 1));
  return { ok: true, invoices };
}

/**
 * 生徒本人の入金履歴。
 * @why: [2026-12-13] 生徒画面「入金履歴」が参照する `/api/me/payments` が存在せず、
 *   画面は常に「入金履歴はありません」と出ていた（精査で発見）。請求書IDと日付・金額・手段だけを返す
 *   （PII はマスタ分離のまま。providerTxId は生徒に見せる必要が無いので出さない）。
 */
function getMyPayments(store, studentId) {
  reqStr({ studentId }, 'studentId', '生徒ID');
  const { invoicing } = buildView(store);
  const mine = new Set(Object.values(invoicing.byInvoice).filter((i) => i.studentId === studentId).map((i) => i.invoiceId));
  const payments = store.allEvents()
    .filter((e) => e.type === EVENT_TYPES.PAYMENT && mine.has(e.payload.invoiceId))
    .map((e) => ({
      invoiceId: e.payload.invoiceId,
      paidOn: String(e.occurredAt).slice(0, 10),
      amount: e.payload.amount,
      method: e.payload.method || 'unknown',
    }))
    .sort((a, b) => (a.paidOn < b.paidOn ? 1 : -1));
  return { ok: true, payments };
}
// <<< /BLOCK studentQueries

// >>> BLOCK submitReservation type=function
/**
 * 予約申請（候補提出。残数に数えない・日時を確保しない）。
 * @param p { studentId, submissionId, candidateDatetimes: string[], hopeCount: number }
 */
function submitReservation(store, p, { at, actor, eventId, idempotencyKey } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  reqStr(p, 'submissionId', '申請ID');
  if (!Array.isArray(p.candidateDatetimes) || p.candidateDatetimes.length === 0) {
    throw new ApiError('NO_CANDIDATES', '希望候補が1件もありません');
  }
  // @why: 上限なしでは 10 万件の候補が受理されうる（レッドチーム指摘）。常識値 10 件で打ち切る。
  if (p.candidateDatetimes.length > 10) {
    throw new ApiError('INVALID_INPUT', '候補は最大10件まで');
  }
  for (const dt of p.candidateDatetimes) {
    if (!iso(dt)) throw new ApiError('INVALID_INPUT', `候補日時が不正: ${dt}`);
    assertNotPast(dt, at, '希望候補'); // 過去枠の申請を入口で止める
  }
  // @why: 重複候補を黙って排除すると、投影上 candidates と hopeCount の整合が崩れる
  //   （検収レポート穴#4）。重複は入力エラーとして受理しない。
  //   文字列ではなく瞬間（epoch ms）で判定する（Z 表記と +09:00 表記の同一瞬間を別扱いにしない）。
  const seenMs = new Set(p.candidateDatetimes.map((d) => Date.parse(d)));
  if (seenMs.size !== p.candidateDatetimes.length) {
    throw new ApiError('INVALID_INPUT', '候補日時の重複は不可');
  }
  if (!Number.isInteger(p.hopeCount) || p.hopeCount < 1 || p.hopeCount > p.candidateDatetimes.length) {
    throw new ApiError('INVALID_INPUT', 'hopeCount は候補数以内の正整数であること');
  }
  return commit(store, draft(EVENT_TYPES.RESERVATION_SUBMITTED, {
    studentId: p.studentId, submissionId: p.submissionId,
    candidateDatetimes: [...new Set(p.candidateDatetimes)], hopeCount: p.hopeCount,
  }, { at, actor: actor || p.studentId, reason: '予約申請', eventId, key: idempotencyKey || `submit:${p.submissionId}` }));
}

/** 未承認候補の撤回（消化なし） */
function withdrawCandidate(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  reqStr(p, 'submissionId', '申請ID');
  reqStr(p, 'candidateId', '候補ID');
  const { booking } = buildView(store);
  const sub = booking.submissions[p.submissionId];
  if (!sub || sub.studentId !== p.studentId) throw new ApiError('NOT_FOUND', '申請が存在しない');
  // @why: [2026-12-21] 生徒画面の「全候補撤回」は candidateId に 'all' を送る。旧実装は 'all' という
  //   候補IDを探して NOT_WITHDRAWABLE になっており、撤回ボタンが常に失敗していた（ブラウザE2Eで検出）。
  if (p.candidateId === 'all') {
    const pend = sub.candidates.filter((x) => x.status === 'pending');
    if (!pend.length) throw new ApiError('NOT_WITHDRAWABLE', '撤回できるのは未承認の候補のみ');
    for (const c of pend) {
      commit(store, draft(EVENT_TYPES.RESERVATION_WITHDRAWN, {
        studentId: p.studentId, submissionId: p.submissionId, candidateId: c.candidateId,
      }, { at, actor: actor || p.studentId, reason: '候補撤回', key: `withdraw:${c.candidateId}` }));
    }
    return { ok: true, withdrawn: pend.length };
  }
  const c = sub.candidates.find((x) => x.candidateId === p.candidateId);
  if (!c || c.status !== 'pending') throw new ApiError('NOT_WITHDRAWABLE', '撤回できるのは未承認の候補のみ');
  return commit(store, draft(EVENT_TYPES.RESERVATION_WITHDRAWN, {
    studentId: p.studentId, submissionId: p.submissionId, candidateId: p.candidateId,
  }, { at, actor: actor || p.studentId, reason: '候補撤回', key: `withdraw:${p.candidateId}` }));
}

/** 変更申請（元予約は CONFIRMED のまま有効保持） */
function requestChange(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  reqStr(p, 'reservationId', '予約ID');
  reqStr(p, 'changeId', '変更ID');
  if (!Array.isArray(p.candidateDatetimes) || p.candidateDatetimes.length === 0) {
    throw new ApiError('NO_CANDIDATES', '変更先候補が1件もありません');
  }
  for (const dt of p.candidateDatetimes) {
    if (!iso(dt)) throw new ApiError('INVALID_INPUT', `候補日時が不正: ${dt}`);
    assertNotPast(dt, at, '変更先候補'); // 過去枠への振替を入口で止める
  }
  if (new Set(p.candidateDatetimes).size !== p.candidateDatetimes.length) {
    throw new ApiError('INVALID_INPUT', '候補日時の重複は不可');
  }
  const { booking } = buildView(store);
  const r = booking.reservations[p.reservationId];
  if (!r || r.studentId !== p.studentId) throw new ApiError('NOT_FOUND', '予約が存在しない');
  if (r.status !== 'CONFIRMED') throw new ApiError('NOT_CHANGEABLE', `確定済み予約のみ変更可（現在: ${r.status}）`);
  return commit(store, draft(EVENT_TYPES.RESERVATION_CHANGE_REQUESTED, {
    studentId: p.studentId, reservationId: p.reservationId, changeId: p.changeId,
    candidateDatetimes: [...new Set(p.candidateDatetimes)],
  }, { at, actor: actor || p.studentId, reason: '変更申請', key: `change:${p.changeId}` }));
}

/**
 * 取消申請。締切（授業2日前17:00 JST）超の無料取消は不可 → 1回消化の取消（CANCELLED_FEE）。
 * 学校都合（reason: 'SCHOOL'・先生側操作）は締切後も無料取消。
 */
function cancelReservation(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  reqStr(p, 'reservationId', '予約ID');
  if (!iso(at)) throw new ApiError('INVALID_INPUT', '実行時刻が不正');
  const { booking } = buildView(store);
  const r = booking.reservations[p.reservationId];
  if (!r || r.studentId !== p.studentId) throw new ApiError('NOT_FOUND', '予約が存在しない');
  if (r.status !== 'CONFIRMED') throw new ApiError('NOT_CANCELLABLE', `確定済み予約のみ取消可（現在: ${r.status}）`);
  const school = p.reason === 'SCHOOL';
  // @why: ISO 文字列の辞書比較はタイムゾーン表記（Z vs +09:00）で判定が反転するため
  //   瞬間（epoch ms）で比較する（レッドチーム指摘: UTC 取消時刻で無料取消が成立する穴）。
  const afterDeadline = Date.parse(at) > Date.parse(freeCancelDeadline(r.datetime));
  if (afterDeadline && !school) {
    // 締切17時超 → 無料取消不可。1回消化の取消イベント
    return commit(store, draft(EVENT_TYPES.RESERVATION_CANCELLED_FEE, {
      studentId: p.studentId, reservationId: p.reservationId,
    }, { at, actor: actor || p.studentId, reason: '締切後取消（1回消化）', key: `cancel:${p.reservationId}` }));
  }
  return commit(store, draft(EVENT_TYPES.RESERVATION_CANCELLED, {
    studentId: p.studentId, reservationId: p.reservationId,
    cancelReason: school ? 'SCHOOL' : 'STUDENT',
  }, { at, actor: actor || p.studentId, reason: '予約取消', key: `cancel:${p.reservationId}` }));
}
// <<< /BLOCK studentCommands

// ============================================================================
// ② 先生 API
// ============================================================================

// >>> BLOCK teacherCommands type=function
/** 申請承認（一部可）。撤回済み候補は承認不可 */
function approveSubmission(store, p, { at, actor } = {}) {
  reqStr(p, 'submissionId', '申請ID');
  if (!Array.isArray(p.approvedCandidateIds) || p.approvedCandidateIds.length === 0) {
    throw new ApiError('NO_CANDIDATES', '承認候補が空');
  }
  const { booking } = buildView(store);
  const sub = booking.submissions[p.submissionId];
  if (!sub) throw new ApiError('NOT_FOUND', '申請が存在しない');
  for (const cid of p.approvedCandidateIds) {
    const c = sub.candidates.find((x) => x.candidateId === cid);
    if (!c) throw new ApiError('NOT_FOUND', `候補が存在しない: ${cid}`);
    if (c.status !== 'pending') throw new ApiError('NOT_APPROVABLE', `承認できるのは未承認候補のみ: ${cid}(${c.status})`);
  }
  const partial = p.approvedCandidateIds.length < sub.candidates.filter((c) => c.status === 'pending').length;
  return commit(store, draft(EVENT_TYPES.RESERVATION_APPROVED, {
    submissionId: p.submissionId, approvedCandidateIds: p.approvedCandidateIds, partiallyApproved: partial,
  }, { at, actor: actor || 'teacher', reason: '申請承認', key: `approve:${p.submissionId}` }));
}

/**
 * 確定予約（承認後の確定 / 講師 直接 / 変更先）。
 * 業務検査: 枠の二重確保（先着1件）・消化可能な回数券の存在。
 */
function confirmReservation(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  reqStr(p, 'reservationId', '予約ID');
  if (!iso(p.datetime)) throw new ApiError('INVALID_INPUT', '授業日時が不正');
  assertNotPast(p.datetime, at, '授業日時'); // 過去日時を確定させない（券が黙って消える穴）
  if (p.minutes !== 60 && p.minutes !== 120) throw new ApiError('INVALID_INPUT', 'minutes は 60 または 120');
  const { booking } = buildView(store);
  if (booking.reservations[p.reservationId]) throw new ApiError('DUPLICATE', 'reservationId 既使用（冪等拒否）');
  if (p.slotKey && booking.slots[p.slotKey]) throw new ApiError('SLOT_CONFLICT', `枠競合: ${p.slotKey}`);
  // フルーツ枠の定員検査（@why: プライベート確保枠。「今月スイカは2つまで」を超える確定は拒否。
  //   上限に達した枠は開いたまま残る = 先生の時間として確保される）
  if (p.slotKey) {
    const av = booking.slotAvailability[p.slotKey];
    if (['melon','orange','grape','pear'].includes(av)) {
      const month = p.datetime.slice(0, 7);
      const limit = booking.fruitQuota[`${month}|${av}`];
      const used = usedOfFruit(booking, month, av);
      if (limit != null && used >= limit) {
        throw new ApiError('FRUIT_QUOTA_EXCEEDED', `${av} 枠の定員（今月 ${limit} 件まで）に達しています。この枠は予備として保持されます`);
      }
    }
  }
  // @why: slotKey が未指定だと競合検知が一切効かず、同一日時の二重確定が成立する
  //   （レッドチーム指摘）。確定済み予約の日時との重複も拒否する。
  const normMs = Date.parse(p.datetime);
  if (!p.slotKey && Object.values(booking.reservations).some(
    (o) => o.status === 'CONFIRMED' && Math.abs(Date.parse(o.datetime) - normMs) < 60000
      && o.minutes === p.minutes
  )) {
    throw new ApiError('SLOT_CONFLICT', '同日時の確定済み予約と重複（slotKey 未指定のため日時で判定）');
  }
  const t = chooseTicket(booking.ticketList, {
    studentId: p.studentId, minutes: p.minutes,
    lessonDate: p.datetime.slice(0, 10), explicitGrantId: p.grantId || null,
  });
  if (!t) throw new ApiError('NO_TICKET', '消化可能な回数券がない（残数不足・期限切れ）');
  return commit(store, draft(EVENT_TYPES.RESERVATION_CONFIRMED, {
    studentId: p.studentId, reservationId: p.reservationId, minutes: p.minutes,
    datetime: p.datetime, ...(p.slotKey ? { slotKey: p.slotKey } : {}),
    ...(p.grantId ? { grantId: p.grantId } : {}), ...(p.changeId ? { changeId: p.changeId } : {}),
  }, { at, actor: actor || 'teacher', reason: '予約確定', key: `confirm:${p.reservationId}` }));
}

/**
 * 変更確定（Q-09: 2イベント対）。
 * 1本目: 元予約の RESERVATION_CANCELLED（cancelReason 'CHANGE'）
 * 2本目: 新 RESERVATION_CONFIRMED（同一 changeId を共有）
 * 対は原子的に追加する（片方だけにならない）。
 */
function confirmChange(store, p, { at, actor } = {}) {
  reqStr(p, 'reservationId', '元予約ID');
  reqStr(p, 'newReservationId', '変更先予約ID');
  reqStr(p, 'changeId', '変更ID');
  if (!iso(p.newDatetime)) throw new ApiError('INVALID_INPUT', '変更先日時が不正');
  assertNotPast(p.newDatetime, at, '変更先日時');
  const { booking } = buildView(store);
  const r = booking.reservations[p.reservationId];
  if (!r) throw new ApiError('NOT_FOUND', '元予約が存在しない');
  if (r.status !== 'CONFIRMED') throw new ApiError('NOT_CHANGEABLE', `確定済み予約のみ変更可（現在: ${r.status}）`);
  // @why: 変更先に既存予約IDを渡しても黙って冪等成功/実行してはならない（検収レポート穴#3）。
  //   変更先IDは新規採番が前提。既存なら競合として拒否する。
  if (booking.reservations[p.newReservationId]) throw new ApiError('SLOT_CONFLICT', `変更先予約IDは既存: ${p.newReservationId}`);
  if (p.newSlotKey && booking.slots[p.newSlotKey]) throw new ApiError('SLOT_CONFLICT', `枠競合: ${p.newSlotKey}`);
  // 対1の解放で元予約の券が戻るため、元予約が券を持っていれば再利用可。持っていなければ新しい空き券が必要。
  const reuse = !!r.ticketGrantId;
  if (!reuse) {
    const t = chooseTicket(booking.ticketList, {
      studentId: r.studentId, minutes: r.minutes, lessonDate: p.newDatetime.slice(0, 10),
    });
    if (!t) throw new ApiError('NO_TICKET', '変更先で消化可能な回数券がない（元予約は有効保持・未確定表示）');
  }
  const common = { at, actor: actor || 'teacher' };
  return commit(store, [
    draft(EVENT_TYPES.RESERVATION_CANCELLED, {
      studentId: r.studentId, reservationId: p.reservationId, cancelReason: 'CHANGE',
    }, { ...common, reason: `変更確定(${p.changeId}) 対1: 元予約解放`, key: `cancel:${p.reservationId}:${p.changeId}` }),
    draft(EVENT_TYPES.RESERVATION_CONFIRMED, {
      studentId: r.studentId, reservationId: p.newReservationId, minutes: r.minutes,
      datetime: p.newDatetime, changeId: p.changeId,
      ...(p.newSlotKey ? { slotKey: p.newSlotKey } : {}),
    }, { ...common, reason: `変更確定(${p.changeId}) 対2: 変更先確定`, key: `confirm:${p.newReservationId}:${p.changeId}` }),
  ]);
}

/**
 * 日次確認「すべて実施」。対象が1件も無ければ拒否（誤操作防止）。
 * 欠席・無連絡・事前連絡分は対象外（手動処理。Q-13 仮採用）。
 */
function dailyExecuteAll(store, { at, actor } = {}) {
  if (!iso(at)) throw new ApiError('INVALID_INPUT', '実行時刻が不正');
  const { booking } = buildView(store);
  const targets = dailyPending(booking, at).filter((r) => r.status === 'CONFIRMED');
  const eligible = targets.filter((r) => !r.attendance);
  if (eligible.length === 0) throw new ApiError('NO_TARGET', '「すべて実施」の対象が0件（終了時刻を過ぎた確定予約がない）');
  return commit(store, draft(EVENT_TYPES.LESSON_EXECUTED, { mode: 'all' },
    { at, actor: actor || 'teacher', reason: `日次一括実施（${eligible.length}件）`, key: `execute-all:${at.slice(0, 10)}` }));
}

/**
 * 入金登録。検査: 請求存在・取消済みでない・過入金でない・providerTxId 二重登録。
 * idempotencyKey は決済事業者トランザクションID（二度押し・Webhook 再送の冪等化）。
 */
function recordPayment(store, p, { at, actor } = {}) {
  reqStr(p, 'invoiceId', '請求ID');
  reqStr(p, 'providerTxId', '決済TxID');
  if (!(typeof p.amount === 'number' && p.amount > 0)) throw new ApiError('INVALID_INPUT', 'amount は正の数');
  // 冪等の早期判定（検証の前に既存要求なら無追加で成功）
  // @why: 判定は「PAYMENT型かつ同一 providerTxId」に限定する。異型イベントの eventId を
  //   要求識別子として流用すると、PAYMENT 未記録のまま idempotent:true を返し入金が静かに喪失する
  //   （検収レポート穴#1）。eventId 重複は store.append が異型重複として fail-loud する。
  for (const e of store.allEvents()) {
    if (e.type === EVENT_TYPES.PAYMENT && e.payload.providerTxId === p.providerTxId) {
      return { ok: true, events: [], idempotent: true };
    }
  }
  // eventId は PAYMENT 要求自身の識別子のみに使う（異型イベントへの流用は拒否）
  if (p.eventId) {
    const reuse = store.allEvents().find((e) => e.eventId === p.eventId);
    if (reuse) throw new ApiError('INVALID_INPUT', `eventId は既存イベントと重複（流用不可）: ${p.eventId}`);
  }
  const { invoicing } = buildView(store);
  const inv = invoicing.byInvoice[p.invoiceId];
  if (!inv) throw new ApiError('NOT_FOUND', '請求が存在しない');
  if (inv.status === 'cancelled') throw new ApiError('INVOICE_CANCELLED', '取消済み請求への入金は不可（返金運用へ）');
  if (inv.paidAmount + p.amount > inv.amount) throw new ApiError('OVERPAYMENT', `過入金（請求 ${inv.amount} / 済 ${inv.paidAmount} / 入力 ${p.amount}）`);
  return commit(store, draft(EVENT_TYPES.PAYMENT, {
    invoiceId: p.invoiceId, amount: p.amount, providerTxId: p.providerTxId,
    ...(p.method ? { method: p.method } : {}),
  }, { at, actor: actor || 'teacher', reason: '入金登録', eventId: p.eventId, key: p.providerTxId }));
}

/**
 * 領収書発行データ。検査: 請求が全額入金済み・同請求の領収書未発行。
 * 宛名は studentId 参照のみ（Q-22 マスタ分離）。
 */
function issueReceipt(store, p, { at, actor } = {}) {
  reqStr(p, 'invoiceId', '請求ID');
  reqStr(p, 'receiptId', '領収書ID');
  const { invoicing, receipts } = buildView(store);
  const inv = invoicing.byInvoice[p.invoiceId];
  if (!inv) throw new ApiError('NOT_FOUND', '請求が存在しない');
  if (inv.status !== 'paid') throw new ApiError('NOT_PAID', `全額入金済みの請求のみ発行可（現在: ${inv.status}）`);
  if (Object.values(receipts.byReceiptId).some((r) => r.invoiceId === p.invoiceId && !r.cancelled)) {
    throw new ApiError('DUPLICATE_RECEIPT', '同請求の領収書は既に発行済み');
  }
  return commit(store, draft(EVENT_TYPES.RECEIPT_ISSUED, {
    receiptId: p.receiptId, invoiceId: p.invoiceId, studentId: inv.studentId, amount: inv.amount,
  }, { at, actor: actor || 'teacher', reason: '領収書発行', key: `receipt:${p.receiptId}` }));
}
// <<< /BLOCK teacherCommands

// ============================================================================
// 契約ライフサイクル・返金・通知の記録（実証実験 [2026-12-13] からの移植）
// @why: music-school 実証（12ヶ月・200人生徒）で「退会・返金・督促記録・予約断念の
//   操作がAPIに存在せず、現実運転で困る」ことが判明。イベント型は schema に既存だったので
//   コマンド層とHTTPを接続する。Q-xx 仮採用: 退会時の未来予約の扱いは残余券の扱いに準拠。
// @tags: SPEC, Q-xx, PORTED_FROM_EXPERIMENT

/** 退会。冪等キー withdraw:{studentId}。既に退会済みなら拒否（二重退会イベントを作らない） */
function withdrawStudent(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  const contract = require('./projections/contractPrice').projectContractPrice(store.allEvents());
  const st = contract.byStudent[p.studentId];
  if (!st) throw new ApiError('NOT_FOUND', '入会履歴が存在しない');
  if (st.status === 'withdrawn') throw new ApiError('ALREADY_WITHDRAWN', '既に退会済み');
  return commit(store, draft(EVENT_TYPES.WITHDRAW, { studentId: p.studentId },
    { at, actor: actor || 'teacher', reason: p.reason || '退会', key: `withdraw:${p.studentId}` }));
}

/** 返金申請。冪等キー providerTxId。同 refundId・同トランザクションの二重申請を拒否 */
function requestRefund(store, p, { at, actor } = {}) {
  reqStr(p, 'refundId', '返金ID');
  reqStr(p, 'providerTxId', '決済事業者トランザクションID');
  reqStr(p, 'invoiceId', '請求ID');
  const view = require('./projections/refunds').projectRefunds(store.allEvents());
  if (view.byRefundId[p.refundId]) throw new ApiError('DUPLICATE_REFUND', '同返金IDは既に申請済み');
  const tx = Object.values(view.byRefundId).find((r) => r.providerTxId === p.providerTxId && r.status !== 'failed');
  if (tx) throw new ApiError('DUPLICATE_PROVIDER_TX', '同トランザクションの返金は既に存在');
  return commit(store, draft(EVENT_TYPES.REFUND_REQUEST, {
    studentId: p.studentId, refundId: p.refundId, providerTxId: p.providerTxId,
    invoiceId: p.invoiceId, amount: p.amount ?? null,
  }, { at, actor: actor || 'teacher', reason: p.reason || '返金申請', key: `refund:${p.providerTxId}` }));
}

/** 返金完了（決済事業者の Webhook 相当。再送冪等はプロジェクション側） */
function completeRefund(store, p, { at, actor } = {}) {
  reqStr(p, 'refundId', '返金ID');
  reqStr(p, 'providerTxId', '決済事業者トランザクションID');
  const view = require('./projections/refunds').projectRefunds(store.allEvents());
  const r = view.byRefundId[p.refundId];
  if (!r) throw new ApiError('NOT_FOUND', '返金申請が存在しない');
  if (r.status === 'completed') return { ok: true, idempotent: true, events: [] };
  if (r.status === 'failed') throw new ApiError('REFUND_FAILED_ALREADY', '失敗済みの返金は完了にできない');
  return commit(store, draft(EVENT_TYPES.REFUND_COMPLETE, { refundId: p.refundId, providerTxId: p.providerTxId },
    { at, actor: actor || 'system', reason: '返金完了', key: `refunddone:${p.providerTxId}` }));
}

/** 予約断念の記録（実証で「黙って消える生徒」を事務がフォローできない問題の対策） */
function logGaveUp(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  return commit(store, draft('GAVE_UP', { studentId: p.studentId, wantedDate: p.wantedDate || null, reason: p.reason || 'no_slots' },
    { at, actor: actor || p.studentId, reason: '予約断念（満席等）', key: p.idempotencyKey }));
}

/** フルーツ（プライベート確保枠）の月の定員を設定（例: 今月スイカ枠は2つまで受ける）。
 *  @why: [2026-12-13] フルーツは優先度ではなく「グループ+定員」。同じフルーツの枠が4つあって
 *    定員2なら、2枠だけ消化して残りは先生のプライベート時間として残る（どこか開けておける）。
 */
// 実効の消化数（分子）= 予約から自動計算した数 + 手動で入れた数（外部受付など）
function usedOfFruit(booking, month, fruit) {
  const k = `${month}|${fruit}`;
  return (booking.fruitUsage[k] || 0) + (booking.fruitManual[k] || 0);
}

function setFruitManualUsage(store, p, { at, actor } = {}) {
  if (!/^\d{4}-\d{2}$/.test(p.month || '')) throw new ApiError('INVALID_INPUT', "month は 'YYYY-MM' 形式であること");
  if (!['melon','orange','grape','pear'].includes(p.fruit)) throw new ApiError('INVALID_INPUT', "fruit は 'melon'|'orange'|'grape'|'pear'");
  if (!Number.isInteger(p.manual) || p.manual < 0) throw new ApiError('INVALID_INPUT', 'manual は 0 以上の整数（手動の消化数）');
  // set の冪等 = 現在値と同じなら何もしない / 違うなら必ず反映（FRUIT_QUOTA_SET と同じ扱い）
  const cur = buildView(store).booking.fruitManual[`${p.month}|${p.fruit}`];
  if ((cur === undefined ? 0 : cur) === p.manual) return { ok: true, idempotent: true, events: [] };
  return commit(store, draft(EVENT_TYPES.FRUIT_USAGE_SET, { month: p.month, fruit: p.fruit, manual: p.manual },
    { at, actor: actor || 'teacher', reason: `フルーツ手動消化: ${p.fruit} ${p.month} は ${p.manual} 件`, key: `fruitusage:${p.month}:${p.fruit}:${store.allEvents().length}` }));
}

function setFruitQuota(store, p, { at, actor } = {}) {
  if (!/^\d{4}-\d{2}$/.test(p.month || '')) throw new ApiError('INVALID_INPUT', "month は 'YYYY-MM' 形式であること");
  if (!['melon','orange','grape','pear'].includes(p.fruit)) throw new ApiError('INVALID_INPUT', "fruit は 'melon'|'orange'|'grape'|'pear'");
  // @why: limit=null は「定員なし（無制限）」= 定員解除。null は投影でそのまま保存し、
  //   検査側は limit != null で無制限扱いになる。
  if (p.limit !== null && (!Number.isInteger(p.limit) || p.limit < 0)) throw new ApiError('INVALID_INPUT', 'limit は 0 以上の整数または null（無制限）');
  // @why: [2026-12-13] 冪等キーを「月+フルーツ」だけにすると、定員を 2→3 に変更しても
  //   同一キーとして弾かれ反映されない（実際に踏んだバグ: limit=null が idempotent で無視された）。
  //   「set」の正しい冪等は『現在値と同じなら何もしない / 違うなら必ず反映』。
  const cur = buildView(store).booking.fruitQuota[`${p.month}|${p.fruit}`];
  const curN = cur === undefined ? null : cur;
  if (curN === p.limit) return { ok: true, idempotent: true, events: [] };
  return commit(store, draft(EVENT_TYPES.FRUIT_QUOTA_SET, { month: p.month, fruit: p.fruit, limit: p.limit },
    { at, actor: actor || 'teacher', reason: `フルーツ定員: ${p.fruit} ${p.month} は ${p.limit} まで`, key: `fruitquota:${p.month}:${p.fruit}:${store.allEvents().length}` }));
}

/** 督促・連絡を1回ずつ記録（実証で「通知が溜まる一方で履歴が残らない」問題の対策） */
function queueNotice(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  reqStr(p, 'message', '本文');
  return commit(store, draft(EVENT_TYPES.NOTIFICATION_QUEUED, {
    notificationId: p.notificationId || `n-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    kind: p.kind || 'unpaid', recipientId: p.studentId, layers: p.layers || ['app'], message: p.message,
  }, { at, actor: actor || 'teacher', reason: p.reason || '未払いのご案内', key: p.idempotencyKey }));
}

// ============================================================================
// ============================================================================
// 固定枠MAP・振替候補（設計方針02・03）
// ============================================================================

// >>> BLOCK scheduleAssist type=function
/**
 * 生徒のNG登録（自分の都合の悪い日時）。振替候補から外す目印。
 * @param p { studentId, datetime: 'YYYY-MM-DDTHH:MM:00+09:00' }
 */
function setStudentNg(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  if (!iso(p.datetime)) throw new ApiError('INVALID_INPUT', 'datetime は ISO8601 であること');
  // @why: 生の表記（Z / オフセット差 / 秒の有無）で登録すると照合側（正規 JST 形式）と
  //   一致せず NG が黙って無効になる（レッドチーム指摘）。登録時に正規 JST 形式へ揃える。
  const datetime = normJstIso(p.datetime);
  // @why: 冪等キーに at を含める。含めないと「登録→解除→再登録」の3度目が
  //   初回登録と同キーになり黙って拒否される（レッドチーム指摘）。
  return commit(store, draft(EVENT_TYPES.STUDENT_NG_SET, {
    studentId: p.studentId, datetime,
  }, { at, actor: actor || p.studentId, reason: '生徒NG登録', key: `studentNg:${p.studentId}:${datetime}:${at}` }));
}

/** 生徒NG解除 */
function clearStudentNg(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  if (!iso(p.datetime)) throw new ApiError('INVALID_INPUT', 'datetime は ISO8601 であること');
  const datetime = normJstIso(p.datetime);
  return commit(store, draft(EVENT_TYPES.STUDENT_NG_CLEARED, {
    studentId: p.studentId, datetime,
  }, { at, actor: actor || p.studentId, reason: '生徒NG解除', key: `studentNgClear:${p.studentId}:${datetime}:${at}` }));
}

/**
 * 任意の ISO8601 日時を照合用の正規 JST 形式（YYYY-MM-DDTHH:mm:ss+09:00）へ正規化する。
 */
function normJstIso(dt) {
  const ms = Date.parse(dt);
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 19) + '+09:00';
}

/**
 * 講師の枠状態設定（受入可=open / 未開放・空き=closed / NG=ng）。
 * 予約済み枠は変更しない（画面・APIとも保護）。
 * @param p { slotKey: 'YYYY-MM-DDTHH:MM', status: 'open'|'closed'|'ng' }（既存の slotKeyOf 形式に統一）
 */
function setSlotAvailability(store, p, { at, actor } = {}) {
  reqStr(p, 'slotKey', '枠キー');
  // @why: 正規形式（YYYY-MM-DDTHH:mm）以外の slotKey を受理すると、先生は「設定したつもり」
  //   で枠は候補に現れ続ける（受理と効果の乖離。レッドチーム指摘）。入口で拒否する。
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(p.slotKey)) {
    throw new ApiError('INVALID_INPUT', "slotKey は 'YYYY-MM-DDTHH:mm' 形式であること");
  }
  // @why: フルーツ仕様（2026-10-04確定）では「できれば避けたい」を 🍉🍊🍇🍐 の4種で分類する。
  //   紫（単色の避けたい）は廃止済みのため、open/closed/ng にフルーツ4種を加えた7状態を受け付ける。
  //   フルーツ状態は絶対NGではなく「避けたい」。優先度ではない: 同じフルーツ=グループ、
  //   「x2」はそのグループの定員（[2026-12-13] ユーザー指摘・仕様 §2 確認）。
  if (!['open', 'closed', 'ng', 'melon', 'orange', 'grape', 'pear'].includes(p.status)) {
    throw new ApiError('INVALID_INPUT', "status は 'open'|'closed'|'ng'|'melon'|'orange'|'grape'|'pear'");
  }
  const { booking } = buildView(store);
  // 予約済み枠は保護（設計: 予約済みの枠は保護します）
  if (booking.slots[p.slotKey]) throw new ApiError('SLOT_CONFLICT', '予約済みの枠は変更できません');
  // @why: [2026-12-13] 冪等キーに状態だけを含めると、ぬりえで 🍉→🟢→🍉 と塗り直したとき
  //   3回目が「過去と同じキー」として弾かれ、画面は🍉なのに投影は🟢のままになる（実際に踏んだ）。
  //   「set」操作の正しい冪等は『現在値と同じなら何もしない / 違うなら必ず反映』。
  //   そのため変化なしを先に判定し、変化時はキーに現在のイベント数を混ぜて一意にする。
  // 未設定は「open 相当」だが、明示的な open 設定は監査用に記録する（未設定とは別物）。
  // よって『保存済みの値が同じ』ときだけ冪等にする。
  const cur = booking.slotAvailability[p.slotKey];
  if (cur !== undefined && cur === p.status) return { ok: true, idempotent: true, events: [] };
  return commit(store, draft(EVENT_TYPES.SLOT_AVAILABILITY_SET, {
    slotKey: p.slotKey, status: p.status,
  }, { at, actor: actor || 'teacher', reason: '枠状態設定', key: `slotAvail:${p.slotKey}:${p.status}:${store.allEvents().length}` }));
}

/**
 * 固定枠を「生徒を選んで決める」（設計方針02 の運用を第一級に）。
 * @why: [2026-12-13] ユーザー指示「固定枠だが、生徒を選んでからビシバシと決めるほうがわかりいい」。
 *   従来は枠に色を塗る（可用性の塗り絵）だけで、誰の枠かを決める操作が無かった。
 *   ここでは1セル＝1生徒の固定枠として確定し、二重決定・同日二重は拒否する。
 * @param p { studentId, date: 'YYYY-MM-DD', time: 'HH:MM', minutes?: 60|120, monthNth?: number }
 */
function assignFixedSlot(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) throw new ApiError('INVALID_INPUT', "date は 'YYYY-MM-DD' 形式であること");
  if (!/^\d{2}:\d{2}$/.test(p.time || '')) throw new ApiError('INVALID_INPUT', "time は 'HH:MM' 形式であること");
  const minutes = p.minutes === undefined ? 60 : p.minutes;
  if (minutes !== 60 && minutes !== 120) throw new ApiError('INVALID_INPUT', 'minutes は 60 または 120');
  const { booking } = buildView(store);
  const slotKey = `${p.date}T${p.time}`;
  // 予約が入っている枠は動かせない（保護）
  if (booking.slots[slotKey]) throw new ApiError('SLOT_CONFLICT', 'この枠は予約済みです');
  const cur = booking.fixedAssignments[slotKey];
  if (cur && cur.studentId !== p.studentId) {
    throw new ApiError('SLOT_CONFLICT', `この枠は既に別の生徒（${cur.studentId}）の固定枠です`);
  }
  // 同じ生徒が同じ日に2コマ持つのは誤操作の可能性が高い（仕様: 1人1日1コマ）
  const sameDay = Object.entries(booking.fixedAssignments)
    .find(([k, v]) => k.slice(0, 10) === p.date && v.studentId === p.studentId && k !== slotKey);
  if (sameDay) throw new ApiError('DUPLICATE', `この生徒は同日 ${sameDay[1].time} に既に固定枠があります`);
  if (cur && cur.studentId === p.studentId) return { ok: true, idempotent: true, events: [], slotKey };
  return commit(store, draft(EVENT_TYPES.SLOT_GENERATED, {
    studentId: p.studentId, date: p.date, time: p.time, monthNth: p.monthNth || 0, minutes,
  }, { at, actor: actor || 'teacher', reason: '固定枠を決定', key: `fixed:${p.studentId}|${p.date}|${p.time}` }));
}

/** 固定枠の決定を取り消す（枠を空きに戻す。履歴は残す） */
function releaseFixedSlot(store, p, { at, actor } = {}) {
  reqStr(p, 'studentId', '生徒ID');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) throw new ApiError('INVALID_INPUT', "date は 'YYYY-MM-DD' 形式であること");
  if (!/^\d{2}:\d{2}$/.test(p.time || '')) throw new ApiError('INVALID_INPUT', "time は 'HH:MM' 形式であること");
  const { booking } = buildView(store);
  const slotKey = `${p.date}T${p.time}`;
  const cur = booking.fixedAssignments[slotKey];
  if (!cur) return { ok: true, idempotent: true, events: [] };
  if (cur.studentId !== p.studentId) throw new ApiError('INVALID_INPUT', `この枠の固定枠は別の生徒（${cur.studentId}）です`);
  return commit(store, draft(EVENT_TYPES.SLOT_RELEASED, {
    studentId: p.studentId, date: p.date, time: p.time,
  }, { at, actor: actor || 'teacher', reason: '固定枠の取り消し', key: `fixed-release:${p.studentId}|${p.date}|${p.time}:${store.allEvents().length}` }));
}

/**
 * 振替候補の提案（設計方針03）。
 * - 先生の授業がある日の「授業に隣接・重なる開始時刻」を候補にする（授業の間が埋まる時間から案内）。
 * - 双方NGを除外: 講師の枠状態が ng/closed の枠、生徒自身のNGを除外。
 * - 受講期限（消化される回数券の期限）が近いほど優先度を上げて返す（希望重複時の優先基準）。
 * @returns {{ ok, reservationId, candidates: [{ datetime, gapFill, ticketExpiresAt, slotKey }] }}
 */
function suggestChangeCandidates(store, p, { at } = {}) {
  reqStr(p, 'reservationId', '予約ID');
  if (at && !iso(at)) throw new ApiError('INVALID_INPUT', '実行時刻が不正');
  const { booking } = buildView(store);
  const r = booking.reservations[p.reservationId];
  // @why: [2026-12-13] 予約IDは `R-<生徒>-...` の連番で推測できる。所有者を照合しないと
  //   他人の予約IDを渡して「その人の予定」を候補として読めた（精査で発見）。
  //   他人のものは NOT_FOUND に寄せる（存在を漏らさない）。
  if (!r || (p.studentId && r.studentId !== p.studentId)) throw new ApiError('NOT_FOUND', '予約が存在しない');
  if (r.status !== 'CONFIRMED') throw new ApiError('NOT_CHANGEABLE', `確定済み予約のみ変更可（現在: ${r.status}）`);
  const dur = r.minutes * 60 * 1000;

  // 授業がある日ごとに確定授業を集める
  const byDate = {};
  for (const o of Object.values(booking.reservations)) {
    if (o.status !== 'CONFIRMED') continue;
    const d = jstDate(o.datetime);
    (byDate[d] ||= []).push(o);
  }

  const nowMs = at ? Date.parse(at) : Date.now();
  const out = [];
  for (const [date, lessons] of Object.entries(byDate)) {
    const times = lessons.map((l) => Date.parse(l.datetime)).sort((a, b) => a - b);
    // 授業の間が埋まる開始時刻 = 既存授業の開始・直前・直後
    const starts = new Set();
    for (const t of times) {
      starts.add(t);
      starts.add(t + dur);
      starts.add(t - dur);
    }
    for (const start of [...starts].sort((a, b) => a - b)) {
      if (start < nowMs) continue; // 過去は候補外
      const jstIsoStart = new Date(start + 9 * 3600 * 1000).toISOString().slice(0, 19) + '+09:00';
      const time = jstIsoStart.slice(11, 16);
      const slotKey = `${jstIsoStart.slice(0, 10)}T${time}`; // slotKeyOf と同じ形式
      if (booking.slots[slotKey]) continue;                       // 既に確保済み
      const avail = booking.slotAvailability[slotKey];
      if (avail === 'ng' || avail === 'closed') continue;         // 講師NG・未開放は除外
      if (booking.studentNg[`${r.studentId}|${jstIsoStart}`]) continue; // 生徒のNGは除外
      // フルーツ状態は「優先度」ではない（[2026-12-13] ユーザー指摘・仕様 §2）:
      //   同じフルーツ=同じグループで、x2 は「そのグループに何人入れていいか」の定員。
      //   フルーツ枠も通常の候補として等しく提示する（後回しにしない）。fruitRank は廃止。
      const fruitRank = 0;
      // 消化される券の期限（受講期限が近い人を優先、の基準値）
      const t = booking.ticketList.find((x) => x.grantId === r.ticketGrantId);
      out.push({
        datetime: jstIsoStart,
        gapFill: true,
        ticketExpiresAt: t && t.expiresAt ? t.expiresAt : null,
        slotKey,
        fruitRank,
      });
    }
  }
  // @why: 授業の間が埋まる時間だけだと、先生の既存授業が少ない/無い日に候補がゼロになり
  //   「生徒が予約できないのに候補が出ない」（実証 [2026-12-13] 指摘）になる。
  //   先生が ng/closed を明示していない限り、営業時間（平日 10:00-19:00 JST）は既定で開放
  //   という運用に合わせ、足りない分は直近の営業時間枠で埋める（gapFill: false として区別）。
  if (out.length < 3) {
    const taken = new Set(Object.keys(booking.slots));
    const step = 30 * 60 * 1000; // 30分刻み
    const open0 = 10 * 3600e3, close = 19 * 3600e3; // JST 営業時間
    let day = new Date(nowMs + 864e5);
    for (let d = 0; d < 60 && out.length < 3; d++) {
      const jst = new Date(day.getTime() + 9 * 3600e3);
      const dow = jst.getUTCDay();
      if (dow !== 0 && dow !== 6) { // 平日のみ
        const base = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()) - 9 * 3600e3;
        for (let t = base + open0; t < base + close && out.length < 3; t += step) {
          if (t < nowMs) continue;
          const isoStart = new Date(t + 9 * 3600e3).toISOString().slice(0, 19) + '+09:00';
          const time = isoStart.slice(11, 16);
          const slotKey = `${isoStart.slice(0, 10)}T${time}`;
          if (taken.has(slotKey)) continue;                          // 既に確保済み
          const avail = booking.slotAvailability[slotKey];
          if (avail === 'ng' || avail === 'closed') continue;        // 講師が明示的に閉じた枠のみ除外
          if (booking.studentNg[`${r.studentId}|${isoStart}`]) continue; // 生徒のNGは除外
          if (out.some((c) => c.slotKey === slotKey)) continue; // フルーツ枠も等しく候補にする（優先度でない）
          out.push({ datetime: isoStart, gapFill: false, ticketExpiresAt: (booking.ticketList.find((x) => x.grantId === r.ticketGrantId) || {}).expiresAt || null, slotKey });
        }
      }
      day = new Date(day.getTime() + 864e5);
    }
  }
  // @why: [2026-12-13] ユーザー指示「できるだけ先生の時間を連続で埋めるように努力してほしい」。
  //   候補を既存授業に隣接しているほど優先して並べる（断片化を防ぎ、先生の空き時間が
  //   連続した塊になる。空き時間が長く残る=プライベート・次の生徒の候補に有利）。
  const lessonStarts = Object.keys(booking.slots).map((k) => {
    const ms = Date.parse(k.replace('T', 'T') + ':00+09:00');
    return isNaN(ms) ? null : ms;
  }).filter(Boolean);
  const STEP = 30 * 60 * 1000;
  const adjacency = (slotKey) => {
    const ms = Date.parse(slotKey.replace('T', 'T') + ':00+09:00');
    if (isNaN(ms)) return 0;
    let adj = 0;
    for (const ls of lessonStarts) {
      const gap = Math.abs(ls - ms);
      if (gap === STEP || gap === 60 * 60 * 1000) adj++; // 直前/直後（60分枠の前後に対応）
      else if (gap <= 3 * STEP) adj += 0.5;              // 1.5時間以内なら準隣接
    }
    return adj;
  };
  for (const c of out) c.adjacency = adjacency(c.slotKey);
  // ソート: 既存授業への隣接（連続填充）→ 受講期限が近い生徒 (§4) → 日時順
  out.sort((a, b) => {
    if (a.adjacency !== b.adjacency) return b.adjacency - a.adjacency;
    const ax = a.ticketExpiresAt || '9999-12-31';
    const bx = b.ticketExpiresAt || '9999-12-31';
    if (ax !== bx) return ax < bx ? -1 : 1;
    return a.datetime < b.datetime ? -1 : 1;
  });
  // 変更は3候補提示 (§4)。フルーツ定員の現状も添える（生徒側の説明文に使う）。
  const month = String(r.datetime).slice(0, 7);
  const fruitQuota = {};
  for (const f of ['melon','orange','grape','pear']) {
    const limit = booking.fruitQuota[`${month}|${f}`];
    if (limit != null) fruitQuota[f] = { used: usedOfFruit(booking, month, f), limit };
  }
  return { ok: true, reservationId: r.reservationId, candidates: out.slice(0, 3), fruitQuota };
}
// <<< /BLOCK scheduleAssist

// >>> BLOCK footer type=footer
module.exports = {
  ApiError,
  // 共通
  buildView,
  // 生徒
  getRemaining, getMyReservations, getMyInvoices, getMyPayments, submitReservation, withdrawCandidate, requestChange, cancelReservation,
  withdrawStudent, requestRefund, completeRefund, logGaveUp, queueNotice, setFruitQuota, setFruitManualUsage, usedOfFruit,
  setStudentNg, clearStudentNg, suggestChangeCandidates,
  // 先生
  approveSubmission, confirmReservation, confirmChange, dailyExecuteAll, recordPayment, issueReceipt,
  assignFixedSlot, releaseFixedSlot,
  setSlotAvailability,
};
// <<< /BLOCK footer
