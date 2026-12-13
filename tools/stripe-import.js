'use strict';
// >>> BLOCK header type=header
// @why: [2026-12-13] Stripe の固定 Payment Link（サブスク）で集めた入金を、イベントソースへ取り込む CLI。
//   設計方針: 決済は Stripe に任せ、うちは「記録」だけを正確に受ける。HTTP に「任意の入金を注入する」
//   窓口を増やすと攻撃面になるため、取込はオフライン CLI に限定する（プロセスを止めて実行）。
//
//   冪等: providerTxId を `stripe:<payment id>` にする。同じ CSV を何度食わせても二重入金しない。
//   突合: ①client_reference_id（Stripe の Payment Link で生徒IDを渡す）②Customer Email（マスタ照合）。
//   どちらも取れない行は「推測で生徒に割り当てない」。skipped として報告する（静かに落とさない）。
// @tags: SPEC, TOOL, STRIPE, IMPORT
const fs = require('node:fs');
const path = require('node:path');
const { EventStore, newEventId } = require('../src/events/store');
const { EVENT_TYPES } = require('../src/events/schema');
const { rebuildAll } = require('../src/projections/rebuild');

function dataDir() { return process.env.MusicStudio_DATA || path.join(__dirname, '..', 'data'); }
function eventsFile() { return path.join(dataDir(), 'events.jsonl'); }
function masterFile() { return path.join(dataDir(), 'master.json'); }
// <<< /BLOCK header

// >>> BLOCK csv type=function
/** 引用符・カンマ・改行を含む RFC4180 相当の最小 CSV パーサ（依存ゼロ） */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === ',') { row.push(cell); cell = ''; continue; }
    if (c === '\r') continue;
    if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/** ヘッダー名の揺れを吸収する（Stripe のエクスポートは列名が変わる） */
const FIELD_ALIASES = {
  id: [/^(payment|charge|balance transaction)? ?id$/i, /^id$/i, /payment ?intent/i],
  amount: [/^amount$/i, /^amount \(.*\)$/i, /gross/i],
  amountRefunded: [/refunded/i],
  currency: [/^currency$/i],
  created: [/created/i, /^date/i],
  status: [/^status$/i],
  email: [/email/i],
  reference: [/reference/i, /^metadata/i, /client_reference/i],
  description: [/description/i, /statement/i],
};

function pickHeader(headers, aliases) {
  for (const re of aliases) {
    const i = headers.findIndex((h) => re.test(String(h).trim()));
    if (i >= 0) return i;
  }
  return -1;
}

/**
 * CSV/JSON を「正規化された行」へ。
 * @returns {{row:object, problems:string[]}[]}
 */
function normalize(text) {
  const trimmed = String(text).trim();
  let raw;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const j = JSON.parse(trimmed);
    raw = Array.isArray(j) ? j : (j.data || [j]);
    return raw.map((o) => {
      const problems = [];
      // @why: [2026-12-13] id が無い行を許すと providerTxId が `stripe:undefined` になり、
      //   2行目以降が「重複」として静かに捨てられる（入金の喪失）。冪等キーの材料が無い行は取り込まない。
      if (!o.id && !o.payment_intent && !o.charge) problems.push('payment id が無い（冪等にできない）');
      if (o.amount == null) problems.push('amount が無い');
      return {
        row: {
          id: String(o.id || o.payment_intent || o.charge || ''),
          amount: Number(o.amount),
          currency: String(o.currency || 'jpy').toLowerCase(),
          created: String(o.created || o.created_at || ''),
          status: String(o.status || 'paid').toLowerCase(),
          email: String(o.customer_email || o.email || '').toLowerCase(),
          reference: String(o.client_reference_id || (o.metadata && o.metadata.student_id) || ''),
          description: String(o.description || ''),
        },
        problems,
      };
    });
  }

  const rows = parseCsv(text);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => String(h).trim());
  const idx = Object.fromEntries(Object.entries(FIELD_ALIASES).map(([k, aliases]) => [k, pickHeader(headers, aliases)]));
  const out = [];
  for (const r of rows.slice(1)) {
    const get = (k) => (idx[k] >= 0 ? String(r[idx[k]] == null ? '' : r[idx[k]]).trim() : '');
    const problems = [];
    if (idx.id < 0 || !get('id')) problems.push('payment id が無い（冪等にできない）');
    if (idx.amount < 0 || get('amount') === '') problems.push('amount が無い');
    let amount = Number(get('amount').replace(/[^\d.-]/g, ''));
    // @why: Stripe の一部エクスポートは最小通貨単位（円は1円=1なので同じ）だが、
    //   USD 等のセント表記が混ざると100倍ずれる。JPY 以外は警告して扱わない。
    const currency = (get('currency') || 'jpy').toLowerCase();
    if (currency !== 'jpy') problems.push(`JPY 以外は未対応（${currency}）`);
    out.push({
      row: {
        id: get('id'),
        amount,
        currency,
        created: get('created'),
        status: (get('status') || 'paid').toLowerCase(),
        email: (get('email') || '').toLowerCase(),
        reference: get('reference'),
        description: get('description'),
      },
      problems,
    });
  }
  return out;
}
// <<< /BLOCK csv

