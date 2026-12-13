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

## デプロイ（Railway・2026-12-13 実測で確定）

正は **git 連携サービス `music-lesson-studio`（branch main）**。push すると自動でデプロイされる。
もう1本 `lesson-studio-app` があるが、これは git 未連携の手動デプロイで**データも別**（重複）。
共有する URL は正のサービス側に統一すること。

### 必須の環境変数

| 変数 | 値 | 欠けると |
|---|---|---|
| `TEACHER_PASSWORD` | 教室の先生パスワード | ログインできない（未設定時は demo 値で素通しにしない設計） |
| `AUTH_STRICT` | `1` | 署名トークン・参加コードが必要な厳格モードにならない |
| `MusicStudio_DATA` | `/data/music-lesson-studio` | **ボリュームを使わず、再デプロイでデータが消える**（実測で踏んだ） |

`MusicStudio_DATA` を設定しないと、アプリはリポジトリ配下の `./data` に書く。ボリュームは `/data` に
マウントされているため、**設定漏れ＝永続化されない**。ボリューム名は `music-lesson-studio-volume`。

### 反映の確認（push だけで終わらせない）

```bash
railway variables -s music-lesson-studio | grep -E 'TEACHER_PASSWORD|AUTH_STRICT|MusicStudio_DATA'
railway redeploy -s music-lesson-studio --yes      # 環境変数を変えた時
curl -s -o /dev/null -w '%{http_code}\n' -X POST $URL/api/teacher/login \
  -H 'content-type: application/json' -d "{\"password\":\"$TEACHER_PASSWORD\"}"   # 200
curl -s -D- -o /dev/null $URL/login | grep -i content-security-policy              # nonce 方式
```

`0f9f946`（2026-12-11）以降の変更は自動デプロイされていなかった時期がある。疑ったら
`railway status --json` の `commitHash` と `git rev-parse --short main` を比べる。

## 起動
```
node src/server.js   # http://localhost:8787/teacher /student
node --test          # 全テスト実行
```

設計方針: 正常系は自動・人は例外だけ判断／履歴は上書きしない／個人情報はマスタ分離（イベントは参照IDのみ）
