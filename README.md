# Music Lesson Studio — 予約・請求管理システム

音楽教室（講師1名）向けの受付・予約・請求管理システムのバックエンド＋管理画面。

## 構成
- append-only イベントストア（JSONL）＋プロジェクション（残数3区分・契約料金・未払い・返金・請求・領収・集計）
- 予約エンジン（ライフサイクル・JST締切・固定枠生成・繰越消化）
- Square決済土台・通知レイヤ・Google Calendar一方向反映・バックアップ/復旧
- 先生画面（public/teacher.html）・生徒画面（public/student.html）

## 起動
```
node src/server.js   # http://localhost:8787/teacher /student
node --test          # 全テスト実行
```

設計方針: 正常系は自動・人は例外だけ判断／履歴は上書きしない／個人情報はマスタ分離（イベントは参照IDのみ）
