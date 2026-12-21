// >>> BLOCK header type=header
'use strict';
// Web Push 実送信（第2層: PWA プッシュ・速報・0円）。
// 購読は master.json の pushSubscriptions（PII マスタ分離方式A）。
// VAPID 鍵は data/vapid.json に自動生成・永続化（鍵なので gitignore 済み data/ 配下）。
// 送信失敗は記録のみで例外を投げない（通知失敗は予約・決済・残数を書き換えない）。

const fs = require('node:fs');
const path = require('node:path');
const webpush = require('web-push');

// <<< /BLOCK header
// >>> BLOCK vapidFile type=function
function vapidFile(dataDir) { return path.join(dataDir, 'vapid.json'); }
// <<< /BLOCK vapidFile

// >>> BLOCK loadVapid type=function
/** VAPID 鍵を読み、無ければ生成して保存する */
function loadVapid(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(vapidFile(dataDir), 'utf8'));
  } catch {
    const keys = webpush.generateVAPIDKeys();
    const v = { publicKey: keys.publicKey, privateKey: keys.privateKey, createdAt: new Date().toISOString() };
    fs.writeFileSync(vapidFile(dataDir), JSON.stringify(v, null, 2), 'utf8');
    return v;
  }
}

// >>> BLOCK publicKeyOf type=function
/** クライアントの pushManager.subscribe({applicationServerKey}) に渡す VAPID 公開鍵。
 *  2026-12-21 追加: これが無く、クライアントは鍵なしで subscribe しようとして必ず失敗していた。 */
function publicKeyOf(dataDir) { return loadVapid(dataDir).publicKey; }
// <<< /BLOCK publicKeyOf
// <<< /BLOCK loadVapid

// >>> BLOCK createPusher type=function
/**
 * pusher（dispatch.js の LAYER_SENDERS.push に注入する実送信関数）を作る。
 * @param {string} dataDir — data ディレクトリ（master.json と同じ場所）
 * @param {{masterPath?: string}} opts
 * @returns {async (job: {recipientId:string, title:string, body:string, url?:string}) => {ok:boolean, sent:number, failed:number, reason?:string}}
 */
function createPusher(dataDir, opts = {}) {
  const vapid = loadVapid(dataDir);
  webpush.setVapidDetails('mailto:teacher@example.test', vapid.publicKey, vapid.privateKey);
  const masterPath = opts.masterPath || path.join(dataDir, 'master.json');

  function subscriptionsOf(studentId) {
    try {
      const master = JSON.parse(fs.readFileSync(masterPath, 'utf8'));
      const sub = (master.pushSubscriptions || {})[studentId];
      return sub ? [sub] : [];
    } catch { return []; }
  }

  return async function pusher(job) {
    const subs = subscriptionsOf(job.recipientId);
    if (!subs.length) return { ok: true, sent: 0, failed: 0, reason: 'NO_SUBSCRIPTION' };
    const payload = JSON.stringify({ title: job.title, body: job.body, url: job.url || '/student' });
    let sent = 0, failed = 0;
    for (const s of subs) {
      try {
        await webpush.sendNotification(s, payload);
        sent++;
      } catch (e) {
        failed++;
        // 404/410 = 購読済み解除 → 購読を捨てる（次回から対象外）
        if (e.statusCode === 404 || e.statusCode === 410) {
          try {
            const master = JSON.parse(fs.readFileSync(masterPath, 'utf8'));
            const cur = (master.pushSubscriptions || {})[job.recipientId];
            if (cur && cur.endpoint === s.endpoint) { delete master.pushSubscriptions[job.recipientId]; fs.writeFileSync(masterPath, JSON.stringify(master, null, 2), 'utf8'); }
          } catch { /* 掃除失敗は無視 */ }
        }
      }
    }
    return { ok: failed === 0, sent, failed };
  };
}
// <<< /BLOCK createPusher
// >>> BLOCK footer type=footer

module.exports = { createPusher, loadVapid, publicKeyOf };

// <<< /BLOCK footer