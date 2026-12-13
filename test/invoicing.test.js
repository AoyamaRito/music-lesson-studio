// >>> BLOCK header type=header
'use strict';
// テスト: 請求・入金・領収・CSV集計（§3.3）
// 各ケースでリプレイ同一性検証（同じイベント列 → 同じ状態）を行う。

const test = require('node:test');
const assert = require('node:assert');
const { EVENT_TYPES: ET } = require('../src/events/schema');
const { projectInvoicing, projectReceipts } = require('../src/projections/invoicing');
const { projectReports } = require('../src/projections/reports');

let seq = 0;
// <<< /BLOCK header
// >>> BLOCK ev type=function
function ev(type, payload, extra = {}) {
  return {
    eventId: `E${String(++seq).padStart(5, '0')}`,
    type,
    occurredAt: extra.at || '2025-05-20T10:00:00+09:00',
    actor: extra.actor || 'system',
    reason: extra.reason || 'テスト',
    payload,
    ...(extra.key ? { idempotencyKey: extra.key } : {}),
  };
}
// <<< /BLOCK ev

// >>> BLOCK replayStable type=function
/** リプレイ同一性: 同じイベント列からの再投影（ストア再読込相当）で同一状態になること */
function replayStable(project, events) {
  const snapshot = JSON.parse(JSON.stringify(events)); // JSONL ラウンドトリップ相当
  const a = project(events);
  const b = project(snapshot);
  assert.deepEqual(b, a, 'リプレイ同一性: 同じイベント列なら同じ状態');
  return a;
}
// <<< /BLOCK replayStable

// >>> BLOCK invoice type=function
function invoice(studentId, invoiceId, month, amount, extra = {}) {
  return ev(ET.INVOICE, { studentId, invoiceId, month, amount }, extra);
}
// <<< /BLOCK invoice
// >>> BLOCK footer type=footer

test('請求→入金→完済: 冪等（同一 providerTxId の二重入金を1回のみ反映）', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1', method: 'direct_debit' }),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1', method: 'direct_debit' }), // 再送
  ];
  const r = replayStable(projectInvoicing, events);
  assert.equal(r.byInvoice.INV1.status, 'paid');
  assert.equal(r.byInvoice.INV1.paidAmount, 10000);
  assert.equal(r.byInvoice.INV1.payments.length, 1);
});

test('部分入金 → 追加入金で完済', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 4000, providerTxId: 'TX1', method: 'convenience' }),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 6000, providerTxId: 'TX2', method: 'convenience' }),
  ];
  const r = replayStable(projectInvoicing, events);
  assert.equal(r.byInvoice.INV1.status, 'paid');
  assert.equal(r.byInvoice.INV1.paidAmount, 10000);
});

test('引落失敗→コンビニへ切替（Q-18: 失敗記録＋別 method の新 PAYMENT で履歴保持）', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 8000),
    ev(ET.PAYMENT_FAILED, { invoiceId: 'INV1' }, { at: '2025-06-02T09:00:00+09:00' }),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 8500, providerTxId: 'TX2', method: 'convenience' }, { at: '2025-06-03T09:00:00+09:00', reason: '手数料込みコンビニ払いへ切替' }),
  ];
  const r = replayStable(projectInvoicing, events);
  const inv = r.byInvoice.INV1;
  assert.equal(inv.failures.length, 1);
  assert.equal(inv.status, 'paid');
  assert.equal(inv.payments[0].method, 'convenience');
});

test('再請求（Q-17）: 元請求へ紐づく INVOICE_REBILL。二重再請求は無視', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.INVOICE_REBILL, { studentId: 'S1', invoiceId: 'INV1R', month: '2025-06', amount: 10000, rebillOf: 'INV1' }, { at: '2025-06-06T00:10:00+09:00', reason: '未払い停止解除後の再請求' }),
    ev(ET.INVOICE_REBILL, { studentId: 'S1', invoiceId: 'INV1R2', month: '2025-06', amount: 10000, rebillOf: 'INV1' }, { at: '2025-06-06T00:20:00+09:00', reason: '二重再請求（無視されるべき）' }),
  ];
  const r = replayStable(projectInvoicing, events);
  assert.deepEqual(r.byInvoice.INV1.rebills, ['INV1R']);
  assert.equal(r.byInvoice.INV1R.rebillOf, 'INV1');
  assert.equal(r.byInvoice.INV1R.kind, 'rebill');
  assert.equal(r.byInvoice.INV1R2, undefined, '同一月で未払い請求がある間の再請求は無視（二重請求防止）');
});

