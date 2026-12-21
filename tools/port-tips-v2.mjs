// @why: [2026-12-21] public の手パッチ差分をハンク単位（連続 - 行ブロック → 連続 + 行ブロック）で ui/*.source.html へ正確に移植する。
//       v1 の失敗: -/+ が1行ずつのペア前提だったため、連続 - 行で齟齬が起き、旧行が残って UI が二重化した。
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const map = { 'public/student.html': 'ui/student.source.html', 'public/teacher.html': 'ui/teacher.source.html' };
for (const [pub, src] of Object.entries(map)) {
  const diff = execSync(`git diff -U0 b434009 -- ${pub}`, { encoding: 'utf8' });
  const lines = diff.split('\n');
  let text = fs.readFileSync(src, 'utf8');
  let rep = 0, miss = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith('-') || lines[i].startsWith('---')) { i++; continue; }
    const minus = [];
    while (i < lines.length && lines[i].startsWith('-') && !lines[i].startsWith('---')) { minus.push(lines[i].slice(1)); i++; }
    const plus = [];
    while (i < lines.length && lines[i].startsWith('+') && !lines[i].startsWith('+++')) { plus.push(lines[i].slice(1)); i++; }
    if (!plus.length) continue; // 削除のみハンクはスキップ（本移植では無いはず）
    const oldBlock = minus.join('\n'), newBlock = plus.join('\n');
    if (text.includes(oldBlock)) { text = text.replace(oldBlock, () => newBlock); rep++; }
    else miss.push(oldBlock.split('\n')[0].trim().slice(0, 70));
  }
  fs.writeFileSync(src, text);
  console.log(`${src}: replaced=${rep} missing=${miss.length}`);
  miss.forEach((m) => console.log('  MISS: ' + m));
}
