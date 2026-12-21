// >>> BLOCK projector type=module
// @why: UI-Asset 方式の projector。ui/*.source.html（BLOCK マーカー付き）を唯一の UI ソースとし、
//   public/{teacher,student}.html を生成する。共通部品（ui/shared/helpers.mjs）は export 接頭辞を剥がして
//   script ブロックへインライン展開する。改修は ui/ 配下のみに行い、`node ui/projector.mjs` で再生成する。
// @tags: UI_ASSET, PROJECTOR, SOURCE_TO_PUBLIC, MUSIC_LESSON_STUDIO
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const UI_DIR = path.dirname(__filename);
const PUBLIC_DIR = path.join(UI_DIR, '..', 'public');

// >>> BLOCK parseBlocks type=function
/** BLOCK マーカー（<!-- >>> BLOCK name type=t --> ... <!-- <<< /BLOCK name -->）で区切られた本文を抽出する */
function parseBlocks(sourceText) {
  const blocks = {};
  // @why: [2026-12-21] ソースが CRLF でチェックアウトされても parse できるよう改行を \r?\n に許容（LF 固定だと missing block になる）
  const re = /<!--\s*>>>\s*BLOCK\s+([\w.-]+)[^\n]*-->\r?\n([\s\S]*?)<!--\s*<<<\s*\/BLOCK\s+\1\s*-->/g;
  for (const [, name, body] of sourceText.matchAll(re)) blocks[name] = body;
  return blocks;
}
// <<< /BLOCK parseBlocks

// >>> BLOCK inlineHelpers type=function
/** script 本文に書かれた export 宣言を剥がし、ブラウザインライン module としてそのまま動く形にする */
function stripExports(jsText) {
  return jsText.replace(/^export\s+(?=(const|let|var|function|class|async)\b)/gm, '');
}
// <<< /BLOCK inlineHelpers

// >>> BLOCK projectPage type=function
/** 1画面分のソースブロックから配信用 HTML を組み立てる。SHARED-HELPERS マーカー位置へ
 *   共通部品（ui/shared/helpers.mjs の helpers ブロック）をインライン展開する（マーカーは出力に残さない） */
function projectPage({ source, title }) {
  const b = parseBlocks(source);
  for (const required of ['style', 'markup', 'script']) {
    if (!b[required]) throw new Error(`missing block: ${required} (${source.length} bytes)`);
  }
  const sharedFile = fs.readFileSync(path.join(UI_DIR, 'shared', 'helpers.mjs'), 'utf8');
  const shared = stripExports(sharedFile
    .match(/\/\/\s*>>>\s*BLOCK helpers[^\n]*\n([\s\S]*?)\/\/ <<< \/BLOCK helpers/)[1].trim());
  const script = stripExports(
    b.script
      .replace('/* >>> SHARED-HELPERS */', () => shared)
      .replace(/\/\*\s*>>>\s*BLOCK[^\n]*\*\//g, '')
      .replace(/\/\*\s*<<<\s*\/BLOCK[^\n]*\*\//g, '')
      .trim(),
  );
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${b.style.trimEnd()}
</style>
</head>
<body>
${b.markup.trimEnd()}
<script type="module">
${script.trimEnd()}
</script>
</body>
</html>
`;
}
// <<< /BLOCK projectPage

// >>> BLOCK projectAll type=function
const PAGES = [
  { sourceFile: 'teacher.source.html', outFile: 'teacher.html', title: '講師 先生画面 — 音楽教室アプリ' },
  { sourceFile: 'student.source.html', outFile: 'student.html', title: 'Music Lesson Studio 生徒画面' },
];

/** 全画面を ui/ → public/ へ生成する。書き込み結果（ファイル名とバイト数）を返す */
function projectAll({ write = true } = {}) {
  return PAGES.map((p) => {
    const source = fs.readFileSync(path.join(UI_DIR, p.sourceFile), 'utf8');
    const html = projectPage({ source, title: p.title });
    if (html.includes('>>> BLOCK')) throw new Error(`unresolved marker in ${p.outFile}`);
    if (write) fs.writeFileSync(path.join(PUBLIC_DIR, p.outFile), html);
    return { outFile: p.outFile, bytes: Buffer.byteLength(html) };
  });
}
// <<< /BLOCK projectAll

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  for (const r of projectAll()) console.log(`projected: public/${r.outFile} (${r.bytes} bytes)`);
}

export { parseBlocks, stripExports, projectPage, projectAll };
// <<< /BLOCK projector
