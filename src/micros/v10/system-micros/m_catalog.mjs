// >>> BLOCK m_catalog type=module
// @why: [2026-10-16] AMATERASU v2 セルフホスティング用システムマイクロ（m_catalog）。
//   マイクロディレクトリ群またはマイクロマップから、全マイクロの入出力ピン・オプション出力・ドメイン契約・排他出力契約のカタログを抽出する独立マイクロ。
// @tags: SPEC, AMATERASU_V2, SYSTEM_MICRO, CATALOG

import { defineMicro, loadMicrosFromDir } from "../kernel.mjs";

export function extractCatalogList(micros) {
  return Object.values(micros || {}).map((m) => ({
    id: m.id,
    inputs: m.inputs,
    outputs: m.outputs,
    optionalOutputs: m.optionalOutputs || [],
    domain: m.domain || null,
    exclusiveOutputs: m.exclusiveOutputs || null,
  }));
}

export function extractCatalogMap(micros) {
  const map = Object.create(null);
  for (const m of Object.values(micros || {})) {
    map[m.id] = {
      id: m.id,
      inputs: [...(m.inputs || [])],
      outputs: [...(m.outputs || [])],
      optionalOutputs: [...(m.optionalOutputs || [])],
      ...(m.domain ? { domain: structuredClone(m.domain) } : {}),
      ...(m.exclusiveOutputs ? { exclusiveOutputs: structuredClone(m.exclusiveOutputs) } : {}),
    };
  }
  return map;
}

export const microCatalog = defineMicro({
  id: "m_catalog",
  inputs: ["m_catalog.in_source"],
  outputs: ["m_catalog.out_micros", "m_catalog.out_catalog"],
  domain: {
    "m_catalog.out_micros": { domain: "micros_map", type: "object" },
    "m_catalog.out_catalog": { domain: "catalog_list", type: "array" },
  },
  async run(inp) {
    const src = inp["m_catalog.in_source"];
    let loaded;
    if (typeof src === "string" || Array.isArray(src)) {
      loaded = await loadMicrosFromDir(src);
    } else if (src && typeof src === "object") {
      loaded = src;
    } else {
      loaded = {};
    }
    const micros = extractCatalogMap(loaded);
    const catalog = extractCatalogList(loaded);
    return {
      "m_catalog.out_micros": micros,
      "m_catalog.out_catalog": catalog,
    };
  },
});
// <<< /BLOCK m_catalog
