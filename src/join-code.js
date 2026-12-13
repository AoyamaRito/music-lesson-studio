'use strict';
// >>> BLOCK join-code type=module
// @why: [2026-12-13] 「教室でできる設計」にする。教室の強みは対面で渡せること。
//   メール認証は経路が弱い（アドレス既知・大量送信の踏み台・メールボックス奪取で全サービスが終わる）ので採らない。
//   代わりに「先生が紙に書いて渡せる8桁の参加コード」を根にする。単回・短命（15分）。
//   - コード自体はイベントにも応答ログにも残さない（マスタ側にハッシュだけ）。
//   - 初回端末は自動承認（対面で渡した＝その場に本人がいる前提）。2台目以降は先生の承認が要る。
//   - 署名トークンには authEpoch を入れ、退会・休会・全端末ログアウトで即時に無効化する。
const crypto = require('crypto');

// 紛らわしい文字（0/O, 1/I/l）を除いた32文字。手書き・電話口でも伝わる。
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_LEN = 8;
const CODE_TTL_SEC = 15 * 60;

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

/** 8桁の参加コードを生成（crypto.randomInt は偏りなし） */
function newJoinCode() {
  let out = '';
  for (let i = 0; i < CODE_LEN; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return out;
}

/** 入力の正規化（空白・ハイフン・小文字を受け入れる。書き写し間違いを減らす） */
function normalizeCode(input) {
  return String(input == null ? '' : input).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * コードの照合。
 * @returns {{ok:true}|{ok:false,error:string}}
 */
function checkCode(student, input, now = Date.now()) {
  const st = student || {};
  if (!st.joinCodeHash) return { ok: false, error: 'CODE_NOT_ISSUED' };
  if (st.joinCodeUsedAt) return { ok: false, error: 'CODE_ALREADY_USED' };
  if (!st.joinCodeExpiresAt || Date.parse(st.joinCodeExpiresAt) <= now) return { ok: false, error: 'CODE_EXPIRED' };
  const got = sha256(normalizeCode(input));
  const want = String(st.joinCodeHash);
  // 定時間比較（長さは常に64文字なので timingSafeEqual が使える）
  const a = Buffer.from(got, 'hex');
  const b = Buffer.from(want, 'hex');
  if (a.length !== b.length) return { ok: false, error: 'WRONG_CODE' };
  return crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, error: 'WRONG_CODE' };
}

/** 端末IDの形式（画面が生成する乱数。人を特定しない） */
function isValidDeviceId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id);
}
// <<< /BLOCK join-code

module.exports = { newJoinCode, normalizeCode, checkCode, sha256, isValidDeviceId, CODE_TTL_SEC, ALPHABET };
