// @why: [2026-12-21] 手パッチ時の実差分（ツールログから採取した行ペア）を明示的に ui/*.source.html へ適用する。
//       diff 再生は HEAD public が二重化版のため使わない。
import fs from 'node:fs';

const STUDENT_PAIRS = [
  ['<button role="tab" aria-selected="true" data-tab="home">残数・予約</button>',
   '<button role="tab" aria-selected="true" data-tab="home" data-tip="残数の確認と新しいレッスンの予約申請ができます">残数・予約</button>'],
  ['<button role="tab" aria-selected="false" data-tab="bookings">予約一覧</button>',
   '<button role="tab" aria-selected="false" data-tab="bookings" data-tip="確定済みの予約と、まだ承認待ちの申請候補の一覧">予約一覧</button>'],
  ['<button role="tab" aria-selected="false" data-tab="schedule">自分の予定表</button>',
   '<button role="tab" aria-selected="false" data-tab="schedule" data-tip="ご自身のレッスン予定とNG時間の一覧です">自分の予定表</button>'],
  ['<button role="tab" aria-selected="false" data-tab="invoices">請求・入金</button>',
   '<button role="tab" aria-selected="false" data-tab="invoices" data-tip="請求と入金の履歴、領収書の確認">請求・入金</button>'],
  ['<button role="tab" aria-selected="false" data-tab="notify">通知設定</button>',
   '<button role="tab" aria-selected="false" data-tab="notify" data-tip="予約の確定・リマインドなどの通知を受け取る方法の設定">通知設定</button>'],
  ['<button id="p60" aria-pressed="true">60分</button>',
   '<button id="p60" aria-pressed="true" data-tip="表示を60分コマに切り替えます">60分</button>'],
  ['<button id="p120" aria-pressed="false">120分</button>',
   '<button id="p120" aria-pressed="false" data-tip="表示を120分（2コマ続け）に切り替えます">120分</button>'],
  ['<div class="remain"><div class="num" id="rBookable">-</div><div class="lbl">これから予約できる</div></div>',
   '<div class="remain" data-tip="有効な契約残で、まだ予約に使える回数"><div class="num" id="rBookable">-</div><div class="lbl">これから予約できる</div></div>'],
  ['<div class="remain"><div class="num" id="rReserved">-</div><div class="lbl">予約済み</div></div>',
   '<div class="remain" data-tip="すでに確定・予定に入っているレッスンの回数"><div class="num" id="rReserved">-</div><div class="lbl">予約済み</div></div>'],
  ['<div class="remain"><div class="num" id="rTotal">-</div><div class="lbl">未消化の合計</div></div>',
   '<div class="remain" data-tip="「これから予約できる＋予約済み」の合計です"><div class="num" id="rTotal">-</div><div class="lbl">未消化の合計</div></div>'],
  ['<li><input type="datetime-local" aria-label="候補日時1"></li>',
   '<li><input type="datetime-local" aria-label="候補日時1" data-tip="第1候補の希望日時を選びます（複数あるほど承認されやすい）"></li>'],
  ['<li><input type="datetime-local" aria-label="候補日時2"></li>',
   '<li><input type="datetime-local" aria-label="候補日時2" data-tip="第2候補。上の候補が使えない場合の次の希望"></li>'],
  ['<li><input type="datetime-local" aria-label="候補日時3"></li>',
   '<li><input type="datetime-local" aria-label="候補日時3" data-tip="第3候補。締切は授業2日前 17:00（日本時間）"></li>'],
  ['<button class="act primary" id="btnSubmit">申請する</button>',
   '<button class="act primary" id="btnSubmit" data-tip="入力した候補を先生に送信します。承認されると予約が確定します">申請する</button>'],
];

