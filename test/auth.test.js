'use strict';
// >>> BLOCK header type=header
// @why: [2026-12-13] 本番で実際に観測した3つの穴を、回帰テストとして固定する。
//   ①固定文字列 Cookie で先生データ（氏名・電話）が取れた
//   ②TEACHER_PASSWORD 未設定で先生画面が素通し
//   ③x-student-id ヘッダだけで他人の生徒になれた
//   UI は変えない方針なので、画面ではなく「署名・期限・ロール」で塞いだことをここで証明する。
// @tags: SPEC, TEST, AUTH, SECURITY
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createServer } = require('../src/server');
const auth = require('../src/auth');
// <<< /BLOCK header

// >>> BLOCK helpers type=function
function tmpData() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ms-auth-')); }

const ENV_KEYS = ['MusicStudio_DATA', 'TEACHER_PASSWORD', 'AUTH_STRICT', 'DEMO_MODE', 'SESSION_SECRET', 'NODE_ENV', 'RAILWAY_ENVIRONMENT', 'TEACHER_PREFILL_PASSWORD'];

/** 本番相当（AUTH_STRICT=1）でサーバを立てる。UI は同じ、認証だけ厳格 */
async function withStrictServer(fn, { password = 'pw-for-test-1234', env = {} } = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const dataDir = tmpData();
  process.env.MusicStudio_DATA = dataDir;
  process.env.AUTH_STRICT = '1';
  process.env.TEACHER_PASSWORD = password;
  delete process.env.DEMO_MODE;
  delete process.env.SESSION_SECRET;
  Object.assign(process.env, env);
  const server = createServer();
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base, dataDir); } finally {
    server.close();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

async function teacherLogin(base, password) {
  const r = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password }) });
  return { status: r.status, cookie: r.headers.get('set-cookie') };
}
// <<< /BLOCK helpers

// >>> BLOCK pure type=module
test('署名トークン: 正規は通り、改竄・期限切れ・別鍵は通らない', () => {
  const secret = crypto.randomBytes(32);
  const now = Math.floor(Date.now() / 1000);
  const t = auth.sign({ role: 'student', sid: 'S1', exp: now + 60 }, secret);
  assert.equal(auth.verify(t, secret).sid, 'S1');

  // ペイロードだけ差し替え（S1 → S2）
  const [body, mac] = t.split('.');
  const forgedBody = Buffer.from(JSON.stringify({ role: 'student', sid: 'S2', exp: now + 60 })).toString('base64url');
  assert.equal(auth.verify(`${forgedBody}.${mac}`, secret), null, '本体の改竄は落ちる');

  // 期限切れ
  const old = auth.sign({ role: 'student', sid: 'S1', exp: now - 1 }, secret);
  assert.equal(auth.verify(old, secret), null);

  // 別鍵（鍵が漏れていなければ作れない）
  const other = auth.sign({ role: 'teacher', exp: now + 60 }, crypto.randomBytes(32));
  assert.equal(auth.verify(other, secret), null);

  // 形式不正
  assert.equal(auth.verify('', secret), null);
  assert.equal(auth.verify('abc', secret), null);
  assert.equal(auth.verify(null, secret), null);
});

test('パスワード比較は長さが違っても例外を投げない（定時間比較）', () => {
  assert.equal(auth.passwordEquals('a', 'a'), true);
  assert.equal(auth.passwordEquals('a', 'ab'), false);
  assert.equal(auth.passwordEquals(undefined, ''), true); // 空同士
  assert.equal(auth.passwordEquals('', 'x'), false);
});

test('署名鍵は data 配下に 0600 で作られ、再取得しても同じ', { skip: process.platform === 'win32' && 'Windows は POSIX chmod を持たない（0600 が返らず実機差になる。本番 Linux で検証される）' }, () => {
  const dir = tmpData();
  const s1 = auth.secretOf(dir);
  const s2 = auth.secretOf(dir);
  assert.equal(s1.toString('hex'), s2.toString('hex'));
  const mode = fs.statSync(path.join(dir, '.session-secret')).mode & 0o777;
  assert.equal(mode, 0o600);
});
// <<< /BLOCK pure

