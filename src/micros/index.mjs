// >>> BLOCK header type=header
// @why: [2026-12-11] チップ構成の入口。defineChip 4枚（イベント検証/予約/請求/集計）を defineMicro に載せ替え、
//   wires/studio.wires で配線する。AMATERASU v10 の verifyHub / runHubOnce と互換なので、
//   `node amaterasu.mjs verify --wires wires/studio.wires --dir src/micros` での静的検証と CLI run も同じ配線で通る。
// @tags: SPEC, AMATERASU_V10, HARDWARE_BUS, ENTRY
import { defineMicro, compileWires, verifyHub, runHub } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/micro.mjs";
import { formatEvent } from "/home/aoyama/.local/share/amaterasu-yume/AMATERASU-YUME-PORTABLE/amaterasu-v10/kernel.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { chipEventSchema } from "./m_event_schema.mjs";
import { chipBooking } from "./m_booking.mjs";
import { chipBilling } from "./m_billing.mjs";
import { chipReports } from "./m_reports.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const micros = {
  m_event_schema: defineMicro(chipEventSchema),
  m_booking: defineMicro(chipBooking),
  m_billing: defineMicro(chipBilling),
  m_reports: defineMicro(chipReports),
};

export const wires = compileWires(
  readFileSync(join(here, "../../wires/studio.wires"), "utf8"),
);

// <<< /BLOCK header
// >>> BLOCK verifyStudio type=function
/** 0ms 静的検証（未接続ピン・未知ピン・未使用マイクロの検査） */
export function verifyStudio() {
  return verifyHub({ micros, wires });
}
// <<< /BLOCK verifyStudio

// >>> BLOCK runStudioOnce type=function
/** イベント列を通して配線を1回回す（副作用なし・投影結果だけ返す） */
export async function runStudioOnce({ events, now }) {
  let seq = 0;
  const set = (v, val) => formatEvent({ seq: ++seq, op: "SET", by: "studio", var: v, val });
  const text = [
    set("req.EVENTS", events),
    set("req.NOW", now || new Date().toISOString()),
    set("req.FLT", null),
  ].join("\n");
  const r = await runHub(text, { micros, wires, maxSteps: 30 });
  if (r.status !== "completed") throw new Error(`STUDIO_BUS_FAILED: ${r.status}${r.error ? ` ${r.error}` : ""}`);
  const g = (k) => r.state.vars[k];
  return {
    valid: g("res.valid"),
    errors: g("res.errors"),
    booking: g("res.booking"),
    invoices: g("res.invoices"),
    refunds: g("res.refunds"),
    unpaid: g("res.unpaid"),
    contractPrice: g("res.contractPrice"),
    remaining: g("res.remaining"),
    reports: g("res.reports"),
  };
}
// <<< /BLOCK runStudioOnce
