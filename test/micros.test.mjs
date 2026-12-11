// >>> BLOCK header type=header
// @why: [2026-12-11] amaterasu-v10 チップ構成（src/micros/）の整合性テスト。
//   defineChip 4枚が wires/studio.wires で正しく繋がり、実イベント列を通すと既存の直接投影と同じ結果になること
//   （チップ経路＝既存関数経路の等価性）を検証する。改修時はこのテストがドメイン局所化の境界を守る。
// @tags: TEST, AMATERASU_V10, CHIP_EQUIVALENCE
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { verifyStudio, runStudioOnce, micros, wires } = require('../src/micros/index.mjs');
const { projectBooking } = require('../src/projections/booking.js');
const { projectInvoicing } = require('../src/projections/invoicing.js');
const { projectRemaining } = require('../src/projections/remaining.js');
const { EVENT_TYPES: ET } = require('../src/events/schema.js');

const NOW = '2025-05-20T10:00:00+09:00';

// <<< /BLOCK header
// >>> BLOCK sampleEvents type=function
function sampleEvents() {
  let n = 0;
  const ev = (type, payload) => ({
    eventId: `T${String(++n).padStart(4, '0')}`,
    type,
    occurredAt: '2025-05-01T09:00:00+09:00',
    actor: 'test',
    reason: 'チップテスト',
    payload,
  });
  return [
    ev(ET.ENROLL, { studentId: 's1', feeBasisId: 'fb1' }),
    ev(ET.INVOICE, { invoiceId: 'i1', studentId: 's1', month: '2025-05', amount: 12000 }),
    ev(ET.PAYMENT, { invoiceId: 'i1', providerTxId: 'tx1', amount: 12000 }),
  ];
}
// <<< /BLOCK sampleEvents
// >>> BLOCK footer type=footer

test('verifyStudio: 4チップの配線は静的検証を通る', () => {
  const v = verifyStudio();
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.equal(Object.keys(micros).length, 4);
  assert.ok(wires.length >= 3);
});

test('runStudioOnce: 空イベント列で completed・各投影の初期状態', async () => {
  const r = await runStudioOnce({ events: [], now: NOW });
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.invoices.byInvoice, {});
});

test('runStudioOnce: チップ経路と既存関数経路が等価', async () => {
  const events = sampleEvents();
  const r = await runStudioOnce({ events, now: NOW });
  assert.equal(r.valid, true);
  assert.deepEqual(r.booking, projectBooking(events));
  assert.deepEqual(r.invoices, projectInvoicing(events));
  assert.deepEqual(r.remaining, projectRemaining(events));
  const inv = r.invoices.byInvoice.i1;
  assert.equal(inv.status, 'paid');
  assert.equal(inv.paidAmount, 12000);
});

test('runStudioOnce: 壊れたイベントは valid=false・errors に名指し（FLT で落ちない）', async () => {
  const events = sampleEvents();
  events.push({ eventId: 'TBAD1', type: 'NOSUCH_TYPE', occurredAt: NOW, actor: 't', reason: 'r', payload: {} });
  const r = await runStudioOnce({ events, now: NOW });
  assert.equal(r.valid, false);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].eventId, 'TBAD1');
});

// <<< /BLOCK footer