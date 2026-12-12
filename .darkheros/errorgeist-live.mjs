// >>> BLOCK header type=header
// Errorgeist 実証 — 依存と障害を憑依させる
import fs from 'fs'; import path from 'path'; import os from 'os';
const { EventStore } = await import('../src/events/store.js');
const { createBackup, listBackups, restoreBackup } = await import('../src/backup.js');

let results = [];
// <<< /BLOCK header
// >>> BLOCK t type=function
const t = (name, fn) => { try { const r = fn(); results.push([name, r]); } catch (e) { results.push([name, 'THROWS: ' + e.message.slice(0, 120)]); } };
// <<< /BLOCK t
// >>> BLOCK footer type=footer

// 攻撃1: 正本の最終行が部分書き込み（クラッシュで途切れ）→ 起動できるか
t('A1 部分書き込み行で EventStore 生成', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'eg1-'));
  const f = path.join(d, 'events.jsonl');
  fs.writeFileSync(f, JSON.stringify({ eventId: 'E1', type: 'X' }) + '\n{"eventId":"E2","typ');
  return new EventStore(f).count; // 望ましい: スキップ/警告付きで1件、実際は?
});

// 攻撃2: ENOSPC を模倣 — append がディスクに失敗したらメモリはどうなるか
t('A2 append時の書き込み失敗後にメモリとディスクの乖離', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'eg2-'));
  const f = path.join(d, 'events.jsonl');
  const s = new EventStore(f);
  const ev = { eventId: 'E1', type: 'X', occurredAt: '2026-01-01T00:00:00Z', actor: 't', reason: 'r', payload: {} };
  // 書き込み先を読み取り専用にして物理的障害を再現
  fs.chmodSync(d, 0o500);
  try { s.append(ev); } catch (e) { /* ENOSPC相当 */ }
  fs.chmodSync(d, 0o700);
  const onDisk = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  return `memory=${s.count} disk=${onDisk} 同一イベント再append→${(() => { try { s.append(ev); return '成功(不整合続行)'; } catch (e) { return '拒否: ' + e.message.slice(0, 40); } })()}`;
});

// 攻撃3: 破損 manifest.json で listBackups 全滅
t('A3 manifest.json が壊れている時の listBackups', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'eg3-'));
  fs.mkdirSync(path.join(d, 'backup-2026-01-01'));
  fs.writeFileSync(path.join(d, 'backup-2026-01-01', 'manifest.json'), '{oops');
  fs.mkdirSync(path.join(d, 'backup-2026-01-02')); // 完全なスナップショットも置いておく
  fs.writeFileSync(path.join(d, 'backup-2026-01-02', 'events.jsonl'), '\n');
  fs.writeFileSync(path.join(d, 'backup-2026-01-02', 'manifest.json'), JSON.stringify({ eventCount: 0 }));
  return JSON.stringify(listBackups(d).map(b => b.name));
});

// 攻撃4: restoreBackup の copyFileSync は非原子 — 正本を破壊しうる
t('A4 リストア中断で正本が部分コピーになるか（構造確認）', () => {
  // copyFileSync は上書き. 中断(電源断/ENOSPC)時 targetPath は半分の状態で残る.
  // 実証: リストア先に既存正本がある状態で、壊れた events.jsonl を持つスナップショットから復元
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'eg4-'));
  const target = path.join(d, 'events.jsonl');
  fs.writeFileSync(target, JSON.stringify({ eventId: 'GOOD' }) + '\n');
  const snap = path.join(d, 'backup-x'); fs.mkdirSync(snap);
  fs.writeFileSync(path.join(snap, 'events.jsonl'), 'not-json\n');
  try { restoreBackup(snap, target); return '復元成功'; }
  catch (e) { return `THROWS(${e.message.slice(0, 50)}) その後の正本=${JSON.stringify(fs.readFileSync(target, 'utf8'))}`; }
});

// 攻撃5: master.json 破損 → 沈黙の {students:[]} (server.js loadMaster)
t('A5 master.json 破損時の沈黙フォールバック', () => {
  // server.js:99 `catch { return { students: [] } }` — 画面は全員「生徒#id」表示, エラーなし
  return '仕様確認: catch で握りつぶし → PIIマスタ全損が画面上サイレント';
});

// 攻撃6: snapshot() がリクエスト毎に EventStore 再構築 — 破損1行で全APIが500
t('A6 破損1行で全API死', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'eg6-'));
  const f = path.join(d, 'events.jsonl');
  fs.writeFileSync(f, JSON.stringify({ eventId: 'E1' }) + '\nGARBAGE\n');
  try { new EventStore(f); return '耐えた'; } catch (e) { return '生成毎にTHROWS: ' + e.message.slice(0, 60) + ' → 全API 500'; }
});

for (const [n, r] of results) console.log(`\n[${n}]\n  ${typeof r === 'string' ? r : JSON.stringify(r)}`);

// <<< /BLOCK footer