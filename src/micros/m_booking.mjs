// >>> BLOCK main type=file
// @why: [2026-12-12] 予約ライフサイクル投影を純粋実装（domain.mjs）へ昇格。
//   以前は src/projections/booking.js へのラッパーだったが、chips2 で書き直した
//   独立実装が20ストリーム等価性テストを通ったため正本チップへ昇格した。
//   booking.js は api.js の正本（参照実装）として残す。両者は等価性テストで恒久照合。
// @tags: SPEC, MICRO, BOOKING, AMATERASU_V10, PURE_IMPL
import { defineChip } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/bus.mjs";
import { projectReservations, projectAvailability } from "./domain.mjs";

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
    // projectReservations（予約ライフサイクル＋券）と projectAvailability（枠状態・生徒NG・失効）を
    // 1つの状態へ合成する（既存 projectBooking と同じ出力形）。
    const reservations = projectReservations(list_events);
    const availability = projectAvailability(list_events);
    const obj_state = { ...reservations, ...availability };
    delete obj_state.__avail; // 内部キャッシュ（枠状態の先行参照）は出力から除く
    // 同一キーは存在しない設計だが、ticketList だけ予約側にあり availability 側で失われないよう明示
    obj_state.ticketList = reservations.ticketList;
    return { obj_state };
  },
});

// <<< /BLOCK main
