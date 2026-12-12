// >>> BLOCK header type=header
'use strict';
// バックアップ・リストア（§3.5: 自動バックアップと復旧手順は初期範囲）
// - イベント JSONL（正本）のスナップショットを作成・復元する。
// - バックアップ先パスは注入式（呼び出し側が指定。テスト・運用で差し替え可能）。
// - リストアは冪等: 同じバックアップから何度復元しても同じ JSONL になる（コピーのみ・追記しない）。
// - 再構築（プロジェクション）は src/projections/rebuild.js、復旧検知は src/recovery.js が担当。

const fs = require('fs');
const path = require('path');
const { EventStore } = require('./events/store');

// Q-33（保留）: バックアップの保存先・暗号化の鍵管理者（講師 か乙か）は未確定。
//   暗号化は本実装のスコープ外。平文 JSONL で保存するため、確定まで本番データは保存しないこと。

/** スナップショット1件分のディレクトリ名接頭辞 */
const BACKUP_PREFIX = 'backup-';

// <<< /BLOCK header
// >>> BLOCK createBackup type=function
/**
 * スナップショットを作成する。
 * @param {import('./events/store').EventStore} store 正本ストア
 * @param {string} backupDir バックアップ先ディレクトリ（注入式）
 * @param {{now?:Function}} opts
 * @returns {{dir:string, eventCount:number, manifestPath:string}}
 */
function createBackup(store, backupDir, opts = {}) {
  const now = opts.now || (() => new Date().toISOString());
  const ts = String(now()).replace(/[:.]/g, '-');
  const dir = path.join(backupDir, `${BACKUP_PREFIX}${ts}`);
  fs.mkdirSync(dir, { recursive: true });

  const events = store.allEvents();
  const body = events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), body, 'utf8');

  const manifest = {
    takenAt: now(),
    eventCount: events.length,
    sourcePath: store.filePath,
    // Q-33: 暗号化方式・鍵管理者が確定するまで null
    encryption: null,
  };
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { dir, eventCount: events.length, manifestPath };
}
// <<< /BLOCK createBackup

// >>> BLOCK listBackups type=function
/** バックアップ一覧（古い順） */
function listBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((n) => n.startsWith(BACKUP_PREFIX))
    .sort()
    .map((n) => {
      const dir = path.join(backupDir, n);
      let manifest = null;
      const mf = path.join(dir, 'manifest.json');
      // @why: 壊れた manifest 1件でリスト全体（正常なバックアップからの復旧も）が
      //   throw で全滅しない（レッドチーム指摘）。壊れは null 扱いでスキップ。
      if (fs.existsSync(mf)) {
        try { manifest = JSON.parse(fs.readFileSync(mf, 'utf8')); }
        catch { manifest = null; }
      }
      return { dir, name: n, manifest };
    });
}
// <<< /BLOCK listBackups

// >>> BLOCK restoreLatest type=function
/**
 * 最新のスナップショットから targetPath へリストアする。
 * 追記はせず上書きコピーのみ（部分復旧・マージはしない。正本の完全置換）。
 * @returns {{restoredFrom:string, eventCount:number, store:EventStore}}
 */
function restoreLatest(backupDir, targetPath) {
  const list = listBackups(backupDir);
  if (!list.length) throw new Error(`バックアップが存在しません: ${backupDir}`);
  const latest = list[list.length - 1];
  return restoreBackup(latest.dir, targetPath);
}
// <<< /BLOCK restoreLatest

// >>> BLOCK restoreBackup type=function
/**
 * 指定スナップショットから targetPath へリストアする。
 * @param {string} backupDir createBackup が返したスナップショットディレクトリ
 * @param {string} targetPath 復元先の正本 JSONL パス
 */
function restoreBackup(backupDir, targetPath) {
  const src = path.join(backupDir, 'events.jsonl');
  if (!fs.existsSync(src)) throw new Error(`スナップショットが壊れています: ${src}`);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(src, targetPath);
  const store = new EventStore(targetPath);
  const mf = path.join(backupDir, 'manifest.json');
  // @why: manifest 無し（バックアップ中のクラッシュで起こり得る）スナップショットを
  //   無検証で正本完全置換に使うと破壊的（レッドチーム指摘）。検証できないものは拒否する。
  if (!fs.existsSync(mf)) {
    throw new Error(`スナップショットに manifest が無いため検証できません: ${backupDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(mf, 'utf8'));
  if (manifest.eventCount !== store.count) {
    throw new Error(`スナップショット整合性エラー: manifest=${manifest.eventCount} 実際=${store.count}`);
  }
  return { restoredFrom: backupDir, eventCount: store.count, store };
}
// <<< /BLOCK restoreBackup
// >>> BLOCK footer type=footer

module.exports = { createBackup, restoreBackup, restoreLatest, listBackups, BACKUP_PREFIX };

// <<< /BLOCK footer