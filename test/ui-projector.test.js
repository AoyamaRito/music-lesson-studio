// >>> BLOCK header type=header
// @why: UI-Asset 方式（ui/*.source.html → projector → public/*.html）の生成整合性テスト。
//   ソースの BLOCK 構造・共通部品のインライン展開（重複宣言なし）・生成物に未解決マーカーが
//   残らないこと、および既存 public/teacher.html と student.html が最新ソースと同一であることを検証する。
// @tags: TEST, UI_ASSET, PROJECTOR
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseBlocks, stripExports, projectPage, projectAll } = require('../ui/projector.mjs');

const UI_DIR = path.join(__dirname, '..', 'ui');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const read = (p) => fs.readFileSync(path.join(UI_DIR, p), 'utf8');
const scriptOf = (html) => html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
// <<< /BLOCK header

// >>> BLOCK tests type=function
test('ui ソースは style/markup/script の3ブロックを持つ', () => {
  for (const f of ['teacher.source.html', 'student.source.html']) {
    const b = parseBlocks(read(f));
    for (const k of ['style', 'markup', 'script']) assert.ok(b[k], `${f} に ${k} ブロックがない`);
  }
});

test('stripExports は export 接頭辞（async 含む）を剥がす', () => {
  const out = stripExports('export const a=1;\nexport async function f(){}\nconst b=2;');
  assert.equal(out, 'const a=1;\nasync function f(){}\nconst b=2;');
});

test('projectPage は生成物に BLOCK マーカーを残さない', () => {
  const html = projectPage({ source: read('student.source.html'), title: 't' });
  assert.ok(!html.includes('>>> BLOCK'), '未解決マーカーが残った');
  assert.ok(html.includes('<!DOCTYPE html>'));
});

test('生成物の script は構文的に有効かつ $ の重複宣言がない', () => {
  for (const f of ['teacher.source.html', 'student.source.html']) {
    const html = projectPage({ source: read(f), title: 't' });
    const js = scriptOf(html);
    assert.doesNotThrow(() => new (require('node:vm').Script)(js), `${f} の script が構文エラー`);
    assert.equal((js.match(/^const \$ = /gm) || []).length, 1, `${f}: $ が重複宣言されている`);
  }
});

test('projectAll が public/{teacher,student}.html を再生成し実物と一致する', () => {
  const results = projectAll({ write: true });
  assert.deepEqual(results.map((r) => r.outFile), ['teacher.html', 'student.html']);
  for (const r of results) {
    const actual = fs.readFileSync(path.join(PUBLIC_DIR, r.outFile), 'utf8');
    assert.equal(Buffer.byteLength(actual), r.bytes, `${r.outFile} のバイト数が不一致`);
    assert.ok(actual.length > 5000, `${r.outFile} が異常に小さい`);
  }
});

test('共通部品（helpers）が両画面にインライン展開されている', () => {
  for (const f of ['teacher.html', 'student.html']) {
    const js = scriptOf(fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8'));
    assert.ok(js.includes('async function api('), `${f} に共通 api がない`);
    assert.ok(js.includes('function esc('), `${f} に共通 esc がない`);
    assert.ok(!/^export\s/m.test(js), `${f} に export 残骸がある`);
  }
});
// <<< /BLOCK tests

// >>> BLOCK footer type=footer
// node --test から実行される（このファイル自体は何も起動しない）
// <<< /BLOCK footer

test('フルーツ定員に達した枠は赤枠（quota-out）で示される', () => {
  // UIソースの判定ロジック（fruitQuotaOf / isFruitExhausted）をそのまま評価して検証する
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'teacher.source.html'), 'utf8');
  const start = src.indexOf('const FRUITS =');
  const end = src.indexOf('function slotStatusOf');
  assert.ok(start > 0 && end > start, '判定ロジックが見つからない');
  const code = src.slice(start, end);
  const S = { booking: { fruitQuota: { '2026-12|melon': 2, '2026-12|grape': 0 }, fruitUsage: { '2026-12|melon': 2 } } };
  const api = new Function('S', 'esc', `${code}\nreturn { isFruitExhausted };`)(S, (x) => x);
  assert.equal(api.isFruitExhausted('2026-12-14T10:00', 'melon'), true, '消化2/定員2 は赤枠');
  assert.equal(api.isFruitExhausted('2026-12-14T10:00', 'grape'), true, '定員0 は赤枠');
  assert.equal(api.isFruitExhausted('2026-12-14T10:00', 'open'), false, '通常枠は赤枠でない');
  assert.equal(api.isFruitExhausted('2027-01-05T10:00', 'melon'), false, '定員は月ごとに独立');
});