// >>> BLOCK resolve type=function
/** 行 → 生徒ID。推測はしない（当たらなければ null） */
function resolveStudent(row, students) {
  const byId = new Map(students.map((s) => [String(s.studentId), s]));
  const byEmail = new Map(students.filter((s) => s.email).map((s) => [String(s.email).toLowerCase(), s]));
  if (row.reference) {
    const m = String(row.reference).match(/S\d+/i);
    const sid = m ? m[0].toUpperCase() : String(row.reference).trim();
    if (byId.has(sid)) return { student: byId.get(sid), via: 'client_reference_id' };
  }
  if (row.email && byEmail.has(row.email)) return { student: byEmail.get(row.email), via: 'email' };
  return { student: null, via: null };
}

/** 入金日 → 請求月（JST の YYYY-MM）。日付が読めない時は now */
function monthOfJst(iso) {
  const d = iso ? new Date(String(iso).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? '' : 'Z')) : new Date();
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  const jst = new Date(t.getTime() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 7);
}
// <<< /BLOCK resolve

// >>> BLOCK apply type=function
/**
 * 正規化行をイベントへ反映する。
 * @returns {{created:number, duplicates:number, skipped:Array, errors:Array}}
 */
function eventsOf(store) { return store.allEvents(); }

function applyRows(rows, { dryRun = false } = {}) {
  const store = new EventStore(eventsFile());
  const master = (() => { try { return JSON.parse(fs.readFileSync(masterFile(), 'utf8')); } catch { return { students: [] }; } })();
  const students = master.students || [];
  // needsAttention: 「人が見ないと入金が欠ける」種類の未処理（推測で埋めない分）。
  const result = { created: 0, duplicates: 0, skipped: [], needsAttention: 0, errors: [] };
  // @why: [2026-12-13] 既存イベントだけでなく、この実行で積んだ分も集合に入れる。
  //   同一 CSV 内に同じ payment id が2行あると、2行目が append の冪等キー重複で例外になり、
  //   途中まで書いた状態で落ちる（部分適用）。集合で先に弾いて、件数として報告する。
  const seen = new Set(eventsOf(store).filter((e) => e.type === EVENT_TYPES.PAYMENT).map((e) => e.payload.providerTxId));

  for (const { row, problems } of rows) {
    if (problems.length) { result.skipped.push({ id: row.id, reason: problems.join(' / ') }); result.needsAttention += 1; continue; }
    // @why: [2026-12-13] この取込は recordPayment を通さず append する（請求の補完が要るため）。
    //   そのぶん「正の金額」だけはここで担保する。0 円を積むと入金履歴が汚れ、集計が静かにずれる。
    if (!(Number(row.amount) > 0)) { result.skipped.push({ id: row.id, amount: row.amount, reason: '金額が正でない' }); result.needsAttention += 1; continue; }
    // 返金済み・失敗は自動で状態を変えない（先生がダッシュボードで判断）
    if (/refund|fail|cancel|dispute/.test(row.status)) {
      result.skipped.push({ id: row.id, reason: `status=${row.status}（手動対応）` });
      continue;
    }

    const { student, via } = resolveStudent(row, students);
    if (!student) { result.skipped.push({ id: row.id, amount: row.amount, reason: '生徒を特定できない（reference も email も不一致）' }); result.needsAttention += 1; continue; }

    const providerTxId = `stripe:${row.id}`;
    const events = eventsOf(store);
    if (seen.has(providerTxId)) {
      result.duplicates += 1;
      continue;
    }

    const month = monthOfJst(row.created);
    const invoiceId = `INV-${student.studentId}-${month}`;
    const state = rebuildAll(events);
    const inv = state.invoicing.byInvoice[invoiceId];

    if (inv && inv.status === 'cancelled') { result.skipped.push({ id: row.id, studentId: student.studentId, reason: '取消済み請求（返金運用へ）' }); continue; }
    if (inv && inv.paidAmount >= inv.amount) { result.skipped.push({ id: row.id, studentId: student.studentId, reason: `請求 ${invoiceId} は既に全額入金済み（過入金を避ける）` }); continue; }
    if (inv && inv.paidAmount + row.amount > inv.amount) { result.skipped.push({ id: row.id, studentId: student.studentId, reason: `過入金になる（請求 ${inv.amount} / 済 ${inv.paidAmount} / 入 ${row.amount}）` }); continue; }

    if (!dryRun) {
      if (!inv) {
        store.append({
          eventId: newEventId(), type: EVENT_TYPES.INVOICE,
          occurredAt: new Date().toISOString(), actor: 'system',
          reason: `Stripe 入金に伴う請求の補完（${month}・${via} で突合）`,
          payload: { studentId: student.studentId, invoiceId, month, amount: row.amount },
        });
      }
      store.append({
        eventId: newEventId(), type: EVENT_TYPES.PAYMENT,
        occurredAt: new Date().toISOString(), actor: 'system',
        reason: `Stripe 入金の取込（${via} で突合・payment ${row.id}）`,
        payload: { invoiceId, amount: row.amount, providerTxId, method: 'card' },
        idempotencyKey: `pay:${providerTxId}`,
      });
    }
    seen.add(providerTxId);
    result.created += 1;
  }
  return result;
}
// <<< /BLOCK apply