// >>> BLOCK teacher type=module
test('旧・固定Cookie（teacher_demo=demo-session）では先生データを取れない', async () => {
  await withStrictServer(async (base) => {
    const r = await fetch(`${base}/api/teacher/state`, { headers: { cookie: 'teacher_demo=demo-session' } });
    assert.equal(r.status, 401, '偽造 Cookie は無効');
    const page = await fetch(`${base}/teacher`, { headers: { cookie: 'teacher_demo=demo-session' } });
    assert.match(await page.text(), /先生ログイン/, 'PII を含む画面を出さない');
  });
});

test('TEACHER_PASSWORD 未設定でも素通ししない（厳格時は生成パスワードで守る）', async () => {
  await withStrictServer(async (base, dataDir) => {
    delete process.env.TEACHER_PASSWORD;
    const r = await fetch(`${base}/api/teacher/state`);
    assert.equal(r.status, 401);
    // ログインを試みると（未設定なら）生成パスワードがファイルに残る（先生だけが読める）
    await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'ng' }) });
    const pw = fs.readFileSync(path.join(dataDir, 'teacher-password'), 'utf8').trim();
    assert.ok(pw.length >= 12);
    const login = await teacherLogin(base, pw);
    assert.equal(login.status, 200);
  });
});

test('ログイン試行の総当たりは 429 で止まる', async () => {
  await withStrictServer(async (base) => {
    const codes = [];
    for (let i = 0; i < 7; i++) {
      const r = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'ng' + i }) });
      codes.push(r.status);
    }
    assert.ok(codes.includes(429), '5回を超えたら 429');
    // @why: [2026-12-13] 方針変更。制限は「推測の速度」を落とすためのもので、正解を知っている人を
    //   締め出すためのものではない。打ち間違いの後、正解でも 429 になり先生が入れなくなった（実測）。
    //   攻撃者は正解を知らないので、正解を素通ししても推測の速度は上がらない。
    const ok = await teacherLogin(base, 'pw-for-test-1234');
    assert.equal(ok.status, 200, '正解は通す');
  });
});

test('先生ログイン → /teacher と API が通る。ログアウトで無効', async () => {
  await withStrictServer(async (base) => {
    const { status, cookie } = await teacherLogin(base, 'pw-for-test-1234');
    assert.equal(status, 200);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    const c = cookie.split(';')[0];
    const st = await fetch(`${base}/api/teacher/state`, { headers: { cookie: c } });
    assert.equal(st.status, 200);
    const out = await fetch(`${base}/api/teacher/logout`, { method: 'POST', headers: { cookie: c } });
    assert.equal(out.status, 200);
  });
});

test('生徒リンクの発行は先生だけ（未ログインは401）', async () => {
  await withStrictServer(async (base) => {
    const anon = await fetch(`${base}/api/teacher/student-link`, { method: 'POST', body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(anon.status, 401);
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const r = await fetch(`${base}/api/teacher/student-link`, { method: 'POST', headers: { cookie: cookie.split(';')[0] }, body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.match(j.url, /^\/student\?s=/);
  });
});
// <<< /BLOCK teacher

// >>> BLOCK student type=module
test('x-student-id の自己申告だけでは生徒になれない（他人の残数を見られない）', async () => {
  await withStrictServer(async (base) => {
    const spoof = await fetch(`${base}/api/me`, { headers: { 'x-student-id': 'S1' } });
    assert.equal(spoof.status, 401, '旧: 200 で S1 の情報が返っていた');
    const q = await fetch(`${base}/api/me?studentId=S1`);
    assert.equal(q.status, 401, 'クエリでも同じ');
    const b = await fetch(`${base}/api/me/remaining`, { method: 'POST', body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(b.status, 401, 'ボディでも同じ');
  });
});

test('厳格時はコード無し・不正コードでは入れない（実在しないIDも拒否）', async () => {
  await withStrictServer(async (base) => {
    const dev = 'dev-' + 'a'.repeat(20);
    const noCode = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId: 'S1', deviceId: dev }) });
    assert.equal(noCode.status, 401);
    assert.equal((await noCode.json()).error, 'CODE_NOT_ISSUED');
    const unknown = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId: 'NOPE', code: 'x', deviceId: dev }) });
    assert.equal(unknown.status, 401);
  });
});

