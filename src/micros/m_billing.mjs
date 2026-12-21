// >>> BLOCK main type=file
// @why: [2026-12-11] 請求ドメイン（請求・入金・領収・返金・未払い・契約料金）を1チップへ局所化。
//   請求まわりの改修（Q-17再請求・Q-22領収など）はこのチップと invoicing/refunds/unpaid/contractPrice 各投影に収まる。
// @tags: SPEC, MICRO, BILLING, AMATERASU_V10
import { defineChip } from "./v10/bus.mjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { projectInvoicing, projectReceipts } = require("../projections/invoicing.js");
// @why: [2026-12-21] 領収投影（byReceiptId）をチップ出力へ追加。server.js の読み系をチップ経由に載せ替えるのに
//   必要（byReceipt を直接投影と同じ形で返さないと /api/teacher/state の receipts join が崩れる）。
const { projectRefunds } = require("../projections/refunds.js");
const { projectUnpaid } = require("../projections/unpaid.js");
const { projectContractPrice } = require("../projections/contractPrice.js");

export const chipBilling = defineChip("m_billing", {
  in: ["list_events", "txt_now"],
  out: ["obj_invoices", "obj_refunds", "obj_unpaid", "obj_contract_price", "obj_receipts"],
  contract: {
    in: {
      list_events: (v) => Array.isArray(v),
      txt_now: (v) => typeof v === "string",
    },
    out: {
      obj_invoices: (v) => v && typeof v === "object",
      obj_refunds: (v) => v && typeof v === "object",
      obj_unpaid: (v) => v && typeof v === "object",
      obj_contract_price: (v) => v && typeof v === "object",
      obj_receipts: (v) => v && typeof v === "object",
    },
  },
  examples: [
    {
      in: { list_events: [], txt_now: "2025-05-20T10:00:00+09:00" },
      out: { obj_invoices: { byInvoice: {}, byStudent: {} }, obj_refunds: {}, obj_unpaid: {}, obj_contract_price: {}, obj_receipts: { byReceiptId: {} } },
    },
  ],
  run({ list_events, txt_now }) {
    return {
      obj_invoices: projectInvoicing(list_events),
      obj_refunds: projectRefunds(list_events),
      obj_unpaid: projectUnpaid(list_events, txt_now),
      obj_contract_price: projectContractPrice(list_events),
      obj_receipts: projectReceipts(list_events),
    };
  },
});

// <<< /BLOCK main