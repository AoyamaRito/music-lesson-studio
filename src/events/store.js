// >>> BLOCK header type=header
'use strict';
// append-only JSONL イベントストア
// - 追加のみ。更新・削除・途中挿入は不可。
// - 全イベントに一意ID・発生時刻・操作者・理由。
// - 冪等キー（idempotencyKey: 決済事業者トランザクションID 等）対応。

const fs = require('fs');
const path = require('path');
const { validateEvent } = require('./schema');

// <<< /BLOCK header
// >>> BLOCK EventStore type=function
class EventStore {
  /**
   * @param {string} filePath JSONL ファイルパス
   */
  constructor(filePath) {
    this.filePath = filePath;
    this._events = [];
    this._byEventId = new Map();
    this._byIdempotencyKey = new Map();
    // @why: append 毎の mkdirSync は巨大ストアで線形劣化の原因（検収レポート穴#2）。
    //   ディレクトリ生成は起動時に1回だけ行う。
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fs.existsSync(filePath)) {
      for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        this._index(ev); // 読み込み時は再検証しない（正本を信頼）
      }
    }
  }

  _index(ev) {
    this._events.push(ev);
    this._byEventId.set(ev.eventId, ev);
    if (ev.idempotencyKey) this._byIdempotencyKey.set(ev.idempotencyKey, ev);
  }

  /**
   * イベントを1件追加する。検証済みのオブジェクトをそのまま返す。
   * @throws eventId 重複 / idempotencyKey 重複 / 検証失敗
   */
  append(ev) {
    validateEvent(ev);
    if (this._byEventId.has(ev.eventId)) {
      throw new Error(`eventId 重複: ${ev.eventId}`);
    }
    if (ev.idempotencyKey && this._byIdempotencyKey.has(ev.idempotencyKey)) {
      const first = this._byIdempotencyKey.get(ev.idempotencyKey);
      throw new Error(`冪等キー重複（二重付与防止）: key=${ev.idempotencyKey} 既存eventId=${first.eventId}`);
    }
    this._index(ev);
    fs.appendFileSync(this.filePath, JSON.stringify(ev) + '\n', 'utf8');
    return ev;
  }

  /** 正本の全イベント（発生順＝追加順） */
  allEvents() {
    return this._events.slice();
  }

  /** 指定型のみ */
  eventsOfType(type) {
    return this._events.filter((e) => e.type === type);
  }

  /** 読み取り専用件数 */
  get count() {
    return this._events.length;
  }
}
// <<< /BLOCK EventStore

// >>> BLOCK newEventId type=function
/** ID 生成（時間順ソート可能な簡易 ULID 風） */
function newEventId(now = Date.now()) {
  const t = now.toString(36).toUpperCase().padStart(10, '0');
  const r = Math.random().toString(36).slice(2, 12).toUpperCase().padEnd(12, '0');
  return `${t}${r}`;
}
// <<< /BLOCK newEventId
// >>> BLOCK footer type=footer

module.exports = { EventStore, newEventId };

// <<< /BLOCK footer