test('署名リンク（?s=）で入ると Cookie が付き、以後ヘッダ無しで本人として通る', async () => {
  await withStrictServer(async (base) => {
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const link = await (await fetch(`${base}/api/teacher/student-link`, { method: 'POST', headers: { cookie: cookie.split(';')[0] }, body: JSON.stringify({ studentId: 'S1' }) })).json();
    // 302 で Cookie を配る（URL にトークンを残さない）
    const r = await fetch(`${base}${link.url}`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/student');
    const setCookie = r.headers.get('set-cookie');
    assert.match(setCookie, /student_session=/);
    const me = await fetch(`${base}/api/me`, { headers: { cookie: setCookie.split(';')[0] } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).studentId, 'S1');
  });
});

test('他人の生徒トークンで別の生徒IDを名乗れない（トークンが優先）', async () => {
  await withStrictServer(async (base) => {
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const link = await (await fetch(`${base}/api/teacher/student-link`, { method: 'POST', headers: { cookie: cookie.split(';')[0] }, body: JSON.stringify({ studentId: 'S1' }) })).json();
    const me = await fetch(`${base}/api/me?studentId=S2`, { headers: { 'x-student-id': 'S2', 'x-student-token': link.token } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).studentId, 'S1', '署名された身元が勝つ');
  });
});
// <<< /BLOCK student

// >>> BLOCK classroom type=module
// @why: [2026-12-13] 「教室でできる設計」の通し試験。先生が紙で渡す8桁コード → 初回端末は自動承認
//   → 2台目は承認待ち → 先生が承認 → 失効 → 全端末ログアウト。ここが回らないと現場で使えない。
const DEV1 = 'dev-' + 'A1'.repeat(8);
const DEV2 = 'dev-' + 'B2'.repeat(8);

async function teacherCookie(base) {
  const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
  return cookie.split(';')[0];
}

async function issueCode(base, cookie, studentId = 'S1') {
  const r = await fetch(`${base}/api/teacher/join-code`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ studentId }) });
  return { status: r.status, body: await r.json() };
}

async function studentLogin(base, { studentId = 'S1', code, deviceId }) {
  const r = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId, code, deviceId }) });
  return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie') };
}

