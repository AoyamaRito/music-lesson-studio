// >>> BLOCK header type=header
'use strict';
// Square 決済連携（土台）の単体テスト。ネットワーク呼び出しは行わない（fetch をモック）。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventStore } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const { SquareClient } = require('../src/payments/squareClient');
const { recordPayment, recordRefundRequest, recordRefundComplete } = require('../src/payments/record');

// <<< /BLOCK header
// >>> BLOCK tmpStore type=function
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-pay-'));
  return new EventStore(path.join(dir, 'events.jsonl'));
}
// <<< /BLOCK tmpStore

// >>> BLOCK mockFetch type=function
function mockFetch(respond) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return respond(url, opts);
  };
  fn.calls = calls;
  return fn;
}
// <<< /BLOCK mockFetch
// >>> BLOCK footer type=footer

// --- squareClient ---

test('createCheckoutLink: fetch を注入して checkout URL を取得できる', async () => {
  const fetchImpl = mockFetch(() => ({
    ok: true,
    json: async () => ({ checkout_link: { id: 'ck_1', url: 'https://square.link/u/test' } }),
  }));
  const client = new SquareClient({
    accessToken: 'TEST_TOKEN',
    locationId: 'LOC_1',
    baseUrl: 'https://example.test',
    fetchImpl,
  });
  const r = await client.createCheckoutLink({ invoiceId: 'inv_1', amount: 5000 });
  assert.strictEqual(r.checkoutUrl, 'https://square.link/u/test');
  assert.strictEqual(r.checkoutId, 'ck_1');
  assert.strictEqual(fetchImpl.calls.length, 1);
  assert.ok(fetchImpl.calls[0].url.startsWith('https://example.test/v2/checkout-links'));
  const body = JSON.parse(fetchImpl.calls[0].opts.body);
  assert.strictEqual(body.idempotency_key, 'inv_1'); // 冪等キーは invoiceId
  assert.strictEqual(body.checkout.order.line_items[0].base_price_money.amount, 5000);
});

test('createCheckoutLink: API エラー時に throw する', async () => {
  const client = new SquareClient({
    accessToken: 'TEST_TOKEN', baseUrl: 'https://example.test',
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }),
  });
  await assert.rejects(() => client.createCheckoutLink({ invoiceId: 'inv_1', amount: 1 }), /401/);
});

test('createCheckoutLink: キー未設定時はエラー（ネットワークに触れない）', async () => {
  const client = new SquareClient({ baseUrl: 'https://example.test', fetchImpl: async () => { throw new Error('呼ばれるはずがない'); } });
  await assert.rejects(() => client.createCheckoutLink({ invoiceId: 'inv_1', amount: 1 }), /SQUARE_ACCESS_TOKEN/);
});

test('getPayment: 決済取得を正規化して返す', async () => {
  const fetchImpl = mockFetch((url) => ({
    ok: true,
    json: async () => ({
      payment: {
        id: 'pay_1', status: 'COMPLETED',
        amount_money: { amount: 5000, currency: 'JPY' },
        reference_id: 'inv_1',
      },
    }),
  }));
  const client = new SquareClient({ accessToken: 'T', baseUrl: 'https://example.test', fetchImpl });
  const p = await client.getPayment('pay_1');
  assert.strictEqual(p.status, 'COMPLETED');
  assert.strictEqual(p.amount, 5000);
  assert.strictEqual(p.referenceId, 'inv_1');
  assert.ok(fetchImpl.calls[0].url.endsWith('/v2/payments/pay_1'));
});

// --- webhook 署名検証 ---

test('webhook 署名検証: 正しい署名は true、改ざんは false', () => {
  const crypto = require('node:crypto');
  const key = 'test-signature-key';
  const rawBody = JSON.stringify({ type: 'payment.updated' });
  const url = 'https://example.com/webhooks/square';
  const signature = crypto.createHmac('sha256', key).update(url + rawBody).digest('base64');

  assert.strictEqual(SquareClient.verifyWebhookSignature({ signature, rawBody, notificationUrl: url, signatureKey: key }), true);
  assert.strictEqual(SquareClient.verifyWebhookSignature({ signature: 'AAAA' + signature.slice(4), rawBody, notificationUrl: url, signatureKey: key }), false);
  assert.strictEqual(SquareClient.verifyWebhookSignature({ signature, rawBody: rawBody + ' ', notificationUrl: url, signatureKey: key }), false);
  // キーやヘッダが欠けた場合も false（throw しない）
  assert.strictEqual(SquareClient.verifyWebhookSignature({ signature: '', rawBody, notificationUrl: url, signatureKey: key }), false);
  assert.strictEqual(SquareClient.verifyWebhookSignature({ signature, rawBody, notificationUrl: url, signatureKey: '' }), false);
});

// --- record.js: 冪等性・二重防止 ---

test('PAYMENT 記録: 同一 providerTxId の二重記録は拒否される（冪等）', () => {
  const store = tmpStore();
  recordPayment(store, { invoiceId: 'inv_1', amount: 5000, providerTxId: 'SQ_TX_1' });
  assert.throws(
    () => recordPayment(store, { invoiceId: 'inv_1', amount: 5000, providerTxId: 'SQ_TX_1' }),
    /冪等キー重複/,
  );
  assert.strictEqual(store.eventsOfType(EVENT_TYPES.PAYMENT).length, 1);
});

test('REFUND: 同一 refundId の二重申請・二重完了は拒否される', () => {
  const store = tmpStore();
  recordRefundRequest(store, { studentId: 'S1', refundId: 'rf_1', providerTxId: 'SQ_TX_1' });
  assert.throws(
    () => recordRefundRequest(store, { studentId: 'S1', refundId: 'rf_1', providerTxId: 'SQ_TX_1' }),
    /冪等キー重複/,
  );
  recordRefundComplete(store, { refundId: 'rf_1', providerTxId: 'SQ_TX_1' });
  assert.throws(
    () => recordRefundComplete(store, { refundId: 'rf_1', providerTxId: 'SQ_TX_1' }),
    /冪等キー重複/,
  );
  assert.strictEqual(store.eventsOfType(EVENT_TYPES.REFUND_COMPLETE).length, 1);
});

test('recordPayment: ストアの append 規約（schema 検証・JSONL 永続化）を守る', () => {
  const store = tmpStore();
  const ev = recordPayment(store, { invoiceId: 'inv_2', amount: 3000, providerTxId: 'SQ_TX_2', reason: '体験レッスン入金', occurredAt: '2026-02-01T00:00:00Z' });
  assert.strictEqual(ev.type, EVENT_TYPES.PAYMENT);
  assert.strictEqual(ev.actor, 'system');
  assert.strictEqual(ev.reason, '体験レッスン入金');
  // 再読込しても同じ内容が復元される（JSONL に永続化されている）
  const reloaded = new EventStore(store.filePath);
  assert.strictEqual(reloaded.eventsOfType(EVENT_TYPES.PAYMENT)[0].payload.invoiceId, 'inv_2');
  // 必須 payload 欠落は schema 検証で拒否
  assert.throws(() => recordPayment(store, { invoiceId: 'inv_3', amount: '大量', providerTxId: 'SQ_TX_3' }));
});

// <<< /BLOCK footer