'use strict';
// >>> BLOCK header type=module
// @why: [2026-12-13] 「決済システムは QR を発行し、読み取るとスマホで予約できる」という要件のうち、
//   **予約に使う QR** を実装する。決済の QR とは別の資格情報として分ける。理由:
//     ① QR は写真に撮って共有できる＝実質パスワード。金額つきの決済 QR をログインに使うと、
//        撮られただけで他人がその金額を払える／ログインできる（取り消せない）
//     ② 決済の正は外部（Square/Stripe）。こちらが発行するのは「入場券」だけでよい
//   したがってこのチケットは「金額を持たない・短命・単回・生徒に束縛」の3点に限定する。
//   端末の承認規則は既存のログインと同じ（初回は自動承認、2台目以降は先生の承認待ち）。
// @tags: SPEC, QR, BOOKING, AUTH, SECURITY
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const auth = require('./auth');

const TTL_SEC = 15 * 60; // @why: 印刷して配る紙と違い、QR は「その場で読む」。15分で失効させる
// <<< /BLOCK header

// >>> BLOCK issue type=function
/**
 * 入場チケットを発行する（先生のみ）。
 * @why: 中身は署名付き。DBを持たないので「単回」は使用済み jti の記録で担保する（再起動を跨ぐ）。
 * @returns {{ticket:string, jti:string, studentId:string, exp:number}}
 */
function issue({ studentId, secret, storeFile, now = Date.now(), ttlSec = TTL_SEC, label = '' }) {
  if (!studentId) throw new Error('studentId が必要');
  const jti = crypto.randomBytes(9).toString('base64url');
  const exp = Math.floor(now / 1000) + ttlSec;
  // @why: 鍵を短くする（t/s/j）。QR は短いほどマス目が減り、安い端末・印刷でも読みやすい。
  //   ただし exp は auth.verify が期限判定に使う名前なので変えない（変えると即 TICKET_INVALID になる）。
  const ticket = auth.sign({ t: 'qr-entry', s: studentId, j: jti, exp }, secret);
  // 発行も記録する（使用済み判定と同じファイル。追記専用）
  appendLine(storeFile, { jti, studentId, exp, at: new Date(now).toISOString(), ev: 'issued', label });
  return { ticket, jti, studentId, exp };
}
// <<< /BLOCK issue

// >>> BLOCK verify type=function
/**
 * チケットを検証し、単回で消費する。
 * @why: 「署名が正しい」だけでは足りない。QR は撮影・転送できるので、
 *   同じチケットで2台目に入れないよう**使用時に消費**する（消費は追記で残し、再起動後も有効）。
 * @returns {{ok:true, studentId:string, jti:string}|{ok:false, error:string}}
 */
function consume({ ticket, secret, storeFile, now = Date.now() }) {
  const p = auth.verify(ticket, secret, now);
  if (!p) return { ok: false, error: 'TICKET_INVALID' };
  if (p.t !== 'qr-entry') return { ok: false, error: 'TICKET_INVALID' };
  if (!p.s || !p.j) return { ok: false, error: 'TICKET_INVALID' };
  if (isUsed(storeFile, p.j)) return { ok: false, error: 'TICKET_USED' };
  appendLine(storeFile, { jti: p.j, studentId: p.s, exp: p.exp, at: new Date(now).toISOString(), ev: 'used' });
  return { ok: true, studentId: p.s, jti: p.j };
}

/** 使用済み判定（ファイルを1行ずつ読む。件数は月謝の人数分なので十分小さい） */
function isUsed(storeFile, jti) {
  let text = '';
  try { text = fs.readFileSync(storeFile, 'utf8'); } catch { return false; }
  return text.split('\n').some((line) => {
    if (!line) return false;
    try { const r = JSON.parse(line); return r.ev === 'used' && r.jti === jti; } catch { return false; }
  });
}

function appendLine(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* 既に 600 なら何もしない */ }
}
// <<< /BLOCK verify

// >>> BLOCK url type=fragment
/**
 * 読み取り先の URL。**予約用**なのでパスは /s（決済の /pay とは別）。
 * @why: 決済と予約でパスを分ける。同じパスに両方の意味を持たせると、
 *   「この QR は何のためのものか」を機械が判別できない。
 */
function entryUrl(baseUrl, ticket) {
  const u = new URL('/s', baseUrl);
  u.searchParams.set('t', ticket);
  return u.toString();
}
// <<< /BLOCK url

module.exports = { issue, consume, entryUrl, TTL_SEC };
