// >>> BLOCK main type=file
// @why: [2026-12-11] 残数3区分と日次/月次集計を1チップへ局所化。レポート系の改修（集計軸の追加など）はこのチップに収める。
// @tags: SPEC, MICRO, REPORTS, AMATERASU_V10
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { projectRemaining } = require("../projections/remaining.js");
const { projectReports } = require("../projections/reports.js");

export const chipReports = defineChip("m_reports", {
  in: ["list_events"],
  out: ["obj_remaining", "obj_reports"],
  contract: {
    in: { list_events: (v) => Array.isArray(v) },
    out: {
      obj_remaining: (v) => v && typeof v === "object",
      obj_reports: (v) => v && typeof v === "object",
    },
  },
  examples: [
    { in: { list_events: [] }, out: { obj_remaining: {}, obj_reports: {} } },
  ],
  run({ list_events }) {
    return { obj_remaining: projectRemaining(list_events), obj_reports: projectReports(list_events) };
  },
});

// <<< /BLOCK main