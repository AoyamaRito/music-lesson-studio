'use strict';
// >>> BLOCK auth type=module
// @why: [2026-12-13] 認証の穴（実測で本番から PII が漏れた）を塞ぐ。
//   ①先生セッションが固定文字列 `teacher_demo=demo-session`。Cookie を1行送るだけで
//     生徒の氏名・電話が全部取れた（実測: 偽Cookie → /api/teacher/state 200）。
//   ②TEACHER_PASSWORD 未設定なら先生画面が素通し。
//   ③生徒の身元が `x-student-id` ヘッダのみ＝誰でも他人になれる（実測: S1 で /api/me 200）。
//   UI は変えない方針なので、画面の代わりに「署名付きトークン」で本人性を担保する。
//   HMAC-SHA256（node:crypto のみ・依存追加なし）で、発行器（このサーバ）以外は作れない。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** 署名鍵。環境変数 > data/.session-secret（0600・初回生成）。鍵が無いとトークンを作れない。 */
function secretOf(dataDir) {
  if (process.env.SESSION_SECRET) return Buffer.from(process.env.SESSION_SECRET, 'utf8');
  const file = path.join(dataDir, '.session-secret');
  try {
    const cur = fs.readFileSync(file);
    if (cur.length >= 32) return cur;
  } catch { /* 無ければ作る */ }
  fs.mkdirSync(dataDir, { recursive: true });
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* umask 次第。読めれば動く */ }
  return fresh;
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/**
 * トークン発行: `<base64url(json)>.<base64url(hmac)>`
 * payload には exp（epoch 秒）を必ず入れる（無期限トークンは鍵漏洩時に取り消せない）。
 */
function sign(payload, secret) {
  const body = b64u(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', secret).update(body).digest();
  return `${body}.${b64u(mac)}`;
}

/** 検証: 署名不一致・形式不正・期限切れはすべて null（例外にしない＝呼び出し側で 401 に落とす） */
function verify(token, secret, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i <= 0) return null;
  const body = token.slice(0, i);
  let mac;
  try { mac = Buffer.from(token.slice(i + 1), 'base64url'); } catch { return null; }
  const want = crypto.createHmac('sha256', secret).update(body).digest();
  // 長さが違うと timingSafeEqual が例外を投げるので先に弾く（長さは秘密ではない）
  if (mac.length !== want.length) return null;
  if (!crypto.timingSafeEqual(mac, want)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return null;
  return payload;
}

/** パスワード比較（長さ差でも早期 return しない: 比較は常に定時間） */
function passwordEquals(input, expected) {
  const a = crypto.createHash('sha256').update(String(input == null ? '' : input), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(expected == null ? '' : expected), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * ログイン試行の制限（メモリ内・IP単位）。
 * @why パスワードは1つしかないので、総当たりを許すと実質「鍵無し」になる。
 */
class RateLimiter {
  constructor({ max = 5, windowMs = 60_000 } = {}) { this.max = max; this.windowMs = windowMs; this.hits = new Map(); }
  /** true = まだ試せる / false = 制限中 */
  allow(key, now = Date.now()) {
    const cur = this.hits.get(key);
    if (!cur || now >= cur.resetAt) { this.hits.set(key, { n: 1, resetAt: now + this.windowMs }); return true; }
    if (cur.n >= this.max) return false;
    cur.n += 1;
    return true;
  }
  reset(key) { this.hits.delete(key); }
}

/** Cookie ヘッダを素朴に解析（値は decodeURIComponent まで。署名検証は verify 側で行う） */
function cookiesOf(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const t = part.trim();
    if (!t) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    try { out[t.slice(0, i)] = decodeURIComponent(t.slice(i + 1)); } catch { out[t.slice(0, i)] = t.slice(i + 1); }
  }
  return out;
}

/** Set-Cookie 値。https のときだけ Secure を付ける（http で Secure を付けると Cookie が保存されない） */
function cookie({ name, value, maxAgeSec, secure, clear = false }) {
  const parts = [`${name}=${clear ? '' : encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${clear ? 0 : maxAgeSec}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
// <<< /BLOCK auth

module.exports = { secretOf, sign, verify, passwordEquals, RateLimiter, cookiesOf, cookie };
