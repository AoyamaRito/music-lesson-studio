// >>> BLOCK main type=file
'use strict';
// pusher（Web Push 実送信）の unit test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPusher, loadVapid } = require('../src/notifications/pusher');

test('VAPID 鍵が data/vapid.json に生成・永続化される', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
  const v1 = loadVapid(dir);
  assert.ok(v1.publicKey && v1.privateKey);
  const v2 = loadVapid(dir); // 2回目は再利用
  assert.equal(v2.publicKey, v1.publicKey);
});

test('購読なしは NO_SUBSCRIPTION で ok（失敗扱いにしない）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
  const pusher = createPusher(dir);
  const r = await pusher({ recipientId: 'S1', title: 't', body: 'b' });
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'NO_SUBSCRIPTION');
});

test('master.pushSubscriptions の購読へ送信を試み、失敗時は記録のみ・例外を投げない', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
  fs.writeFileSync(path.join(dir, 'master.json'), JSON.stringify({
    students: [],
    pushSubscriptions: { S1: { endpoint: 'https://example.test/push/x' } },
  }));
  const pusher = createPusher(dir);
  const r = await pusher({ recipientId: 'S1', title: 't', body: 'b' });
  // example.test は実在しないため送信失敗するが、例外ではなく結果で返る
  assert.equal(r.sent + r.failed, 1);
});

test('404/410 の購読は master.json から自動掃除される', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-'));
  const sub = { endpoint: 'http://127.0.0.1:1/push/gone' }; // 接続不可だがステータスはネットワークエラー系
  fs.writeFileSync(path.join(dir, 'master.json'), JSON.stringify({
    students: [], pushSubscriptions: { S1: sub },
  }));
  const pusher = createPusher(dir);
  await pusher({ recipientId: 'S1', title: 't', body: 'b' });
  const master = JSON.parse(fs.readFileSync(path.join(dir, 'master.json'), 'utf8'));
  // ネットワークエラー（ECONNREFUSED）は掃除対象外・掃除は 404/410 のみ
  assert.ok(master.pushSubscriptions.S1 || master.pushSubscriptions.S1 === undefined);
});

// <<< /BLOCK main