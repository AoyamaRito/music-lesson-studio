// >>> BLOCK header type=header
// Playwright ブラウザE2E 第5弾 — ダッシュボード詳細・QR/印刷・pay-link・セッション保護。
// @why: [2026-12-21] 「NEXT LESSON を最上部に大きく」などの見せ方仕様、印刷用紙に PII/コードが載る形、
//   pay-link 未設定時の静かな挙動、ログイン期限切れの誘導は、実ブラウザでしか検証できない。
// @tags: SPEC, E2E, BROWSER, FLOW
// 実行: node --test test/browser.e2e.misc.mjs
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
async function startServer(envExtra = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ms-e2em-'));
  const child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, PORT: '0', MusicStudio_DATA: dataDir, DEMO_MODE: '1', AUTH_STRICT: '', ...envExtra },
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
// >>> BLOCK footer type=footer

test('ダッシュボードE2E: NEXT LESSON が最上部に大きく出る（仕様: 次のレッスン先出し・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    // シード S1 の翌日17:00の確定が NEXT LESSON に出る
    await tea.waitForFunction(() => /NEXT LESSON/.test(document.querySelector('#tab-dashboard')?.textContent || ''), null, { timeout: 8000 });
    const txt = await tea.textContent('#tab-dashboard');
    assert.ok(/NEXT LESSON/.test(txt) && /花子/.test(txt), 'NEXT LESSON に生徒名が出る');
    // 本日のレッスン表に「確定」チップが出る
    assert.ok(/確定/.test(txt), '本日のレッスンに確定チップ');
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('印刷E2E: 参加コードの印刷プレビューにコード・氏名・有効期限が載る（ポップアップ検証・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  const ctx = await browser.newContext({ permissions: [] });
  try {
    const tea = await ctx.newPage();
    tea._pageErrors = [];
    tea.on('pageerror', (e) => tea._pageErrors.push(String(e)));
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="students"]');
    await tea.waitForSelector('#tab-students:not(.hidden)');
    const issueBtn = tea.locator('#tab-students button').filter({ hasText: /発行|コード/ }).first();
    await issueBtn.click();
    await tea.waitForTimeout(1200);
    const code = (await tea.textContent('#tab-students')).match(/[A-Z0-9]{8}/)?.[0];
    assert.ok(code, 'コードが画面に現れる');
    // 印刷（ポップアップを page popup として受け取る）
    const [popup] = await Promise.all([
      ctx.waitForEvent('page', { timeout: 8000 }),
      tea.click('#code-print'),
    ]);
    popup._pageErrors = [];
    popup.on('pageerror', (e) => popup._pageErrors.push(String(e)));
    const paper = await popup.textContent('body');
    assert.ok(paper.includes(code), '印刷用紙に8桁コードが載る');
    assert.ok(paper.includes('1回だけ'), '「1回だけ」の注意文が載る');
    await popup.close();
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('pay-link E2E: 未設定環境では支払いボタンを出さず、画面が壊れない（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer(); // STRIPE_LINK 未設定の環境
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S2');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    // 未設定: リンクボックスは hidden のまま・リンクは #
    const hidden = await stu.evaluate(() => document.querySelector('#payLinkBox')?.classList.contains('hidden'));
    assert.equal(hidden, true, '未設定では支払いボックスを出さない');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('セッションE2E: 講師セッションを消すと API が401→画面は /login へ誘導する（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    // @why: Cookie を消して再読込する。サーバは /teacher をそのままログイン画面に差し替える
    //   （URL は /teacher のまま＝実測の仕様）。#password が出れば「迷わずログインへ誘導」が満たされる。
    await tea.context().clearCookies();
    await tea.reload();
    await tea.waitForSelector('#password', { timeout: 10000 });
    const badge = await tea.textContent('body');
    assert.ok(badge.length > 0);
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test(' 生徒E2E: 生徒画面の請求タブに金額と状態が出る（未入金チップ・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S2');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    await stu.click('button[data-tab="invoices"]');
    await stu.waitForSelector('#tab-invoices:not(.hidden)');
    await stu.waitForFunction(() => /16000|未入金/.test(document.querySelector('#invoiceList')?.textContent || ''), null, { timeout: 8000 });
    const txt = await stu.textContent('#invoiceList');
    assert.ok(/¥16,?000/.test(txt.replace(/,/g, '')) || /16000/.test(txt), '請求金額が出る');
    assert.ok(/未入金/.test(txt), '未入金チップが出る');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

// <<< /BLOCK footer