// >>> BLOCK main type=file
// @why: [2026-12-11] 大規模改修に備えドメインロジックをチップ単位へ局所化。イベント列のスキーマ検証（src/events/schema.js）を1チップに隔離し、
//   改修はこのチップ内で完結させる。検証は副作用なし（純粋 run）、壊れたイベントは FLT ではなく ERRORS 配列で報告（部分読みを許す）。
// @tags: SPEC, MICRO, EVENT_STORE, AMATERASU_V10
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { validateEvent } = require("../events/schema.js");

export const chipEventSchema = defineChip("m_event_schema", {
  in: ["list_events"],
  out: ["list_events", "flag_valid", "list_errors"],
  contract: {
    in: { list_events: (v) => Array.isArray(v) },
    out: {
      list_events: (v) => Array.isArray(v),
      flag_valid: (v) => typeof v === "boolean",
      list_errors: (v) => Array.isArray(v),
    },
  },
  examples: [
    { in: { list_events: [] }, out: { list_events: [], flag_valid: true, list_errors: [] } },
  ],
  run({ list_events }) {
    const errors = [];
    const valid = [];
    for (const ev of list_events) {
      try {
        validateEvent(ev);
        valid.push(ev);
      } catch (err) {
        errors.push({ eventId: ev && ev.eventId, reason: String(err.message || err) });
      }
    }
    return { list_events: valid, flag_valid: errors.length === 0, list_errors: errors };
  },
});

// <<< /BLOCK main