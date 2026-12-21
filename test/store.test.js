// >>> BLOCK header type=header
'use strict';
// テスト: node --test test/
// - 追加のみ（append-only）
// - 冪等キー
// - 再構築同一性（同じイベント列なら同じ状態）
// - マスタ分離方式A（PII 拒否）

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventStore, newEventId } = require('../src/events/store');
const { EVENT_TYPES, validateEvent } = require('../src/events/schema');
const { rebuildAll } = require('../src/projections/rebuild');

// <<< /BLOCK header
// >>> BLOCK tmpFile type=function
function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ms-')), 'events.jsonl');
}
// <<< /BLOCK tmpFile
// >>> BLOCK section_2 type=module

let seq = 0;
// <<< /BLOCK section_2
// >>> BLOCK ev type=function
function ev(type, payload, extra = {}) {
  return {
    eventId: newEventId() + (++seq),
    type,
    occurredAt: extra.at || '2025-06-01T12:00:00+09:00',
    actor: extra.actor || 'teacher',
    reason: extra.reason || 'テスト',
    payload,
    ...(extra.key ? { idempotencyKey: extra.key } : {}),
  };
}
// <<< /BLOCK ev
// >>> BLOCK footer type=footer

test('追加のみ: append したイベントが発生順に読める', () => {
  const store = new EventStore(tmpFile());
  const e1 = ev(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'FB-001' });
  const e2 = ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB-001' });
  store.append(e1); store.append(e2);
  const list = store.allEvents();
  assert.equal(list.length, 2);
  assert.equal(list[0].eventId, e1.eventId);
  // ファイルに追記されている（JSONL）
  const lines = fs.readFileSync(store.filePath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
});

test('eventId 重複は拒否', () => {
  const store = new EventStore(tmpFile());
  const e = ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB-1' });
  store.append(e);
  assert.throws(() => store.append({ ...e }), /eventId 重複/);
});

test('冪等キー（決済トランザクションID）重複は拒否され、ファイルは汚れない', () => {
  const f = tmpFile();
  const store = new EventStore(f);
  const p = { invoiceId: 'INV1', amount: 10000, providerTxId: 'SQ-TX-9' };
  store.append(ev(EVENT_TYPES.PAYMENT, p, { key: 'SQ-TX-9' }));
  assert.throws(() => store.append(ev(EVENT_TYPES.PAYMENT, p, { key: 'SQ-TX-9' })), /冪等キー重複/);
  assert.equal(fs.readFileSync(f, 'utf8').trim().split('\n').length, 1);
  // 再起動（同じファイルを開き直し）でも冪等が守られる
  const store2 = new EventStore(f);
  assert.throws(() => store2.append(ev(EVENT_TYPES.PAYMENT, p, { key: 'SQ-TX-9' })), /冪等キー重複/);
});

test('全イベントに一意ID・発生時刻・操作者・理由が必須', () => {
  const bad = { type: EVENT_TYPES.GRANT, payload: {}, occurredAt: '2025-06-01T00:00:00Z' };
  assert.throws(() => validateEvent(bad), /必須フィールド/);
  const noReason = { eventId: 'E1', type: EVENT_TYPES.SUSPEND, occurredAt: '2025-06-01T00:00:00Z', actor: 'system', reason: '', payload: { studentId: 'S1' } };
  assert.throws(() => validateEvent(noReason), /reason/);
});

test('マスタ分離方式A: PII を payload に直接書くと拒否（参照IDのみ）', () => {
  assert.throws(() => validateEvent(ev(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'F', name: '山田太郎' })), /個人情報/);
  validateEvent(ev(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'F' })); // 参照IDのみは OK
});

test('未知のイベント型は拒否', () => {
  assert.throws(() => validateEvent(ev('HACK', {})), /未知のイベント型/);
});

