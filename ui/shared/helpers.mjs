// >>> BLOCK helpers type=script
// @why: 講師・生徒の両画面で同一仕様の共通部品（DOM取得/API呼び出し/XSSエスケープ/日時整形/トースト）。
//   改修を ui/shared/helpers.mjs 1箇所に集めるため、projector が両画面の script ブロックにインライン展開する。
//   Node のテストからも import できるよう export 付きで書き、projector が export 接頭辞を剥がしてインライン化する。
// @tags: UI, SHARED, HELPERS, PROJECTOR
'use strict';
export const $ = (sel) => document.querySelector(sel);
export const $$ = (sel) => document.querySelectorAll(sel);

export function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
export function dt(iso) { return String(iso ?? '').replace('T', ' ').slice(0, 16); }
export function fmt(iso) {
  try { return new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  catch (_) { return iso; }
}

export async function api(path, opt) {
  // opt を省略した呼び出し（api('/api/xxx')）は GET。
  // @why: [2026-12-13] 以前は「opt が body そのもの」を無条件に POST 正規化していたため、
  //   opt 省略時も {} が body と誤認され、GET したい呼び出しまで POST で飛んでいた。
  //   その結果 POST マップに無い GET 専用API（/api/teacher/state 等）が 404 not found になった
  //   （実際にブラウザで『api/teacher/state 404』として観測）。引数の個数で判別する。
  let o;
  if (arguments.length < 2) {
    o = { method: 'GET' };
  } else if (opt && !opt.method && !opt.headers && !opt.body) {
    // opt が body そのもの（method 等を持たないオブジェクト）なら POST JSON に正規化する
    o = { method: 'POST', body: opt };
  } else {
    o = opt || {};
  }
  const init = Object.assign({ credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } }, o);
  if (init.body && typeof init.body !== 'string') init.body = JSON.stringify(init.body);
  const res = await fetch(path, init);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { const msg = 'エラー: ' + (j.error || res.status); if (typeof document !== 'undefined') toast(msg); throw new Error(j.error || ('HTTP ' + res.status)); }
  return j;
}

export function toast(msg) {
  const t = document.querySelector('#toast'); if (!t) return;
  t.textContent = msg; t.style.display = 'block';
  setTimeout(() => { t.style.display = 'none'; }, 3000);
}
// <<< /BLOCK helpers
