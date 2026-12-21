'use strict';
// 先生（講師）画面サーバ — Node http のみ（依存追加なし）。
// - 静的 HTML（public/teacher.html）を1枚配信し、データは /api/teacher/* で JSON 提供。
// - 正本は append-only イベントストア（src/events/store.js）。画面は投影（projections）のみ参照。
// - PII 規約（マスタ分離 方式A）: 氏名・電話等は data/master.json（マスタ側）のみに置き、
//   イベントには studentId 参照のみを刻む。画面表示はマスタを結合して行う（イベントに刻まない）。
// - 仮採用: Q-09（変更=取消+確定の2イベント対）/ Q-12（未確認の自動実施なし・手動一括）

const http = require('http');
const fs = require('fs');
const path = require('path');
const { EventStore, newEventId } = require('./events/store');
const { EVENT_TYPES, validateEvent } = require('./events/schema');
const { rebuildAll } = require('./projections/rebuild');
const { dailyPending, jstDate } = require('./projections/booking');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// テストから MusicStudio_DATA を差し替えられるよう、パスは都度解決する（モジュール読み込み時に固定しない）
function dataDir() { return process.env.MusicStudio_DATA || path.join(__dirname, '..', 'data'); }
function eventsFile() { return path.join(dataDir(), 'events.jsonl'); }
function masterFile() { return path.join(dataDir(), 'master.json'); } // PII はここだけ（イベントに刻まない）

// ---------- シード（初回のみ。デモデータで画面を成立させる） ----------