test('再請求への入金で完済後は、同月の追加請求が可能（月跨り二重防止の解除）', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.INVOICE_REBILL, { studentId: 'S1', invoiceId: 'INV1R', month: '2025-06', amount: 10000, rebillOf: 'INV1' }),
    ev(ET.PAYMENT, { invoiceId: 'INV1R', amount: 10000, providerTxId: 'TX1', method: 'card' }),
  ];
  const r = replayStable(projectInvoicing, events);
  assert.equal(r.byInvoice.INV1R.status, 'paid');
});

test('請求取消（INVOICE_CANCELLED）: 以後の入金は投影しない', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.INVOICE_CANCELLED, { invoiceId: 'INV1' }, { reason: '誤請求' }),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1', method: 'card' }),
  ];
  const r = replayStable(projectInvoicing, events);
  assert.equal(r.byInvoice.INV1.status, 'cancelled');
  assert.equal(r.byInvoice.INV1.paidAmount, 0);
});

test('領収書データ: 発行時点スナップショット＋部分返金との紐付け（Q-19/Q-22）', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1', method: 'card' }),
    ev(ET.RECEIPT_ISSUED, { receiptId: 'RC1', invoiceId: 'INV1', studentId: 'S1', amount: 10000 }, { at: '2025-06-01T12:00:00+09:00' }),
    // 部分返金（Q-19: invoiceId で元請求へ紐づけ）
    ev(ET.REFUND_REQUEST, { studentId: 'S1', refundId: 'RF1', providerTxId: 'TX1', invoiceId: 'INV1', amount: 3000 }, { reason: '学校都合の部分返金' }),
    ev(ET.REFUND_COMPLETE, { refundId: 'RF1', providerTxId: 'TX1' }),
    ev(ET.REFUND_COMPLETE, { refundId: 'RF1', providerTxId: 'TX1' }), // 再送（冪等）
  ];
  const r = replayStable(projectReceipts, events);
  const rc = r.byReceiptId.RC1;
  assert.equal(rc.snapshot.month, '2025-06');
  assert.equal(rc.snapshot.amount, 10000);
  assert.equal(rc.snapshot.studentId, 'S1'); // Q-22: 宛名は参照IDのみ（PII は刻まない）
  assert.equal(rc.refunds.length, 1, '再送でも紐付けは1件');
  assert.equal(rc.refunds[0].refundId, 'RF1');
  assert.equal(rc.refunds[0].amount, 3000);
});

test('取消済み請求の領収書は cancelled 連動', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.RECEIPT_ISSUED, { receiptId: 'RC1', invoiceId: 'INV1', studentId: 'S1', amount: 10000 }),
    ev(ET.INVOICE_CANCELLED, { invoiceId: 'INV1' }, { reason: '誤請求' }),
  ];
  const r = replayStable(projectReceipts, events);
  assert.equal(r.byReceiptId.RC1.cancelled, true);
});