test('教室の通し: 紙のコード → 初回端末 → 2台目は承認待ち → 承認 → 失効 → 全端末ログアウト', async () => {
  await withStrictServer(async (base, dataDir) => {
    const tc = await teacherCookie(base);

    // ① 先生が発行したコードは8桁・単回の材料。発行しただけではログインできない（叩き台）
    const { status: s0, body: c0 } = await issueCode(base, tc);
    assert.equal(s0, 200);
    assert.match(c0.code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
    assert.ok(Date.parse(c0.expiresAt) > Date.now());

    // ② お客さんがコードを書き間違える → 入れない
    const bad = await studentLogin(base, { code: 'WRONG123', deviceId: DEV1 });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error, 'WRONG_CODE');

    // ③ 正しいコード + 初回端末 → そのまま入れる（対面で渡した＝横に本人がいる）
    const ok = await studentLogin(base, { code: c0.code, deviceId: DEV1 });
    assert.equal(ok.status, 200);
    const sc = ok.cookie.split(';')[0];
    const me = await fetch(`${base}/api/me`, { headers: { cookie: sc } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).studentId, 'S1');

    // ④ 同じコードは二度使えない（紙がコピーされても2人目は入れない）
    const again = await studentLogin(base, { code: c0.code, deviceId: DEV2 });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'CODE_ALREADY_USED');

    // ⑤ 先生が新しいコードを発行 → 2台目の端末は承認待ち（コードだけでは入れない）
    const { body: c1 } = await issueCode(base, tc);
    const second = await studentLogin(base, { code: c1.code, deviceId: DEV2 });
    assert.equal(second.status, 403);
    assert.equal(second.body.error, 'DEVICE_PENDING');

    // ⑥ 承認待ちではコードを消費しない（承認後に同じ紙で入れる）
    const still = await studentLogin(base, { code: c1.code, deviceId: DEV2 });
    assert.equal(still.status, 403, '承認までコードは生きている');

    // ⑦ 先生が端末を承認 → 同じコードで入れる
    const devs = await (await fetch(`${base}/api/teacher/devices?studentId=S1`, { headers: { cookie: tc } })).json();
    assert.equal(devs.devices.length, 1, '初回端末が1台だけ承認済み');
    const ap = await fetch(`${base}/api/teacher/device-approve`, { method: 'POST', headers: { cookie: tc }, body: JSON.stringify({ studentId: 'S1', deviceId: DEV2, label: '2台目' }) });
    assert.equal(ap.status, 200);
    const second2 = await studentLogin(base, { code: c1.code, deviceId: DEV2 });
    assert.equal(second2.status, 200);

    // ⑧ 端末を失効させると、その端末のトークンは即死（他の端末は生きる）
    const rv = await fetch(`${base}/api/teacher/device-revoke`, { method: 'POST', headers: { cookie: tc }, body: JSON.stringify({ studentId: 'S1', deviceId: DEV2 }) });
    assert.equal(rv.status, 200);
    const dead = await fetch(`${base}/api/me`, { headers: { cookie: second2.cookie.split(';')[0] } });
    assert.equal(dead.status, 401, '失効した端末は 401');
    const alive = await fetch(`${base}/api/me`, { headers: { cookie: sc } });
    assert.equal(alive.status, 200, '1台目は生きたまま');

    // ⑨ 全端末ログアウトで残りも一斉に無効（退会・紛失時の連鎖）
    const la = await fetch(`${base}/api/teacher/logout-all`, { method: 'POST', headers: { cookie: tc }, body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(la.status, 200);
    const after = await fetch(`${base}/api/me`, { headers: { cookie: sc } });
    assert.equal(after.status, 401);

    // ⑩ 監査イベントは残る（誰がいつ入ったか）。コードの平文・氏名は刻まない
    const raw = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8');
    for (const t of ['JOIN_CODE_ISSUED', 'JOIN_CODE_USED', 'DEVICE_APPROVED', 'DEVICE_REVOKED', 'AUTH_EPOCH_BUMPED']) assert.ok(raw.includes(t), t);
    assert.ok(!raw.includes(c0.code), '参加コードの平文をイベントに残さない');
    assert.ok(!raw.includes('サンプル 花子'), '氏名をイベントに残さない');
  });
});

test('コードは15分で失効し、再発行で古い紙が無効になる', async () => {
  await withStrictServer(async (base, dataDir) => {
    const tc = await teacherCookie(base);
    const { body: first } = await issueCode(base, tc);
    const before = Date.parse(first.expiresAt) - Date.now();
    assert.ok(before > 13 * 60 * 1000 && before <= 15 * 60 * 1000, 'TTL は15分');

    // 期限切れを再現（マスタの期限を過去へ）
    const mf = path.join(dataDir, 'master.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    m.students.find((s) => s.studentId === 'S1').joinCodeExpiresAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(mf, JSON.stringify(m, null, 2));
    const expired = await studentLogin(base, { code: first.code, deviceId: DEV1 });
    assert.equal(expired.status, 401);
    assert.equal(expired.body.error, 'CODE_EXPIRED');

    // 再発行 → 古いコードは使えない（紙の刷り直しが効く）
    const { body: second } = await issueCode(base, tc);
    assert.notEqual(second.code, first.code);
    const oldPaper = await studentLogin(base, { code: first.code, deviceId: DEV1 });
    assert.equal(oldPaper.status, 401);
    const newPaper = await studentLogin(base, { code: second.code, deviceId: DEV1 });
    assert.equal(newPaper.status, 200);
  });
});

test('端末IDが無い／不正なら 400（2台目の関門を素通りさせない）', async () => {
  await withStrictServer(async (base) => {
    const tc = await teacherCookie(base);
    const { body } = await issueCode(base, tc);
    const noDev = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId: 'S1', code: body.code }) });
    assert.equal(noDev.status, 400);
    const short = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId: 'S1', code: body.code, deviceId: 'short' }) });
    assert.equal(short.status, 400);
  });
});

test('参加コードの発行・端末操作は先生だけ（未ログインは401）', async () => {
  await withStrictServer(async (base) => {
    for (const [p, body] of [['/api/teacher/join-code', { studentId: 'S1' }], ['/api/teacher/device-approve', { studentId: 'S1', deviceId: DEV2 }], ['/api/teacher/device-revoke', { studentId: 'S1', deviceId: DEV2 }], ['/api/teacher/logout-all', { studentId: 'S1' }]]) {
      const r = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(r.status, 401, p);
    }
  });
});
// <<< /BLOCK classroom

