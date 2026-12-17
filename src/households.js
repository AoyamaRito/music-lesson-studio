'use strict';
// >>> BLOCK header type=module
// @why: [2026-12-13] 決済（Square 前提）の正は「支払者＝保護者」に置く。生徒単位に顧客を作ると、
//   兄弟で同じカードを二重登録し、解約時に片方だけ残る（実運用で必ず起きる）。
//   ここは外部APIを叩かない純粋な層。外部ID（squareCustomerId 等）を「置く場所」と、
//   「その入金は誰の請求か」を決める規則だけを持つ。
//   決定性: 移行（guardian 文字列 → household）は何度流しても同じ結果になる（冪等）。
// @tags: SPEC, HOUSEHOLD, PAYMENT
const crypto = require('node:crypto');
// <<< /BLOCK header

// >>> BLOCK ensure type=function
/**
 * マスタに households を用意する（無ければ既存の guardian 文字列から作る）。
 * @why: 同じ guardian 文字列＝同じ支払者とみなす（自由文しか無い既存データからの最小の移行）。
 *   IDは文字列から決定的に作る（`H-<8桁>`）。並び順に依存せず、再実行しても増えない。
 * @returns {households: Array, created: number}
 */
function ensureHouseholds(master) {
  if (!master || typeof master !== 'object') throw new Error('master が必要');
  const students = Array.isArray(master.students) ? master.students : [];
  const households = Array.isArray(master.households) ? master.households : [];
  const byId = new Map(households.map((h) => [h.householdId, h]));

  // 既存 households の students を信頼しつつ、未所属の生徒を拾う
  const assigned = new Set();
  for (const h of households) for (const sid of h.students || []) assigned.add(sid);

  let created = 0;
  for (const s of students) {
    if (!s || !s.studentId || assigned.has(s.studentId)) continue;
    const g = String(s.guardian || '').trim();
    if (!g) continue; // 保護者不明は未所属のまま（推測で作らない）
    const id = 'H-' + crypto.createHash('sha256').update(g).digest('hex').slice(0, 8);
    let h = byId.get(id);
    if (!h) {
      h = { householdId: id, name: g, squareCustomerId: null, email: null, cardOnFileId: null, students: [] };
      byId.set(id, h);
      households.push(h);
      created += 1;
    }
    h.students = [...(h.students || []), s.studentId];
    assigned.add(s.studentId);
  }
  master.households = households;
  return { households, created };
}

/** 生徒 → 所属する household（無ければ null） */
function householdOf(master, studentId) {
  ensureHouseholds(master);
  return master.households.find((h) => (h.students || []).includes(studentId)) || null;
}

/** household → 生徒IDの配列 */
function studentsOf(master, householdId) {
  ensureHouseholds(master);
  const h = master.households.find((x) => x.householdId === householdId);
  return h ? [...(h.students || [])] : [];
}

/** 外部IDの紐付け。同じ値の再設定は成功（冪等）、別の値への上書きは拒否（事故防止） */
function bindExternalId(master, householdId, field, value) {
  if (!['squareCustomerId', 'cardOnFileId', 'email'].includes(field)) throw new Error(`未対応のフィールド: ${field}`);
  ensureHouseholds(master);
  const h = master.households.find((x) => x.householdId === householdId);
  if (!h) throw new Error(`household が存在しない: ${householdId}`);
  const cur = h[field];
  if (cur && cur !== value) throw new Error(`既に別の値が入っている（${field}）: ${cur} → ${value}`);
  h[field] = value;
  return h;
}
// <<< /BLOCK ensure

// >>> BLOCK target type=function
/**
 * 「この入金は誰の請求か」を決める。
 * @why: 兄弟がいる household では、保護者の1回の支払いを**どちらの生徒に充てるか決められない**。
 *   ここで推測すると片方の請求が未入金のまま残り、もう片方が過入金になる（どちらも事故）。
 *   したがって「household の生徒が1人」のときだけ自動で決め、複数なら ambiguous を返して人に渡す。
 * @returns {{studentId:string, via:string}|{ambiguous:string[]}|null}
 */
function paymentTargetFor(master, { reference, email } = {}) {
  ensureHouseholds(master);
  const students = Array.isArray(master.students) ? master.students : [];
  const byStudentId = new Map(students.map((s) => [String(s.studentId), s]));
  const byStudentEmail = new Map(students.filter((s) => s.email).map((s) => [String(s.email).toLowerCase(), s]));

  // ① reference_id に生徒ID（inv:S1:... / resv:R-S1-... など）→ 決定的
  if (reference) {
    const m = String(reference).match(/S\d+/i);
    if (m && byStudentId.has(m[0].toUpperCase())) return { studentId: m[0].toUpperCase(), via: 'reference' };
  }
  // ② 生徒本人のメール
  if (email && byStudentEmail.has(String(email).toLowerCase())) {
    const s = byStudentEmail.get(String(email).toLowerCase());
    return { studentId: s.studentId, via: 'student_email' };
  }
  // ③ 保護者のメール → household の生徒
  if (email) {
    const h = master.households.find((x) => x.email && String(x.email).toLowerCase() === String(email).toLowerCase());
    if (h) {
      const sids = h.students || [];
      if (sids.length === 1) return { studentId: sids[0], via: 'household_email' };
      if (sids.length > 1) return { ambiguous: sids.slice() };
    }
  }
  return null;
}
// <<< /BLOCK target

module.exports = { ensureHouseholds, householdOf, studentsOf, bindExternalId, paymentTargetFor };
