# Music Lesson Studio — 予約・請求管理システム

音楽教室（講師1名）向けの受付・予約・請求管理システムのバックエンド＋管理画面。

## 構成
- append-only イベントストア（JSONL）＋プロジェクション（残数3区分・契約料金・未払い・返金・請求・領収・集計）
- 予約エンジン（ライフサイクル・JST締切・固定枠生成・繰越消化）
- 過去日時の拒否（申請・変更申請・確定・変更確定の4入口。`PAST_DATETIME`。実証実験で「過去日でも201」が出た穴の回帰）
- Square決済土台・通知レイヤ・Google Calendar一方向反映・バックアップ/復旧
- 先生画面（public/teacher.html）・生徒画面（public/student.html）

## amaterasu-v10 チップ構成（2026-12 追記）

// @why: [2026-12-11] 大規模改修に備えドメインロジックをチップ単位へ局所化。改修は1チップ＋対応する投影モジュールに収まる。
// @tags: SPEC, AMATERASU_V10, CHIP_LOCALIZATION

- `src/micros/` — defineChip ベースのドメインチップ（純粋 run・副作用なし）
  - `m_event_schema.mjs` — イベントスキーマ検証（schema.js）
  - `m_booking.mjs` — 予約投影（booking.js）
  - `m_billing.mjs` — 請求ドメイン（invoicing/refunds/unpaid/contractPrice）
  - `m_reports.mjs` — 残数・集計（remaining/reports）
  - `index.mjs` — defineMicro へ載せ替え＋`verifyStudio()` / `runStudioOnce()` 入口
- `wires/studio.wires` — 配線（イベント検証 → 3投影の並列ファンアウト → res.* 取り出し、FLT 伝播つき）
- 静的検証と1回実行:
  ```
  node /home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/amaterasu.mjs verify --wires wires/studio.wires --dir src/micros
  node /home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/amaterasu.mjs run    --wires wires/studio.wires --dir src/micros --vars '{"req.EVENTS":[],"req.NOW":"2025-05-20T10:00:00+09:00"}'
  ```
- チップ経由のテスト: `test/micros.test.mjs`（既存直接投影との等価性も検証）

## 検収の型（2026-12-12 確立）
新規機能の受け入れ・大改修の前後・仕様書改訂時に、次の3方向で挟む（毎回ではなく節目で）:
1. **レッドチーム攻撃**（否定目線）— dark_heros 6体が仕様を読んで攻撃を実証。見つかった穴は回帰テスト化
2. **別実装との等価性照合** — 同じ仕様を既存JS非依存で書き直し、ランダムイベント列で突き合わせる（lab/chips2、別リポ: chips-equivalence-testbed）
3. **先入観のない受け入れテスト**（肯定目線）— 仕様書だけを読んだ別エージェントがテストを書く（test/acceptance-from-spec.test.js）。fail より「AMBIGUOUS（仕様の曖昧さ）」と「テストから到達不能な観測点」の回収が価値

判断待ち項目は notes/OPEN-QUESTIONS.md に集約。

## 起動
```
node src/server.js   # http://localhost:8787/teacher /student
node --test          # 全テスト実行
```

設計方針: 正常系は自動・人は例外だけ判断／履歴は上書きしない／個人情報はマスタ分離（イベントは参照IDのみ）
