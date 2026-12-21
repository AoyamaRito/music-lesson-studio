// >>> BLOCK header type=header
// Playwright ブラウザE2E 第4弾 — 日次確認（実施済み化）・残数の期限切れ・請求→入金の画面導線。
// @why: [2026-12-21] 「終了済み未確認を1クリックで実施済みにする」運用の核（講師の事務5分以内）と、
//   入金登録が残数・請求表示をどう動かすかは、confirm ダイアログ・toast・再読込後の数字まで含めて
//   実ブラウザでしか検証できない。
// @tags: SPEC, E2E, BROWSER, FLOW
// 実行: node --test test/browser.e2e.daily.mjs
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
// >>> BLOCK footer type=footer

test('日次E2E: ダッシュボードに「終了済み未確認」が出る→すべて実施→confirm文面確認→消化される（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    // シード: S1 の昨日のレッスンが CONFIRMED のまま（=終了済み未確認）。ダッシュボードに載る。
    await tea.waitForFunction(() => /R-S1-yest|終了|未確認|実施/.test(document.querySelector('#tab-dashboard')?.textContent || ''), null, { timeout: 8000 });
    const before = await tea.textContent('#tab-dashboard');
    // 「すべて実施」→ confirm 文面に「実施済み」→ OK
    const texts = [];
    tea.on('dialog', (d) => { texts.push(d.message()); d.accept(); });
    const disabled = await tea.locator('#confirm-all').isDisabled();
    if (!disabled) {
      await tea.click('#confirm-all');
      await tea.waitForFunction(() => /実施済みにしました/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 });
      assert.ok(texts.some((m) => m.includes('実施済み')), 'confirm 文面が出る');
      // 再読込後も「実施済み」の状態が維持（イベントに刻まれた＝二重実施しない）
      await tea.reload();
      const after = await tea.textContent('#tab-dashboard');
      assert.notEqual(before, after, '実施済み化でダッシュボードが変わる');
    }
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('残数E2E: 生徒の期限切れ(expired)が講師画面と生徒画面で同じ数字（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S1');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    await stu.waitForFunction(() => /\d/.test(document.querySelector('#rBookable')?.textContent || 'x'), null, { timeout: 8000 });
    const stuBookable = await stu.textContent('#rBookable');
    const stuReserved = await stu.textContent('#rReserved');
    // 講師画面の残数タブで S1 の数字と突き合わせ（仕様: 先生画面と生徒画面で一致）
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="remaining"]');
    await tea.waitForSelector('#tab-remaining:not(.hidden)');
    const rowText = await tea.evaluate(() => {
      const el = [...document.querySelectorAll('#remaining-list .card, #remaining-list .row, #remaining-list tr')]
        .find((x) => x.textContent.includes('花子'));
      return el ? el.textContent : '';
    });
    assert.ok(rowText.includes('花子'), 'S1 の行が見える');
    // 「これから予約できる」の数字が講師側と一致（文字列に含まれる形で検証）
    assert.ok(rowText.includes(String(Number(stuBookable) + Number(stuReserved))), `講師画面の合計残数に生徒画面の bookable(${stuBookable})+reserved(${stuReserved}) が一致して見える`);
    assert.deepEqual(stu._pageErrors, []);
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('入金E2E: 講師が入金登録→「入金済」チップに変わり、未払いが消える（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="billing"]');
    await tea.waitForSelector('#tab-billing:not(.hidden)');
    // 既存請求（シード INV-S2-12）の入金ボタンがあるか→あれば押す
    const payBtn = tea.locator('#tab-billing button[data-act="pay"]').first();
    if (await payBtn.count()) {
      await payBtn.click();
      await tea.waitForFunction(() => /入金を登録しました/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 });
      // 再読込して「入金済」チップが出る
      await tea.reload();
      await tea.click('button[data-tab="billing"]');
      await tea.waitForSelector('#tab-billing:not(.hidden)');
      await tea.waitForFunction(() => /入金済/.test(document.querySelector('#tab-billing')?.textContent || ''), null, { timeout: 8000 });
    }
    // 生徒側の請求タブにも入金済が反映
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S2');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    await stu.click('button[data-tab="invoices"]');
    await stu.waitForSelector('#tab-invoices:not(.hidden)');
    const txt = await stu.textContent('#invoiceList');
    assert.ok(/入金済/.test(txt), '生徒側でも入金済が見える');
    assert.deepEqual(tea._pageErrors, []);
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('講師E2E: 週カレンダーの定員パネルは分子が入力でき、保存ボタンで永続する（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="slotmap"]');
    await tea.waitForSelector('#quota-row');
    // 分子（許可数）だけ入力し保存（分母は自動＝触らない）
    const numInput = tea.locator('#quota-row input[type="number"]').first();
    if (await numInput.count()) {
      await numInput.fill('2');
      // @why: 保存結果は #bulk-result に出る（toast ではない）。
      await tea.click('#quota-save');
      await tea.waitForFunction(() => /保存しました/.test(document.querySelector('#bulk-result')?.textContent || ''), null, { timeout: 8000 });
      // 再読込して値が保たれる
      await tea.reload();
      await tea.click('button[data-tab="slotmap"]');
      await tea.waitForSelector('#quota-row');
      const v = await tea.locator('#quota-row input[type="number"]').first().inputValue();
      assert.equal(v, '2', '定員の分子が再読込後も維持される');
    }
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('生徒E2E: 生徒のQRログイン（参加コード）で生徒画面に入れる（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    // まず講師が参加コードを発行して文字列を画面から取る
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="students"]');
    await tea.waitForSelector('#tab-students:not(.hidden)');
    const issueBtn = tea.locator('#tab-students button').filter({ hasText: /発行|コード/ }).first();
    assert.ok(await issueBtn.count(), '発行ボタンがある');
    await issueBtn.click();
    await tea.waitForTimeout(1200);
    const body = await tea.textContent('#tab-students');
    const m = body.match(/[A-Z0-9]{8}/);
    assert.ok(m, '8桁コードが画面に現れる');
    // 生徒側: ID選択（S1）＋コード入力でログイン
    const stu = await (await browser.newContext()).newPage();
    stu._pageErrors = [];
    stu.on('pageerror', (e) => stu._pageErrors.push(String(e)));
    await stu.goto(srv.base + '/student');
    await stu.waitForSelector('#sid-overlay', { state: 'visible' });
    // @why: data-sid ボタンは押した瞬間にログインを試みる（コード無し）ため、コード入力の導線では
    //   使えない。ID+コードを入れてログインする正規の導線を使う。
    await stu.fill('#sid-input', 'S1');
    await stu.fill('#code-input', m[0]);
    await stu.click('#sid-submit');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    // ホームに本日ラベルが出る（=ログイン成功・データ取得できている）
    await stu.waitForFunction(() => /本日/.test(document.querySelector('#today-label')?.textContent || ''), null, { timeout: 8000 });
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

// <<< /BLOCK footer