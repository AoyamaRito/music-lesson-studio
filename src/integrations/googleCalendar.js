'use strict';
// Google Calendar 一方向反映（仕様書ドラフト §3.4）。
// - 確定予約・変更・取消 を 教室カレンダーへ一方向反映（Google 側編集は取り込まない）。
// - fetch は注入可（実 API は叩かない。テストでモック）。
// - 反映失敗は GOOGLE_SYNC_FAILED（要確認イベント）として正本に記録し、後日再反映可。
//   予約・残数は一切書き換えない（記録のみ）。
// - 二重作成防止: 成功時に GOOGLE_SYNCED へ Google event ID を記録し、
//   既に googleEventId を持つ予約は再作成しない（再接続・再実行で冪等）。

const { EVENT_TYPES } = require('../events/schema');
const { newEventId: newEventIdSafe } = require('../events/store');

const DEFAULT_BASE_URL = 'https://www.googleapis.com/calendar/v3';

// <<< /BLOCK header
// >>> BLOCK defaultFetch type=function
function defaultFetch(url, opts) {
  if (typeof fetch !== 'function') throw new Error('fetch が利用できません。注入してください');
  return fetch(url, opts);
}
// <<< /BLOCK defaultFetch
// >>> BLOCK projectCalendarSync type=function
/**
 * 反映状態のプロジェクション（純粋関数・リプレイ可）。
 * 正本イベント列から「どの予約がどの Google event に対応するか」「要確認（失敗）一覧」を復元する。
 * @returns {{ synced: Map<string, {googleEventId, action, datetime, minutes}>, pending: Array<{reservationId, action, errorMessage, at}> }}
 */
function projectCalendarSync(events) {
  const synced = new Map(); // reservationId -> 最新の反映結果
  const pending = [];       // 未解消の反映失敗（要確認）
  for (const ev of events) {
    const p = ev.payload || {};
    if (ev.type === EVENT_TYPES.GOOGLE_SYNCED) {
      synced.set(p.reservationId, {
        googleEventId: p.googleEventId,
        action: p.action,
        datetime: p.datetime || null,
        minutes: p.minutes || null,
      });
      // 同一予約の失敗が後から解消された分は残す（履歴）。最新成功が正。
    } else if (ev.type === EVENT_TYPES.GOOGLE_SYNC_FAILED) {
      pending.push({ reservationId: p.reservationId, action: p.action, errorMessage: p.errorMessage, at: ev.occurredAt, eventId: ev.eventId });
    }
  }
  return { synced, pending };
}
// <<< /BLOCK projectCalendarSync
// >>> BLOCK GoogleCalendarSync type=function
class GoogleCalendarSync {
  /**
   * @param {object} opts
   * @param {object} opts.store EventStore（正本。GOOGLE_SYNCED / GOOGLE_SYNC_FAILED を記録する）
   * @param {string} [opts.accessToken] 既定: env GOOGLE_ACCESS_TOKEN
   * @param {string} [opts.calendarId] 教室カレンダーID（既定 'primary'）
   * @param {string} [opts.baseUrl]
   * @param {Function} [opts.fetchImpl] fetch 互換関数（テストで注入）
   */
  constructor(opts) {
    if (!opts || !opts.store) throw new Error('store が必要です');
    this.store = opts.store;
    this.accessToken = opts.accessToken ?? process.env.GOOGLE_ACCESS_TOKEN ?? '';
    this.calendarId = opts.calendarId ?? 'primary';
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this._fetch = opts.fetchImpl ?? defaultFetch;
  }