// >>> BLOCK seed type=function
function jstIso(d) {
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function addDaysIso(n) {
  return jstIso(new Date(Date.now() + n * 24 * 3600 * 1000));
}

function seedIfEmpty() {
  // @why: [2026-12-13] data/ は PII（氏名・電話・保護者）と署名鍵の置き場。既定の 755/644 だと
  //   同一ホストの他ユーザー・他プロセスが読める（精査で実測: drwxr-xr-x / -rw-r--r--）。
  //   ディレクトリ 700・ファイル 600 に寄せる。失敗しても起動は止めない（別 FS の可能性）。
  fs.mkdirSync(dataDir(), { recursive: true });
  try { fs.chmodSync(dataDir(), 0o700); } catch { /* 失敗しても起動は続ける */ }
  if (!fs.existsSync(masterFile())) {
    // PII はマスタ側のみ。イベントには絶対に書かない。
    fs.writeFileSync(masterFile(), JSON.stringify({
      students: [
        { studentId: 'S1', name: 'サンプル 花子', phone: '090-xxxx-0001', plan: '60分x月3回', guardian: null },
        { studentId: 'S2', name: 'サンプル 太郎', phone: '090-xxxx-0002', plan: '60分x月4回', guardian: 'サンプル（保護者）' },
      ],
    }, null, 2));
  }
  if (fs.existsSync(eventsFile())) return;
  const now = new Date();
  const todayIso = jstIso(now);
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
  const mk = (type, payload, at, actor, reason) => ({
    eventId: newEventId(), type, occurredAt: at, actor, reason, payload,
  });
  const events = [
    mk(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'FB-2024-04' }, '2026-11-01T10:00:00+09:00', 'teacher', '入会'),
    mk(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G-S1-1', feeBasisId: 'FB-2024-04', expiresAt: '2027-12-31' }, '2026-11-01T10:01:00+09:00', 'system', '入金確認後の付与'),
    mk(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G-S1-2', feeBasisId: 'FB-2024-04', expiresAt: '2027-12-31' }, '2026-11-01T10:02:00+09:00', 'system', '入金確認後の付与'),
    mk(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R-S1-yest', minutes: 60, datetime: `${jstIso(yesterday)}T17:00:00+09:00`, slotKey: `${jstIso(yesterday)}T17:00` }, `${jstIso(yesterday)}T09:00:00+09:00`, 'teacher', '固定枠確定'),
    // ※「終了済み未確認」は LESSON_EXECUTED_UNCONFIRMED を刻まず、
    //   CONFIRMED のまま終了時刻を過ぎた状態（dailyPending が検出）で表現する。
    mk(EVENT_TYPES.RESERVATION_CONFIRMED, { studentId: 'S1', reservationId: 'R-S1-today', minutes: 60, datetime: `${todayIso}T17:00:00+09:00`, slotKey: `${todayIso}T17:00` }, `${todayIso}T09:00:00+09:00`, 'teacher', '固定枠確定'),
    mk(EVENT_TYPES.RESERVATION_SUBMITTED, { studentId: 'S2', submissionId: 'SUB-S2-1', candidateDatetimes: [`${addDaysIso(2)}T18:00:00+09:00`, `${addDaysIso(3)}T18:00:00+09:00`], hopeCount: 2 }, `${todayIso}T08:00:00+09:00`, 'student:S2', '候補提出'),
    mk(EVENT_TYPES.ENROLL, { studentId: 'S2', feeBasisId: 'FB-2025-01' }, '2026-11-02T10:00:00+09:00', 'teacher', '入会'),
    mk(EVENT_TYPES.GRANT, { studentId: 'S2', minutes: 60, grantId: 'G-S2-1', feeBasisId: 'FB-2025-01', expiresAt: '2027-12-31' }, '2026-11-02T10:01:00+09:00', 'system', '入金確認後の付与'),
    mk(EVENT_TYPES.INVOICE, { studentId: 'S2', invoiceId: 'INV-S2-12', month: '2026-12', amount: 16000 }, '2026-11-25T09:00:00+09:00', 'system', '翌月分請求'),
  ];
  fs.writeFileSync(eventsFile(), events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
  // 既存ファイルにも権限を寄せる（過去に 644 で作られた分を直す）
  for (const f of [masterFile(), eventsFile(), path.join(dataDir(), 'teacher-password')]) {
    try { if (fs.existsSync(f)) fs.chmodSync(f, 0o600); } catch { /* noop */ }
  }
}
// <<< /BLOCK seed

// ---------- 共通 ----------

// >>> BLOCK helpers type=function
function makeEvent(type, payload, actor, reason) {
  const ev = {
    eventId: newEventId(), type,
    occurredAt: new Date().toISOString(),
    actor: actor || 'teacher', reason: reason || '先生画面からの操作',
    payload,
  };
  validateEvent(ev);
  return ev;
}

const MAX_BODY = 1_000_000; // 1MB。これ以上の JSON は受けない
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    let tooLarge = false;
    req.on('data', (c) => {
      b += c;
      // @why: [2026-12-13] 上限超過を req.destroy() で切ると、クライアントは「接続リセット」を見るだけで
      //   理由が分からない（実測: 500/切断）。フラグを立てて 413 を返せるようにする。
      if (b.length > MAX_BODY) { tooLarge = true; }
    });
    req.on('end', () => {
      if (tooLarge) { const e = new api.ApiError('PAYLOAD_TOO_LARGE', `本文が大きすぎる（上限 ${MAX_BODY} バイト）`); e.status = 413; return reject(e); }
      try { resolve(b ? JSON.parse(b) : {}); } catch (e) {
        // @why: [2026-12-13] 画面の JS が動かない環境（古いブラウザ・拡張・CSP 事故）では
        //   通常のフォーム送信（application/x-www-form-urlencoded）しか届かない。
        //   JSON として読めない本文はフォームとして解釈し、no-JS でもログインできるようにする。
        try {
          const o = {};
          for (const kv of String(b).split('&')) {
            if (!kv) continue;
            const i = kv.indexOf('=');
            const k = decodeURIComponent((i < 0 ? kv : kv.slice(0, i)).replace(/\+/g, ' '));
            o[k] = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1).replace(/\+/g, ' '));
          }
          resolve(Object.keys(o).length ? o : {});
        } catch (e2) { reject(e); }
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function loadMaster() {
  try { return JSON.parse(fs.readFileSync(masterFile(), 'utf8')); } catch { return { students: [] }; }
}

function saveMaster(master) {
  // 書き込みは原子的に（.tmp 経由）。PII はこのファイルにしか出さない。
  fs.writeFileSync(masterFile() + '.tmp', JSON.stringify(master, null, 2), 'utf8');
  fs.renameSync(masterFile() + '.tmp', masterFile());
}

// >>> BLOCK masterAuth type=function
// @why: 認証の秘密（参加コードのハッシュ・端末一覧・epoch）はマスタ側に置く。
//   イベントには参照IDだけを刻む（PII 規約 = 方式A。コードや端末IDの意味をイベントに漏らさない）。
function studentOf(sid) {
  const m = loadMaster();
  return (m.students || []).find((x) => x.studentId === sid) || null;
}

/** マスタの1生徒を書き換える（読み直して書く＝同時更新で他の生徒を巻き込まない） */
function patchStudent(sid, fn) {
  const m = loadMaster();
  const s = (m.students || []).find((x) => x.studentId === sid);
  if (!s) return null;
  if (fn(s) === false) return null;
  saveMaster(m);
  return s;
}

/** 監査イベントを1行足す（PII を含めない。失敗しても認証フローは止めない） */
function audit(type, payload, reason) {
  try {
    const store = new EventStore(eventsFile());
    store.append(makeEvent(type, payload, 'teacher', reason));
  } catch (e) {
    console.warn('[audit] ' + type + ' を記録できませんでした: ' + e.message);
  }
}
// <<< /BLOCK masterAuth

/** ログ用のホスト（どの URL から来たか）。PII ではない */
function hostOf(req) { return String(req.headers['x-forwarded-host'] || req.headers.host || '').slice(0, 120); }

function snapshot() {
  const store = new EventStore(eventsFile());
  // @why: [2026-12-21] 読み系を Amaterasu v10 チップ経由に載せ替え。チップ投影は append 後に
  //   非同期で再計算してキャッシュし、鮮度（イベント件数）が合う間はこれを返す。
  //   書き込み直後の1回だけは直接投影（rebuildAll）で即応し、裏でチップを更新する。
  //   チップ失敗時も直接投影に素早く落ちる（読みを止めない）。
  if (chipState && chipRev === store.allEvents().length) {
    return { store, state: chipState, viaMicros: true };
  }
  const state = rebuildAll(store.allEvents(), new Date().toISOString());
  refreshChipState(store); // fire and forget（失敗はログのみ）
  return { store, state };
}

// ---- Amaterasu v10 チップ経由の状態キャッシュ ----
// @why: [2026-12-21] ドメインロジックはチップ単位に局所化済み（src/micros）。本番の読み系もチップ経由にし、
//   直接投影（rebuildAll）はチップ失敗時のフォールバックに降格させる。server.js は CJS・チップは ESM なので
//   動的 import() で読む。起動時に等価ゲートを回し、不整合はログに出す（strict 時は起動失敗）。
let microsMod = null; // runStudioOnce（動的 import 後に設定）
let chipState = null; // チップ投影の最新キャッシュ（rebuildAll と同じ形）
let chipRev = -1;     // キャッシュが対応するイベント件数
let chipRefreshing = false;

function loadMicros() {
  import('./micros/index.mjs')
    .then((m) => { microsMod = m; })
    .catch((e) => console.warn('[micros] チップ入口を読めませんでした: ' + e.message));
}
loadMicros();

async function refreshChipState(store) {
  if (!microsMod || chipRefreshing) return;
  const rev = store.allEvents().length;
  if (rev === chipRev) return;
  chipRefreshing = true;
  try {
    const r = await microsMod.runStudioOnce({ events: store.allEvents(), now: new Date().toISOString() });
    if (!r.valid) throw new Error('チップ検証エラー: ' + JSON.stringify(r.errors || []).slice(0, 200));
    chipState = {
      remaining: r.remaining, contractPrice: r.contractPrice, unpaid: r.unpaid,
      refunds: r.refunds, booking: r.booking, invoicing: r.invoices,
      receipts: r.receipts, reports: r.reports,
    };
    chipRev = rev;
  } catch (e) {
    console.warn('[micros] チップ投影を更新できませんでした（直接投影で継続）: ' + e.message);
  } finally {
    chipRefreshing = false;
  }
}
// <<< /BLOCK helpers

// ---------- API ----------

// >>> BLOCK apiGetState type=function
/** GET /api/teacher/state — 5画面分のデータを1枚で返す（全て投影由来） */
function apiGetState() {
  const { state } = snapshot();
  const master = loadMaster();
  const nameOf = (id) => (master.students.find((s) => s.studentId === id) || {}).name || `生徒#${id}`;

  const nowIso = new Date().toISOString();
  const today = jstDate(nowIso);
  const allConfirmed = Object.values(state.booking.reservations).filter((r) => r.status === 'CONFIRMED');
  const todayLessons = allConfirmed
    .filter((r) => jstDate(r.datetime) === today)
    .sort((a, b) => a.datetime < b.datetime ? -1 : 1)
    .map((r) => ({ ...r, studentName: nameOf(r.studentId) }));
  const unconfirmed = dailyPending(state.booking, nowIso)
    .map((r) => ({ reservationId: r.reservationId, studentId: r.studentId, studentName: nameOf(r.studentId), datetime: r.datetime }));

  const pendingApprovals = Object.entries(state.booking.submissions).flatMap(([submissionId, sub]) => {
    const pend = sub.candidates.filter((c) => c.status === 'pending');
    if (!pend.length) return [];
    return [{ submissionId, studentId: sub.studentId, studentName: nameOf(sub.studentId), hopeCount: sub.hopeCount, candidates: pend }];
  });

  const remaining = Object.entries(state.remaining.byStudent).map(([studentId, m]) => {
    const unpaid = state.unpaid.byStudent[studentId] || { unpaid: [], stopped: false };
    const contract = state.contractPrice.byStudent[studentId] || { feeBasisId: null, status: '-' };
    return {
      studentId, studentName: nameOf(studentId),
      byProduct: Object.fromEntries(Object.entries(m).map(([minutes, v]) => [`${minutes}分`, {
        bookable: v.bookable.length, reserved: v.reserved.length, consumed: v.consumed, expired: v.expired,
        nextExpiry: [...v.bookable, ...v.reserved].map((g) => g.expiresAt).filter(Boolean).sort()[0] || null,
      }])),
      unpaid: unpaid.unpaid, stopped: unpaid.stopped,
      contractStatus: contract.status, feeBasisId: contract.feeBasisId,
    };
  });

  const invoices = Object.values(state.invoicing.byInvoice).map((inv) => ({
    ...inv, studentName: nameOf(inv.studentId),
    // @why: [2026-12-21] 投影の鍵名は byReceiptId（byReceipt は存在しない）。undefined への添字
    //   アクセスで /api/teacher/state が 500 になっていた実バグ。
    receipts: inv.receiptIds.map((rid) => state.receipts.byReceiptId[rid]).filter(Boolean),
  }));

  // UX: ダッシュボード最上部に「次のレッスン」を大きく出すための1件（未来の最接近の確定枠）
  // @why: datetime は +09:00 表記・nowIso は UTC (Z) のため文字列比較不可（dailyPending 同様）。epoch で比較する。
  const nextUpcoming = allConfirmed
    .filter((r) => new Date(r.datetime).getTime() >= Date.parse(nowIso))
    .sort((a, b) => (a.datetime < b.datetime ? -1 : 1))[0] || null;
  if (nextUpcoming) nextUpcoming.studentName = nameOf(nextUpcoming.studentId);

  return {
    // @why: [2026-12-13] 以前は `{ ...s }` でマスタを丸ごと返していたため、joinCodeHash（参加コードの
    //   ハッシュ）までクライアントに渡っていた。8桁コードは総当たりが現実的な空間なので、ハッシュを
    //   渡すとオフラインで割れて 15 分の有効期間内に使われる（実測でレスポンスに含まれていた）。
    //   画面が使う項目だけを明示的に並べる（将来 PII が増えても自動で漏れない）。
    today, students: master.students.map((s) => ({
      studentId: s.studentId, name: s.name, phone: s.phone, plan: s.plan, guardian: s.guardian,
      payPlan: s.payPlan || null, email: s.email || null,
      // 参加コードは平文もハッシュも出さない。状態だけ（発行済み・使用済み・期限）を出す。
      codeIssuedAt: s.joinCodeIssuedAt || null,
      codeExpiresAt: s.joinCodeExpiresAt || null,
      codeUsedAt: s.joinCodeUsedAt || null,
      authEpoch: s.authEpoch || 0,
      devices: (s.devices || []).map((d) => ({ deviceId: d.deviceId, label: d.label, approvedAt: d.approvedAt })),
      pushEnabled: Boolean((master.pushSubscriptions || {})[s.studentId]),
    })),
    dashboard: { todayLessons, unconfirmed, notifyTomorrowCount: unconfirmed.length, nextUpcoming },
    pendingApprovals, remaining, invoices,
    // 固定枠MAP用（設計方針02）: 全予約（生徒名付き）と講師の枠状態
    reservations: allConfirmed.map((r) => ({ reservationId: r.reservationId, studentId: r.studentId, studentName: nameOf(r.studentId), datetime: r.datetime, minutes: r.minutes, status: r.status })),
    slotAvailability: state.booking.slotAvailability || {},
    // フルーツ定員の消化状況（ぬりえUIの「2/2」表示用）
    booking: { fruitQuota: state.booking.fruitQuota || {}, fruitUsage: state.booking.fruitUsage || {}, fruitManual: state.booking.fruitManual || {}, fixedAssignments: state.booking.fixedAssignments || {} },
    studentNg: Object.keys(state.booking.studentNg || {}).map((k) => { const [studentId, datetime] = k.split('|'); return { studentId, datetime }; }),
  };
}
// <<< /BLOCK apiGetState

// >>> BLOCK apiPosts type=function
/** POST /api/teacher/confirm-all — 終了済み未確認を一括実施（Q-12: 手動・1回で押す） */
function apiConfirmAll() {
  const { store, state } = snapshot();
  const targets = dailyPending(state.booking, new Date().toISOString());
  for (const r of targets) {
    store.append(makeEvent(EVENT_TYPES.LESSON_EXECUTED, { mode: 'batch', reservationId: r.reservationId }, 'teacher', '日次確認: 終了済み未確認の一括実施'));
  }
  return { executed: targets.length, reservationIds: targets.map((r) => r.reservationId) };
}

/** POST /api/teacher/approve {submissionId, candidateIds[], minutes} */
function apiApprove(body) {
  const { store, state } = snapshot();
  const sub = state.booking.submissions[body.submissionId];
  if (!sub) return { error: 'submission not found' };
  const pendAll = sub.candidates.filter((c) => c.status === 'pending');
  const ids = (body.candidateIds || []).filter((cid) => pendAll.some((c) => c.candidateId === cid));
  if (!ids.length) return { error: 'no approvable candidates' };
  store.append(makeEvent(EVENT_TYPES.RESERVATION_APPROVED, {
    submissionId: body.submissionId, approvedCandidateIds: ids,
    partiallyApproved: ids.length < pendAll.length,
  }, 'teacher', '候補の一括承認'));
  const minutes = Number(body.minutes) || 60;
  const confirmed = [];
  for (const cid of ids) {
    const c = sub.candidates.find((x) => x.candidateId === cid);
    const rid = `${body.submissionId}-${cid}`;
    store.append(makeEvent(EVENT_TYPES.RESERVATION_CONFIRMED, {
      studentId: sub.studentId, reservationId: rid, minutes,
      datetime: c.datetime, slotKey: c.datetime.slice(0, 16),
    }, 'teacher', '承認による確定'));
    confirmed.push(rid);
  }
  notifyStudent(store, 'RESERVATION_CONFIRMED', sub.studentId,
    `レッスンが確定しました: ${confirmed.length}件（${minutes}分）`);
  return { approved: ids, confirmed };
}

/** POST /api/teacher/reject {submissionId, candidateIds[], reason} — 承認不可（撤回扱い・消化なし） */
function apiReject(body) {
  const { store, state } = snapshot();
  const sub = state.booking.submissions[body.submissionId];
  if (!sub) return { error: 'submission not found' };
  const rejected = [];
  for (const cid of body.candidateIds || []) {
    const c = sub.candidates.find((x) => x.candidateId === cid);
    if (!c || c.status !== 'pending') continue;
    store.append(makeEvent(EVENT_TYPES.RESERVATION_WITHDRAWN, {
      submissionId: body.submissionId, candidateId: cid, studentId: sub.studentId,
    }, 'teacher', body.reason || '承認不可のため卻下（消化なし）'));
    rejected.push(cid);
  }
  return { rejected };
}

/** POST /api/teacher/change {reservationId, newDatetime} — Q-09: 取消+新確定の2イベント対 */
function apiChange(body) {
  const { store, state } = snapshot();
  const r = state.booking.reservations[body.reservationId];
  if (!r || r.status !== 'CONFIRMED') return { error: 'reservation not confirmed' };
  const changeId = `${body.reservationId}-chg${newEventId().slice(-4)}`;
  const newRid = `${body.reservationId}-new`;
  store.append(makeEvent(EVENT_TYPES.RESERVATION_CANCELLED, {
    studentId: r.studentId, reservationId: r.reservationId, cancelReason: 'change', changeId,
  }, 'teacher', '変更先確定に伴う元枠解放（一体処理・2イベント対）'));
  store.append(makeEvent(EVENT_TYPES.RESERVATION_CONFIRMED, {
    studentId: r.studentId, reservationId: newRid, minutes: r.minutes,
    datetime: body.newDatetime, slotKey: body.newDatetime.slice(0, 16), changeId,
  }, 'teacher', '変更先の確定（同一 changeId）'));
  return { changeId, oldReservationId: r.reservationId, newReservationId: newRid };
}

// ---------- 通知（Web Push 実送信） ----------

// >>> BLOCK notifyPush type=function
// @why: 第2層プッシュは 0 円・速報。dispatcher を経由せず直接 pusher を叩き、結果を
//       NOTIFICATION_QUEUED/SENT/FAILED イベントとして自分で記録する
//       （mailer 未実装のため dispatcher 経由だと mail 層の FAILED 再試行がノイズになる）。
//       通知は fire-and-forget: 失敗しても API 応答を遅らせない・予約等の状態に触れない。
const { createPusher } = require('./notifications/pusher');

function notifyStudent(store, kind, recipientId, text, { at } = {}) {
  try {
    const notificationId = `NTF-${newEventId()}`;
    store.append({
      eventId: notificationId + '-q',
      type: EVENT_TYPES.NOTIFICATION_QUEUED,
      occurredAt: at || new Date().toISOString(),
      actor: 'system',
      reason: `通知キューイング: kind=${kind}`,
      idempotencyKey: `notify:${notificationId}`,
      payload: { notificationId, kind, recipientId, layers: ['push'] },
    });
    const pusher = createPusher(dataDir());
    pusher({ recipientId, title: 'Music Lesson Studio', body: text, url: '/student' })
      .then((r) => {
        store.append({
          eventId: newEventId(),
          type: r.failed === 0 ? EVENT_TYPES.NOTIFICATION_SENT : EVENT_TYPES.NOTIFICATION_FAILED,
          occurredAt: new Date().toISOString(),
          actor: 'system',
          reason: r.failed === 0 ? 'プッシュ送信成功' : 'プッシュ送信失敗（記録のみ）',
          idempotencyKey: `notify:${notificationId}:push:${r.failed === 0 ? 'sent' : 'failed'}`,
          payload: { notificationId, layer: 'push', sent: r.sent, failed: r.failed },
        });
      })
      .catch(() => { /* ネットワーク層の失敗は次回通知時に自然に再試行される */ });
    return notificationId;
  } catch { return null; }
}
// <<< /BLOCK notifyPush

/** POST /api/teacher/invoice {studentId, month, amount} */
function apiInvoice(body) {
  const { store } = snapshot();
  const invoiceId = body.invoiceId || `INV-${newEventId().slice(-8)}`;
  store.append(makeEvent(EVENT_TYPES.INVOICE, {
    studentId: body.studentId, invoiceId, month: body.month, amount: Number(body.amount),
  }, 'teacher', '請求の作成（前払い・翌月分）'));
  return { invoiceId };
}

/** POST /api/teacher/payment {invoiceId, amount, providerTxId?, method?} */
function apiPayment(body) {
  const { store, state } = snapshot();
  const inv = state.invoicing.byInvoice[body.invoiceId];
  if (!inv) return { error: 'invoice not found' };
  const providerTxId = body.providerTxId || `TX-${newEventId().slice(-10)}`;
  // @why: [2026-12-13] method 未指定だと入金履歴が全件 'unknown' になっていた（精査の残穴1）。
  //   画面から手段を選ばない手動入金は現金・振込の区別が付かないので 'manual' として残す
  //   （'unknown' は「情報が無い」と「その他」の区別が付かず、集計の邪魔になる）。
  store.append({ ...makeEvent(EVENT_TYPES.PAYMENT, {
    invoiceId: body.invoiceId, amount: Number(body.amount), providerTxId,
    method: body.method || 'manual',
  }, 'teacher', '入金の登録（決済事業者トランザクションIDで冪等）'), idempotencyKey: `pay:${providerTxId}` });
  return { invoiceId: body.invoiceId, providerTxId };
}

/** POST /api/teacher/receipt {invoiceId} — 領収書データ発行（宛名はマスタ参照のみ・PII は刻まない） */
function apiReceipt(body) {
  const { store, state } = snapshot();
  const inv = state.invoicing.byInvoice[body.invoiceId];
  if (!inv) return { error: 'invoice not found' };
  const receiptId = `RC-${newEventId().slice(-8)}`;
  store.append(makeEvent(EVENT_TYPES.RECEIPT_ISSUED, {
    receiptId, invoiceId: inv.invoiceId, studentId: inv.studentId, amount: inv.amount,
  }, 'teacher', '領収書データ発行（宛名は studentId 参照のみ）'));
  return { receiptId, invoiceId: inv.invoiceId };
}
// <<< /BLOCK apiPosts

// ---------- ルーティング / サーバ ----------

// >>> BLOCK routes type=function
// 生徒 API（api-docs.md 契約）。// Q-xx: 認証は今回スコープ外のため、studentId を
// ヘッダ x-student-id / クエリ ?studentId= / ボディ .studentId のいずれかで受け取る仮実装。
const api = require('./api');
const auth = require('./auth');
const qrTicket = require('./qr-ticket');
const qr = require('./qr');

// >>> BLOCK authpolicy type=function
// @why: [2026-12-13] 認証の既定を「閉じる」側へ倒す。UI は変えず、画面の代わりに署名で守る。
//   - 先生ログインは常に有効。TEACHER_PASSWORD 未設定なら起動時に一度だけ鍵を発行してログに出す
//     （素通しにしない）。デモ配布用に `DEMO_MODE=1` のときだけ従来の demo1234 を使う。
//   - 生徒の身元は署名付きトークン（Cookie か x-student-token）。`x-student-id` だけの本人申告は
//     DEMO_MODE=1 のときだけ許す（本番では 401 NEED_LOGIN）。
// DEMO_MODE: 画面が ID だけで入れる（従来のデモ挙動）。本番（NODE_ENV=production）や
// AUTH_STRICT=1 では既定で無効＝ID の自己申告では入れない。
// @why: 本番判定は NODE_ENV だけに頼らない。Railway は NODE_ENV を設定しないことがあり、
//   「本番なのに DEMO 扱い＝ID の自己申告で他人になれる」に戻る（実際にその構成だった）。
function isStrict() {
  return process.env.AUTH_STRICT === '1'
    || process.env.NODE_ENV === 'production'
    || process.env.RAILWAY_ENVIRONMENT === 'production';
}
// @why: 判定は関数にする（モジュール読み込み時に固定すると、テストや再起動なしの環境変更で
//   デモのまま＝穴が開いたままになる。実測: 厳格モードのテストが 200 を返していた）。
function isDemo() { return process.env.DEMO_MODE === '1' || !isStrict(); }
const TEACHER_TTL = 12 * 3600;
const STUDENT_TTL = 7 * 24 * 3600;

function isHttps(req) {
  return String(req.headers['x-forwarded-proto'] || '').includes('https') || Boolean(process.env.PUBLIC_URL && process.env.PUBLIC_URL.startsWith('https'));
}

function teacherPassword() {
  if (process.env.TEACHER_PASSWORD) return process.env.TEACHER_PASSWORD;
  if (isDemo()) return 'demo1234';
  // 未設定＝設定漏れ。素通しにせず、初回に生成した値を data/teacher-password（0600）へ保存して使う。
  // @why: 毎起動で変わると先生が入れない。ファイルに残せば「読める人だけが入れる」を保てる。
  const file = path.join(dataDir(), 'teacher-password');
  try {
    const cur = fs.readFileSync(file, 'utf8').trim();
    if (cur.length >= 12) return cur;
  } catch { /* 無ければ作る */ }
  const pw = require('crypto').randomBytes(12).toString('base64url');
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(file, pw + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* umask 次第 */ }
  console.warn('[auth] TEACHER_PASSWORD 未設定: ' + file + ' に生成しました（環境変数で上書き可）');
  return pw;
}

// @why: 試行制限はサーバーインスタンス毎に持つ。モジュール共有にすると、テストのように
//   同一IPから何度も起動する環境で「前のサーバーの失敗」が新しいサーバーを巻き込む。
let loginLimiter = new auth.RateLimiter({ max: 5, windowMs: 60_000 });
function resetLimiter() { loginLimiter = new auth.RateLimiter({ max: 5, windowMs: 60_000 }); }

function clientKey(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

/** 先生セッションの検証（署名・期限・role）。偽造 Cookie はここで落ちる */
function teacherSession(req) {
  const t = auth.cookiesOf(req).teacher_session;
  if (!t) return null;
  const p = auth.verify(t, auth.secretOf(dataDir()));
  return p && p.role === 'teacher' ? p : null;
}

/**
 * 生徒セッション（Cookie かヘッダか ?token=）。
 * @why: 署名トークンは自己完結なので、そのままだと退会・休会・端末失効の後も生き続ける。
 *   master の authEpoch（全端末ログアウトで +1）と端末リストを照合して、失効を即時に効かせる。
 */
function studentSession(req, url) {
  const t = auth.cookiesOf(req).student_session
    || req.headers['x-student-token']
    || url.searchParams.get('token');
  if (!t) return null;
  const p = auth.verify(String(t), auth.secretOf(dataDir()));
  if (!p || p.role !== 'student' || !p.sid) return null;
  const student = studentOf(p.sid);
  if (!student) return null;
  if (student.status && student.status !== 'ACTIVE') return null;   // 退会・休会は即時無効
  if ((student.authEpoch || 0) !== (p.ep || 0)) return null;         // 全端末ログアウト後は無効
  if (p.dev && !(student.devices || []).some((d) => d.deviceId === p.dev)) return null; // 失効した端末
  return p.sid;
}

function studentIdOf(req, url, body) {
  // 署名付きの身元が最優先（ヘッダの自己申告より強い）
  const fromToken = studentSession(req, url);
  if (fromToken) return fromToken;
  if (isDemo()) return req.headers['x-student-id'] || url.searchParams.get('studentId') || (body && body.studentId) || null;
  return null;
}
// <<< /BLOCK authpolicy

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const school = process.env.SCHOOL_NAME || 'Music Lesson Studio'; // Q-xx: 表示名は環境変数で差替（コードには固定名を刻まない）
  // @why: [2026-12-13] XSS は Cookie を盗めなくても「本人として操作」させる（HttpOnly は無力）。
  //   画面はインライン script を1本持つので 'unsafe-inline' では意味が薄い。nonce 方式で
  //   その1本だけを許可し、外部 script の読み込みを禁じる。inline style は多用しているため
  //   style-src だけ 'unsafe-inline' を残す（CSS 経由の窃取は script より弱い）。
  const CSP_NONCE_RE = /<script/gi;
  const csp = (nonce) => [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
  const serve = (file, title) => {
    let html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
    html = html.split('Music Lesson Studio').join(school);
    if (title) html = html.replace('</title>', ` — ${school}</title>`);
    const nonce = require('node:crypto').randomBytes(16).toString('base64');
    // インライン script にだけ nonce を付ける（src= を持つタグには付けない＝CSP の意味を保つ）
    html = html.replace(CSP_NONCE_RE, '<script nonce="' + nonce + '"');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp(nonce),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    return res.end(html);
  };
  try {
    // ---- 先生ログイン（デモ） ----
    // 先生セッション（署名付き）。旧実装は固定文字列 Cookie 'teacher_demo=demo-session' で、
    // @why: [2026-12-13] 1行の偽 Cookie で PII が全部取れた（実測）。署名と期限で本人性を担保する。
    //   ゲートは常に有効（未設定でも素通しにしない）。
    const session = teacherSession(req);
    const teacherAuthed = Boolean(session);
    const guardTeacher = () => sendJson(res, 401, { error: 'AUTH_REQUIRED' });

    if (req.method === 'POST' && p === '/api/teacher/login') {
      const key = clientKey(req);
      // @why: [2026-12-13] 旧実装は「429 を先に返す」ため、正しいパスワードを持っていても
      //   5回外した後は 1 分待たされた（実測: 打ち間違いの後、正解でも 429）。
      //   429 の目的は「推測の速度を落とす」ことなので、正解は通し、外れだけを数える。
      //   攻撃者は正解を知らないので、この変更で推測の速度は上がらない。
      const body = await readBody(req);
      if (auth.passwordEquals(body.password, teacherPassword()) && teacherPassword()) {
        loginLimiter.reset(key);
        audit('LOGIN_OK', { role: 'teacher', host: hostOf(req) }, '先生ログイン成立');
        const now = Math.floor(Date.now() / 1000);
        const token = auth.sign({ role: 'teacher', exp: now + TEACHER_TTL, iat: now }, auth.secretOf(dataDir()));
        const cookie = auth.cookie({ name: 'teacher_session', value: token, maxAgeSec: TEACHER_TTL, secure: isHttps(req) });
        // @why: [2026-12-13] 画面の JS が動かない環境では通常のフォーム送信で来る。ブラウザは
        //   JSON を表示してしまうので、フォーム送信のときは 303 で画面へ戻す（Cookie は同じもの）。
        if (String(req.headers['content-type'] || '').includes('urlencoded')) {
          res.writeHead(303, { Location: '/teacher', 'Set-Cookie': cookie });
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': cookie });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (!loginLimiter.allow(key)) { audit('LOGIN_THROTTLED', { role: 'teacher', host: hostOf(req) }, '試行過多'); return sendJson(res, 429, { error: 'TOO_MANY_ATTEMPTS' }); }
      audit('LOGIN_FAILED', { role: 'teacher', host: hostOf(req) }, 'パスワード不一致');
      return sendJson(res, 401, { error: 'WRONG_PASSWORD' });
    }
    if (req.method === 'POST' && p === '/api/teacher/logout') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': auth.cookie({ name: 'teacher_session', value: '', maxAgeSec: 0, secure: isHttps(req), clear: true }),
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    // 生徒ログイン（ID のみ。本番はパスワード/配布コードに差し替える前提の最小実装）
    // @why: 署名付きトークンを発行することで、以後のリクエストは「ヘッダの自己申告」でなく
    //   このサーバが発行した身元になる（他人の ID を打っても他人になれない…のは ID のみ方式の限界。
    //   DEMO_MODE 以外では本人確認手段が入るまで既定で閉じる）。
    // @why: [2026-12-13] 「決済の QR を読むと予約できる」という要件は、**資格情報を混ぜると危険**。
    //   QR は撮影・転送できる＝実質パスワード。金額を持つ決済 QR を入場に使うと、撮られただけで
    //   他人がその金額を払え、ログインもできてしまう。よって予約用（この /s）は
    //   「金額を持たない・15分・単回・生徒に束縛」に限定し、決済は外部（Square/Stripe）の QR に分ける。
    if (req.method === 'POST' && p === '/api/teacher/qr-ticket') {
      if (!teacherAuthed) return guardTeacher();
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const st = studentOf(sid);
      if (!st) return sendJson(res, 404, { error: 'UNKNOWN_STUDENT' });
      const t = qrTicket.issue({
        studentId: sid,
        secret: auth.secretOf(dataDir()),
        storeFile: path.join(dataDir(), 'qr-tickets.jsonl'),
        label: 'teacher-screen',
      });
      const base = (isHttps(req) ? 'https://' : 'http://') + hostOf(req);
      const url = qrTicket.entryUrl(base, t.ticket);
      audit('QR_TICKET_ISSUED', { studentId: sid }, '入場チケットの発行（予約用・15分・単回）');
      return sendJson(res, 200, {
        ok: true,
        studentId: sid,
        expiresIn: qrTicket.TTL_SEC,
        url,
        ticket: t.ticket,
        svg: qr.toSvg(url, { scale: 6, margin: 4 }), // 画面に出す用（印刷しても粗くならない）
      });
    }
    // 入場ページ（QR の読み取り先）。金額は扱わない。JS が動かなくても「何が起きたか」を出す。
    if (req.method === 'GET' && p === '/s') {
      res.setHeader('Cache-Control', 'no-store');
      return serve('entry.html');
    }
    // 入場 API: チケット（単回）＋端末ID → 生徒セッション
    if (req.method === 'POST' && p === '/api/login/qr') {
      const body = await readBody(req);
      const deviceId = String(body.deviceId || '').trim();
      if (!require('./join-code').isValidDeviceId(deviceId)) return sendJson(res, 400, { error: 'DEVICE_ID_REQUIRED' });
      const key = clientKey(req);
      const used = qrTicket.consume({
        ticket: String(body.ticket || ''),
        secret: auth.secretOf(dataDir()),
        storeFile: path.join(dataDir(), 'qr-tickets.jsonl'),
      });
      if (!used.ok) {
        // @why: 失敗も数える（QR の総当たりは署名で既に不可能なので、ここは事故・共有の検知が目的）。
        //   正解は通す既存方針に合わせ、消費できた時点でカウンタを戻す。
        if (!loginLimiter.allow(key, Date.now())) return sendJson(res, 429, { error: 'TOO_MANY_ATTEMPTS' });
        return sendJson(res, used.error === 'TICKET_USED' ? 409 : 401, { error: used.error });
      }
      const sid = used.studentId;
      const student = studentOf(sid);
      if (!student) return sendJson(res, 401, { error: 'UNKNOWN_STUDENT' });
      if (student.status && student.status !== 'ACTIVE') return sendJson(res, 403, { error: 'STUDENT_INACTIVE' });
      const devices = student.devices || [];
      const known = devices.find((d) => d.deviceId === deviceId);
      if (!known && devices.length > 0) return sendJson(res, 403, { error: 'DEVICE_PENDING' });
      if (!known) {
        patchStudent(sid, (s) => {
          s.devices = s.devices || [];
          s.devices.push({ deviceId, label: String(body.deviceLabel || '').slice(0, 40) || 'QR端末', approvedAt: new Date().toISOString() });
          s.authEpoch = s.authEpoch || 0;
        });
        audit('DEVICE_APPROVED', { studentId: sid, deviceId }, 'QR 入場での初回端末の自動承認');
      }
      loginLimiter.reset(key);
      const cur = studentOf(sid) || student;
      const nowSec = Math.floor(Date.now() / 1000);
      const token = auth.sign({ role: 'student', sid, dev: deviceId, ep: cur.authEpoch || 0, exp: nowSec + STUDENT_TTL, iat: nowSec }, auth.secretOf(dataDir()));
      audit('QR_ENTRY_OK', { studentId: sid }, '入場チケットでログイン（予約用・決済は別系統）');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': auth.cookie({ name: 'student_session', value: token, maxAgeSec: STUDENT_TTL, secure: isHttps(req) }),
      });
      return res.end(JSON.stringify({ ok: true, token, studentId: sid, name: student.name || null, expiresIn: STUDENT_TTL }));
    }
    // 生徒ログイン: 生徒ID + 参加コード（先生が紙で渡す8桁）+ 端末ID
    if (req.method === 'POST' && p === '/api/login') {
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const deviceId = String(body.deviceId || '').trim();
      const key = clientKey(req);
      if (!sid) return sendJson(res, 400, { error: 'STUDENT_ID_REQUIRED' });
      // @why: 端末IDは「2台目以降の関門」に使う。無いと毎回コードが要る端末になり、
      //   コード（単回）を使い切るたびに先生の手が要る（教室で回らない）。
      if (!require('./join-code').isValidDeviceId(deviceId)) return sendJson(res, 400, { error: 'DEVICE_ID_REQUIRED' });
      // @why: [2026-12-13] 先生ログインと同じ理由で、429 は「外れ」だけを数える。
      //   正しいコードを持つ生徒が、友達の打ち間違いで 1 分待たされるのを避ける。

      const student = studentOf(sid);
      if (!student) return sendJson(res, 401, { error: 'UNKNOWN_STUDENT' });
      if (student.status && student.status !== 'ACTIVE') return sendJson(res, 403, { error: 'STUDENT_INACTIVE' });

      const jc = require('./join-code');
      if (!isDemo()) {
        const res0 = jc.checkCode(student, body.code);
        if (!res0.ok) {
          // コード未使用のまま失敗させ、正しいコードを待つ（総当たりはレート制限で抑える）
          if (!loginLimiter.allow(key, Date.now())) return sendJson(res, 429, { error: 'TOO_MANY_ATTEMPTS' });
          const status = res0.error === 'CODE_ALREADY_USED' ? 409 : 401;
          return sendJson(res, status, { error: res0.error });
        }
      }

      // 端末の判定: 初回は自動承認（対面で渡した＝その場に本人がいる）、2台目以降は先生の承認待ち
      const devices = student.devices || [];
      const known = devices.find((d) => d.deviceId === deviceId);
      if (!known && devices.length > 0) return sendJson(res, 403, { error: 'DEVICE_PENDING' });

      if (!isDemo()) {
        // コードは「ログイン成立」で消費する（承認待ちで潰さない）
        patchStudent(sid, (s) => { s.joinCodeUsedAt = new Date().toISOString(); });
        audit('JOIN_CODE_USED', { studentId: sid }, '参加コードでログイン');
      }
      if (!known) {
        patchStudent(sid, (s) => {
          s.devices = s.devices || [];
          s.devices.push({ deviceId, label: String(body.deviceLabel || '').slice(0, 40) || '初回端末', approvedAt: new Date().toISOString() });
          s.authEpoch = s.authEpoch || 0;
        });
        audit('DEVICE_APPROVED', { studentId: sid, deviceId }, '初回端末の自動承認（対面で参加コードを渡した）');
      }

      loginLimiter.reset(key);
      const cur = studentOf(sid) || student;
      const now = Math.floor(Date.now() / 1000);
      const token = auth.sign({ role: 'student', sid, dev: deviceId, ep: cur.authEpoch || 0, exp: now + STUDENT_TTL, iat: now }, auth.secretOf(dataDir()));
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': auth.cookie({ name: 'student_session', value: token, maxAgeSec: STUDENT_TTL, secure: isHttps(req) }),
      });
      return res.end(JSON.stringify({ ok: true, token }));
    }
    // @why: [2026-12-13] ログイン画面は静的だが、デモ案内と入力欄の初期値だけは環境で変わる。
    //   本番でデモ値を出すと「押しても通らない」画面になり、しかも資格情報を広告していた（実測で先生がログイン不能）。
    //   差し込みはサーバで行い、HTML 側に値を持たせない。
    const serveLogin = () => {
      let html = fs.readFileSync(path.join(PUBLIC_DIR, 'login.html'), 'utf8');
      html = html.split('Music Lesson Studio').join(school);
      if (isDemo()) {
        html = html.replace('{{BADGE}}', 'デモ版')
          .replace('{{HINT}}', '🔑 <strong>デモ用パスワード:</strong> 入力欄に自動で入っています。そのまま「ログイン」を押して OK です。')
          .replace('{{PASSWORD_VALUE}}', 'demo1234');
      } else {
        // @why: [2026-12-13] 教室の先生が何度も入れないため、本人の明示指示で「入力欄に
        //   パスワードを入れておく」モードを持てるようにした（TEACHER_PREFILL_PASSWORD=1）。
        //   ⚠ このモードは /login を開ける誰でも（ページのソースから）パスワードを知れる＝
        //   生徒の氏名・電話が見える状態に戻る。使うのは「先生が入れるようにするまでの一時しのぎ」に限り、
        //   入れたら変数を消して締める。既定は無効（未設定なら空）。
        const prefill = process.env.TEACHER_PREFILL_PASSWORD === '1' ? teacherPassword() : '';
        html = html.replace('{{BADGE}}', '先生専用')
          .replace('{{HINT}}', prefill
            ? 'パスワードは入力欄に入っています。そのまま「ログイン」を押してください（この画面を開ける人は誰でも入れます。使い終わったら設定を消してください）。'
            : '教室の先生パスワードを入力してください。パスワードは教室の管理者が設定しています（紛失した場合はサーバの設定を確認してください）。')
          .replace('{{PASSWORD_VALUE}}', prefill.replace(/"/g, '&quot;'));
      }
      const nonce = require('node:crypto').randomBytes(16).toString('base64');
      html = html.replace(/<script/gi, '<script nonce="' + nonce + '"');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': csp(nonce),
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'X-Frame-Options': 'DENY',
      });
      return res.end(html);
    };
    if (req.method === 'GET' && (p === '/login' || p === '/teacher-login')) {
      return teacherAuthed ? res.writeHead(302, { Location: '/teacher' }).end() : serveLogin();
    }
    // @why: [2026-12-13] 「どの URL に繋がっているか／どの設定で動いているか」が分からず
    //   ログインできない原因の切り分けに毎回時間を使った（重複サービスが2本あった）。
    //   秘密は一切返さず、設定の有無（boolean）とホストだけ返す。認証不要（公開情報のみ）。
    // @why: [2026-12-13] 「先生がログインできない」を、先生の端末を見ずに切り分けるための窓口。
    //   「その試行はサーバに届いたか／401 か 429 か」が分かるだけで原因の当たりが付く。
    //   先生ログインが要る（公開すると総当たりの当たり判定に使われる）。パスワードは記録しない。
    if (req.method === 'GET' && p === '/api/teacher/login-log') {
      if (!teacherAuthed) return guardTeacher();
      const store = new EventStore(eventsFile());
      const rows = store.allEvents()
        .filter((e) => ['LOGIN_OK', 'LOGIN_FAILED', 'LOGIN_THROTTLED'].includes(e.type))
        .slice(-20)
        .map((e) => ({ at: e.occurredAt, type: e.type, role: e.payload.role, host: e.payload.host || null }));
      return sendJson(res, 200, { ok: true, recent: rows.reverse() });
    }
    if (req.method === 'GET' && p === '/api/health') {
      const master = loadMaster();
      return sendJson(res, 200, {
        ok: true,
        host: String(req.headers['x-forwarded-host'] || req.headers.host || ''),
        today: jstDate(new Date().toISOString()),
        dataDir: path.basename(path.resolve(dataDir())),
        persistent: Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH),
        setup: {
          teacherPassword: Boolean(process.env.TEACHER_PASSWORD),
          demoMode: isDemo(),
          strict: isStrict(),
        },
        counts: {
          students: (master.students || []).length,
          events: (() => { try { return fs.readFileSync(eventsFile(), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } })(),
        },
        version: '2026-12-13',
      });
    }
    if (req.method === 'GET' && p === '/') return serve('lp.html'); // 暫定LP
    if (req.method === 'GET' && p === '/teacher') {
      return teacherAuthed ? serve('teacher.html') : serveLogin(); // 未ログインはログイン画面
    }
    // ---- 参加コード（教室で渡す本人確認） ----
    // @why: [2026-12-13] 「教室でできる設計」。先生が画面で1クリック → 8桁が出る → 紙に書いて渡す。
    //   単回・15分。画面には発行時だけ平文で出し、以後は（ハッシュしか無いので）再表示しない。
    if (req.method === 'POST' && p === '/api/teacher/join-code') {
      if (!teacherAuthed) return guardTeacher();
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const student = studentOf(sid);
      if (!student) return sendJson(res, 404, { error: 'UNKNOWN_STUDENT' });
      const jc = require('./join-code');
      const code = jc.newJoinCode();
      const expiresAt = new Date(Date.now() + jc.CODE_TTL_SEC * 1000).toISOString();
      patchStudent(sid, (s) => {
        s.joinCodeHash = jc.sha256(jc.normalizeCode(code));
        s.joinCodeIssuedAt = new Date().toISOString();
        s.joinCodeExpiresAt = expiresAt;
        delete s.joinCodeUsedAt; // 再発行は前のコードを使えなくする（古い紙を無効化）
      });
      audit('JOIN_CODE_ISSUED', { studentId: sid, expiresAt }, '参加コードの発行');
      return sendJson(res, 200, { studentId: sid, code, expiresAt, ttlSec: jc.CODE_TTL_SEC });
    }

    // 端末の一覧（先生が承認・失効を判断するため。端末IDは乱数で人を特定しない）
    if (req.method === 'GET' && p === '/api/teacher/devices') {
      if (!teacherAuthed) return guardTeacher();
      const sid = String(url.searchParams.get('studentId') || '').trim();
      const student = studentOf(sid);
      if (!student) return sendJson(res, 404, { error: 'UNKNOWN_STUDENT' });
      return sendJson(res, 200, {
        studentId: sid,
        authEpoch: student.authEpoch || 0,
        codeIssuedAt: student.joinCodeIssuedAt || null,
        codeUsedAt: student.joinCodeUsedAt || null,
        devices: (student.devices || []).map((d) => ({ deviceId: d.deviceId, label: d.label, approvedAt: d.approvedAt })),
      });
    }

    // 端末の承認（2台目以降。生徒から「承認待ち」と言われたら先生が押す）
    if (req.method === 'POST' && p === '/api/teacher/device-approve') {
      if (!teacherAuthed) return guardTeacher();
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const deviceId = String(body.deviceId || '').trim();
      const jc = require('./join-code');
      if (!jc.isValidDeviceId(deviceId)) return sendJson(res, 400, { error: 'INVALID_DEVICE_ID' });
      const student = studentOf(sid);
      if (!student) return sendJson(res, 404, { error: 'UNKNOWN_STUDENT' });
      if ((student.devices || []).some((d) => d.deviceId === deviceId)) return sendJson(res, 200, { ok: true, already: true });
      patchStudent(sid, (s) => {
        s.devices = s.devices || [];
        s.devices.push({ deviceId, label: String(body.label || '').slice(0, 40) || '追加端末', approvedAt: new Date().toISOString() });
      });
      audit('DEVICE_APPROVED', { studentId: sid, deviceId }, '先生が追加端末を承認');
      return sendJson(res, 200, { ok: true });
    }

    // 端末の失効（紛失・共用PCの取り消し・貸与端末の返却）
    if (req.method === 'POST' && p === '/api/teacher/device-revoke') {
      if (!teacherAuthed) return guardTeacher();
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const deviceId = String(body.deviceId || '').trim();
      const removed = patchStudent(sid, (s) => {
        const before = (s.devices || []).length;
        s.devices = (s.devices || []).filter((d) => d.deviceId !== deviceId);
        if (s.devices.length === before) return false;
        return undefined;
      });
      if (!removed) return sendJson(res, 404, { error: 'DEVICE_NOT_FOUND' });
      audit('DEVICE_REVOKED', { studentId: sid, deviceId }, '先生が端末を失効');
      return sendJson(res, 200, { ok: true, remaining: (removed.devices || []).length });
    }

    // 全端末ログアウト（退会・端末紛失の連鎖。epoch を上げると署名トークンが一斉に無効になる）
    if (req.method === 'POST' && p === '/api/teacher/logout-all') {
      if (!teacherAuthed) return guardTeacher();
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const updated = patchStudent(sid, (s) => {
        s.authEpoch = (s.authEpoch || 0) + 1;
        if (body.keepDevices !== true) s.devices = []; // 端末ごと忘れる（再ログインは新しい参加コードから）
      });
      if (!updated) return sendJson(res, 404, { error: 'UNKNOWN_STUDENT' });
      audit('AUTH_EPOCH_BUMPED', { studentId: sid }, '全端末ログアウト');
      return sendJson(res, 200, { ok: true, authEpoch: updated.authEpoch, devices: (updated.devices || []).length });
    }

    // 先生が生徒ごとの署名リンクを発行する（本番の生徒ログイン経路。パスワード配布が要らない）
    if (req.method === 'POST' && p === '/api/teacher/student-link') {
      if (!teacherAuthed) return guardTeacher();
      const body = await readBody(req);
      const sid = String(body.studentId || '').trim();
      const master = loadMaster();
      if (!(master.students || []).some((x) => x.studentId === sid)) return sendJson(res, 404, { error: 'UNKNOWN_STUDENT' });
      const now = Math.floor(Date.now() / 1000);
      const token = auth.sign({ role: 'student', sid, exp: now + STUDENT_TTL, iat: now }, auth.secretOf(dataDir()));
      return sendJson(res, 200, { studentId: sid, url: '/student?s=' + encodeURIComponent(token), token, expiresIn: STUDENT_TTL });
    }
    if (req.method === 'GET' && p === '/student') { // 生徒画面（teacher と同様の静的配信）
      // @why: 配布リンク（?s=<署名>）で開いた場合は Cookie にして URL からトークンを消す。
      //   URL に残すとスクショ・共有・Referer で漏れる。
      const t = url.searchParams.get('s');
      if (t) {
        const q = auth.verify(t, auth.secretOf(dataDir()));
        if (q && q.role === 'student' && q.sid) {
          res.setHeader('Set-Cookie', auth.cookie({ name: 'student_session', value: t, maxAgeSec: STUDENT_TTL, secure: isHttps(req) }));
          res.writeHead(302, { Location: '/student' });
          return res.end();
        }
      }
      return serve('student.html');
    }
    // @why: [2026-12-21] 通知（PWA プッシュ）が機能していなかった実バグの修正。
    //   これまで /sw.js が配信されず（404）、クライアントも register() を呼んでいなかったため
    //   navigator.serviceWorker.ready が永久に未解決 → 購読が黙って失敗していた。
    //   SW 本体を配信し、VAPID 公開鍵（公開情報・秘密鍵ではない）を返して subscribe を可能にする。
    if (req.method === 'GET' && p === '/sw.js') {
      const js = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Service-Worker-Allowed': '/',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(js);
    }
    if (req.method === 'GET' && p === '/api/push/public-key') {
      // VAPID 公開鍵はクライアントが subscribe に使う公開値。配布しても秘密は漏れない。
      const vapid = require('./notifications/pusher').publicKeyOf(dataDir());
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, 200, { publicKey: vapid });
    }
    if (req.method === 'GET' && p === '/api/teacher/state') {
      if (!teacherAuthed) return guardTeacher();
      return sendJson(res, 200, apiGetState());
    }
    if (req.method === 'POST' && p === '/api/teacher/confirm-all') {
      if (!teacherAuthed) return guardTeacher();
      return sendJson(res, 200, apiConfirmAll());
    }
    // @why: p === '/api/me'（末尾スラッシュ無し）も生徒APIとして取り扱う。startsWith('/api/me/') だけだと
    //   GET /api/me（自分の情報・次のレッスン表示の入口）が 404 not found になり、画面ヘッダが常に「ログインが必要」になる。
    if (p === '/api/me' || p.startsWith('/api/me/') || p === '/api/bookings' || p.startsWith('/api/bookings/') || p.startsWith('/api/applications/')) {
      // @why: [2026-12-13] await 無しで返すと、生徒API内の ApiError がここの try/catch を素通りし
      //   未処理の Promise 拒否としてプロセスごと落ちる（実測: 過去日1件の POST でサーバ即死）。
      //   入力検証エラーは日常的に起きるので、1リクエストの誤りで全生徒の画面が止まってはならない。
      return await handleStudentApi(req, res, url, p);
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const map = {
        '/api/teacher/approve': apiApprove,
        '/api/teacher/reject': apiReject,
        '/api/teacher/change': apiChange,
        '/api/teacher/invoice': apiInvoice,
        '/api/teacher/payment': apiPayment,
        '/api/teacher/receipt': apiReceipt,
         '/api/teacher/refund': (b) => { const { store: st2 } = snapshot(); return api.requestRefund(st2, b, { at: new Date().toISOString() }); },
        '/api/teacher/refund-complete': (b) => { const { store: st2 } = snapshot(); return api.completeRefund(st2, b, { at: new Date().toISOString() }); },
        '/api/teacher/notice': (b) => { const { store: st2 } = snapshot(); return api.queueNotice(st2, b, { at: new Date().toISOString() }); },
        '/api/teacher/gave-up': (b) => { const { store: st2 } = snapshot(); return api.logGaveUp(st2, b, { at: new Date().toISOString() }); },
        // 固定枠: 生徒を選んで決める / 取り消す
        '/api/teacher/fixed-slot': (b) => { const { store: st2 } = snapshot(); return api.assignFixedSlot(st2, { studentId: b.studentId, date: b.date, time: b.time, minutes: b.minutes, monthNth: b.monthNth }, { at: new Date().toISOString() }); },
        '/api/teacher/fixed-slot-release': (b) => { const { store: st2 } = snapshot(); return api.releaseFixedSlot(st2, { studentId: b.studentId, date: b.date, time: b.time }, { at: new Date().toISOString() }); },
        '/api/teacher/slot-availability': (b) => { const { store: st2 } = snapshot(); return api.setSlotAvailability(st2, { slotKey: b.slotKey, status: b.status }, { at: new Date().toISOString() }); },
        // @why: [2026-12-13] ぬりえのバケツ塗り・元に戻すは数十セルを一度に変える。1セル1リクエストでは
        //   操作が遅く、途中失敗で半端な状態になるため、一括適用の経路を用意する（各セルはイベントとして残る）。
        '/api/teacher/slot-availability-batch': (b) => {
          const { store: st2 } = snapshot();
          const at = new Date().toISOString();
          const applied = [], skipped = [];
          for (const s of (Array.isArray(b && b.slots) ? b.slots : [])) {
            try { api.setSlotAvailability(st2, { slotKey: s.slotKey, status: s.status }, { at }); applied.push(s.slotKey); }
            catch (e) { skipped.push({ slotKey: s.slotKey, code: e.code || 'ERROR' }); }
          }
          return { ok: true, applied, skipped };
        },
        '/api/teacher/fruit-quota': (b) => { const { store: st2 } = snapshot(); return api.setFruitQuota(st2, { month: b.month, fruit: b.fruit, limit: b.limit }, { at: new Date().toISOString() }); },
        // 分子（消費数）の手動入力。電話受付・外部サイト等の消化を反映する。
        '/api/teacher/fruit-usage': (b) => { const { store: st2 } = snapshot(); return api.setFruitManualUsage(st2, { month: b.month, fruit: b.fruit, manual: b.manual }, { at: new Date().toISOString() }); },
      };
      const fn = map[p];
      if (fn) {
        if (!teacherAuthed) return guardTeacher(); // 先生系POSTもログイン必須
        const out = fn(body);
        return sendJson(res, out.error ? 400 : 200, out);
      }
    }
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    if (e instanceof api.ApiError) return sendJson(res, e.status || 400, { error: e.code });
    sendJson(res, 500, { error: String(e && e.message || e) });
  }
}

/** 生徒用 API ルーティング（api-docs.md §1-§10 のうちスコープ分） */
async function handleStudentApi(req, res, url, p) {
  const body = (req.method === 'POST' || req.method === 'DELETE') ? await readBody(req) : {};
  const sid = studentIdOf(req, url, body);
  if (!sid) return sendJson(res, 401, { error: 'UNAUTHENTICATED' }); // Q-xx: 本実装はセッション認証
  const { store } = snapshot();
  const at = new Date().toISOString();

  // @why: [2026-12-13] 決済は Stripe の固定 Payment Link（サブスク）に寄せる。カード情報は一切扱わない。
  //   リンクはサーバで組み立てる（client_reference_id に生徒IDを必ず入れる＝これが無いと入金と生徒が繋がらない）。
  //   UI に URL を直書きしない（リンク差し替えで画面を触らせない）。
  if (req.method === 'GET' && p === '/api/me/pay-link') {
    const stripe = require('./stripe');
    const student = studentOf(sid);
    const url = stripe.payLinkFor(student);
    if (!url) return sendJson(res, 200, { url: null, reason: 'PAYMENT_LINK_UNSET' });
    const key = stripe.planKeyOf(student);
    return sendJson(res, 200, { url, plan: key, amount: stripe.PLAN_AMOUNT[key] || null });
  }

  if (req.method === 'GET' && p === '/api/me') {
    const master = loadMaster();
    const s = master.students.find((x) => x.studentId === sid);
    if (!s) return sendJson(res, 404, { error: 'NOT_FOUND' });
    const { state } = snapshot();
    const next = Object.values(state.booking.reservations)
      // @why: +09:00 の datetime と UTC の at を文字列比較すると日跨ぎで崩れるため epoch 比較に統一。
      .filter((r) => r.studentId === sid && r.status === 'CONFIRMED' && new Date(r.datetime).getTime() >= Date.parse(at))
      .sort((a, b) => (a.datetime < b.datetime ? -1 : 1))[0] || null;
    return sendJson(res, 200, {
      studentId: sid, displayName: s.name || null,
      minutesPlan: [...new Set(Object.keys(api.getRemaining(store, sid).remaining))].map(Number),
      nextConfirmed: next ? { reservationId: next.reservationId, datetime: next.datetime, minutes: next.minutes } : null,
    });
  }
  if (req.method === 'GET' && p === '/api/me/remaining') return sendJson(res, 200, api.getRemaining(store, sid));
  if (req.method === 'GET' && p === '/api/me/invoices') return sendJson(res, 200, api.getMyInvoices(store, sid));
  if (req.method === 'GET' && p === '/api/me/payments') return sendJson(res, 200, api.getMyPayments(store, sid));
  if (req.method === 'GET' && (p === '/api/me/bookings' || p === '/api/bookings')) {
    const mine = api.getMyReservations(store, sid);
    const { state } = snapshot();
    const pending = Object.entries(state.booking.submissions)
      .filter(([, sub]) => sub.studentId === sid)
      .map(([applicationId, sub]) => ({
        applicationId, status: 'SUBMITTED', hopeCount: sub.hopeCount,
        // @why: [2026-12-21] canWithdraw を返していず、生徒画面の「全候補撤回」ボタンが一生出なかった
        //   （ブラウザE2Eで検出）。pending 候補が残っている間だけ撤回できる。
        canWithdraw: sub.candidates.some((c) => c.status === 'pending'),
        candidates: sub.candidates.filter((c) => c.status === 'pending').map((c) => ({ candidateId: c.candidateId, datetime: c.datetime, status: c.status })),
      }));
    return sendJson(res, 200, { confirmed: mine.reservations, pending });
  }
  if (req.method === 'POST' && p === '/api/bookings') {
    // Q-xx: 候補上限（仕様 §4 は通常3〜10件）。超過は TOO_MANY_CANDIDATES
    const cands = body.candidates || body.candidateDatetimes || [];
    if (cands.length > 10) return sendJson(res, 400, { error: 'TOO_MANY_CANDIDATES' });
    const submissionId = `SUB-${newEventId().slice(-8)}`;
    api.submitReservation(store, {
      studentId: sid, submissionId, candidateDatetimes: cands,
      hopeCount: body.desiredCount || cands.length, minutes: body.minutes || 60,
    }, { at });
    return sendJson(res, 201, { applicationId: submissionId, status: 'SUBMITTED', candidates: cands.length });
  }
  const mChange = p.match(/^\/api\/bookings\/([^/]+)\/change$/);
  if (req.method === 'POST' && mChange) {
    const changeId = `CHG-${newEventId().slice(-8)}`;
    api.requestChange(store, {
      studentId: sid, reservationId: decodeURIComponent(mChange[1]), changeId,
      candidateDatetimes: body.candidates || body.candidateDatetimes || [],
    }, { at });
    return sendJson(res, 201, { changeId, status: 'SUBMITTED', note: '変更先が確定するまで元予約は有効保持されます' });
  }
  const mCancel = p.match(/^\/api\/bookings\/([^/]+)$/);
  if (req.method === 'DELETE' && mCancel) {
    api.cancelReservation(store, { studentId: sid, reservationId: decodeURIComponent(mCancel[1]) }, { at });
    return sendJson(res, 200, { reservationId: decodeURIComponent(mCancel[1]), status: 'CANCELLED', ticketRestored: true });
  }
  const mWithdraw = p.match(/^\/api\/applications\/([^/]+)\/candidates\/([^/]+)$/);
  if (req.method === 'DELETE' && mWithdraw) {
    api.withdrawCandidate(store, {
      studentId: sid, submissionId: decodeURIComponent(mWithdraw[1]), candidateId: decodeURIComponent(mWithdraw[2]),
    }, { at });
    return sendJson(res, 200, { ok: true });
  }
  // 振替候補の提案（設計方針03: 先生の授業の間が埋まる時間から案内・双方NG除外・受講期限順）
  if (req.method === 'GET' && p === '/api/me/change-candidates') {
    const rid = url.searchParams.get('reservationId');
    if (!rid) return sendJson(res, 400, { error: 'INVALID_INPUT' });
    try {
      const sug = api.suggestChangeCandidates(store, { reservationId: rid, studentId: sid }, { at });
      return sendJson(res, 200, sug);
    } catch (e) {
      return sendJson(res, e.code === 'NOT_FOUND' ? 404 : 400, { error: e.code || 'INVALID_INPUT', message: e.message });
    }
  }
  // 先生の枠状態（フルーツ表記用）。氏名・NG理由は含まない（生徒に他者の氏名を見せない設計）
  if (req.method === 'GET' && p === '/api/me/slots') {
    const { state } = snapshot();
    return sendJson(res, 200, { slotAvailability: state.booking.slotAvailability || {} });
  }
  // 自分のNG一覧
  if (req.method === 'GET' && p === '/api/me/ng') {
    const { state } = snapshot();
    const ng = Object.keys(state.booking.studentNg || {})
      .map((k) => { const [studentId, datetime] = k.split('|'); return { studentId, datetime }; })
      .filter((n) => n.studentId === sid);
    return sendJson(res, 200, { ng });
  }
  // 生徒のNG登録・解除（振替候補から外す目印）
  if (req.method === 'POST' && p === '/api/me/ng') {
    if (!body.datetime) return sendJson(res, 400, { error: 'INVALID_INPUT' });
    api.setStudentNg(store, { studentId: sid, datetime: body.datetime }, { at });
    return sendJson(res, 200, { ok: true, datetime: body.datetime, status: 'NG_SET' });
  }
  if (req.method === 'DELETE' && p === '/api/me/ng') {
    if (!body.datetime) return sendJson(res, 400, { error: 'INVALID_INPUT' });
    api.clearStudentNg(store, { studentId: sid, datetime: body.datetime }, { at });
    return sendJson(res, 200, { ok: true, datetime: body.datetime, status: 'NG_CLEARED' });
  }
  if (req.method === 'POST' && p === '/api/me/withdraw') {
    // 実証移植: 退会。Q-xx 仮採用（未来予約・残余券の扱いは残余券ルールに準拠）
    const out = api.withdrawStudent(store, { studentId: sid, reason: body.reason }, { at, actor: sid });
    return sendJson(res, 200, { ok: true, status: 'WITHDRAWN', idempotent: !!out.idempotent });
  }
  if (req.method === 'POST' && p === '/api/me/gave-up') {
    // 実証移植: 予約断念の記録（事務がフォローできるように）
    // @why: [2026-12-13] 冪等キーはストア全体で1つの名前空間。生徒が任意の文字列を送れると
    //   `pay:stripe:pi_xxx` を先取りして決済取込を落とせる（実測: 取込が冪等キー重複で例外停止）。
    //   外部入力のキーは必ず名前空間で包み、長さも切る（他系のキーに触れない）。
    const clientKey = body.idempotencyKey ? String(body.idempotencyKey).slice(0, 64).replace(/[^A-Za-z0-9._-]/g, '') : null;
    api.logGaveUp(store, {
      studentId: sid, wantedDate: body.wantedDate || null, reason: body.reason,
      idempotencyKey: clientKey ? `gaveup:${sid}:${clientKey}` : undefined,
    }, { at, actor: sid });
    return sendJson(res, 201, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/me/push-subscribe') {
    // 端末識別情報（endpoint 等）は PII 扱い → イベントに刻まず master.json 側に永続化（マスタ分離方式A）。
    if (!body.subscription || !body.subscription.endpoint) return sendJson(res, 400, { error: 'INVALID_INPUT' });
    const master = loadMaster();
    master.pushSubscriptions = master.pushSubscriptions || {};
    master.pushSubscriptions[sid] = body.subscription;
    saveMaster(master);
    return sendJson(res, 200, { ok: true });
  }
  sendJson(res, 404, { error: 'not found' });
}
// <<< /BLOCK routes

// >>> BLOCK serverMain type=function
function createServer() {
  seedIfEmpty();
  resetLimiter();
  return http.createServer(handle);
}

if (require.main === module) {
  // @why: [2026-12-21] PORT=0（OSに任せる）が falsy で 8787 に握り潰され、テスト並列実行時に複数サーバが同一ポートへ競合していた。
  const port = process.env.PORT !== undefined ? Number(process.env.PORT) : 8787;
  // @why: [2026-12-21] 起動時の等価ゲート。チップ経由の状態と直接投影（rebuildAll）を実データで突き合わせ、
  //   不整合はログに出す（STRICT=1 の時は起動を止める＝ズレた状態で本番に出ない）。
  const bootGate = (async () => {
    for (let i = 0; i < 50 && !microsMod; i++) await new Promise((r) => setTimeout(r, 100)); // 動的 import を待つ
    if (!microsMod) return console.warn('[micros] チップ入口が読めないため等価ゲートをスキップ');
    const store = new EventStore(eventsFile());
    await refreshChipState(store);
    const a = chipState, b = rebuildAll(store.allEvents(), new Date().toISOString());
    const keys = ['remaining', 'contractPrice', 'unpaid', 'refunds', 'booking', 'invoicing', 'receipts', 'reports'];
    const canon = (v) => JSON.stringify(v, Object.keys((typeof v === 'object' && v) || {}).sort());
    const diffs = keys.filter((k) => canon(a?.[k]) !== canon(b?.[k]));
    if (diffs.length) {
      const msg = '[micros] 等価ゲート不整合: ' + diffs.join(',');
      if (process.env.STRICT === '1') { console.error(msg); process.exit(1); }
      console.warn(msg);
    } else {
      console.log('[micros] 等価ゲート OK（チップ経由の読み系を有効化）');
    }
  })().catch((e) => console.warn('[micros] 等価ゲート失敗: ' + e.message));
  createServer().listen(port, function () {
    // @why: [2026-12-21] PORT=0 のときは実際に割り当てられたポートを表示する（0 のままでは接続できない）。
    const actual = this.address().port;
    console.log(`teacher UI: http://localhost:${actual}/teacher`);
  });
}

module.exports = { createServer, apiGetState };
// <<< /BLOCK serverMain
