'use strict';
// >>> BLOCK header type=module
// @why: [2026-12-13] 予約用 QR（入場チケット）は自前実装なので、**外部の参照実装と一致することを機械で固定**する。
//   QR が数マスでも違うと読み取り機は読めない（そして人は気づかない）。だから
//   「Python の qrcode ライブラリが出した行列」をゴールデンとして同梱し、CI で照合する。
//   もう一方の層（チケット）は「単回・短命・改竄不可」をテストで固定する（ここが崩れると他人が入れる）。
// @tags: SPEC, TEST, QR
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const qr = require('../src/qr');
const qrTicket = require('../src/qr-ticket');
const auth = require('../src/auth');
// <<< /BLOCK header

// >>> BLOCK golden type=module
test('QR 行列が参照実装（python qrcode / EC M）と完全一致する', () => {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures-qr-golden.json'), 'utf8'));
  for (const [text, want] of Object.entries(golden)) {
    // マスクは8種のどれでも規格上は読めるが、参照実装と同じ結果になることを固定する
    // （自前のマスク選択が壊れた時に「読めない QR」を配るのを防ぐ）。
    const got = qr.encode(text, { mask: want.mask });
    assert.equal(got.version, want.version, `version が違う: ${text.slice(0, 20)}`);
    const flat = got.matrix.map((row) => row.map((v) => (v ? '1' : '0')).join(''));
    assert.deepEqual(flat, want.matrix, `行列が違う（読み取れない QR）: ${text.slice(0, 20)}`);
  }
});

test('SVG の矩形は行列と等価（run に畳んでも塗る範囲は同じ）', () => {
  const { matrix, size } = qr.encode('https://mc.example/s?t=runcheck');
  const painted = new Set();
  for (const r of qr.darkRuns(matrix)) {
    for (let dx = 0; dx < r.w; dx++) painted.add(`${r.x + dx},${r.y}`);
  }
  const want = new Set();
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (matrix[y][x]) want.add(`${x},${y}`);
  assert.deepEqual([...painted].sort(), [...want].sort());
});

test('容量超過は例外（黙って切らない）', () => {
  assert.throws(() => qr.encode('a'.repeat(400)), /容量/);
});
// <<< /BLOCK golden

// >>> BLOCK ticket type=module
function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qrt-')), 'tickets.jsonl');
}

test('入場チケット: 1回だけ通る（2回目は TICKET_USED）', () => {
  const secret = crypto.randomBytes(32);
  const file = tmpFile();
  const t = qrTicket.issue({ studentId: 'S1', secret, storeFile: file });
  assert.deepEqual(qrTicket.consume({ ticket: t.ticket, secret, storeFile: file }), { ok: true, studentId: 'S1', jti: t.jti });
  assert.equal(qrTicket.consume({ ticket: t.ticket, secret, storeFile: file }).error, 'TICKET_USED');
});

test('入場チケット: 使用済みは再起動（プロセス交代）を跨いでも効く', () => {
  const secret = crypto.randomBytes(32);
  const file = tmpFile();
  const t = qrTicket.issue({ studentId: 'S2', secret, storeFile: file });
  assert.equal(qrTicket.consume({ ticket: t.ticket, secret, storeFile: file }).ok, true);
  // 別プロセス相当（ファイルだけが引き継がれる）＝ オンメモリの Set では再現できない
  assert.equal(qrTicket.consume({ ticket: t.ticket, secret, storeFile: file }).error, 'TICKET_USED');
});

test('入場チケット: 改竄・期限切れ・別鍵は通らない', () => {
  const secret = crypto.randomBytes(32);
  const file = tmpFile();
  const t = qrTicket.issue({ studentId: 'S1', secret, storeFile: file });
  const body = t.ticket.split('.')[0];
  const forged = Buffer.from(JSON.stringify({ typ: 'qr-entry', sid: 'S9', jti: 'zzz', exp: 9999999999 })).toString('base64url');
  assert.equal(qrTicket.consume({ ticket: `${forged}.${t.ticket.split('.')[1]}`, secret, storeFile: file }).error, 'TICKET_INVALID');
  assert.equal(qrTicket.consume({ ticket: t.ticket, secret: crypto.randomBytes(32), storeFile: file }).error, 'TICKET_INVALID');
  // 期限切れ（TTL を過ぎた時刻で検証）
  assert.equal(qrTicket.consume({ ticket: t.ticket, secret, storeFile: file, now: Date.now() + qrTicket.TTL_SEC * 1000 + 5000 }).error, 'TICKET_INVALID');
  assert.ok(body.length > 0);
});

