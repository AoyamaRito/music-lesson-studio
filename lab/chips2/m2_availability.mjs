// >>> BLOCK main type=file
// @why: [2026-12-12] 2度目の実装（テストベッド）: 枠状態・生徒NG・繰越記録の投影をチップ化。
// @tags: SPEC, AMATERASU_V10, CHIP2, TESTBED
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { projectAvailability } from "./domain.mjs";

export const chipAvailability = defineChip("m_availability", {
  in: ["list_events"],
  out: ["obj_state"],
  contract: {
    in: { list_events: (v) => Array.isArray(v) },
    out: { obj_state: (v) => v && typeof v === "object" },
  },
  examples: [
    { in: { list_events: [] }, out: { obj_state: { slotAvailability: {} } } },
  ],
  run({ list_events }) {
    return { obj_state: projectAvailability(list_events) };
  },
});
// <<< /BLOCK main