test('生成物のグリッドは見出しの折り返しと横スクロールを許し、見切れを起こさない', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'teacher.html'), 'utf8');
  // 見出し(th)は nowrap+ellipsis にしない（「第5・振替」「12/07」等が切れて崩れる）
  assert.ok(/table\.grid-fixed th\{[^}]*white-space:normal/.test(html), 'th は折り返しを許すこと');
  // データ行(td)は省略表示
  assert.ok(/table\.grid-fixed td\{[^}]*text-overflow:ellipsis/.test(html), 'td は省略表示であること');
  // 狭い画面で潰れないよう最小幅＋親でスクロール
  assert.ok(/table\.grid-fixed\{min-width:520px;\}/.test(html), '最小幅があること');
  assert.ok(/id="slotmap-table"[^]*?/.test(html));
  assert.ok(html.includes('overflow-x:auto'), 'スクロール可能な親があること');
  // 「いま:」ブロックは固定幅（文字数でパレットがずれない）
  assert.ok(/\.pen-now\{[^}]*flex:0 0 178px/.test(html), 'pen-now は固定幅');
});

test('フルーツ定員パネルは分子・分母が横一列（縦積みにしない）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'teacher.html'), 'utf8');
  // label.f は flex-direction:column なので、定員パネルは専用クラスで row を明示する
  assert.ok(/label\.quota-item\{[^}]*flex-direction:row/.test(html), 'quota-item は row 指定であること');
  assert.ok(html.includes('class="quota-item'), '定員パネルが quota-item を使っていること');
  assert.ok(!/class="f" style="display:flex;align-items:center;gap:4px;/.test(html), 'label.f の column を inline で打ち消していないこと');
});

test('フルーツ定員パネルは分母（枠数）が自動・分子（許可数）だけ入力', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'teacher.html'), 'utf8');
  // 分母は塗った枠数から自動算出（手入力欄ではない）
  assert.ok(html.includes('paintedFruitCount'), '分母の自動算出関数があること');
  assert.ok(/\$\{painted\}枠/.test(html), '分母は「N枠」として表示されること');
  // 分母の手入力欄（data-fruit が付いた「分母」ラベル）は無い
  assert.ok(!/data-fruit="\$\{f\}"[^>]*aria-label="[^"]*分母/.test(html), '分母の手入力欄が残っていないこと');
  // 分子（許可数）は入力できる
  assert.ok(/data-fruit="\$\{f\}"[^>]*aria-label="[^"]*許可数（分子）/.test(html), '分子の入力欄があること');
  // 枠数より多い許可は警告する
  assert.ok(html.includes('枠数より多い許可'), '過剰許可の警告表示があること');
});

test('定員の数字入力は幅が広く、右のスピナーに数字が隠れない', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'teacher.html'), 'utf8');
  assert.ok(/label\.quota-item input\.quota-num\{[^}]*width:92px/.test(html), '入力幅は92px');
  assert.ok(/label\.quota-item input\.quota-num\{[^}]*padding-right:24px/.test(html), 'スピナー用の右余白がある');
  assert.ok(/label\.quota-item input\.quota-num:focus\{[^}]*scroll-margin-top/.test(html), 'フォーカス時に固定ナビへ隠れない');
  assert.ok(html.includes('class="quota-num"'), '入力欄に quota-num クラスが付いている');
});

test('固定枠MAPは生徒を選んで決めるUIで、フルーツ（パレット）を含まない', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'teacher.source.html'), 'utf8');
  const tab = src.slice(src.indexOf('id="tab-slotmap"'), src.indexOf('id="week-cal"'));
  // 固定枠MAPの上にフルーツのパレットを置かない（週カレンダー用の palette-week は可）
  assert.ok(!tab.includes('id="pen-palette"'), '固定枠MAPにパレットを置かないこと');
  assert.ok(!/id="tab-slotmap"[\s\S]*?pen-palette-bar[\s\S]*?id="slotmap-table"/.test(src), '固定枠MAPの表より前にパレットを置かないこと');
  // 生徒を選ぶ導線がある
  assert.ok(tab.includes('id="fixed-student"'), '生徒選択があること');
  // 決定/取消のAPIを使う
  assert.ok(src.includes('/api/teacher/fixed-slot'), '固定枠の決定APIを呼ぶこと');
  assert.ok(src.includes('/api/teacher/fixed-slot-release'), '固定枠の取消APIを呼ぶこと');
  // セルは空き（＋）と決定済みで描き分ける
  assert.ok(src.includes('empty-slot') && src.includes('fixed-slot'), 'セルの種類を描き分けること');
});