// >>> BLOCK audit type=module
// 精査（2026-12-13）で見つけた3つの穴を固定する
test('先生 state に参加コードのハッシュを出さない（オフライン総当たりを許さない）', async () => {
  await withStrictServer(async (base) => {
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const issued = await fetch(`${base}/api/teacher/join-code`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(issued.status, 200);
    const state = await (await fetch(`${base}/api/teacher/state`, { headers: { cookie } })).text();
    assert.doesNotMatch(state, /joinCodeHash/, 'ハッシュを渡すと 8桁 をオフラインで割られる');
    const parsed = JSON.parse(state);
    assert.ok(parsed.students[0].codeIssuedAt, '状態（発行時刻）は見せる');
  });
});

test('生徒が任意の冪等キーを送って決済取込を妨害できない（名前空間の汚染）', async () => {
  await withStrictServer(async (base, dataDir) => {
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const jc = await (await fetch(`${base}/api/teacher/join-code`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1' }) })).json();
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1', code: jc.code, deviceId: 'dev-aaaaaaaaaaaaaaaa' }) });
    const sc = login.headers.get('set-cookie').split(';')[0];

    // 決済取込が使うキーを先取りしようとする
    const poison = await fetch(`${base}/api/me/gave-up`, { method: 'POST', headers: { cookie: sc, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'x', idempotencyKey: 'pay:stripe:pi_victim' }) });
    assert.ok([200, 201].includes(poison.status), `受付は成功する想定: ${poison.status}`);

    // 取込は通る（キーが名前空間で包まれている）
    const { EventStore, newEventId } = require('../src/events/store');
    const { EVENT_TYPES } = require('../src/events/schema');
    const store = new EventStore(path.join(dataDir, 'events.jsonl'));
    assert.doesNotThrow(() => store.append({ eventId: newEventId(), type: EVENT_TYPES.PAYMENT, occurredAt: new Date().toISOString(), actor: 'system', reason: 'import', payload: { invoiceId: 'INV-x', amount: 1, providerTxId: 'stripe:pi_victim' }, idempotencyKey: 'pay:stripe:pi_victim' }));
  });
});

test('HTML に CSP を付け、インライン script だけを nonce で許可する', async () => {
  await withStrictServer(async (base) => {
    for (const p of ['/login', '/student', '/teacher']) {
      const r = await fetch(`${base}${p}`);
      const csp = r.headers.get('content-security-policy') || '';
      const html = await r.text();
      assert.match(csp, /script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/, `${p}: nonce 方式であること`);
      assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, `${p}: インライン script を無条件に許さない`);
      const nonce = (csp.match(/nonce-([A-Za-z0-9+/=]+)/) || [])[1];
      assert.ok(nonce, `${p}: nonce がある`);
      const esc = nonce.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(html, new RegExp(`<script nonce="${esc}"`), `${p}: 画面の script に同じ nonce が付く`);
    }
  });
});
// <<< /BLOCK audit

// >>> BLOCK audit2 type=module
test('他人の予約IDで変更候補を読めない（所有者照合）', async () => {
  await withStrictServer(async (base) => {
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const jc = await (await fetch(`${base}/api/teacher/join-code`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1' }) })).json();
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1', code: jc.code, deviceId: 'dev-oooooooooooooooo' }) });
    const sc = login.headers.get('set-cookie').split(';')[0];
    // シードには S1/S2 の確定予約が入っている
    const mine = await fetch(`${base}/api/me/change-candidates?reservationId=R-S1-yest`, { headers: { cookie: sc } });
    assert.equal(mine.status, 200);
    const other = await fetch(`${base}/api/me/change-candidates?reservationId=R-S2-today`, { headers: { cookie: sc } });
    assert.equal(other.status, 404, '他人の予約は存在を漏らさず 404');
  });
});

test('1MB を超える本文は 413 で理由を返す（接続を黙って切らない）', async () => {
  await withStrictServer(async (base) => {
    const { cookie } = await teacherLogin(base, 'pw-for-test-1234');
    const jc = await (await fetch(`${base}/api/teacher/join-code`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1' }) })).json();
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ studentId: 'S1', code: jc.code, deviceId: 'dev-pppppppppppppppp' }) });
    const sc = login.headers.get('set-cookie').split(';')[0];
    const r = await fetch(`${base}/api/me/gave-up`, { method: 'POST', headers: { cookie: sc, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'a'.repeat(1_100_000) }) });
    assert.equal(r.status, 413);
    assert.equal((await r.json()).error, 'PAYLOAD_TOO_LARGE');
  });
});