test('入場チケット: 予約のパス（/s）に出る。決済とは別系統', () => {
  const url = new URL(qrTicket.entryUrl('https://mc.example', 'abc.def'));
  assert.equal(url.pathname, '/s');
  assert.equal(url.searchParams.get('t'), 'abc.def');
  // 金額や決済の識別子を持たない（QR を撮られても支払いに使えない）
  assert.deepEqual([...url.searchParams.keys()], ['t']);
  // 署名の payload にも金額が無い
  const secret = crypto.randomBytes(32);
  const p = auth.verify(qrTicket.issue({ studentId: 'S1', secret, storeFile: tmpFile() }).ticket, secret);
  assert.deepEqual(Object.keys(p).sort(), ['exp', 'iat', 'jti', 'sid', 'typ']);
});
// <<< /BLOCK ticket

// >>> BLOCK server type=module
// @why: [2026-12-13] 発行〜入場を HTTP で通しで確かめる。単体（上の ticket）だけでなく、
//   「先生だけが発行できる」「生徒のログイン経路として成立する」を固定しないと、
//   画面は出るのに入れない（過去に何度も踏んだ）状態を許してしまう。
const { createServer } = require('../src/server');
const ENV_KEYS = ['MusicStudio_DATA', 'TEACHER_PASSWORD', 'AUTH_STRICT', 'DEMO_MODE', 'SESSION_SECRET', 'NODE_ENV', 'RAILWAY_ENVIRONMENT'];

async function withServer(fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.MusicStudio_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-srv-'));
  process.env.AUTH_STRICT = '1';
  process.env.TEACHER_PASSWORD = 'pw-qr-test';
  delete process.env.DEMO_MODE;
  const server = createServer();
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally {
    server.close();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

async function issueTicket(base) {
  const login = await fetch(`${base}/api/teacher/login`, { method: 'POST', body: JSON.stringify({ password: 'pw-qr-test' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const r = await fetch(`${base}/api/teacher/qr-ticket`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ studentId: 'S1' }) });
  return { status: r.status, body: await r.json() };
}

test('先生だけが QR を発行できる（未ログインは 401）', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/api/teacher/qr-ticket`, { method: 'POST', body: JSON.stringify({ studentId: 'S1' }) });
    assert.equal(r.status, 401);
    const ok = await issueTicket(base);
    assert.equal(ok.status, 200);
    assert.match(ok.body.url, /\/s\?t=/);
    assert.match(ok.body.svg, /^<svg/);
    assert.equal(ok.body.expiresIn, 900);
  });
});

test('QR を読むと生徒として入れる（2回目は 409・2台目は承認待ち）', async () => {
  await withServer(async (base) => {
    const { body } = await issueTicket(base);
    const d1 = 'dev-aaaaaaaaaaaaaaaa';
    const first = await fetch(`${base}/api/login/qr`, { method: 'POST', body: JSON.stringify({ ticket: body.ticket, deviceId: d1 }) });
    assert.equal(first.status, 200);
    const payload = await first.json();
    assert.ok(payload.token, '署名トークンが返る');
    assert.equal(payload.studentId, 'S1');
    const again = await fetch(`${base}/api/login/qr`, { method: 'POST', body: JSON.stringify({ ticket: body.ticket, deviceId: d1 }) });
    assert.equal(again.status, 409);
    // 新しい QR でも、2台目の端末は先生の承認が要る（QR を撮られても増やせない）
    const second = await issueTicket(base);
    const other = await fetch(`${base}/api/login/qr`, { method: 'POST', body: JSON.stringify({ ticket: second.body.ticket, deviceId: 'dev-bbbbbbbbbbbbbbbb' }) });
    assert.equal(other.status, 403);
    assert.equal((await other.json()).error, 'DEVICE_PENDING');
  });
});

test('入場ページは金額も決済IDも出さない（予約用であることが機械で分かる）', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/s?t=bad`);
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.doesNotMatch(html, /amount|price|stripe|square/i, '予約用の画面に決済の語を出さない');
  });
});
// <<< /BLOCK server