test('CSV集計（projectReports）: 取消・返金含め数字とトレーサビリティ（T24）', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    invoice('S2', 'INV2', '2025-06', 8000),
    invoice('S3', 'INV3', '2025-07', 12000),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1', method: 'direct_debit' }),
    ev(ET.PAYMENT, { invoiceId: 'INV2', amount: 3000, providerTxId: 'TX2', method: 'convenience' }),
    ev(ET.INVOICE_CANCELLED, { invoiceId: 'INV3' }, { reason: '誤請求' }),
    ev(ET.RECEIPT_ISSUED, { receiptId: 'RC1', invoiceId: 'INV1', studentId: 'S1', amount: 10000 }),
    ev(ET.REFUND_REQUEST, { studentId: 'S2', refundId: 'RF1', providerTxId: 'TX2', invoiceId: 'INV2', amount: 3000 }),
    ev(ET.REFUND_COMPLETE, { refundId: 'RF1', providerTxId: 'TX2' }),
  ];
  const r = replayStable(projectReports, events);
  const jun = r.byMonth['2025-06'];
  assert.equal(jun.invoiceCount, 2);
  assert.equal(jun.issuedAmount, 18000);
  assert.equal(jun.paidAmount, 13000);
  assert.equal(jun.refundedAmount, 3000);
  assert.equal(jun.cancelledAmount, 0, 'INV3 は 2025-07 の取消');
  assert.equal(r.byMonth['2025-07'].cancelledAmount, 12000);
  assert.equal(jun.byMethod.direct_debit, 10000);
  assert.equal(jun.byMethod.convenience, 3000);

  // T24: 各数字から元の請求・決済へたどれる
  const tx = r.trace.byTxId.TX2;
  assert.equal(tx.invoiceId, 'INV2');
  assert.equal(r.trace.byRefundId.RF1.invoiceId, 'INV2');
  assert.deepEqual(r.trace.byRefundId.RF1.paymentTxIds, ['TX2'], '返金→元決済へたどれる（Q-19）');
  assert.equal(r.trace.byReceiptId.RC1.invoiceId, 'INV1');
  const inv1 = r.trace.byInvoiceId.INV1;
  assert.deepEqual(inv1.paymentTxIds, ['TX1']);
  assert.deepEqual(inv1.receiptIds, ['RC1']);
  assert.deepEqual(inv1.refundIds, []);
  // 集計行からもたどれる
  const row = jun.entries.find((e) => e.invoiceId === 'INV2');
  assert.deepEqual(row.paymentTxIds, ['TX2']);
  assert.deepEqual(row.refundIds, ['RF1']);
});

test('再請求→再請求への入金の集計とトレース（月別に元請求へ遡れる）', () => {
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    ev(ET.INVOICE_REBILL, { studentId: 'S1', invoiceId: 'INV1R', month: '2025-06', amount: 10000, rebillOf: 'INV1' }),
    ev(ET.PAYMENT, { invoiceId: 'INV1R', amount: 10000, providerTxId: 'TX9', method: 'card' }),
  ];
  const r = replayStable(projectReports, events);
  assert.equal(r.byMonth['2025-06'].paidAmount, 10000);
  assert.deepEqual(r.trace.byInvoiceId.INV1.rebills, ['INV1R']);
  assert.equal(r.trace.byInvoiceId.INV1R.rebillOf, 'INV1');
  assert.equal(r.trace.byTxId.TX9.invoiceId, 'INV1R');
});

// <<< /BLOCK footer
// >>> BLOCK mine type=module
// 精査で発見: 生徒画面の「請求・入金」タブが読む形と API の返す形が食い違っていた。
test('生徒本人の請求・入金履歴（getMyInvoice/getMyPayments）は表示に必要な形を返す', () => {
  const api = require('../src/api');
  const events = [
    invoice('S1', 'INV1', '2025-06', 10000),
    invoice('S2', 'INV2', '2025-06', 16000),
    ev(ET.PAYMENT, { invoiceId: 'INV1', amount: 10000, providerTxId: 'TX1', method: 'card' }),
  ];
  const store = {
    allEvents: () => events,
    append: () => { throw new Error('読み取り専用'); },
  };
  const inv = api.getMyInvoices(store, 'S1');
  assert.deepEqual(inv.invoices.map((i) => i.invoiceId), ['INV1'], '他人の請求は見えない');
  const i1 = inv.invoices[0];
  for (const k of ['invoiceId', 'month', 'amount', 'paidAmount', 'status']) assert.ok(k in i1, `${k} が無いと画面が描けない`);

  const pay = api.getMyPayments(store, 'S1');
  assert.equal(pay.payments.length, 1);
  assert.equal(pay.payments[0].amount, 10000);
  assert.equal(pay.payments[0].method, 'card');
  assert.match(pay.payments[0].paidOn, /^\d{4}-\d\d-\d\d$/);
  assert.equal(pay.payments[0].providerTxId, undefined, '決済TxIDは生徒に見せない');
  assert.equal(api.getMyPayments(store, 'S2').payments.length, 0, '他人の入金は見えない');
});
// <<< /BLOCK mine
