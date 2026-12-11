// >>> BLOCK main type=file
// @why: [2026-12-11] 予約ライフサイクル投影（src/projections/booking.js）を1チップへ局所化。JST締切・繰越消化・固定枠生成など
//   予約エンジン改修はこのチップ（と booking.js 本体）だけ触る。入出力は純粋（イベント列 → 予約状態）。
// @tags: SPEC, MICRO, BOOKING, AMATERASU_V10
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { projectBooking } = require("../projections/booking.js");

export const chipBooking = defineChip("m_booking", {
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
    return { obj_state: projectBooking(list_events) };
  },
});

// <<< /BLOCK main