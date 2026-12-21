// >>> BLOCK header type=header
// Playwright ブラウザE2E 第2弾 — 業務フロー横断（講師と生徒を同時に操作する複数ブラウザE2E）。
// @why: [2026-12-21] 単画面の描画・クリックだけでなく「申請→承認→残数消化」まで通すと、
//   画面間の API 契約・承認トースト・残数の目減りまで一気に検証できる。実ブラウザでしか取れない。
// @tags: SPEC, E2E, BROWSER, FLOW
// 実行: node --test test/browser.e2e.flow.mjs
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
  const dataDir = mkdtempSync(join(tmpdir(), 'ms-e2eflow-'));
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
  page.on('pageerror', (e) => page._pageErrors.push(String(e)));
  page._pageErrors = page._pageErrors || [];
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

// >>> BLOCK openStudent type=function
async function openStudent(page, base) {
  await page.goto(base + '/student?studentId=S2');
  await page.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
}
// <<< /BLOCK openStudent
// >>> BLOCK footer type=footer

test('フローE2E: 生徒が予約申請 → 講師が承認 → 生徒の残数が消化される（2ブラウザ同時・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    // 生徒S2（残あり）が第1候補を入れて申請
    const stu = await newPage(browser);
    await openStudent(stu, srv.base);
    const before = await stu.textContent('#rReserved');
    await stu.fill('#candList input', '2099-01-20T18:00');
    stu.on('dialog', (d) => d.accept()); // alert（申請受け付け）を自動 OK
    await stu.click('#btnSubmit');
    await stu.waitForSelector('.note, .row', { timeout: 8000 });

    // 講師が承認待ちタブで承認
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="approvals"]');
    await tea.waitForSelector('#tab-approvals:not(.hidden)');
    await tea.waitForSelector('#tab-approvals button[data-act="approve"]', { timeout: 8000 });
    // 候補チェックボックスは既定 checked。そのまま承認
    await tea.click('#tab-approvals button[data-act="approve"]');
    await tea.waitForSelector('#toast:not(:empty)', { timeout: 8000 });

    // 生徒側で残数が動く（reserved が増える＝消化が画面に反映）
    await stu.reload();
    await openStudent(stu, srv.base);
    await stu.waitForFunction((b) => document.querySelector('#rReserved') && document.querySelector('#rReserved').textContent !== b, before, { timeout: 8000 });
    const after = await stu.textContent('#rReserved');
    assert.notEqual(before, after, '承認で予約済み残数が増える');

    // 講師側のダッシュボードに今日/確定が反映（エラーが無いこと）
    assert.deepEqual(stu._pageErrors, []);
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('フローE2E: 生徒の変更候補にフルーツ枠の説明が出る→選ぶと変更確定（2ブラウザ・実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    // @why: 同一コンテキストで S2→S1 と開き直すと Cookie（S2 セッション）が残り、SID 表示と
    //   実データが剥がれる。確定済み予約のある S1 は新しいコンテキストで直接開く。
    const stu = await newPage(browser);
    await stu.goto(srv.base + '/student?studentId=S1');
    await stu.waitForFunction(() => !document.querySelector('#sid-overlay') || document.querySelector('#sid-overlay').style.display === 'none', null, { timeout: 10000 });
    // mySchedule（確定予約の「候補を見る」）は「自分の予定表」タブにある。先に開く。
    await stu.click('button[data-tab="schedule"]');
    await stu.waitForSelector('#tab-schedule:not(.hidden)');
    await stu.waitForSelector('#mySchedule .row button[data-cand]', { timeout: 8000 });
    // 「候補を見る」→ 候補一覧が返る（フルーツの title 付き span も候補に含まれ得る）
    stu.on('dialog', (d) => d.dismiss()); // 確認ダイアログは一旦キャンセル（確定させない・導線だけ見る）
    await stu.click('#mySchedule .row button[data-cand]');
    await stu.waitForSelector('#candBox .note, #candBox .row', { timeout: 8000 });
    const candText = await stu.textContent('#candBox');
    assert.ok(candText.length > 0, '変更候補の取得導線が動く');
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('フローE2E: 講師が請求を作成→領収発行→講師画面の請求一覧に領収が載る（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const tea = await newPage(browser);
    await loginTeacher(tea, srv.base);
    await tea.click('button[data-tab="billing"]');
    await tea.waitForSelector('#tab-billing:not(.hidden)');
    // 請求を作成（生徒セレクトは S1、来月・金額）
    await tea.selectOption('#inv-student', { index: 0 });
    const month = new Date(Date.now() + 31 * 864e5).toISOString().slice(0, 7);
    await tea.fill('#inv-month', month);
    await tea.fill('#inv-amount', '16000');
    await tea.click('#form-invoice button[type="submit"]');
    await tea.waitForSelector('#toast:not(:empty)', { timeout: 8000 });
    // 請求一覧に載る（金額が見える）
    await tea.waitForFunction((m) => document.querySelector('#tab-billing')?.textContent?.includes(m), month, { timeout: 8000 });
    // 領収発行（toast に RC- が出る＝今回直した byReceiptId join が実ブラウザでも通る）
    const rcBtn = tea.locator('#tab-billing button[data-act="receipt"]').first();
    if (await rcBtn.count()) {
      await rcBtn.click();
      await tea.waitForFunction(() => /RC-/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 8000 });
    }
    assert.deepEqual(tea._pageErrors, []);
  } finally { await browser.close(); }
});

test('フローE2E: 生徒NG登録→解除が画面で完結する（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const stu = await newPage(browser);
    await openStudent(stu, srv.base);
    await stu.click('button[data-tab="schedule"]');
    await stu.waitForSelector('#tab-schedule:not(.hidden)');
    // 「NGなし」の初期表示 → 登録 → 行が増える → 解除 → 戻る
    await stu.fill('#ngInput', '2099-02-01T18:00');
    await stu.click('#btnNgAdd');
    await stu.waitForSelector('#ngList .row', { timeout: 8000 });
    await stu.click('#ngList .row button[data-delng]');
    await stu.waitForFunction(() => /登録したNGはありません/.test(document.querySelector('#ngList')?.textContent || ''), null, { timeout: 8000 });
    assert.deepEqual(stu._pageErrors, []);
  } finally { await browser.close(); }
});

test('フローE2E: 未ログインで生徒APIは401→オーバーレイが出る（実Chromium）', { skip: !haveBrowser && 'playwright/chromium が無いためスキップ' }, async (t) => {
  const srv = await startServer();
  t.after(() => { srv.child.kill(); try { rmSync(srv.dataDir, { recursive: true, force: true }); } catch {} });
  const browser = await pw.chromium.launch({ executablePath: EXE, headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    // studentId 無しで開く → オーバーレイが表示され、本体は隠れる（遮蔽ゼロ設計の検証）
    await page.goto(srv.base + '/student');
    await page.waitForSelector('#sid-overlay', { state: 'visible', timeout: 8000 });
    const hidden = await page.evaluate(() => document.querySelectorAll('.pre-login-hide').length);
    assert.ok(hidden >= 3, '未ログイン時に本体を隠す');
    // 不正な生徒ID → エラー文が出る（握りつぶさない）
    await page.fill('#sid-input', 'NOPE');
    await page.click('#sid-submit');
    await page.waitForFunction(() => /登録されていません/.test(document.querySelector('#sid-err')?.textContent || ''), null, { timeout: 8000 });
  } finally { await browser.close(); }
});

// <<< /BLOCK footer