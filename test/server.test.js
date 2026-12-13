// >>> BLOCK header type=header
'use strict';
// テスト: 先生（講師）画面サーバ — 起動・API・イベント記録（PII はイベントに刻まない）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('../src/server');
const { EventStore } = require('../src/events/store');

// <<< /BLOCK header
// >>> BLOCK tmpData type=function
function tmpData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ms-teacher-'));
}
// <<< /BLOCK tmpData

// >>> BLOCK withServer type=function
// @why: [2026-12-13] 先生ゲートは常に有効になった（未設定でも素通ししない）。
//   テストは「ログイン済みの利用者」を前提にするため、補助 fetch を配る。
async function loginTeacher(base) {
  const pw = process.env.TEACHER_PASSWORD || 'demo1234'; // 未設定時は DEMO の既定
  const r = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: pw }) });
  if (r.status !== 200) throw new Error('teacher login failed: ' + r.status);
  return r.headers.get('set-cookie').split(';')[0];
}
async function withServer(fn) {
  const dataDir = tmpData();
  const prev = process.env.MusicStudio_DATA;
  process.env.MusicStudio_DATA = dataDir;
  const server = createServer();
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = await loginTeacher(base);
  // 先生APIを叩くヘルパ（Cookie を必ず付ける）
  const tf = (p, opt = {}) => fetch(base + p, { ...opt, headers: { ...(opt.headers || {}), cookie } });
  try { await fn(base, dataDir, tf, cookie); } finally {
    server.close();
    if (prev === undefined) delete process.env.MusicStudio_DATA; else process.env.MusicStudio_DATA = prev;
  }
}
// <<< /BLOCK withServer
// >>> BLOCK section_4 type=module

test('GET /teacher でHTMLが200・/ も同一HTMLを返す', async () => {
  await withServer(async (base, dataDir, tf, cookie) => {
    // 未ログインはログイン画面（PII を返さない）
    const anon = await fetch(`${base}/teacher`);
    assert.equal(anon.status, 200);
    assert.match(await anon.text(), /先生ログイン/);
    const res = await fetch(`${base}/teacher`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /講師 先生画面/);
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
  });
});

test('GET /api/teacher/state が5画面データを返す（ダッシュボード・承認待ち・残数・請求・マスタ）', async () => {
  await withServer(async (base, dataDir, tf) => {
    const res = await tf(`/api/teacher/state`);
    assert.equal(res.status, 200);
    const s = await res.json();
    assert.ok(Array.isArray(s.dashboard.todayLessons));
    assert.ok(s.dashboard.unconfirmed.length >= 1); // シードの未確認1件
    assert.ok(s.pendingApprovals.length >= 1);      // シードの候補提出1件
    assert.ok(s.remaining.length >= 1);
    assert.ok(s.invoices.length >= 1);
    assert.ok(s.students.length >= 1);
  });
});

test('POST confirm-all で未確認が一括実施されイベントに刻まれる', async () => {
  await withServer(async (base, dataDir, tf) => {
    // 期待件数は実行時刻に依存する（シードの「今日17:00」レッスンが終了済みかは時計次第）。
    // 事前にサーバの未確認一覧から件数を取り、その件数が一括実施されることを検証する。
    const before = await (await tf(`/api/teacher/state`)).json();
    const expected = before.dashboard.unconfirmed.length;
    assert.ok(expected >= 1);
    const r1 = await tf(`/api/teacher/confirm-all`, { method: 'POST', body: '{}' });
    assert.equal(r1.status, 200);
    const out = await r1.json();
    assert.equal(out.executed, expected);
    const store = new EventStore(path.join(dataDir, 'events.jsonl'));
    const executed = store.allEvents().filter((e) => e.type === 'LESSON_EXECUTED');
    assert.equal(executed.length, expected);
    for (const e of executed) assert.equal(e.payload.mode, 'batch');
  });
});

test('approve → 承認+確定のイベントが刻まれる / reject は消化なし', async () => {
  await withServer(async (base, dataDir, tf) => {
    const state = await (await tf(`/api/teacher/state`)).json();
    const sub = state.pendingApprovals[0];
    const cid = sub.candidates[0].candidateId;
    const r = await tf(`/api/teacher/approve`, {
         method: 'POST', headers: { 'Content-Type': 'application/json' },
         body: JSON.stringify({ submissionId: sub.submissionId, candidateIds: [cid], minutes: 60 }),
       });
    assert.equal(r.status, 200);
    const store = new EventStore(path.join(dataDir, 'events.jsonl'));
    assert.ok(store.allEvents().some((e) => e.type === 'RESERVATION_APPROVED'));
    assert.ok(store.allEvents().some((e) => e.type === 'RESERVATION_CONFIRMED'));
  });
});