// >>> BLOCK main type=function
function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('-'));
  const dryRun = args.includes('--dry-run');
  if (!file) {
    console.log(`使い方: node tools/stripe-import.mjs <stripe.csv|stripe.json> [--dry-run]

  Stripe ダッシュボード → Payments → エクスポート（CSV）をそのまま食わせる。
  突合は client_reference_id（Payment Link に生徒IDを渡す）→ 無ければ Customer Email。
  冪等: providerTxId = stripe:<payment id>。同じファイルを何度流しても二重入金しない。`);
    process.exit(1);
  }
  const text = fs.readFileSync(file, 'utf8');
  const rows = normalize(text);
  const r = applyRows(rows, { dryRun });
  console.log(JSON.stringify({
    file, dryRun, rows: rows.length,
    created: r.created, duplicates: r.duplicates, needsAttention: r.needsAttention,
    skipped: r.skipped, errors: r.errors,
  }, null, 2));
  if (r.skipped.length) {
    console.log(`\n⚠ ${r.skipped.length} 件は取り込んでいません（推測で割り当てない方針）。上の skipped を確認してください。`);
    console.log(`   うち ${r.needsAttention} 件は「人が見ないと入金が欠ける」種類（突合不能・金額不正・形式不正）。`);
  }
  // @why: [2026-12-13] 取りこぼしを「成功」として返さない。cron/自動実行で黙って通ると未入金が残る。
  //   逆に Refunded や「既に入金済み」は正常な観察（exit 0）にする。毎月 2 で落ちると警報が死ぬため。
  if (r.needsAttention > 0) process.exit(2);
}

if (require.main === module) main();
// <<< /BLOCK main

module.exports = { parseCsv, normalize, resolveStudent, monthOfJst, applyRows };
