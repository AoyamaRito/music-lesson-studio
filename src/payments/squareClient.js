// >>> BLOCK header type=header
'use strict';
// Square 決済連携の薄いラッパ（土台）。
// - checkout link 作成 / 決済取得 / webhook 署名検証 のインターフェースのみ。
// - API キーは環境変数 SQUARE_ACCESS_TOKEN から読む（ハードコード禁止）。
// - fetch は注入可能（テストでモックする。キーがなくても単体テストが通る）。

const crypto = require('crypto');

const DEFAULT_BASE_URL = process.env.SQUARE_ENVIRONMENT === 'production'
  ? 'https://connect.squareup.com'
  : 'https://connect.squareupsandbox.com'; // TODO(要確認): Square の公式ベースURL（sandbox/production）

// <<< /BLOCK header
// >>> BLOCK defaultFetch type=function
function defaultFetch(url, opts) {
  // Node 18+ のグローバル fetch。テストでは注入して置き換える。
  if (typeof fetch !== 'function') throw new Error('fetch が利用できません。注入してください');
  return fetch(url, opts);
}
// <<< /BLOCK defaultFetch

// >>> BLOCK SquareClient type=function
class SquareClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.accessToken] 既定: env SQUARE_ACCESS_TOKEN
   * @param {string} [opts.baseUrl]
   * @param {string} [opts.locationId] 既定: env SQUARE_LOCATION_ID
   * @param {Function} [opts.fetchImpl] fetch 互換関数（既定: グローバル fetch）
   */
  constructor(opts = {}) {
    this.accessToken = opts.accessToken ?? process.env.SQUARE_ACCESS_TOKEN ?? '';
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.locationId = opts.locationId ?? process.env.SQUARE_LOCATION_ID ?? '';
    this._fetch = opts.fetchImpl ?? defaultFetch;
  }

  _headers() {
    if (!this.accessToken) throw new Error('SQUARE_ACCESS_TOKEN が設定されていません');
    return {
      'Square-Version': '2024-10-17', // TODO(要確認): Square API バージョン
      'Authorization': `Bearer ${this.accessToken}`,
      'Content-Type': 'application/json',
    };
  }

  /**
   * チェックアウト（決済ページ）リンクを作成する。
   * Square Checkout API: POST /v2/checkout-links
   * TODO(要確認): リクエスト/レスポンスの正確なフィールド名
   * @param {object} input
   * @param {string} input.invoiceId 予約側と関連付ける請求ID（idempotency_key に流用）
   * @param {number} input.amount 金額（円。Square は最小通貨単位）
   * @param {string} [input.currency] 既定 JPY
   * @param {string} [input.referenceId] 予約ID等の参照
   * @returns {Promise<{checkoutUrl:string, checkoutId:string}>}
   */
  async createCheckoutLink({ invoiceId, amount, currency = 'JPY', referenceId }) {
    const res = await this._fetch(`${this.baseUrl}/v2/checkout-links`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({
        idempotency_key: invoiceId, // 冪等化は invoiceId で行う
        checkout: {
          order: {
            location_id: this.locationId,
            reference_id: referenceId ?? invoiceId,
            line_items: [{
              name: 'レッスン料', // TODO(要確認): 商品名の扱い
              quantity: '1',
              base_price_money: { amount, currency },
            }],
          },
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Square checkout 作成失敗: HTTP ${res.status} ${await res.text()}`);
    }
    const body = await res.json();
    return {
      checkoutUrl: body.checkout_link?.url ?? body.checkout?.checkout_page_url,
      checkoutId: body.checkout_link?.id ?? body.checkout?.id,
    };
  }

  /**
   * 決済を取得する。Square Payments API: GET /v2/payments/{payment_id}
   * TODO(要確認): レスポンスの status 値一覧（COMPLETED / CANCELED / FAILED 等）
   * @param {string} paymentId
   * @returns {Promise<{paymentId:string, status:string, amount:number, currency:string, referenceId?:string}>}
   */
  async getPayment(paymentId) {
    const res = await this._fetch(`${this.baseUrl}/v2/payments/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
      headers: this._headers(),
    });
    if (!res.ok) {
      throw new Error(`Square 決済取得失敗: HTTP ${res.status} ${await res.text()}`);
    }
    const p = res.json ? (await res.json())?.payment : undefined;
    return {
      paymentId: p.id,
      status: p.status,
      amount: p.amount_money?.amount,
      currency: p.amount_money?.currency,
      referenceId: p.reference_id,
    };
  }

  /**
   * webhook 署名検証。Square は notification URL + body の HMAC-SHA256 を
   * 'x-square-hmacsha256' ヘッダに base64 で付けてくる。
   * 仕様: https://developer.squareup.com/docs/webhooks/validate-request
   * @param {object} args
   * @param {string} args.signature 'x-square-hmacsha256' ヘッダの値
   * @param {string} args.rawBody 生のリクエストボディ文字列
   * @param {string} args.notificationUrl 登録した webhook URL
   * @param {string} [args.signatureKey] 既定: env SQUARE_WEBHOOK_SIGNATURE_KEY
   * @returns {boolean}
   */
  static verifyWebhookSignature({ signature, rawBody, notificationUrl, signatureKey }) {
    const key = signatureKey ?? process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
    if (!key || !signature || typeof rawBody !== 'string') return false;
    const expected = crypto
      .createHmac('sha256', key)
      .update(notificationUrl + rawBody)
      .digest('base64');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
}
// <<< /BLOCK SquareClient
// >>> BLOCK footer type=footer

module.exports = { SquareClient };

// <<< /BLOCK footer