test('payment → PAYMENT 冪等（同一 providerTxId は拒否）/ receipt 発行 / PII はイベントに刻まれない', async () => {
  await withServer(async (base, dataDir, tf) => {
    const state = await (await tf(`/api/teacher/state`)).json();
    const inv = state.invoices[0];
    const ok = await tf(`/api/teacher/payment`, {
         method: 'POST', headers: { 'Content-Type': 'application/json' },
         body: JSON.stringify({ invoiceId: inv.invoiceId, amount: 16000, providerTxId: 'TX-TEST-1', method: 'card' }),
       });
    assert.equal(ok.status, 200);
    const dup = await tf(`/api/teacher/payment`, {
         method: 'POST', headers: { 'Content-Type': 'application/json' },
         body: JSON.stringify({ invoiceId: inv.invoiceId, amount: 16000, providerTxId: 'TX-TEST-1' }),
       });
    assert.equal(dup.status, 500); // 冪等キー重複は拒否
    const rc = await tf(`/api/teacher/receipt`, {
         method: 'POST', headers: { 'Content-Type': 'application/json' },
         body: JSON.stringify({ invoiceId: inv.invoiceId }),
       });
    assert.equal(rc.status, 200);
    // PII 規約: イベントログに氏名・電話が含まれない
    const raw = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8');
    for (const name of state.students.map((s) => s.name)) assert.ok(!raw.includes(name));
    for (const tel of state.students.map((s) => s.phone)) assert.ok(!raw.includes(tel));
  });
});

// ---------- 生徒側 API（api-docs.md 契約・認証は Q-xx 仮実装） ----------

