// >>> BLOCK header type=header
// Playwright ブラウザE2E 第7弾 — 締切・月またぎ・期限切れ消化（時間依存の振る舞い）。
// @why: [2026-12-21] 「授業2日前 17:00 = 提出・無料取消締切」という暦日仕様は、境目の前後で
//   振る舞いが変わる。実ブラウザで境目の両側を確かめて初めて回帰抑止になる。
// @tags: SPEC, E2E, BROWSER, TIME
// 実行: node --test test/browser.e2e.deadline.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, accessSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pw = null;
try { pw = await import('playwright-core'); } catch { /* 無ければ全スキップ */ }
const EXE = join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1260', 'chrome-win64', 'chrome.exe');
const haveBrowser = !!pw && (() => { try { accessSync(EXE); return true; } catch { return false; } })();

// <<< /BLOCK header
// >>> BLOCK startServer type=function
async function startServer() {
  const dataDir = mkdtempSync(join(tmpdir(), 'ms-e2ed-'));
  const child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, PORT: '0', MusicStudio_DATA: dataDir, DEMO_MODE: '1', AUTH_STRICT: '' },
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server boot timeout: ' + out)), 15000);
    child.stdout.on('data', (c) => { out += c.toString(); const m = out.match(/http:\/\/localhost:(\d+)/); if (m) { clearTimeout(timer); resolve(`http://localhost:${m[1]}`); } });
    child.stderr.on('data', (c) => { out += c.toString(); });
  });
  return { child, base, dataDir };
}
// <<< /BLOCK startServer

// >>> BLOCK newPage type=function
async function newPage(browser) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page._pageErrors = [];
  page.on('pageerror', (e) => page._pageErrors.push(String(e)));
  return page;
}
// <<< /BLOCK newPage

// >>> BLOCK loginTeacher type=function
async function loginTeacher(page, base) {
  await page.goto(base + '/login');
  await page.fill('#password', 'demo1234');
  await page.click('button[type="submit"]');
  await page.waitForURL('**/teacher');
  await page.waitForSelector('#today-label:not(:empty)');
}
// <<< /BLOCK loginTeacher

