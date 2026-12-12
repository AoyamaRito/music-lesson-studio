# 悪役団総攻撃の結果（防御側報告書）

## 総括

攻撃実行: 7 手下中 1 名のみ成功（nullborn）。他 6 名は設定ロック競合（chaosclock）・exit null（edgecutter, errorgeist, litigant, moldbreath, nullborn 以外）・捜索失敗（hunt）のため**攻撃自体が不成立**。以下は nullborn の単独検証結果に基づく。網羅性は限定的であり、別視点での再攻撃を推奨する。

**成功 5 / 仕様の抜け 3 / 防御成功 5**

---

## 最重要の穴 (順位付き)

### 1. 【実装バグ・金銭直結】他人の eventId で入金が静かに喪失
- **穴**: `recordPayment` に請求発行イベントの `eventId`（例: `EINV1`）を渡すと、冪等早期判定が**全イベントを相手に**マッチし `{ ok: true, idempotent: true }` を返す。PAYMENT イベントは 0 件、入金は記録されない。
- **再現**: `recordPayment(store, { studentId, invoiceId, amount, providerTxId: 'TX1', eventId: 'EINV1' })` → PAYMENT なし
- **修正案**: 冪等早期判定を「PAYMENT 型かつ同一 providerTxId」のみに限定。`eventId` は要求側が発行したものだけに使う。PAYMENT 未記録のまま `idempotent: true` を返さない

### 2. 【性能崩壊】巨大ストアで append が線形劣化
- **穴**: `append()` が毎回 `fs.mkdirSync` + `appendFileSync`。10,000 件追記で **26,630ms**（約 2.7ms/件）
- **再現**: 10,000 イベントのストアに逐次追記
- **修正案**: ディレクトリ生成は 1 回、書き込みはバッファリング

### 3. 【虚偽の冪等成功】confirmChange に既存予約 ID を渡すと何も起きず ok
- **穴**: `confirmChange({ reservationId: 'R1', newReservationId: 'R2'(既存CONFIRMED), changeId: 'CH1' })` → `{ ok: true, events: [], idempotent: true }`。別要求（changeId: CH1）なのに冪等キー `confirm:R2` が前回確定と衝突し同一要求と誤判定
- **修正案**: SLOT/重複エラーを返す。`idempotent` の判定に changeId を含める

### 4. 【整合性崩壊】重複候補 + hopeCount の不整合を受理
- **穴**: `candidateDatetimes: [X, X]` + `hopeCount: 2` → `ok: true`。投影は `candidates=1 / hopeCount=2`
- **修正案**: 重複排除後の件数と hopeCount の整合検査、または重複候補の受理拒否

### 5. 【入力区別の消失】存在しない学生と空の学生の区別が消滅
- **穴**: `getMyReservations(store, undefined)` も `''` も `{ ok: true, reservations: [] }`
- **修正案**: `undefined` は INVALID_INPUT（空は「予約なし」と区別）

---

## 仕様書に書くべきだった一文（具体的な追記案）

1. **冪等性の統一規則**: 「すべてのコマンドは同一要求（同一 request/event ID）の再送に対して無追加で成功する。状態エラー（NOT_CANCELLABLE 等）と冪等成功の区別はコマンド種別に依存しない」— 現状、confirm 系は冪等成功、withdraw/cancel は 2 度打ちエラーとバラバラ
2. **冪等判定のスコープ**: 「冪等判定は同一型のイベントかつ同一要求識別子（providerTxId / changeId）に限定する。異型イベントの eventId を他コマンドの要求識別子として流用してはならない」
3. **配列入力の重複**: 「candidateDatetimes / approvedCandidateIds の重複要素は入力エラーとする」

---

## 悪役団が確認した堅牢な点

- withdraw の二度打ち → 2 回目はエラー（破壊的副作用なし）
- cancel の二度打ち → `NOT_CANCELLABLE`
- recordPayment の同一 providerTxId 二度打ち → 正しい冪等（無追加）
- 空文字候補 / `datetime: null` / `minutes: 0` → `INVALID_INPUT` で拒否
- 空 JSONL ファイル・空ストアからの起動 → 正常動作

---

**附記（防御側へ）**: 今回の総攻撃は手下 6 名が実行失敗（settings.json ロック競合、API キー不在、exit null）のため、単一視点の検証結果である。同じ攻撃を別視点で再実行する価値がある。再攻撃をご希望ならお申し付けください。
