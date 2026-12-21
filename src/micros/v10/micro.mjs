// >>> BLOCK amaterasu_micro_entry type=module
// @why: [2026-10-20] ユーザー「引き続き同じ方向で」への実測応答。core.mjs（11,105行）でも、マイクロを書いて
//   defineMicro / compileWires / verifyHub / runHub を回すだけなら hub + kernel + DSL + verifier で足りる。
//   実測: 利用側の大半（tatetate の unit テスト群・engine.mjs・mini-kakeibo）はこの4記号しか使っていない。
//   配布・封印・Blind Core・UI投影・temp は「その機能を作る時だけ」開く。∴ 最小の入口を分ける。
//   core.mjs は「配布まで含む標準」、micro.mjs は「まず動かす最小」。index.mjs は互換の全輸出。
// @spirit: 入口は機能の数だけ要らない。仕事の段（書く／配る／世界線を巻く）ごとに1つでよい
// @why: [2026-10-21] 利用側が毎回書いていた「入力 → SET イベント列 → res 取り出し」の糊を runHubOnce として最小入口に足した
//   （BoardGameDesigners の実装で同じ糊が2回出現した）。既存 export は変えていない。
// @tags: SPEC, ENTRY, READING_COST, MICRO, AMATERASU_V10
export {
  defineMicro,
  parseEventLog,
  parseEventLogTolerant,
  formatEvent,
  compileWires,
  verifyHub,
  replayState,
  applyEventToState,
  foldConstraints,
  runHub,
  runHubOnce,
  summarizeTrace,
  compactEventStore,
  loadMicrosFromDir,
  createHubServer,
} from "./hub.mjs";
export { registerKernelHooks } from "./kernel.mjs";
export { microDslCompiler } from "./system-micros/m_dsl_compiler.mjs";
export { extractCatalogList, microCatalog } from "./system-micros/m_catalog.mjs";
export { microVerifier } from "./system-micros/m_verifier.mjs";
export { microProfiler } from "./system-micros/m_profiler.mjs";
// <<< /BLOCK amaterasu_micro_entry