test('GET /student で生徒HTMLが200', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/student`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.length > 0);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
  });
});

test('GET /api/me/remaining が残数を返す・studentId 未指定は401', async () => {
  await withServer(async (base) => {
    const unauth = await fetch(`${base}/api/me/remaining`);
    assert.equal(unauth.status, 401);
    const res = await fetch(`${base}/api/me/remaining`, { headers: { 'x-student-id': 'S1' } });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.studentId, 'S1');
    assert.ok(j.remaining['60'].reserved >= 2); // シード: 付与2回は確定2件で予約済み（reserved）
    const notFound = await fetch(`${base}/api/me/remaining`, { headers: { 'x-student-id': 'S999' } });
    assert.equal(notFound.status, 200); // 存在しない生徒は残数0（認証は Q-xx スコープ外）
    assert.deepEqual(await notFound.json(), { ok: true, studentId: 'S999', remaining: {} });
  });
});

test('POST /api/bookings で申請201・GET /api/me/bookings に pending 反映・DELETE で取消', async () => {
  await withServer(async (base) => {
// <<< /BLOCK section_4
// >>> BLOCK day type=function
    const day = (n) => new Date(Date.now() + n * 24 * 3600 * 1000).toISOString();
// <<< /BLOCK day
// >>> BLOCK footer type=footer
    const post = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-student-id': 'S2' },
      body: JSON.stringify({ minutes: 60, candidates: [day(5), day(6)] }),
    });
    assert.equal(post.status, 201);
    const app = await post.json();
    assert.ok(app.applicationId);
    const list = await (await fetch(`${base}/api/me/bookings`, { headers: { 'x-student-id': 'S2' } })).json();
    assert.ok(list.pending.some((x) => x.applicationId === app.applicationId));
    // 候補撤回
    const cand = list.pending.find((x) => x.applicationId === app.applicationId).candidates[0];
    const wd = await fetch(`${base}/api/applications/${app.applicationId}/candidates/${cand.candidateId}`, {
      method: 'DELETE', headers: { 'x-student-id': 'S2' },
    });
    assert.equal(wd.status, 200);
    // S1 の確定枠（シード R-S1-today）は締切超過で取消不可 → 400
    const cancel = await fetch(`${base}/api/bookings/R-S1-today`, {
      method: 'DELETE', headers: { 'x-student-id': 'S1' },
    });
    assert.equal(cancel.status, 200); // 締切超過は1回消化の取消（CANCELLED_FEE）として受理
  });
});

test('GET /api/me/invoices が自分の請求のみ返す・push-subscribe は仮受理', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/me/invoices`, { headers: { 'x-student-id': 'S2' } });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.ok(j.invoices.length >= 1); // シード INV-S2-12
    assert.ok(j.invoices.every((i) => i.invoiceId.includes('S2') || i.amount > 0));
    const other = await (await fetch(`${base}/api/me/invoices`, { headers: { 'x-student-id': 'S1' } })).json();
    assert.equal(other.invoices.length, 0);
    const push = await fetch(`${base}/api/me/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-student-id': 'S1' },
      body: JSON.stringify({ subscription: { endpoint: 'https://example.test/push' } }),
    });
    assert.equal(push.status, 200);
  });
});

test('push-subscribe が master.json に永続化される（イベントには刻まない・上書き・ invalid は400）', async () => {
  await withServer(async (base, dataDir) => {
    const sub = (endpoint) => ({ subscription: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });
    const post = (endpoint) => fetch(`${base}/api/me/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-student-id': 'S1' },
      body: JSON.stringify(sub(endpoint)),
    });
    assert.equal((await post('https://example.test/push-1')).status, 200);
    // 同一生徒の再購読は上書き（端末変更に対応）
    assert.equal((await post('https://example.test/push-2')).status, 200);

    const fs = require('node:fs');
    const path = require('node:path');
    const master = JSON.parse(fs.readFileSync(path.join(dataDir, 'master.json'), 'utf8'));
    assert.equal(master.pushSubscriptions.S1.endpoint, 'https://example.test/push-2');

    // endpoint なしは拒否
    const bad = await fetch(`${base}/api/me/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-student-id': 'S1' },
      body: JSON.stringify({ subscription: {} }),
    });
    assert.equal(bad.status, 400);

    // イベントストアには購読が現れない（PII マスタ分離）
    const events = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8');
    assert.ok(!events.includes('push-2'));
    assert.ok(!events.includes('pushSubscriptions'));
  });
});

test('先生ログインゲート: TEACHER_PASSWORD 設定時は /teacher がログイン画面・正しいパスワードで最新TODO', async () => {
  await withServer(async (base, dataDir) => {
    // @why: 方針変更（2026-12-13）。未設定でもゲートは開かない＝素通しで PII を出さない。
    const open = await fetch(`${base}/teacher`);
    assert.match(await open.text(), /先生ログイン/);

    // ゲートON
    process.env.TEACHER_PASSWORD = 'demo1234';
    try {
      const gated = await fetch(`${base}/teacher`);
      const t = await gated.text();
      assert.match(t, /先生ログイン/);
      assert.doesNotMatch(t, /講師 先生画面/);

      const denied = await fetch(`${base}/api/teacher/state`);
      assert.equal(denied.status, 401);

      const bad = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'ng' }) });
      assert.equal(bad.status, 401);

      const login = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'demo1234' }) });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const ok = await fetch(`${base}/api/teacher/state`, { headers: { cookie } });
      assert.equal(ok.status, 200);

      const page = await fetch(`${base}/teacher`, { headers: { cookie } });
      assert.match(await page.text(), /講師 先生画面/);
    } finally {
      delete process.env.TEACHER_PASSWORD;
    }
  });
});

// <<< /BLOCK footer
// >>> BLOCK loginpage type=module
// 精査: 本番の /login がデモ用パスワードを画面に出し入力欄にも自動で入れていたため、
// 「押しても通らない」＝先生がログインできない状態だった（実測）。
test('ログイン画面: 本番（厳格）ではデモ値を出さず入力欄も空、デモ運用のときだけ案内を出す', async () => {
  await withServer(async (base) => {
    process.env.AUTH_STRICT = '1';
    process.env.TEACHER_PASSWORD = 'real-secret-pw';
    try {
      const html = await (await fetch(`${base}/login`)).text();
      assert.doesNotMatch(html, /demo1234/, 'デモ用パスワードを広告しない');
      assert.match(html, /value=""/, '入力欄に値が自動で入らない');
      assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, 'プレースホルダが残らない');

      const bad = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'demo1234' }) });
      assert.equal(bad.status, 401, 'デモ値では通らない（画面と一致）');
      const good = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'real-secret-pw' }) });
      assert.equal(good.status, 200);
    } finally {
      delete process.env.AUTH_STRICT; delete process.env.TEACHER_PASSWORD;
    }

    // デモ運用（DEMO_MODE=1）では案内と初期値を出す（配布用の利便を壊さない）
    process.env.DEMO_MODE = '1';
    try {
      const html = await (await fetch(`${base}/login`)).text();
      assert.match(html, /デモ用パスワード/);
      assert.match(html, /demo1234/);
    } finally { delete process.env.DEMO_MODE; }
  });
});
// <<< /BLOCK loginpage
