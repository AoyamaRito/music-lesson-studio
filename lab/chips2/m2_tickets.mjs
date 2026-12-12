// >>> BLOCK main type=file
// @why: [2026-12-12] 2度目の実装（テストベッド）: 券台帳（付与/消化/解放/繰越/失効）の投影をチップ化。
// @tags: SPEC, AMATERASU_V10, CHIP2, TESTBED
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { projectTickets } from "./domain.mjs";

export const chipTickets = defineChip("m_tickets", {
  in: ["list_events"],
  out: ["obj_tickets"],
  contract: {
    in: { list_events: (v) => Array.isArray(v) },
    out: { obj_tickets: (v) => Array.isArray(v) },
  },
  examples: [
    { in: { list_events: [] }, out: { obj_tickets: [] } },
  ],
  run({ list_events }) {
    return { obj_tickets: projectTickets(list_events) };
  },
});
// <<< /BLOCK main
