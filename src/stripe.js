'use strict';
// >>> BLOCK stripeplans type=module
// @why: [2026-12-13] 決済は Stripe の固定 Payment Link（サブスクモード）に寄せる。
//   理由は技術的最適ではなく「説明可能性」: 保護者・会計・金融機関・事故後の過失評価のすべてで
//   「Stripe を使っています」で説明が通る。代償はカード手数料（3.6%）。
//   実装層で省略しないのは2点だけ: Webhook 署名検証（将来）と providerTxId の冪等（この取込が担う）。
//
//   ここは「リンクの組み立て」だけを行う。秘密鍵は扱わない（Stripe の API を叩かない）。
//   client_reference_id に生徒IDを入れるのが要点: これが無いと入金と生徒が繋がらない。

const PLAN_LINKS = {
  // ダッシュボードで作った固定リンク（サブスクモード）。環境変数で差し替える。
  standard: process.env.STRIPE_LINK_STANDARD || '',
  premium: process.env.STRIPE_LINK_PREMIUM || '',
};

const PLAN_AMOUNT = { standard: 12000, premium: 16000, '60分x月3回': 12000 };

/** プラン表記（マスタの自由文）からリンク種別を決める */
function planKeyOf(planText) {
  const t = String(planText || '');
  if (/premium|16,?000|80分|月4/.test(t)) return 'premium';
  return 'standard';
}

/**
 * 生徒ごとの支払いリンク。
 * @returns {string|null} 未設定なら null（画面はリンクを出さない＝壊れない）
 */
function payLinkFor(student) {
  if (!student) return null;
  const key = planKeyOf(student.plan);
  const base = PLAN_LINKS[key];
  if (!base) return null;
  const u = new URL(base);
  u.searchParams.set('client_reference_id', String(student.studentId));
  return u.toString();
}

function linkStatus() {
  return {
    standard: Boolean(PLAN_LINKS.standard),
    premium: Boolean(PLAN_LINKS.premium),
    amounts: PLAN_AMOUNT,
  };
}
// <<< /BLOCK stripeplans

module.exports = { payLinkFor, planKeyOf, linkStatus, PLAN_AMOUNT };
