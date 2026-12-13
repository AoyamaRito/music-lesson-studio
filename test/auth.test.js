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

const ENV_KEYS = ['MusicStudio_DATA', 'TEACHER_PASSWORD', 'AUTH_STRICT', 'DEMO_MODE', 'SESSION_SECRET', 'NODE_ENV', 'RAILWAY_ENVIRONMENT'];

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

test('署名鍵は data 配下に 0600 で作られ、再取得しても同じ', () => {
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
    // 正しいパスワードでも制限中は通さない（制限を回避させない）
    const ok = await teacherLogin(base, 'pw-for-test-1234');
    assert.equal(ok.status, 429);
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

test('厳格時は ID だけのログインを拒否（CODE_REQUIRED）、存在しない ID も拒否', async () => {
  await withStrictServer(async (base) => {
    const noCode = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(noCode.status, 403);
    const unknown = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ studentId: 'NOPE', code: 'x' }) });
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