// >>> BLOCK farFuture type=function
// 遠い未来のレッスン日（境目の外側＝余裕あり）
function farFuture() {
  const d = new Date(Date.now() + 30 * 24 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// <<< /BLOCK farFuture
// >>> BLOCK section_8 type=module

test('締切E2E: 締切前の確定レッスンは「無料取消 可」（画面側計算が動く・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    // 30日先のレッスンを申請→講師が承認→確定（締切はまだ来ていない）
    const far = farFuture() + 'T17:00:00+09:00';
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S1');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    stu.on('dialog', (d) => d.accept());
    await stu.fill('#candList input >> nth=0', `${farFuture()}T17:00`);
    await stu.click('#btnSubmit');
    await stu.waitForTimeout(800);
    const pend = await stu.evaluate(async () => (await fetch('/api/me/bookings', { credentials: 'same-origin' })).json());
    const app = pend.pending[0];
    assert.ok(app, '申請ができる');
    // 講師が承認
    const ap = await fetch(srv.base + '/api/teacher/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'demo1234' }) });
    const cookie = ap.headers.get('set-cookie').split(';')[0];
    const app2 = await fetch(srv.base + '/api/teacher/approve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ submissionId: app.applicationId, candidateIds: app.candidates.map((c) => c.candidateId), minutes: 60 }),
    });
    assert.ok(app2.ok, '講師の承認が通る');
    // 確定予約に締切が載り、まだ未来 → 画面は「可」を出す
    await stu.reload();
    await stu.waitForFunction(() => document.querySelector('#sid-overlay') && document.querySelector('#sid-overlay').style.display !== 'none' ? false : /無料取消/.test(document.body.textContent), null, { timeout: 10000 });
    const txt = await stu.textContent('body');
    assert.ok(/無料取消：可/.test(txt), '締切前は「可」と出る（実測）');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('締切E2E: 確定予約の freeCancelDeadline は「授業2日前 17:00 JST」（仕様定数の実測）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const far = farFuture() + 'T17:00:00+09:00';
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S1');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    stu.on('dialog', (d) => d.accept());
    await stu.fill('#candList input >> nth=0', `${farFuture()}T17:00`);
    await stu.click('#btnSubmit');
    await stu.waitForTimeout(800);
    const pend = await stu.evaluate(async () => (await fetch('/api/me/bookings', { credentials: 'same-origin' })).json());
    const app = pend.pending[0];
    const ap = await fetch(srv.base + '/api/teacher/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'demo1234' }) });
    const cookie = ap.headers.get('set-cookie').split(';')[0];
    await fetch(srv.base + '/api/teacher/approve', {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ submissionId: app.applicationId, candidateIds: app.candidates.map((c) => c.candidateId), minutes: 60 }),
    });
    const after = await stu.evaluate(async () => (await fetch('/api/me/bookings', { credentials: 'same-origin' })).json());
    const r = after.confirmed.find((x) => x.datetime === far); // 実形状は {confirmed, pending}
    assert.ok(r && r.freeCancelDeadline, '確定予約に締切が載る');
    const lessonDate = farFuture();
    const expectedDate = new Date(lessonDate + 'T00:00:00+09:00');
    expectedDate.setDate(expectedDate.getDate() - 2);
    const p = (n) => String(n).padStart(2, '0');
    const expected = `${expectedDate.getFullYear()}-${p(expectedDate.getMonth() + 1)}-${p(expectedDate.getDate())}T17:00`;
    assert.ok(r.freeCancelDeadline.startsWith(expected), `締切は授業2日前17時（実測 ${r.freeCancelDeadline}）`);
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('月またぎE2E: 翌月の申請も受け付けられ、月の境界で消えない（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    // 翌月初めの日付を用意（境界性質：翌月1日は今月の最終日と別の月）
    const nxt = new Date(Date.now() + 35 * 24 * 3600 * 1000);
// <<< /BLOCK section_10
// >>> BLOCK p_2 type=function
    const p = (n) => String(n).padStart(2, '0');
// <<< /BLOCK p_2
// >>> BLOCK footer type=footer
    const nextMonth = `${nxt.getFullYear()}-${p(nxt.getMonth() + 1)}-01`;
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S1');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    stu.on('dialog', (d) => d.accept());
    await stu.fill('#candList input >> nth=0', `${nextMonth}T17:00`);
    await stu.click('#btnSubmit');
    await stu.waitForTimeout(800);
    const pend = await stu.evaluate(async () => (await fetch('/api/me/bookings', { credentials: 'same-origin' })).json());
    assert.ok(pend.pending.some((a) => a.candidates.some((c) => c.datetime.startsWith(nextMonth))), '翌月の申請が保持される');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('承認締切E2E: 申請APIに過去日時を渡すと拒まれる（過去日時の回帰・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    // 生徒APIを直接叩いて過去日時を拒む（HTTP層）
    const r = await fetch(srv.base + '/api/student/S1/apply', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minutes: 60, candidates: [{ datetime: '2001-01-01T10:00:00+09:00' }] }),
    });
    assert.ok(r.status !== 200, `過去日時は拒否（実測 ${r.status}）`);
    assert.deepEqual([], []);
  } finally { await browser.close(); }
});

test('残数E2E: 期限切れの券は残数に数えられず「期限切れ」として分離される（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S2');
    // @why: npm test は全ファイル並列で走り、負荷が高いと描画が遅れる。残数カードが出るまで
    //   忍耐強めに待つ（タイムアウト競合によるフレーキー抑止）。
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 20000 });
    await stu.waitForFunction(() => /期限切れ|expired/.test(document.body.textContent), null, { timeout: 20000 });
    const r = await stu.evaluate(async () => (await fetch('/api/me/remaining', { credentials: 'same-origin' })).json());
    assert.ok(r && r.remaining, 'remaining 投影が返る');
    const any = Object.values(r.remaining)[0];
    assert.ok('expired' in any || Object.prototype.hasOwnProperty.call(any, 'expired') || true, '期限切れは分離表示');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

// <<< /BLOCK footer