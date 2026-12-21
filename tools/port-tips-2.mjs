// @why: [2026-12-21] uiNext 呼び出し・共通CSS/JS を ui/*.source.html へ挿入する（冪等：既にあれば skip）。
//       注意: write ツールの自動結晶化はテンプレート文字列内の BLOCK 風コメントを誤って扱うため、本ツールは heredoc で管理する。
import fs from 'node:fs';

const TIP_CSS = [
'/* @why: [ホバー説明] UI部品にカーソルを乗せると短文の説明が出る。data-tip属性だけ足せば対象が増やせる */',
'.ui-tip{position:fixed;z-index:9999;max-width:280px;background:#17181a;color:#fff;font-size:12px;line-height:1.5;padding:6px 10px;border-radius:6px;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,.35);}',
'.ui-tip[hidden]{display:none;}',
'/* @why: [次の操作ヒント] 淡いパルスで「次に押すとよい要素」をさりげなく1つだけ示す。目立ちすぎない・クリックで解除 */',
'@keyframes uinext-pulse{0%,100%{box-shadow:0 0 0 0 rgba(64,132,255,0);}50%{box-shadow:0 0 0 6px rgba(64,132,255,.35);}}',
'.ui-next{animation:uinext-pulse 2.6s ease-in-out infinite;}',
".ui-next::after{content:'次へ';position:absolute;top:-10px;right:-8px;background:#4084ff;color:#fff;font-size:10px;font-weight:700;line-height:1;padding:3px 6px;border-radius:999px;pointer-events:none;}",
].join('\n');

const TIP_JS = [
"// @why: [ホバー説明] data-tip 属性の要素にホバーすると短文の説明を出す。対象は属性を足すだけで増える",
'(function(){',
'  var tip=document.createElement("div");',
"  tip.className='ui-tip';tip.hidden=true;document.body.appendChild(tip);",
'  function show(el){',
"    var t=el.closest?el.closest('[data-tip]'):null;",
'    if(!t){tip.hidden=true;return;}',
"    tip.textContent=t.getAttribute('data-tip');",
'    tip.hidden=false;',
'    var r=t.getBoundingClientRect(),w=tip.offsetWidth,h=tip.offsetHeight;',
'    var x=Math.min(Math.max(8,r.left+r.width/2-w/2),window.innerWidth-w-8);',
'    var y=r.top-h-8; if(y<8)y=r.bottom+8;',
"    tip.style.left=x+'px';tip.style.top=y+'px';",
'  }',
"  document.addEventListener('pointerover',function(e){show(e.target);});",
"  document.addEventListener('pointerout',function(e){",
'    var to=e.relatedTarget;',
"    if(!to||!to.closest||!to.closest('[data-tip]'))tip.hidden=true;",
'  });',
"  window.addEventListener('scroll',function(){tip.hidden=true;},true);",
'  // --- 次の操作ヒント（常に1要素だけ・淡いパルス・クリックで解除） ---',
'  var cur=null;',
'  window.uiNext={',
'    set:function(el){',
"      if(cur&&cur!==el)cur.classList.remove('ui-next');",
'      cur=el||null;',
"      if(cur){cur.style.position=cur.style.position||'relative';cur.classList.add('ui-next');}",
'    },',
'    clear:function(){if(cur){cur.classList.remove("ui-next");cur=null;}}',
'  };',
"  document.addEventListener('pointerdown',function(e){",
"    if(cur&&e.target.closest&&e.target.closest('.ui-next'))window.uiNext.clear();",
'  },true);',
'})();',
].join('\n');

const STUDENT_UINEXT = [
"  // @why: [次の操作ヒント] 状態から「次に押すとよい要素」を1つだけ淡く示す（未払い解消 > 申請 > 候補入力）。優先度順・なければ何も出さない",
'  (function(){',
"    if (typeof uiNext === 'undefined') return;",
"    const restricted = !$('#unpaidAlert').classList.contains('hidden');",
"    const payVisible = !$('#payLinkBox').classList.contains('hidden') && $('#payLink').href !== '#';",
"    const filled = [...document.querySelectorAll('#candList input')].some((i) => i.value);",
"    if (restricted && payVisible) uiNext.set($('#payLink'));",
"    else if (filled) uiNext.set($('#btnSubmit'));",
"    else uiNext.set(document.querySelector('#candList input'));",
'  })();',
'  // @why: 候補入力のたびにヒントを再評価（埋めた瞬間に「申請する」へ移る）。refresh を待たせない',
"  $('#candList').addEventListener('input', () => {",
"    if (typeof uiNext === 'undefined') return;",
"    const filled = [...document.querySelectorAll('#candList input')].some((i) => i.value);",
"    uiNext.set(filled ? $('#btnSubmit') : document.querySelector('#candList input'));",
'  });',
].join('\n');

const TEACHER_UINEXT = [
"  // @why: [次の操作ヒント] 状態から「次に見るべきタブ」を1つだけ淡く示す（承認待ち > 停止中の残数）。なければ何も出さない",
'  (function(){',
"    if (typeof uiNext === 'undefined') return;",
"    if (nb1 && !nb1.hidden) uiNext.set(nb1.closest('[data-tab]') || nb1);",
"    else if (nb2 && !nb2.hidden) uiNext.set(nb2.closest('[data-tab]') || nb2);",
'    else uiNext.clear();',
'  })();',
].join('\n');

function insertAfter(text, anchor, add) {
  if (text.includes(add.split('\n')[0])) return text; // 冪等
  if (!text.includes(anchor)) throw new Error('anchor not found: ' + anchor.slice(0, 60));
  return text.replace(anchor, () => anchor + '\n' + add);
}
function insertBefore(text, anchor, add) {
  if (text.includes(add.split('\n')[0])) return text; // 冪等
  if (!text.includes(anchor)) throw new Error('anchor not found: ' + anchor.slice(0, 60));
  return text.replace(anchor, () => add + '\n' + anchor);
}

let s = fs.readFileSync('ui/student.source.html', 'utf8');
s = insertBefore(s, '<!-- <<< /BLOCK style -->', TIP_CSS);
s = insertAfter(s, "  try{renderPayments(await api('/api/me/payments'));}catch(e){}", STUDENT_UINEXT);
s = insertBefore(s, '<!-- <<< /BLOCK script -->', TIP_JS);
fs.writeFileSync('ui/student.source.html', s);

let t = fs.readFileSync('ui/teacher.source.html', 'utf8');
t = insertBefore(t, '<!-- <<< /BLOCK style -->', TIP_CSS);
t = insertAfter(t, '  if (nb2) { const n = (S.remaining || []).filter((r) => r.stopped).length; nb2.textContent = n; nb2.hidden = n === 0; }', TEACHER_UINEXT);
t = insertBefore(t, '<!-- <<< /BLOCK script -->', TIP_JS);
fs.writeFileSync('ui/teacher.source.html', t);
console.log('ported (idempotent)');