  _headers(extra = {}) {
    if (!this.accessToken) throw new Error('GOOGLE_ACCESS_TOKEN が設定されていません');
    return { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json', ...extra };
  }

  _eventUrl(googleEventId) {
    const cal = encodeURIComponent(this.calendarId);
    return googleEventId
      ? `${this.baseUrl}/calendars/${cal}/events/${encodeURIComponent(googleEventId)}`
      : `${this.baseUrl}/calendars/${cal}/events`;
  }

  /**
   * 予約の変更検出: 反映済み内容（datetime/minutes）と現在が違えば 'update'。
   */
  _neededAction(r, rec) {
    if (r.status === 'CONFIRMED') {
      if (!rec) return 'upsert';
      if (rec.datetime !== r.datetime || rec.minutes !== r.minutes) return 'update';
      return null; // 既に反映済み・内容一致 → 何もしない（再実行で二重作成しない）
    }
    if (r.status === 'CANCELLED' || r.status === 'CANCELLED_FEE') {
      return rec && rec.googleEventId ? 'delete' : null; // 未反映だった分は作る必要がない
    }
    return null; // 実施済み等は対象外
  }

  /**
   * 変更検出に使う反映済みスナップショットを正本へ刻む（datetime/minutes 付き）。
   */
  _recordSynced(reservationId, googleEventId, action, r, occurredAt) {
    return this.store.append({
      eventId: newEventIdSafe(),
      type: EVENT_TYPES.GOOGLE_SYNCED,
      occurredAt,
      actor: 'system',
      reason: `Google Calendar 反映成功 (${action})`,
      payload: {
        reservationId,
        googleEventId,
        action,
        // 変更検出用スナップショット（個人情報なし）
        datetime: r ? r.datetime : '',
        minutes: r ? r.minutes : 0,
      },
    });
  }

  _recordFailed(reservationId, action, errorMessage, occurredAt) {
    return this.store.append({
      eventId: newEventIdSafe(),
      type: EVENT_TYPES.GOOGLE_SYNC_FAILED,
      occurredAt,
      actor: 'system',
      reason: 'Google Calendar 反映失敗（要確認・再反映可）',
      payload: { reservationId, action, errorMessage: String(errorMessage).slice(0, 500) },
    });
  }

  /**
   * 1予約を反映する。失敗は throw せず要確認イベントとして記録して null を返す。
   * @returns {'created'|'updated'|'deleted'|'failed'|null} null=反映不要
   */
  async syncReservation(r, rec, occurredAt) {
    const action = this._neededAction(r, rec);
    if (!action) return null;
    const started = occurredAt || new Date().toISOString();
    try {
      if (action === 'upsert' || action === 'update') {
        const googleEventId = rec && rec.googleEventId;
        const body = JSON.stringify({
          summary: `レッスン (${r.minutes}分)`,
          description: `reservationId: ${r.reservationId}`,
          start: { dateTime: r.datetime },
          end: { dateTime: new Date(new Date(r.datetime).getTime() + r.minutes * 60000 + 9 * 3600 * 1000).toISOString().replace(/(\.000)?Z$/, '+09:00') },
        });
        const res = await this._fetch(this._eventUrl(googleEventId), {
          method: googleEventId ? 'PATCH' : 'POST',
          headers: this._headers(),
          body,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
        const ev = googleEventId ? { id: googleEventId } : await res.json();
        this._recordSynced(r.reservationId, ev.id, action === 'update' ? 'update' : 'upsert', r, started);
        return action === 'update' ? 'updated' : 'created';
      }
      // action === 'delete'
      const res = await this._fetch(this._eventUrl(rec.googleEventId), {
        method: 'DELETE',
        headers: this._headers(),
      });
      // 404/410（既に無い）は成功扱い = 冪等
      if (!res.ok && res.status !== 404 && res.status !== 410) {
        throw new Error(`HTTP ${res.status} ${await res.text()}`);
      }
      this._recordSynced(r.reservationId, rec.googleEventId, 'delete', r, started);
      return 'deleted';
    } catch (err) {
      this._recordFailed(r.reservationId, action, err.message, started);
      return 'failed';
    }
  }

  /**
   * 予約状態（projectBooking の state.reservations）全体を反映する。
   * 既に反映済みで内容が変わっていない予約は触らない（再実行で二重作成しない）。
   * @param {object} bookingState projectBooking の戻り値
   * @param {Array} [events] 既読の正本イベント列（省略時 store から取得）
   * @returns {Promise<{created, updated, deleted, failed, skipped}>}
   */
  async syncAll(bookingState, events) {
    const evs = events ?? this.store.allEvents();
    const { synced } = projectCalendarSync(evs);
    const summary = { created: 0, updated: 0, deleted: 0, failed: 0, skipped: 0 };
    for (const r of Object.values(bookingState.reservations)) {
      const rec = synced.get(r.reservationId);
      const action = this._neededAction(r, rec);
      if (!action) { summary.skipped++; continue; }
      const result = await this.syncReservation(r, rec);
      if (result === 'failed') { summary.failed++; summary.skipped++; }
      else summary[result]++;
    }
    return summary;
  }
}
// <<< /BLOCK GoogleCalendarSync
// >>> BLOCK footer type=footer

module.exports = { GoogleCalendarSync, projectCalendarSync, DEFAULT_BASE_URL };

// <<< /BLOCK footer