const TEACHER_PAIRS = [
  ['<button class="auto-toggle" id="auto-toggle" type="button">自動更新 ON</button>',
   '<button class="auto-toggle" id="auto-toggle" type="button" data-tip="ONにすると新しい申請を自動で再読み込みします">自動更新 ON</button>'],
  ['<a class="student-link" href="/student">生徒画面へ →</a>',
   '<a class="student-link" href="/student" data-tip="生徒用の画面を別タブで開きます">生徒画面へ →</a>'],
  ['<button data-tab="dashboard" class="active">① ダッシュボード</button>',
   '<button data-tab="dashboard" class="active" data-tip="今日の状況と承認待ち・未払いのまとめ">① ダッシュボード</button>'],
  ['<button data-tab="approvals">② 予約承認待ち <span class="nav-badge" id="nav-approvals" hidden>0</span></button>',
   '<button data-tab="approvals" data-tip="生徒から届いた予約申請の承認・却下">② 予約承認待ち <span class="nav-badge" id="nav-approvals" hidden>0</span></button>'],
  ['<button data-tab="remaining">③ 残数・期限</button>',
   '<button data-tab="remaining" data-tip="生徒ごとの残数と期限切れの確認">③ 残数・期限</button>'],
  ['<button data-tab="billing">④ 請求・入金 <span class="nav-badge warn" id="nav-billing" hidden>0</span></button>',
   '<button data-tab="billing" data-tip="請求の作成と入金・領収書の管理">④ 請求・入金 <span class="nav-badge warn" id="nav-billing" hidden>0</span></button>'],
  ['<button data-tab="students">⑤ 生徒マスタ</button>',
   '<button data-tab="students" data-tip="生徒の基本情報とログイン管理（参加コードの発行）">⑤ 生徒マスタ</button>'],
  ['<button data-tab="slotmap">⑥ 固定枠MAP</button>',
   '<button data-tab="slotmap" data-tip="カレンダーで受付枠の開閉と生徒の固定枠を設定">⑥ 固定枠MAP</button>'],
  ['<button class="btn" id="code-print" type="button">印刷</button>',
   '<button class="btn" id="code-print" type="button" data-tip="参加コードを印刷して生徒さんにお渡しできます">印刷</button>'],
  ['<button class="btn" id="device-logout-all" type="button" style="margin-top:8px;background:#c1121f;color:#fff;border:0;">全端末ログアウト</button>',
   '<button class="btn" id="device-logout-all" type="button" data-tip="この生徒がログイン中の全端末を強制的にログアウトさせます" style="margin-top:8px;background:#c1121f;color:#fff;border:0;">全端末ログアウト</button>'],
  ['<button class="btn primary" id="bulk-open">この時間を開く</button>',
   '<button class="btn primary" id="bulk-open" data-tip="指定した曜日・時間帯の枠をまとめて受付可能（🟢）にします">この時間を開く</button>'],
  ['<button class="btn quiet" id="bulk-close">この時間を閉じる（🔒）</button>',
   '<button class="btn quiet" id="bulk-close" data-tip="指定した時間帯の枠を閉じます（予約済みの枠は保護されます）">この時間を閉じる（🔒）</button>'],
  ['<button class="btn quiet" id="bulk-reset">表示中の月をすべて🟢に戻す</button>',
   '<button class="btn quiet" id="bulk-reset" data-tip="表示中の月の閉じた枠をすべて受付可能に戻します">表示中の月をすべて🟢に戻す</button>'],
];

function apply(file, pairs) {
  let text = fs.readFileSync(file, 'utf8');
  let ok = 0, miss = [];
  for (const [o, n] of pairs) {
    if (text.includes(n)) { ok++; continue; } // 冪等
    if (text.includes(o)) { text = text.replace(o, () => n); ok++; }
    else miss.push(o.slice(0, 60));
  }
  fs.writeFileSync(file, text);
  console.log(`${file}: ${ok}/${pairs.length} miss=${miss.length}`);
  miss.forEach((m) => console.log('  MISS: ' + m));
}
apply('ui/student.source.html', STUDENT_PAIRS);
apply('ui/teacher.source.html', TEACHER_PAIRS);