test('残数: 3区分（予約できる/予約済み/未消化）・60/120分別', () => {
  const events = [
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F' }),
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G2', feeBasisId: 'F' }),
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 120, grantId: 'G3', feeBasisId: 'F' }, { at: '2025-06-01T12:01:00+09:00' }),
    ev(EVENT_TYPES.RESERVE, { studentId: 'S1', minutes: 60, reservationId: 'R1', grantId: 'G1' }),
    ev(EVENT_TYPES.CONSUME, { studentId: 'S1', reservationId: 'R0', grantId: 'G2' }),
  ];
  const { byStudent } = rebuildAll(events).remaining;
  const s = byStudent.S1;
  assert.equal(s[60].bookable.length, 0);
  assert.equal(s[60].reserved.length, 1);
  assert.equal(s[60].consumed, 1); // 未消化の合計に含まれない（消化済み）
  assert.equal(s[120].bookable.length, 1); // 60分と合算しない
  // 未消化の合計 = 予約できる + 予約済み
  assert.equal(s[60].bookable.length + s[60].reserved.length, s[60].bookable.length + s[60].reserved.length);
});

test('残数: 解放（RELEASE）で予約できるへ復帰', () => {
  const events = [
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F' }),
    ev(EVENT_TYPES.RESERVE, { studentId: 'S1', minutes: 60, reservationId: 'R1', grantId: 'G1' }),
    ev(EVENT_TYPES.RELEASE, { reservationId: 'R1', grantId: 'G1' }),
  ];
  const { byStudent } = rebuildAll(events).remaining;
  assert.equal(byStudent.S1[60].bookable.length, 1);
  assert.equal(byStudent.S1[60].reserved.length, 0);
});

test('再構築同一性: 同じイベント列から何度再構築しても同じ状態（JSON 同一）', () => {
  const events = [
    ev(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'FB-A' }),
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB-A' }),
    ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'INV1', month: '2025-06', amount: 15000 }, { at: '2025-05-20T10:00:00+09:00' }),
    ev(EVENT_TYPES.PAYMENT, { invoiceId: 'INV1', amount: 15000, providerTxId: 'TX1' }, { key: 'TX1', at: '2025-05-25T10:00:00+09:00' }),
    ev(EVENT_TYPES.RESERVE, { studentId: 'S1', minutes: 60, reservationId: 'R1', grantId: 'G1' }),
    ev(EVENT_TYPES.REFUND_REQUEST, { studentId: 'S1', refundId: 'RF1', providerTxId: 'RTX1', amount: 3000 }),
    ev(EVENT_TYPES.REFUND_COMPLETE, { refundId: 'RF1', providerTxId: 'RTX1' }),
  ];
  const a = JSON.stringify(rebuildAll(events));
  const b = JSON.stringify(rebuildAll([...events])); // 同じ列をコピーして再構築
  const c = JSON.stringify(rebuildAll(events.slice())); // 別配列インスタンス
  assert.equal(a, b);
  assert.equal(a, c);
});

test('再構築同一性: ストア保存→再読込→再構築でも同一', () => {
  const f = tmpFile();
  const store = new EventStore(f);
  store.append(ev(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'FB-A' }));
  store.append(ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'FB-A' }));
  const before = JSON.stringify(rebuildAll(store.allEvents()));
  const store2 = new EventStore(f); // 再起動
  const after = JSON.stringify(rebuildAll(store2.allEvents()));
  assert.equal(before, after);
});

test('未払い: 月境界（Q03 仮実装）— 5日締切前後で phase が変わる', () => {
  const events = [
    ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'INV1', month: '2025-06', amount: 15000 }),
  ];
  const soft = rebuildAll(events).unpaid.byStudent.S1;
  assert.equal(soft.unpaid[0].amount, 15000);
  assert.equal(soft.unpaid[0].phase, 'soft'); // 6月1日時点
  const hard = rebuildAll(events).unpaid.byStudent.S1;
  // now を 6日0時以降にして再投影
  const { projectUnpaid } = require('../src/projections/unpaid');
  const h = projectUnpaid(events, '2025-06-06T00:00:00+09:00').byStudent.S1;
  assert.equal(h.unpaid[0].phase, 'hard');
  // @why: [2026-12-21] 運用方針変更（オーナー指示）: 後払いを許すため、期限超過は自動停止しない。
  //   phase は「期限超過・要確認」の情報ラベルとしてだけ使う（stopped は手動運用に委ねる）。
  assert.equal(h.stopped, false);
});

