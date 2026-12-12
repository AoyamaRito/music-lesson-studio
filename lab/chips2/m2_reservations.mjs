// >>> BLOCK main type=file
// @why: [2026-12-12] 2度目の実装（テストベッド）: 予約ライフサイクル投影をチップ化。
//   既存実装（src/projections/booking.js）を読まずに仕様だけから書き直したもの。
//   同一仕様を2回実装し、等価性テストで突き合わせることがこのファイルの存在理由。
// @tags: SPEC, AMATERASU_V10, CHIP2, TESTBED
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { projectReservations } from "./domain.mjs";

export const chipReservations = defineChip("m_reservations", {
  in: ["list_events"],
  out: ["obj_state"],
  contract: {
    in: { list_events: (v) => Array.isArray(v) },
    out: { obj_state: (v) => v && typeof v === "object" },
  },
  examples: [
    { in: { list_events: [] }, out: { obj_state: { reservations: {} } } },
  ],
  run({ list_events }) {
    return { obj_state: projectReservations(list_events) };
  },
});
// <<< /BLOCK main
