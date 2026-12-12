## 攻撃結果 — 依存と障害を憑依させる悪役（Dependency & Failure Villain）

対象: /home/aoyama/music-lesson-studio（src/server.js, src/api.js, src/events/store.js 実読。仕様書なし）

### 成功した攻撃 (実装が実際に壊れた/仕様が黙っていて判定不能)

- **切れ JSONL で正本が完全に読めなくなる**: events.jsonl の途中で切断された行（`{"eventId":"B",ty`）を1行混ぜる → `new EventStore()` が `SyntaxError` で throw（実測 ATK1）→ `snapshot()` → `handle()` の catch → 全 API が 500。`{"eventId":"B","type":"..."}` のような修復もtryせず、何行目が壊れているかの情報も返さない。望ましい: 壊れた行は隔離（quarantine）して残りを読むか、行番号付きの診断エラー（根拠: 「仕様が黙っている」— store.js は「正本を信頼」とコメントするが破損時の規定なし）
- **スキーマ無しの行が無検証で読み込める**: events.jsonl に `{"eventId":"A"}` だけの行 → constructor は `validateEvent` を呼ばず `_index` するだけ（実測 ATK2）。コメント「読み込み時は再検証しない（正本を信頼）」だが、正本が壊れていた場合に誰も気付けない。望ましい: 読み込み時検証 or 起動時 `verifyStudio` チェックの義務化（仕様が黙っている）
- **巨大リクエストでリクエストが永久ハング**: POST body を 1MB 超で送ると `readBody` が `req.destroy()` するが Promise が resolve も reject もしない → クライアントは応答ゼロ（実測 ATK3: 3秒で応答なし確認）。destroy 前に reject すべき。望ましい: `413 PAYLOAD_TOO_LARGE`（仕様が黙っている。タイムアウト規定もなし）
- **ディスク満杯でメモリとファイルが不整合 → 黙って消失**: `append()` は `_index()`（メモリ反映）が先、`appendFileSync` が後。ENOSPC で書込が失敗すると（実測 ATK4: throw 確認）メモリ上にはイベントが残り、同じプロセス内の投影は「成功した」状態になり、再起動で消える。呼び出し元は 500 を受けた後、GET で「反映済み」データが見える幻覚。望ましい: 書込成功を先に確認してから索引する（write-ahead 順序の逆転。仕様が黙っている）
- **master.json 破損を黙殺して全生徒が消える**: master.json を `{oops` に壊す → `loadMaster()` が catch で `{students: []}` を返す（実測 ATK5）→ 先生画面に生徒が1人も表示されず、全名が「生徒#S1」に化ける。エラー表示・警告はゼロ。PII マスタ喪失は重大障害なのに 200 OK。望ましい: 明示エラー or 起動時診断（仕様が黙っている）
- **データディレクトリが異常な時、起動がクラッシュ（診断なし）**: `MusicStudio_DATA` にファイルを指すと `seedIfEmpty()` の `mkdirSync` が EEXIST で throw（実測 ATK6）→ listen 前に未処理例外でプロセス死。終了コード・メッセージの規定なし（仕様が黙っている）
- **静的 HTML ファイル欠落で 500 + スタック的な生メッセージ**: public/*.html を消すと `serve()` の `readFileSync` が throw → `500 {error: String(e.message)}` で内部パス（ENOENT: no such file...）を外部にそのまま漏らす。望ましい: 503 + 汎用メッセージ（仕様が黙っている）

### 仕様の抜け (実装以前に、仕様書自体に書かれていない)

- 「イベントストアが読めない/壊れている場合のシステムの振る舞い（起動可否・読取可否・修復手順）」が未規定 → 「全停止して人間が直す」派と「壊れた行を飛ばして続行」派の両方が成立する
- `appendFileSync` が失敗した場合（ENOSPC・EACCES）のイベントの取り扱い（メモリに残すか捨てるか・再試行の要否）が未規定 → 上面は「追加成功」下面は「消失」の二重解釈
- リクエストボディのサイズ上限・タイムアウト値が未規定（1e6 はコード側の魔数。仕様文書には記載なし）
- master.json（PII マスタ）の破損・欠損時の挙動が未規定 → 「空マスタで続行（PIIが見えない画面）」と「停止して復旧」の両解釈
- バックアップ/復旧（README に記載あり）のトリガ・検証（復旧後にストア整合性を確かめるか）が未規定

### 失敗した攻撃 (実装が正しく耐えた — 簡潔に列挙のみ)

- 不正 JSON body → `readBody` reject → catch → 500（生JSONエラーメッセージだが最低限の応答はある）
- events.jsonl 空ファイル・末尾空行 → trim で skip、正常起動
- 存在しない eventId への操作 → `{error: '...'}` 400 で明確に拒否

成功 7 / 抜け 5 / 失敗 3
