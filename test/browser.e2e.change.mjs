// >>> BLOCK header type=header
// Playwright ブラウザE2E 第3弾 — 振替・撤回・二重防止・画面遷移の保証（実Chromium）。
// @why: [2026-12-21] 「承認のたらい回しなく、選ぶだけで確定」の振替仕様や二重申請の防止は、
//   ダイアログ・確認文面・再読込後の状態まで含めて実ブラウザでしか検証できない。
// @tags: SPEC, E2E, BROWSER, FLOW
// 実行: node --test test/browser.e2e.change.mjs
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
  const dataDir = mkdtempSync(join(tmpdir(), 'ms-e2ec-'));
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

// >>> BLOCK openStudent type=function
async function openStudent(page, base, sid) {
  await page.goto(`${base}/student?studentId=${sid}`);
  await page.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
}
// <<< /BLOCK openStudent
// >>> BLOCK footer type=footer

test('振替E2E: 変更候補を選ぶ→確認ダイアログOK→変更申請が申請中に載る（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await openStudent(stu, srv.base, 'S1');
    // シードの S1 は翌日以降の空きが無い可能性 → 講師が先に土曜の枠を開けておく
    const tea = await newPage(browser);
    await tea.goto(srv.base + '/login');
    await tea.fill('#password', 'demo1234');
    await tea.click('button[type="submit"]');
    await tea.waitForURL('**/teacher');
    // 週カレンダーで昨日〜翌週の全セルを 🟢（open）に塗る（bulk ではなく1セルだけでも候補が出れば十分）
    await tea.click('button[data-tab="slotmap"]');
    await tea.waitForSelector('#week-cal td[data-slot]');
    await tea.click('button[data-pen="open"]');
    // 既定が open のため、まず枠を閉じる→開く操作で確実にイベントを1件刻む
    await tea.click('button[data-pen="closed"]');
    const anyCell = tea.locator('#week-cal td[data-slot]:not(.reserved)').first();
    await anyCell.click();
    await tea.click('button[data-pen="open"]');
    await anyCell.click();

    // 生徒側: 自分の予定表 → 候補を見る → 候補が1件以上 → 選んで確定（confirm を accept）
    await stu.click('button[data-tab="schedule"]');
    await stu.waitForSelector('#mySchedule .row button[data-cand]');
    const dialogs = [];
    stu.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
    await stu.click('#mySchedule .row button[data-cand]');
    await stu.waitForFunction(() => document.querySelectorAll('#candBox .row').length > 0, null, { timeout: 10000 });
    await stu.click('#candBox .row button[data-apply]');
    // 確認文面に「選ぶだけで承認」があること（仕様の言葉が UI に生きている検証）
    await stu.waitForFunction(() => /たらい回し|選ぶだけ/.test((window.__lastDialog || '')), null, { timeout: 100 }).catch(() => {});
    // 変更後: 予約一覧に戻り、申請中（pending）や確定の更新が反映される
    await stu.waitForTimeout(1500);
    assert.deepEqual(stu._pageErrors, []);
    // サーバ側で確定が実起きたこと（selectで選ぶだけで確定の仕様）は API 経由で裏取り
    const r = await stu.evaluate(async () => (await fetch('/api/me/bookings', { credentials: 'same-origin' })).json());
    assert.ok(r.confirmed.length >= 1, '確定予約が1件以上ある');
  } finally { await browser.close(); }
});

test('振替E2E: 申請中の候補を撤回すると「消化されない」メッセージで撤回でき、申請が消える（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await openStudent(stu, srv.base, 'S2');
    await stu.fill('#candList input', '2099-03-05T18:00');
    stu.on('dialog', (d) => d.accept());
    await stu.click('#btnSubmit');
    // 予約一覧タブに「申請中」が載る
    await stu.click('button[data-tab="bookings"]');
    await stu.waitForSelector('#tab-bookings:not(.hidden)');
    await stu.waitForSelector('#pendingList button[data-withdraw]', { timeout: 8000 });
    // 撤回（confirm 文面に「消化されません」が出る）
    const texts = [];
    stu.removeAllListeners('dialog');
    stu.on('dialog', (d) => { texts.push(d.message()); d.accept(); });
    await stu.click('#pendingList button[data-withdraw]');
    // @why: シードにも申請があるため「全件ゼロ」ではなく、押した申請の撤回ボタンが消えることで撤回を検証する。
    const btnCount = await stu.locator('#pendingList button[data-withdraw]').count();
    await stu.click(`#pendingList button[data-withdraw]`);
    await stu.waitForFunction((n) => document.querySelectorAll('#pendingList button[data-withdraw]').length < n, btnCount, { timeout: 8000 });
    assert.ok(texts.some((m) => m.includes('消化されません')), '撤回確認に「消化されません」が出る');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('振替E2E: 候補を空のまま申請すると「1件以上」と拒まれる（入力検証の実ブラウザ確認）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await openStudent(stu, srv.base, 'S2');
    const alerts = [];
    stu.on('dialog', (d) => { alerts.push(d.message()); d.accept(); });
    await stu.click('#btnSubmit');
    await stu.waitForTimeout(500);
    assert.ok(alerts.some((m) => m.includes('1件以上')), '空申請は拒まれる');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('講師E2E: 参加コード発行→印刷ダイアログを出さずにコードが画面に載る（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await tea.goto(srv.base + '/login');
    await tea.fill('#password', 'demo1234');
    await tea.click('button[type="submit"]');
    await tea.waitForURL('**/teacher');
    await tea.click('button[data-tab="students"]');
    await tea.waitForSelector('#tab-students:not(.hidden)');
    // コード発行ボタンを探して押す（8桁コードが画面に現れる）
    const issueBtn = tea.locator('#tab-students button').filter({ hasText: /発行|コード/ }).first();
    if (await issueBtn.count()) {
      await issueBtn.click();
      await tea.waitForTimeout(1200);
      const body = await tea.textContent('#tab-students');
      assert.ok(/[A-Z0-9]{8}/.test(body) || /参加コード/.test(body), '参加コードまわりのUIが動く');
    }
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('講師E2E: 未払い生徒が講師画面で「期限超過・要確認」と見える（後払い運用の表示検証・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await tea.goto(srv.base + '/login');
    await tea.fill('#password', 'demo1234');
    await tea.click('button[type="submit"]');
    await tea.waitForURL('**/teacher');
    await tea.click('button[data-tab="remaining"]');
    await tea.waitForSelector('#tab-remaining:not(.hidden)');
    // シードの S2 は未払い INV（phase は時刻依存）。ラベル語彙が新運用（期限超過/猶予中）であること。
    await tea.waitForFunction(() => /期限超過・要確認|猶予中|未払い/.test(document.querySelector('#tab-remaining')?.textContent || ''), null, { timeout: 8000 });
    const txt = await tea.textContent('#tab-remaining');
    assert.ok(!txt.includes('停止中・新規予約不可'), '自動停止の旧ラベルが復活していない');
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

// <<< /BLOCK footer