test('data ディレクトリは 700、マスタとイベントは 600（PII を他ユーザーに読ませない）', { skip: process.platform === 'win32' && 'Windows は POSIX chmod を持たない（実機差。本番 Linux で検証される）' }, async () => {
  await withStrictServer(async (base, dataDir) => {
    const mode = (p) => fs.statSync(p).mode & 0o777;
    assert.equal(mode(dataDir), 0o700);
    assert.equal(mode(path.join(dataDir, 'master.json')), 0o600);
    assert.equal(mode(path.join(dataDir, 'events.jsonl')), 0o600);
  });
});
// <<< /BLOCK audit2

// >>> BLOCK health type=module
test('/api/health は認証不要で設定の有無だけを返す（秘密を含まない）', async () => {
  await withStrictServer(async (base) => {
    const r = await fetch(`${base}/api/health`);
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.setup.teacherPassword, true);
    assert.equal(d.setup.strict, true);
    assert.equal(d.setup.demoMode, false);
    assert.ok(d.host.length > 0);
    assert.ok(typeof d.counts.students === 'number');
    const text = JSON.stringify(d);
    assert.doesNotMatch(text, /pw-for-test-1234/, 'パスワードを返さない');
    assert.doesNotMatch(text, /secret/i, '鍵を返さない');
  });
});
// <<< /BLOCK health

// >>> BLOCK lockout type=module
// 実測: 打ち間違い5回の後、正しいパスワードでも 429 になる（先生が締め出される）
test('5回外した後でも、正しいパスワードは通る（外れだけを数える）', async () => {
  await withStrictServer(async (base) => {
    const bad = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) };
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/teacher/login`, bad);
      assert.equal(r.status, 401, `${i + 1}回目の外れは 401`);
    }
    const capped = await fetch(`${base}/api/teacher/login`, bad);
    assert.equal(capped.status, 429, '外れ続けると 429（推測の速度を落とす）');

    const good = await fetch(`${base}/api/teacher/login`, { ...bad, body: JSON.stringify({ password: 'pw-for-test-1234' }) });
    assert.equal(good.status, 200, '正解は 429 中でも通る');
  });
});
// <<< /BLOCK lockout

// >>> BLOCK nojs type=module
// 画面の JS が動かない環境でも入れるように、通常のフォーム送信でも成立させる
test('no-JS のフォーム送信（urlencoded）でも先生ログインでき、303 で画面へ戻る', async () => {
  await withStrictServer(async (base) => {
    const form = (pw) => fetch(`${base}/api/teacher/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `password=${encodeURIComponent(pw)}`,
    });
    const bad = await form('nope');
    assert.equal(bad.status, 401);

    const ok = await form('pw-for-test-1234');
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/teacher');
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const page = await fetch(`${base}/teacher`, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /講師 先生画面/);
  });
});
// <<< /BLOCK nojs

// >>> BLOCK prefill type=module
test('TEACHER_PREFILL_PASSWORD=1 のときだけ入力欄にパスワードが入る（既定は空）', async () => {
  await withStrictServer(async (base) => {
    const off = await (await fetch(`${base}/login`)).text();
    assert.match(off, /value=""/, '既定では入れない');
    assert.doesNotMatch(off, /pw-for-test-1234/);
  });
  await withStrictServer(async (base) => {
    const on = await (await fetch(`${base}/login`)).text();
    assert.match(on, /value="pw-for-test-1234"/, '明示時のみ入れる');
    assert.match(on, /誰でも入れます/, '危険を画面にも書く');
  }, { env: { TEACHER_PREFILL_PASSWORD: '1' } });
});
// <<< /BLOCK prefill
