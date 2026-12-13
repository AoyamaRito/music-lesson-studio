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

// 表示用の金額（請求は Stripe 側のリンクが持つ。ここは画面表示と検算のためだけ）
const PLAN_AMOUNT = { standard: 12000, premium: 16000 };

/**
 * プラン → リンク種別。
 * @why: [2026-12-13] 自由文の plan から金額を推測しない。`60分x月4回` を「月4＝プレミアム」と
 *   勝手に解釈すると 16,000 円を請求してしまう（金額を推測で決めるのは金銭事故に直結する）。
 *   したがって ①マスタの明示フィールド payPlan ②明示的なプレミアム表記 だけを premium とし、
 *   迷ったら standard に倒す（安い方に倒す＝過大請求をしない）。誤りは「過少請求」に寄せる。
 */
function planKeyOf(student) {
  if (!student) return 'standard';
  const explicit = String(student.payPlan || '').toLowerCase();
  if (explicit === 'premium' || explicit === 'p') return 'premium';
  if (explicit === 'standard' || explicit === 's') return 'standard';
  const t = String(student.plan || '');
  if (/premium|プレミアム|プレミア/i.test(t)) return 'premium';
  return 'standard';
}

/**
 * 生徒ごとの支払いリンク。
 * @returns {string|null} 未設定なら null（画面はリンクを出さない＝壊れない）
 */
function payLinkFor(student) {
  if (!student) return null;
  const key = planKeyOf(student);
  const base = PLAN_LINKS[key];
  if (!base) return null;
  const u = new URL(base);
  // @why: [2026-12-13] 突合の第一キー。これが無い入金はメールでしか拾えず、メールも無いと
  //   「誰の入金か分からない」まま人に残る（精査の残穴4）。
  u.searchParams.set('client_reference_id', String(student.studentId));
  // @why: [2026-12-13] 第二キーを確実に載せる。Stripe は prefilled_email を Checkout の
  //   メール欄初期値に使い、そのまま決済なら payment に customer_email が入る。
  //   これで「リンクを手で開いた／client_reference_id が落ちた」入金も生徒に戻せる。
  if (student.email) u.searchParams.set('prefilled_email', String(student.email));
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
