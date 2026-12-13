'use strict';
// >>> BLOCK header type=header
// @why: [2026-12-13] Stripe の固定 Payment Link（サブスク）で集めた入金の取込を固定する。
//   ここが壊れると「払ったのに未払い」「二重入金」の両方が起きるので、冪等と突合を実測で担保する。
//   テストは CSV/JSON の両方、同じファイル2回流し、突合不能の未処理報告まで含める。
// @tags: SPEC, TEST, STRIPE, IMPORT
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// <<< /BLOCK header

// >>> BLOCK fixture type=function
// 取込は src の相対パスでデータを開くため、テストごとにプロセス環境を差し替える
function withData(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-stripe-'));
  const prev = process.env.MusicStudio_DATA;
  process.env.MusicStudio_DATA = dir;
  fs.writeFileSync(path.join(dir, 'master.json'), JSON.stringify({
    students: [
      { studentId: 'S1', name: 'サンプル 花子', email: 'hana@example.test', plan: '60分x月3回' },
      { studentId: 'S2', name: 'サンプル 太郎', email: 'taro@example.test', plan: '60分x月4回' },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
  const imp = require('../tools/stripe-import');
  const { EventStore } = require('../src/events/store');
  const { rebuildAll } = require('../src/projections/rebuild');
  const read = () => rebuildAll(new EventStore(path.join(dir, 'events.jsonl')).allEvents());
  const cleanup = () => {
    if (prev === undefined) delete process.env.MusicStudio_DATA; else process.env.MusicStudio_DATA = prev;
  };
  try { return fn({ dir, imp, read }); } finally { cleanup(); }
}

const CSV_HEADER = 'id,Amount,Currency,Created date (UTC),Status,Customer Email,client_reference_id';

function csv(...lines) { return [CSV_HEADER, ...lines].join('\n'); }
// <<< /BLOCK fixture

// >>> BLOCK parse type=module
test('CSV パース: 引用符・カンマ入り・ヘッダーの揺れを吸収する', () => {
  withData(({ imp }) => {
    const text = '"Payment ID","Amount","Currency","Created date (UTC)","Status","Customer Email","Description"\n'
      + '"pi_1","12000","jpy","2026-12-01 00:00:00","Paid","a@example.test","月謝, 12月分"\n';
    const rows = imp.normalize(text);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].row.id, 'pi_1');
    assert.equal(rows[0].row.amount, 12000);
    assert.equal(rows[0].row.status, 'paid');
    assert.match(rows[0].row.description, /月謝, 12月分/);
    assert.deepEqual(rows[0].problems, []);
  });
});

test('突合: client_reference_id が最優先、無ければメール、どちらも無ければ未処理', () => {
  withData(({ imp }) => {
    const students = [
      { studentId: 'S1', name: 'A', email: 'a@example.test' },
      { studentId: 'S2', name: 'B', email: 'b@example.test' },
    ];
    assert.equal(imp.resolveStudent({ reference: 'S1', email: 'b@example.test' }, students).student.studentId, 'S1', 'reference 優先');
    assert.equal(imp.resolveStudent({ reference: '', email: 'b@example.test' }, students).via, 'email');
    assert.equal(imp.resolveStudent({ reference: 'S9', email: 'unknown@example.test' }, students).student, null, '推測しない');
  });
});

test('月の判定は JST（UTC 12/31 23:30 は翌月1月になる）', () => {
  withData(({ imp }) => {
    assert.equal(imp.monthOfJst('2026-12-31 14:30:00'), '2026-12'); // 14:30Z = 23:30 JST
    assert.equal(imp.monthOfJst('2026-12-31 15:30:00'), '2027-01'); // 15:30Z = 翌0:30 JST
  });
});
// <<< /BLOCK parse

// >>> BLOCK apply type=module
test('取込: 請求を補完して入金を記録し、集計が入金済みになる', () => {
  withData(({ imp, read }) => {
    const rows = imp.normalize(csv('"pi_100","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"'));
    const r = imp.applyRows(rows);
    assert.equal(r.created, 1);
    assert.equal(r.duplicates, 0);
    const st = read();
    const inv = st.invoicing.byInvoice['INV-S1-2026-12'];
    assert.ok(inv, '請求が補完される');
    assert.equal(inv.paidAmount, 12000);
    assert.equal(inv.status, 'paid');
  });
});

test('冪等: 同じ CSV を2回流しても二重入金しない', () => {
  withData(({ imp, read }) => {
    const text = csv(
      '"pi_100","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"',
      '"pi_101","16000","jpy","2026-12-02 00:00:00","Paid","taro@example.test","S2"');
    const first = imp.applyRows(imp.normalize(text));
    assert.equal(first.created, 2);
    const second = imp.applyRows(imp.normalize(text));
    assert.equal(second.created, 0);
    assert.equal(second.duplicates, 2);
    const st = read();
    assert.equal(st.invoicing.byInvoice['INV-S1-2026-12'].paidAmount, 12000, '二重計上しない');
  });
});

test('過入金・既払いの請求には足さない（静かに壊さない）', () => {
  withData(({ imp }) => {
    imp.applyRows(imp.normalize(csv('"pi_100","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"')));
    // 同じ月に別の決済IDで再度12,000円 → 過入金になるので取り込まない
    const r = imp.applyRows(imp.normalize(csv('"pi_200","12000","jpy","2026-12-05 00:00:00","Paid","hana@example.test","S1"')));
    assert.equal(r.created, 0);
    assert.match(r.skipped[0].reason, /入金済み|過入金/);
  });
});

test('返金・失敗ステータスは自動反映しない（先生の判断に残す）', () => {
  withData(({ imp, read }) => {
    const r = imp.applyRows(imp.normalize(csv(
      '"pi_300","12000","jpy","2026-12-01 00:00:00","Refunded","hana@example.test","S1"',
      '"pi_301","12000","jpy","2026-12-01 00:00:00","Failed","hana@example.test","S1"')));
    assert.equal(r.created, 0);
    assert.equal(r.skipped.length, 2);
    assert.equal(Object.keys(read().invoicing.byInvoice).length, 0, 'イベントを作らない');
  });
});

test('突合できない行は取り込まずに報告する（推測で生徒に割り当てない）', () => {
  withData(({ imp }) => {
    const r = imp.applyRows(imp.normalize(csv('"pi_400","12000","jpy","2026-12-01 00:00:00","Paid","nobody@example.test",""')));
    assert.equal(r.created, 0);
    assert.equal(r.skipped.length, 1);
    assert.match(r.skipped[0].reason, /生徒を特定できない/);
  });
});

test('--dry-run はイベントを書かない', () => {
  withData(({ imp, read, dir }) => {
    const rows = imp.normalize(csv('"pi_500","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"'));
    const r = imp.applyRows(rows, { dryRun: true });
    assert.equal(r.created, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim(), '');
    assert.equal(Object.keys(read().invoicing.byInvoice).length, 0);
  });
});

test('JPY 以外は取り込まない（100倍ずれを防ぐ）', () => {
  withData(({ imp }) => {
    const r = imp.applyRows(imp.normalize(csv('"pi_600","120.00","usd","2026-12-01 00:00:00","Paid","hana@example.test","S1"')));
    assert.equal(r.created, 0);
    assert.match(r.skipped[0].reason, /JPY 以外/);
  });
});

test('JSON 形式（API エクスポート想定）も同じ経路で取り込める', () => {
  withData(({ imp, read }) => {
    const json = JSON.stringify([{ id: 'pi_700', amount: 12000, currency: 'jpy', created: '2026-12-01T00:00:00Z', status: 'paid', customer_email: 'hana@example.test', metadata: { student_id: 'S1' } }]);
    const r = imp.applyRows(imp.normalize(json));
    assert.equal(r.created, 1);
    assert.equal(read().invoicing.byInvoice['INV-S1-2026-12'].paidAmount, 12000);
  });
});
// <<< /BLOCK apply

// >>> BLOCK link type=module
test('支払いリンクは生徒ID入りで組み立てられ、未設定なら null（画面は壊れない）', () => {
  const stripePath = require.resolve('../src/stripe');
  delete require.cache[stripePath];
  process.env.STRIPE_LINK_STANDARD = 'https://buy.stripe.com/test_abc';
  process.env.STRIPE_LINK_PREMIUM = 'https://buy.stripe.com/test_xyz';
  try {
    const stripe = require('../src/stripe');
    const u = new URL(stripe.payLinkFor({ studentId: 'S1', plan: '60分x月3回' }));
    assert.equal(u.searchParams.get('client_reference_id'), 'S1', 'これが無いと入金と生徒が繋がらない');
    assert.match(stripe.payLinkFor({ studentId: 'S2', plan: '60分x月4回', payPlan: 'premium' }), /test_xyz/);
    assert.equal(stripe.planKeyOf({ plan: 'プレミアム80分' }), 'premium');
    assert.equal(stripe.planKeyOf({ plan: '60分x月3回' }), 'standard');    // 既定は standard（誤って高い請求をしない）
    delete process.env.STRIPE_LINK_STANDARD;
    delete require.cache[stripePath];
    const stripe2 = require('../src/stripe');
    assert.equal(stripe2.payLinkFor({ studentId: 'S1', plan: '60分x月3回' }), null);
  } finally {
    delete process.env.STRIPE_LINK_PREMIUM;
    delete require.cache[stripePath];
  }
});
// <<< /BLOCK link

// >>> BLOCK review type=module
// 精査で見つけた穴（同一ファイル内重複・0円・id欠落・プラン推測）を固定する
test('同一 CSV 内の同じ payment id は1件だけ入る（部分適用で落ちない）', () => {
  withData(({ imp, read }) => {
    const text = csv(
      '"pi_900","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"',
      '"pi_900","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"');
    const r = imp.applyRows(imp.normalize(text));
    assert.equal(r.created, 1);
    assert.equal(r.duplicates, 1);
    assert.equal(read().invoicing.byInvoice['INV-S1-2026-12'].paidAmount, 12000);
  });
});

test('0円・負の金額は取り込まない', () => {
  withData(({ imp }) => {
    const r = imp.applyRows(imp.normalize(csv(
      '"pi_910","0","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"',
      '"pi_911","-12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"')));
    assert.equal(r.created, 0);
    assert.equal(r.needsAttention, 2);
  });
});

test('id の無い行は取り込まない（providerTxId が stripe:undefined で潰れるのを防ぐ）', () => {
  withData(({ imp }) => {
    const json = JSON.stringify([
      { amount: 12000, currency: 'jpy', created: '2026-12-01T00:00:00Z', status: 'paid', metadata: { student_id: 'S1' } },
      { amount: 12000, currency: 'jpy', created: '2026-12-01T00:00:00Z', status: 'paid', metadata: { student_id: 'S1' } },
    ]);
    const r = imp.applyRows(imp.normalize(json));
    assert.equal(r.created, 0);
    assert.equal(r.needsAttention, 2);
  });
});

test('プラン推測: 自由文から金額を推測せず、明示（payPlan／プレミアム）だけ premium', () => {
  const stripePath = require.resolve('../src/stripe');
  process.env.STRIPE_LINK_STANDARD = 'https://buy.stripe.com/s';
  process.env.STRIPE_LINK_PREMIUM = 'https://buy.stripe.com/p';
  delete require.cache[stripePath];
  try {
    const stripe = require('../src/stripe');
    assert.equal(stripe.planKeyOf({ studentId: 'S2', plan: '60分x月4回' }), 'standard', '月4回を勝手に16,000にしない');
    assert.equal(stripe.planKeyOf({ studentId: 'S3', plan: '60分x月3回', payPlan: 'premium' }), 'premium');
    assert.equal(stripe.planKeyOf({ studentId: 'S4', plan: 'プレミアム80分' }), 'premium');
    assert.equal(stripe.planKeyOf(null), 'standard');
  } finally {
    delete process.env.STRIPE_LINK_STANDARD; delete process.env.STRIPE_LINK_PREMIUM;
    delete require.cache[stripePath];
  }
});
// <<< /BLOCK review

// >>> BLOCK rebill type=module
// 残穴2: 同月に再請求があると入金が入らない → 未入金の請求へ優先的に充てる
test('同月に再請求（未入金）があれば、その請求へ充てる', () => {
  withData(({ imp, read, dir }) => {
    imp.applyRows(imp.normalize(csv('"pi_a1","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"')));
    // 先生が同月の再請求を作る
    const { EventStore, newEventId } = require('../src/events/store');
    const { EVENT_TYPES } = require('../src/events/schema');
    const store = new EventStore(require('path').join(dir, 'events.jsonl'));
    store.append({ eventId: newEventId(), type: EVENT_TYPES.INVOICE_REBILL, occurredAt: new Date().toISOString(), actor: 'teacher', reason: '再請求', payload: { studentId: 'S1', invoiceId: 'INV-S1-2026-12-R', month: '2026-12', amount: 12000, rebillOf: 'INV-S1-2026-12' } });
    const r = imp.applyRows(imp.normalize(csv('"pi_a2","12000","jpy","2026-12-10 00:00:00","Paid","hana@example.test","S1"')));
    assert.equal(r.created, 1, '再請求分として入る');
    const st = read();
    assert.equal(st.invoicing.byInvoice['INV-S1-2026-12-R'].paidAmount, 12000);
  });
});

test('同月の請求が全て入金済みなら、黙って過入金にせず人へ回す', () => {
  withData(({ imp }) => {
    imp.applyRows(imp.normalize(csv('"pi_b1","12000","jpy","2026-12-01 00:00:00","Paid","hana@example.test","S1"')));
    const r = imp.applyRows(imp.normalize(csv('"pi_b2","12000","jpy","2026-12-20 00:00:00","Paid","hana@example.test","S1"')));
    assert.equal(r.created, 0);
    assert.equal(r.needsAttention, 1);
    assert.match(r.skipped[0].reason, /全て入金済み/);
  });
});

test('手動の紐付け（stripe-bind.json）で突合できる。推測ではなく対応表', () => {
  withData(({ imp, read, dir }) => {
    fs.writeFileSync(require('path').join(dir, 'stripe-bind.json'), JSON.stringify({ pi_c1: 'S2' }));
    const r = imp.applyRows(imp.normalize(csv('"pi_c1","16000","jpy","2026-12-01 00:00:00","Paid","other@example.test",""')));
    assert.equal(r.created, 1);
    assert.equal(r.needsAttention, 0);
    assert.equal(read().invoicing.byInvoice['INV-S2-2026-12'].paidAmount, 16000);
  });
});

test('支払いリンクに email を載せる（第二の突合キー）', () => {
  const stripePath = require.resolve('../src/stripe');
  process.env.STRIPE_LINK_STANDARD = 'https://buy.stripe.com/s';
  delete require.cache[stripePath];
  try {
    const stripe = require('../src/stripe');
    const u = new URL(stripe.payLinkFor({ studentId: 'S1', plan: '60分x月3回', email: 'Hana@Example.test' }));
    assert.equal(u.searchParams.get('prefilled_email'), 'Hana@Example.test');
  } finally { delete process.env.STRIPE_LINK_STANDARD; delete require.cache[stripePath]; }
});
// <<< /BLOCK rebill

// >>> BLOCK cli type=module
// --bind は `--bind x=S3` と `--bind=x=S3` の両方を受ける（片方だけだと黙って無視される）
test('CLI: --bind の2形式を解釈し、対応表に保存する', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-cli-'));
  fs.writeFileSync(path.join(dir, 'master.json'), JSON.stringify({ students: [{ studentId: 'S1', name: 'A' }] }));
  const { execFileSync } = require('node:child_process');
  const cli = path.join(__dirname, '..', 'tools', 'stripe-import.js');
  const env = { ...process.env, MusicStudio_DATA: dir };
  execFileSync('node', [cli, '--bind', 'pi_1=S1'], { env });
  execFileSync('node', [cli, '--bind=pi_2=S1'], { env });
  const map = JSON.parse(fs.readFileSync(path.join(dir, 'stripe-bind.json'), 'utf8'));
  assert.deepEqual(map, { pi_1: 'S1', pi_2: 'S1' });
});
// <<< /BLOCK cli
