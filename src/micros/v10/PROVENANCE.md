# v10 vendor 由来証明

// @why: [2026-12-21] src/micros が旧マシンの絶対パス /home/aoyama/.local/... をハードコードし、
//   どの環境でもチップが import できず micros.test.mjs（等価性照合）が死んでいたため、
//   依存閉包（micro/hub/kernel/bus + system-micros 4点）をリポジトリ内に取り込んだ。

- 出典: ~/amaterasu-yume/amaterasu-v10/（AMATERASU v10 本体）
- 取得日: 2026-12-21
- SHA256:
  - micro.mjs  2fd491f4ab04e4d00676dcef6e2f1a45dbd7488cb74cd7e6e0496c699d588a65
  - kernel.mjs e53ed15b0a53645774ac75203e8c8a0eb48ec0ba0d5a6f186e72fb7e24ed2175
  - bus.mjs    de1e666bff9bbf513cacb5ae3868ebc6b70a2cb65757380e73364cfa3105320b
- 依存閉包: micro.mjs → hub.mjs / kernel.mjs / system-micros/{m_dsl_compiler,m_catalog,m_verifier,m_profiler}.mjs、bus.mjs（chip 定義用）
- 更新方法: 出典を更新したら本目录へ再コピーし、上記 SHA256 を貼り直す