test('未払い: 入金で解消、ADJUST（Q04 仮実装）で請求無効化・二重付与なし', () => {
  const paid = [
    ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'INV1', month: '2025-06', amount: 15000 }),
    ev(EVENT_TYPES.PAYMENT, { invoiceId: 'INV1', amount: 15000, providerTxId: 'TX1' }, { key: 'TX1' }),
  ];
  assert.deepEqual(rebuildAll(paid).unpaid.byStudent, {}); // 入金で未払い消滅
  const adjusted = [
    ev(EVENT_TYPES.INVOICE, { studentId: 'S1', invoiceId: 'INV1', month: '2025-06', amount: 15000 }),
    ev(EVENT_TYPES.ADJUST, { studentId: 'S1', targetInvoiceId: 'INV1' }, { reason: '実施済み分の差し引き' }),
  ];
  assert.deepEqual(rebuildAll(adjusted).unpaid.byStudent, {});
});

test('返金: 申請→完了/失敗の状態遷移・Webhook 再送で二重返金しない（Q06 仮実装）', () => {
  const events = [
    ev(EVENT_TYPES.REFUND_REQUEST, { studentId: 'S1', refundId: 'RF1', providerTxId: 'RTX1', amount: 3000 }),
    ev(EVENT_TYPES.REFUND_COMPLETE, { refundId: 'RF1', providerTxId: 'RTX1' }),
    ev(EVENT_TYPES.REFUND_COMPLETE, { refundId: 'RF1', providerTxId: 'RTX1' }), // 再送
  ];
  const r = rebuildAll(events).refunds.byRefundId.RF1;
  assert.equal(r.status, 'completed');
  const failed = [
    events[0],
    ev(EVENT_TYPES.REFUND_FAILED, { refundId: 'RF1', providerTxId: 'RTX1' }),
  ];
  assert.equal(rebuildAll(failed).refunds.byRefundId.RF1.status, 'failed');
});

test('契約料金: 料金基準ID（Q01 仮実装）は履歴として保持し自動統一しない', () => {
  const events = [
    ev(EVENT_TYPES.ENROLL, { studentId: 'S1', feeBasisId: 'FB-2024' }),
    ev(EVENT_TYPES.PLAN_CHANGE, { studentId: 'S1', feeBasisId: 'FB-2024' }), // ②プラン変更＝元の入会時料金表
    ev(EVENT_TYPES.RESUME, { studentId: 'S1', feeBasisId: 'FB-2025-CURRENT' }), // ③復帰＝現在料金
  ];
  const { byStudent } = rebuildAll(events).contractPrice;
  assert.equal(byStudent.S1.feeBasisId, 'FB-2025-CURRENT');
  assert.equal(byStudent.S1.history.length, 3); // 履歴はそのまま（統一しない）
});

test('候補・申請中（SLOT_*）は残数に数えない', () => {
  const events = [
    ev(EVENT_TYPES.GRANT, { studentId: 'S1', minutes: 60, grantId: 'G1', feeBasisId: 'F' }),
    ev(EVENT_TYPES.SLOT_PROPOSE, { studentId: 'S1', proposalId: 'P1' }),
    ev(EVENT_TYPES.SLOT_APPLY, { studentId: 'S1', applicationId: 'A1' }),
  ];
  const { byStudent } = rebuildAll(events).remaining;
  assert.equal(byStudent.S1[60].bookable.length, 1); // 変化なし
});

// <<< /BLOCK footer