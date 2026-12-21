// >>> BLOCK header type=header
// @why: ハードウェア（プリント基板・マザーボード・ICチップ・VRAMモニター・HID割り込みコントローラ）の設計知見を導入し、
//   AMATERASU v10 の「ロジック配線」と「UIイベント/DOM描画配線」の両方の難易度をゼロにするシステムバス＆周辺機器規格エンジン。
//   1) 6本の標準システムバス（CMD / CFG / STATE / AUDIT / VIEW / FLT）と、電圧・単位を持つ信号線プレフィックス（yen_ / mm_ / cnt_ / ratio_ / flag_ / txt_ / obj_ / list_）にピン名を完全規格化。
//   2) 各ICチップ（マイクロ）は `en`（Enableピン）を持ち、条件不一致時は High-Z（バス素通し）になるため、複雑な `.wires` 分岐パズルが不要になる。
//   3) `FLT`（Faultブレーカー線）が立つと、後段のチップは自動的に保護停止する。
//   4) `defineDisplay` + `createHardwareRig` により、ブラウザ画面やプリンタを「VRAM映像出力端子に繋ぐモニター機器」として扱い、
//      クリックや入力も `data-hid` 属性1つで単一HID割り込みコントローラから `CMD` バスへ直結する（個別 addEventListener ゼロ）。
// @tags: SPEC, AMATERASU_V10, HARDWARE_BUS, IC_CHIP, PCB_DRC, VRAM_MONITOR, HID_INTERRUPT, ZERO_WIRING

// §INDEX（このファイルの入口一覧。grep "// §" で境界行が引ける。行番号は書かない＝腐らない）
//   §fn validatePinNameDrc
//   §fn validateSignalValueDrc
//   §fn validateContractShape
//   §fn defineChip
//   §fn mountMotherboard
//   §fn defineDisplay
//   §fn parseHidSignal
//   §fn createHardwareRig
//   §fn formatLogicWaveform
//   §fn renderOscilloscopeOverlayHtml
//   §fn defineOscilloscopeDisplay
//   §fn bakeAsicRom
//   §fn createDomActionGuard
//   §fn extractChipContext

export const SYSTEM_BUS_LANES = Object.freeze({
  CMD: "コマンド・プロンプト・HID割り込み入力バス (Read-Only)",
  CFG: "設定・レイヤー仕様・ルール定義バス (Read/Write)",
  STATE: "確定状態・デッキ・盤面データバス (Read/Write)",
  AUDIT: "DRC監査・衝突検査・診断レポートバス (Read/Write)",
  VIEW: "VRAM映像・画面描画・印刷面付け投影バス (Read/Write)",
  FLT: "フォルト（異常停止ブレーカー信号線） (Read/Write)",
});

export const SIGNAL_PREFIX_RULES = Object.freeze({
  yen_: {
    desc: "日本円（整数）",
    check: (v) => typeof v === "number" && Number.isInteger(v) && Number.isFinite(v),
  },
  mm_: {
    desc: "物理寸法ミリメートル（0以上の有限数）",
    check: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
  },
  cnt_: {
    desc: "個数・枚数（0以上の整数）",
    check: (v) => typeof v === "number" && Number.isInteger(v) && v >= 0,
  },
  ratio_: {
    desc: "比率・税率・充填率（0.0〜1.0）",
    check: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1,
  },
  flag_: {
    desc: "デジタル真偽信号（Boolean High/Low）",
    check: (v) => typeof v === "boolean",
  },
  txt_: {
    desc: "文字列信号",
    check: (v) => typeof v === "string",
  },
  obj_: {
    desc: "構造化オブジェクト信号",
    check: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  },
  list_: {
    desc: "配列リスト信号",
    check: (v) => Array.isArray(v),
  },
});

// <<< /BLOCK header
// >>> BLOCK validatePinNameDrc type=function
// §fn validatePinNameDrc（grep "§fn validatePinNameDrc" で入口へ飛べる）
export function validatePinNameDrc(pinName) {
  if (typeof pinName !== "string" || pinName.length === 0) {
    return { ok: false, reason: "EMPTY_PIN_NAME" };
  }
  if (Object.prototype.hasOwnProperty.call(SYSTEM_BUS_LANES, pinName)) {
    return { ok: true, kind: "bus_lane", lane: pinName };
  }
  for (const prefix of Object.keys(SIGNAL_PREFIX_RULES)) {
    if (pinName.startsWith(prefix) && pinName.length > prefix.length) {
      return { ok: true, kind: "typed_signal", prefix };
    }
  }
  return {
    ok: false,
    reason: `UNSPECIFIED_PIN_NAME("${pinName}"): ピン名は標準バス [${Object.keys(SYSTEM_BUS_LANES).join(", ")}] または規格接頭辞 [${Object.keys(SIGNAL_PREFIX_RULES).join(", ")}] で始める必要があります`,
  };
}
// <<< /BLOCK validatePinNameDrc

// >>> BLOCK validateSignalValueDrc type=function
// §fn validateSignalValueDrc（grep "§fn validateSignalValueDrc" で入口へ飛べる）
export function validateSignalValueDrc(pinName, value) {
  if (value === undefined) return { ok: true };
  for (const [prefix, rule] of Object.entries(SIGNAL_PREFIX_RULES)) {
    if (pinName.startsWith(prefix)) {
      if (!rule.check(value)) {
        let shown = "";
        try {
          shown = JSON.stringify(value);
        } catch {
          shown = String(value);
        }
        return {
          ok: false,
          reason: `SIGNAL_VOLTAGE_MISMATCH on "${pinName}": 期待=${rule.desc}, 実測=${shown}`,
        };
      }
      return { ok: true };
    }
  }
  return { ok: true };
}
// <<< /BLOCK validateSignalValueDrc

// >>> BLOCK defineChip type=function
// @why: [2026-11-11] ユーザー依頼「トークンの消費をさらに節約できる方法はないものかな」「ありがとうたのむよ」。
//   実測ボトルネック①: チップ本体は20〜30行なのに、AIが手書きする `typeof x === "string" && Number.isSafeInteger(...)` の
//   入力検査と `*.unit.test.mjs` が毎回150〜300行の出力トークンを消費していた。
//   ∴ `defineChip` に宣言契約 `contract` と代表例 `examples`（2〜3行）を持たせ、実行時の型・範囲ガード（違反時は `FLT` 自動遮断）と
//   `bist.mjs` による単体テスト＋境界ファジング自動実行へ一本化する（Node依存ゼロ・ブラウザ/JSC直読み可）。
// @tags: SPEC, TOKEN_DIET, CONTRACT_DRC, AUTO_BIST, ZERO_BOILERPLATE
const CONTRACT_SCALAR_RULES = Object.freeze({
  uint: { desc: "0以上の安全整数(uint)", check: (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 },
  int: { desc: "安全整数(int)", check: (v) => typeof v === "number" && Number.isSafeInteger(v) },
  pos_int: { desc: "1以上の安全整数(pos_int)", check: (v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 },
  yen: { desc: "日本円整数(yen)", check: (v) => typeof v === "number" && Number.isSafeInteger(v) },
  num: { desc: "有限数値(num)", check: (v) => typeof v === "number" && Number.isFinite(v) },
  mm: { desc: "0以上の有限数値(mm)", check: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 },
  non_neg_num: { desc: "0以上の有限数値(non_neg_num)", check: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 },
  ratio: { desc: "0.0〜1.0比率(ratio)", check: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 },
  str: { desc: "文字列(str)", check: (v) => typeof v === "string" },
  id_str: { desc: "非空文字列(id_str)", check: (v) => typeof v === "string" && v.length > 0 },
  non_empty_str: { desc: "非空文字列(non_empty_str)", check: (v) => typeof v === "string" && v.length > 0 },
  bool: { desc: "真偽値(bool)", check: (v) => typeof v === "boolean" },
  arr: { desc: "配列(arr)", check: (v) => Array.isArray(v) },
  obj: { desc: "プレーンオブジェクト(obj)", check: (v) => v !== null && typeof v === "object" && !Array.isArray(v) },
  any: { desc: "任意値(any)", check: () => true },
});

function assertValidContractSchema(shape, label) {
  if (typeof shape === "string") {
    const base = shape.endsWith("?") ? shape.slice(0, -1) : shape;
    if (base.startsWith("enum:")) {
      const opts = base.slice(5).split("|").filter((s) => s.length > 0);
      if (opts.length === 0) {
        throw new Error(`Invalid contract enum "${shape}" at ${label} (expected "enum:a|b")`);
      }
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(CONTRACT_SCALAR_RULES, base)) {
      throw new Error(
        `Unknown contract token "${shape}" at ${label}. Allowed: ${Object.keys(CONTRACT_SCALAR_RULES).join(", ")}, enum:a|b, ?`
      );
    }
    return;
  }
  if (shape instanceof RegExp || typeof shape === "function") return;
  if (Array.isArray(shape)) {
    if (shape.length !== 1) {
      throw new Error(`Array contract at ${label} must have exactly 1 element schema, e.g. ["id_str"]`);
    }
    assertValidContractSchema(shape[0], `${label}[]`);
    return;
  }
  if (shape && typeof shape === "object") {
    for (const [k, sub] of Object.entries(shape)) {
      if (k === "$exact" || k === "$optional") continue;
      assertValidContractSchema(sub, `${label}.${k}`);
    }
    return;
  }
  throw new Error(`Unsupported contract schema at ${label}`);
}

function formatShortVal(v) {
  if (v === undefined) return "undefined";
  try {
    const s = JSON.stringify(v);
    return s && s.length > 64 ? `${s.slice(0, 61)}...` : String(s);
  } catch {
    return String(v);
  }
}

// §fn validateContractShape（grep "§fn validateContractShape" で入口へ飛べる）
export function validateContractShape(shape, value, pathLabel = "value") {
  if (shape === null || shape === undefined) {
    return { ok: false, reason: `${pathLabel}: invalid empty contract schema` };
  }
  if (typeof shape === "string") {
    const optional = shape.endsWith("?");
    const base = optional ? shape.slice(0, -1) : shape;
    if (optional && (value === null || value === undefined)) {
      return { ok: true };
    }
    if (base.startsWith("enum:")) {
      const allowed = base.slice(5).split("|").filter((s) => s.length > 0);
      if (typeof value === "string" && allowed.includes(value)) return { ok: true };
      return {
        ok: false,
        reason: `${pathLabel}: expected one of [${allowed.join("|")}], got ${formatShortVal(value)}`,
      };
    }
    const rule = CONTRACT_SCALAR_RULES[base];
    if (!rule) {
      return { ok: false, reason: `${pathLabel}: unknown contract token "${shape}"` };
    }
    if (!rule.check(value)) {
      return {
        ok: false,
        reason: `${pathLabel}: expected ${rule.desc}, got ${formatShortVal(value)}`,
      };
    }
    return { ok: true };
  }
  if (shape instanceof RegExp) {
    if (typeof value === "string" && new RegExp(shape.source, shape.flags.replace(/g|y/g, "")).test(value)) {
      return { ok: true };
    }
    return { ok: false, reason: `${pathLabel}: expected match ${String(shape)}, got ${formatShortVal(value)}` };
  }
  if (typeof shape === "function") {
    try {
      if (shape(value)) return { ok: true };
    } catch (err) {
      return { ok: false, reason: `${pathLabel}: predicate threw ${String(err?.message || err)}` };
    }
    return { ok: false, reason: `${pathLabel}: custom predicate returned false for ${formatShortVal(value)}` };
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) {
      return { ok: false, reason: `${pathLabel}: expected Array, got ${formatShortVal(value)}` };
    }
    if (shape.length === 1) {
      for (let i = 0; i < value.length; i++) {
        const sub = validateContractShape(shape[0], value[i], `${pathLabel}[${i}]`);
        if (!sub.ok) return sub;
      }
    }
    return { ok: true };
  }
  if (typeof shape === "object") {
    if (shape.$optional === true && (value === null || value === undefined)) {
      return { ok: true };
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: `${pathLabel}: expected Object, got ${formatShortVal(value)}` };
    }
    const schemaKeys = Object.keys(shape).filter((k) => k !== "$exact" && k !== "$optional");
    if (shape.$exact === true) {
      const allowedSet = new Set(schemaKeys);
      if (pathLabel.endsWith(".CMD") || pathLabel === "CMD") {
        allowedSet.add("payload");
        allowedSet.add("raw");
      }
      for (const actualKey of Object.keys(value)) {
        if (!allowedSet.has(actualKey)) {
          return { ok: false, reason: `${pathLabel}: unexpected key "${actualKey}" ($exact contract)` };
        }
      }
    }
    for (const k of schemaKeys) {
      const sub = validateContractShape(shape[k], value[k], `${pathLabel}.${k}`);
      if (!sub.ok) return sub;
    }
    return { ok: true };
  }
  return { ok: false, reason: `${pathLabel}: unsupported contract schema` };
}

// §fn defineChip（grep "§fn defineChip" で入口へ飛べる）
export function defineChip(id, spec) {
  if (!id || typeof id !== "string" || !/^m_[a-zA-Z0-9_]+$/.test(id)) {
    throw new Error(`defineChip: id "${id}" must match /^m_[a-zA-Z0-9_]+$/`);
  }
  const inPins = Array.isArray(spec?.in) ? [...spec.in] : [];
  const outPins = Array.isArray(spec?.out) ? [...spec.out] : [];
  const runFn = spec?.run;
  const enFn = typeof spec?.en === "function" ? spec.en : null;
  const allowOnFault = Boolean(spec?.allowOnFault);
  const contractOnFail = spec?.contractOnFail === "throw" ? "throw" : "flt";
  const rawContract = spec?.contract && typeof spec.contract === "object" && !Array.isArray(spec.contract) ? spec.contract : null;
  const rawExamples = Array.isArray(spec?.examples) ? [...spec.examples] : [];

  if (typeof runFn !== "function") {
    throw new Error(`defineChip(${id}): run(bus) function is required`);
  }
  if (inPins.length === 0 || outPins.length === 0) {
    throw new Error(`defineChip(${id}): both 'in' and 'out' pin lists must be non-empty`);
  }

  for (const p of inPins) {
    const check = validatePinNameDrc(p);
    if (!check.ok) throw new Error(`defineChip(${id}) DRC Error [in]: ${check.reason}`);
  }
  for (const p of outPins) {
    const check = validatePinNameDrc(p);
    if (!check.ok) throw new Error(`defineChip(${id}) DRC Error [out]: ${check.reason}`);
    if (p === "CMD") {
      throw new Error(`defineChip(${id}) DRC Error: "CMD" bus is Read-Only and cannot be in 'out'`);
    }
  }

  const inContracts = {};
  const outContracts = {};
  if (rawContract) {
    for (const [k, v] of Object.entries(rawContract)) {
      if (k === "in" && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [ip, sub] of Object.entries(v)) {
          if (!inPins.includes(ip)) {
            throw new Error(`defineChip(${id}) Contract Error: "${ip}" is not in declared 'in' pins [${inPins.join(", ")}]`);
          }
          assertValidContractSchema(sub, `${id}.contract.in.${ip}`);
          inContracts[ip] = sub;
        }
        continue;
      }
      if (k === "out" && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [op, sub] of Object.entries(v)) {
          if (!outPins.includes(op)) {
            throw new Error(`defineChip(${id}) Contract Error: "${op}" is not in declared 'out' pins [${outPins.join(", ")}]`);
          }
          assertValidContractSchema(sub, `${id}.contract.out.${op}`);
          outContracts[op] = sub;
        }
        continue;
      }
      const inHas = inPins.includes(k);
      const outHas = outPins.includes(k);
      if (!inHas && !outHas) {
        throw new Error(
          `defineChip(${id}) Contract Error: "${k}" is not in declared 'in' or 'out' pins`
        );
      }
      assertValidContractSchema(v, `${id}.contract.${k}`);
      if (inHas && !Object.prototype.hasOwnProperty.call(inContracts, k)) inContracts[k] = v;
      if (outHas && !Object.prototype.hasOwnProperty.call(outContracts, k)) outContracts[k] = v;
    }
    if (Object.keys(inContracts).length > 0 && contractOnFail !== "throw" && !outPins.includes("FLT")) {
      outPins.push("FLT");
    }
  }

  const hasInContracts = Object.keys(inContracts).length > 0;
  const hasOutContracts = Object.keys(outContracts).length > 0;

  const effectiveIn = [...new Set([...inPins, ...outPins.filter((p) => inPins.includes(p)), "FLT"])];
  const inPrefix = `${id}.in_`;
  const outPrefix = `${id}.out_`;

  const fullInputs = effectiveIn.map((p) => `${inPrefix}${p}`);
  const fullOutputs = outPins.map((p) => `${outPrefix}${p}`);
  const outPinSet = new Set(outPins);

  const checkInContractsOrTrip = (busIn, rawInp, isInternalCycle, isFastCycle) => {
    if (!hasInContracts) return null;
    for (const [p, schema] of Object.entries(inContracts)) {
      const cCheck = validateContractShape(schema, busIn[p], `${id}.${p}`);
      if (!cCheck.ok) {
        const fltReason = `CONTRACT_VIOLATION(${cCheck.reason})`;
        if (contractOnFail === "throw" || !outPinSet.has("FLT")) {
          throw new Error(`Chip(${id}) Input Contract Violation: ${cCheck.reason}`);
        }
        const faultOut = {};
        for (const op of outPins) {
          if (op === "FLT") {
            faultOut[`${outPrefix}FLT`] = fltReason;
          } else {
            faultOut[`${outPrefix}${op}`] = isInternalCycle ? rawInp[`${inPrefix}${op}`] : cloneBusSnap(rawInp[`${inPrefix}${op}`]);
          }
        }
        if (isInternalCycle) {
          Object.defineProperty(faultOut, "__writtenPins", { value: ["FLT"], enumerable: false });
        }
        return faultOut;
      }
    }
    return null;
  };

  return Object.freeze({
    id,
    isHardwareChip: true,
    inPins: effectiveIn,
    declaredInPins: inPins,
    outPins,
    allowOnFault,
    enFn,
    userRunFn: runFn,
    contract: rawContract ? Object.freeze({ in: Object.freeze(inContracts), out: Object.freeze(outContracts) }) : null,
    examples: Object.freeze(rawExamples),
    inputs: fullInputs,
    outputs: fullOutputs,
    async run(rawInp = {}) {
      const isInternalCycle = rawInp.__internalBusCycle === true;
      const isFastCycle = rawInp.__fastCycle === true;

      if (rawInp[`${inPrefix}FLT`] && !allowOnFault) {
        if (isInternalCycle) {
          return { __passThrough: true };
        }
        // @why: [2026-11-02] レビュー指摘（実測）。この分岐はハードウェア実行器（createHardwareRig）の
        //   「FLT 中のチップは High-Z（バス素通し）」を、素通し＝出力ピンへ入力同値を書き戻すことで表していた。
        //   しかし出力ピンが入力ピンに無いチップ（例: in:["CMD"], out:["STATE"]）では素通し先が undefined になり、
        //   **micro/wires 経路**では「宣言した必須出力が undefined」として
        //   `missing_required_output_pin`（値も理由も出ない）で落ちていた（実測: FLT を立てると steps 2 で停止）。
        //   ここで黙って undefined を返すより、名指しで止める（ハードウェア経路は __internalBusCycle なので無影響）。
        //   なお micro 経路には FLT のロールバック（サイクル開始断面への巻き戻し）が無い。故障時に「戻せる」と
        //   期待させるより、戻せないことを名前で伝える。
        throw new Error(
          `CHIP_FAULT_BLOCKED(${id}): FLT が立っているため出力を書けません（micro/wires 経路に FLT ロールバックはありません。` +
            `ハードウェア経路（createHardwareRig）では High-Z 素通しになります）`
        );
      }

      if (enFn) {
        // @why: [2026-11-02] 再レビュー指摘（実測）。旧実装は `en` に生の共有参照を渡していたため、
        //   `en: b => { b.STATE.n = 99; return false; }` のように High-Z 判定中にバスを書き換えると、
        //   `run` が発火していないにもかかわらず通常モードでも `currentBus.STATE` が直接破壊されていた。
        //   ∴ 通常モード（`!isFastCycle`）では入力を 1 度だけ `cloneBusSnap` し、そのクローンを `en` と `run` で共用する。
        const busIn = {};
        for (const p of effectiveIn) {
          busIn[p] = isFastCycle ? rawInp[`${inPrefix}${p}`] : cloneBusSnap(rawInp[`${inPrefix}${p}`]);
        }
        if (!(await enFn(busIn))) {
          if (isInternalCycle) {
            return { __passThrough: true };
          }
          const passOut = {};
          for (const p of outPins) {
            passOut[`${outPrefix}${p}`] = cloneBusSnap(rawInp[`${inPrefix}${p}`]);
          }
          return passOut;
        }
        for (const p of inPins) {
          if (busIn[p] === null) continue;
          const vCheck = validateSignalValueDrc(p, busIn[p]);
          if (!vCheck.ok) {
            throw new Error(`Chip(${id}) Input DRC Violation: ${vCheck.reason}`);
          }
        }
        const contractFault = checkInContractsOrTrip(busIn, rawInp, isInternalCycle, isFastCycle);
        if (contractFault) return contractFault;
        const delta = (await runFn(busIn)) || {};
        const fullOut = {};
        const writtenPins = [];

        for (const [k, v] of Object.entries(delta)) {
          if (!outPinSet.has(k)) {
            throw new Error(`Chip(${id}) Undeclared Output Pin "${k}". Declared out: [${outPins.join(", ")}]`);
          }
          const vCheck = validateSignalValueDrc(k, v);
          if (!vCheck.ok) {
            throw new Error(`Chip(${id}) Output DRC Violation: ${vCheck.reason}`);
          }
          if (hasOutContracts && Object.prototype.hasOwnProperty.call(outContracts, k) && v !== null) {
            const oCheck = validateContractShape(outContracts[k], v, `${id}.out.${k}`);
            if (!oCheck.ok) {
              throw new Error(`Chip(${id}) Output Contract Violation: ${oCheck.reason}`);
            }
          }
          fullOut[`${outPrefix}${k}`] = isFastCycle ? v : cloneBusSnap(v);
          writtenPins.push(k);
        }

        for (const p of outPins) {
          const key = `${outPrefix}${p}`;
          if (!Object.prototype.hasOwnProperty.call(fullOut, key)) {
            fullOut[key] = isInternalCycle ? rawInp[`${inPrefix}${p}`] : cloneBusSnap(rawInp[`${inPrefix}${p}`]);
          }
        }

        if (isInternalCycle) {
          Object.defineProperty(fullOut, "__writtenPins", { value: writtenPins, enumerable: false });
        }
        return fullOut;
      }

      // @why: [2026-11-01] W3 修理 + Lazy Clone 高速化。HIGH_Z や FAULT_BLOCKED で走らないチップではクローンを行わず、
      //   実際に発火するチップでのみ入力を clone して純関数境界を守る（fastCycle 時は参照渡しでゼロコピー駆動）。
      const busIn = {};
      for (const p of effectiveIn) {
        busIn[p] = isFastCycle ? rawInp[`${inPrefix}${p}`] : cloneBusSnap(rawInp[`${inPrefix}${p}`]);
      }

      for (const p of inPins) {
        if (busIn[p] === null) continue;
        const vCheck = validateSignalValueDrc(p, busIn[p]);
        if (!vCheck.ok) {
          throw new Error(`Chip(${id}) Input DRC Violation: ${vCheck.reason}`);
        }
      }
      const contractFault = checkInContractsOrTrip(busIn, rawInp, isInternalCycle, isFastCycle);
      if (contractFault) return contractFault;

      const delta = (await runFn(busIn)) || {};
      const fullOut = {};
      const writtenPins = [];

      for (const [k, v] of Object.entries(delta)) {
        if (!outPinSet.has(k)) {
          throw new Error(`Chip(${id}) Undeclared Output Pin "${k}". Declared out: [${outPins.join(", ")}]`);
        }
        const vCheck = validateSignalValueDrc(k, v);
        if (!vCheck.ok) {
          throw new Error(`Chip(${id}) Output DRC Violation: ${vCheck.reason}`);
        }
        if (hasOutContracts && Object.prototype.hasOwnProperty.call(outContracts, k) && v !== null) {
          const oCheck = validateContractShape(outContracts[k], v, `${id}.out.${k}`);
          if (!oCheck.ok) {
            throw new Error(`Chip(${id}) Output Contract Violation: ${oCheck.reason}`);
          }
        }
        fullOut[`${outPrefix}${k}`] = isFastCycle ? v : cloneBusSnap(v);
        writtenPins.push(k);
      }

      for (const p of outPins) {
        const key = `${outPrefix}${p}`;
        if (!Object.prototype.hasOwnProperty.call(fullOut, key)) {
          fullOut[key] = isInternalCycle ? rawInp[`${inPrefix}${p}`] : cloneBusSnap(rawInp[`${inPrefix}${p}`]);
        }
      }

      if (isInternalCycle) {
        Object.defineProperty(fullOut, "__writtenPins", { value: writtenPins, enumerable: false });
      }
      return fullOut;
    },
  });
}
// <<< /BLOCK defineChip

// >>> BLOCK mountMotherboard type=function
// §fn mountMotherboard（grep "§fn mountMotherboard" で入口へ飛べる）
export function mountMotherboard(chipsList, options = {}) {
  const chips = Object.freeze(Array.isArray(chipsList) ? [...chipsList] : Object.values(chipsList || {}));
  if (chips.length === 0) {
    throw new Error("mountMotherboard: at least 1 chip is required");
  }

  const seenIds = new Set();
  for (const c of chips) {
    if (!c || !c.isHardwareChip) {
      throw new Error(`mountMotherboard: invalid chip object (use defineChip)`);
    }
    if (seenIds.has(c.id)) {
      throw new Error(`mountMotherboard DRC Error: duplicate chip ID "${c.id}"`);
    }
    seenIds.add(c.id);
  }

  // @why: [2026-11-01] W5 修理。AI並列製造時に Chip 1 が `out: ["yen_sub_total"]`、Chip 2 が `in: ["yen_subtotal"]`
  //   のように信号線名を1文字タイポしたとき、後続スロットの未駆動入力信号線を定義時に即座に遮断する。
  //   （Slot 1＝入口チップだけは runBusCycle(initialBus) から外部信号を受け取れるが、createHardwareRig のように
  //    strictExternalSignals: true の場合は Slot 1 を含む全スロットで initialBus に無い未駆動信号を拒絶する）。
  const strictExternal = Boolean(options?.strictExternalSignals);
  const providedSignals = new Set([
    ...Object.keys(SYSTEM_BUS_LANES),
    ...(Array.isArray(options?.externalSignals) ? options.externalSignals : []),
  ]);
  const busDriver = new Map();
  const lines = [];
  let prevRuleId = null;

  for (let slotIdx = 0; slotIdx < chips.length; slotIdx++) {
    const chip = chips[slotIdx];
    const ruleId = `slot_${slotIdx + 1}_${chip.id}`;
    const assigns = [];

    for (const pin of chip.inPins) {
      if ((strictExternal || slotIdx > 0) && !providedSignals.has(pin) && !busDriver.has(pin)) {
        const outSet = new Set(chip.outPins);
        if (!outSet.has(pin)) {
          throw new Error(
            `mountMotherboard DRC Error [chip ${chip.id}]: input signal "${pin}" is never driven by any preceding chip or initialBus (available signals: [${[...providedSignals, ...busDriver.keys()].join(", ")}])`
          );
        }
      }
      const src = busDriver.get(pin) || `req.${pin}`;
      assigns.push(`${chip.id}.in_${pin} <- ${src}`);
    }

    const prefix = prevRuleId ? `>${prevRuleId} ` : "";
    lines.push(`${prefix}${ruleId}: ${assigns.join(" ; ")}`);
    prevRuleId = ruleId;

    for (const pin of chip.outPins) {
      busDriver.set(pin, `${chip.id}.out_${pin}`);
    }
  }

  const outAssigns = [];
  for (const [pin, src] of busDriver.entries()) {
    outAssigns.push(`res.${pin} <- ${src}`);
  }
  if (outAssigns.length > 0) {
    const prefix = prevRuleId ? `>${prevRuleId} ` : "";
    lines.push(`${prefix}bus_out: ${outAssigns.join(" ; ")}`);
  }

  const wiresText = lines.join("\n");
  const microsMap = {};
  for (const c of chips) {
    microsMap[c.id] = c;
  }

  async function runBusCycle(initialBus = {}, cycleOptions = {}) {
    // @why: [2026-11-01] W1 修理 + GPU高速化。Slot 1 が STATE を書き換えた後に Slot 2 が FLT（ブレーカー）を立てた場合、
    //   FLT 発生前の先行スロットによる STATE/CFG/VIEW/信号線の書き換えはサイクル開始前へ自動ロールバックし、
    //   FLT 信号と allowOnFault チップ（監査ロガー等）の出力だけを確定させる（トランザクション原子性）。
    //   各発火チップ自身が入力を clone するため、サイクル開始時の2重ディープクローンを廃し、HIGH_Z スロットは O(1) で素通しする。
    const fastCycle = Boolean(cycleOptions?.fastCycle);
    const entrySnap = fastCycle
      ? cycleOptions?.entrySnap || cloneBusSnap({ FLT: null, ...initialBus })
      : cloneBusSnap({
          FLT: null,
          ...initialBus,
        });
    const bus = fastCycle
      ? { FLT: null, ...initialBus }
      : { ...entrySnap };
    const faultPermittedOut = new Set(["FLT"]);
    let faultLatched = Boolean(bus.FLT);
    let latchedFaultValue = bus.FLT || null;
    const activeChips = [];
    const waveform = [];
    const nowUs = () =>
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now() * 1000
        : Date.now() * 1000;

    for (let slotIdx = 0; slotIdx < chips.length; slotIdx++) {
      const chip = chips[slotIdx];
      const t0 = nowUs();
      const faultBefore = Boolean(bus.FLT) || faultLatched;
      const rawInp = {
        __internalBusCycle: true,
        __fastCycle: fastCycle,
      };
      for (const pin of chip.inPins) {
        rawInp[`${chip.id}.in_${pin}`] = pin === "FLT" && faultLatched && !bus.FLT ? latchedFaultValue : bus[pin];
      }

      const rawOut = await chip.run(rawInp);
      const durationUs = Math.max(0, Math.round(nowUs() - t0));
      const changedPins = [];

      if (!rawOut || !rawOut.__passThrough) {
        const writtenPins = Array.isArray(rawOut?.__writtenPins) ? rawOut.__writtenPins : chip.outPins;
        for (const pin of writtenPins) {
          const nextVal = rawOut[`${chip.id}.out_${pin}`];
          const prevVal = bus[pin];
          const isDiff = fastCycle ? !Object.is(nextVal, prevVal) : !deepEqualBusVal(nextVal, prevVal);
          if (isDiff) changedPins.push(pin);
          bus[pin] = nextVal;
        }
      }

      if (bus.FLT) {
        faultLatched = true;
        latchedFaultValue = bus.FLT;
      }
      if (changedPins.length > 0) activeChips.push(chip.id);

      let state = "HIGH_Z";
      if (faultBefore && !chip.allowOnFault) {
        state = "FAULT_BLOCKED";
      } else if (!faultBefore && bus.FLT) {
        state = "FAULT_TRIPPED";
        if (chip.allowOnFault) {
          for (const p of changedPins) faultPermittedOut.add(p);
        }
      } else if (changedPins.length > 0) {
        state = "ACTIVE";
        if (faultBefore && chip.allowOnFault) {
          for (const p of changedPins) faultPermittedOut.add(p);
        }
      }

      waveform.push({
        slot: slotIdx + 1,
        chipId: chip.id,
        state,
        changedPins,
        durationUs,
      });
    }

    if (faultLatched || bus.FLT) {
      const finalFault = bus.FLT || latchedFaultValue;
      const rolledBus = cloneBusSnap(entrySnap);
      for (const p of faultPermittedOut) {
        rolledBus[p] = cloneBusSnap(bus[p]);
      }
      rolledBus.FLT = finalFault;
      for (const k of Object.keys(bus)) delete bus[k];
      Object.assign(bus, rolledBus);
      // @why: [2026-11-02] 第3次安定性監査修理。`runBusCycle(s, { fastCycle: true })` が直接呼ばれた場合、
      //   先行チップが `s.STATE.nested.x = 1` や `s.obj_map.set("x", 1)` / `s.obj_set.add(1)` のように
      //   ネストした参照や Map/Set を in-place 書き換えした後に後続チップが FLT を立てると、
      //   トップレベルだけの `Object.assign` では `ref.x`（既存ネスト参照）や Map/Set 内部スロットが戻らなかった。
      //   ∴ 再帰的にオブジェクト・配列・Map・Set・TypedArray の中身を entrySnap の値へ in-place 復元する。
      if (fastCycle && initialBus && typeof initialBus === "object") {
        const restoreInPlace = (target, snap, visited = new Set()) => {
          if (!target || typeof target !== "object" || !snap || typeof snap !== "object") return;
          if (visited.has(target)) return;
          visited.add(target);
          if (target instanceof Map && snap instanceof Map) {
            target.clear();
            for (const [mk, mv] of snap.entries()) {
              target.set(cloneBusSnap(mk), cloneBusSnap(mv));
            }
            return;
          }
          if (target instanceof Set && snap instanceof Set) {
            target.clear();
            for (const sv of snap.values()) {
              target.add(cloneBusSnap(sv));
            }
            return;
          }
          if (target instanceof Date && snap instanceof Date) {
            target.setTime(snap.getTime());
            return;
          }
          if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(target) && ArrayBuffer.isView(snap)) {
            const ta = new Uint8Array(target.buffer, target.byteOffset, target.byteLength);
            const sa = new Uint8Array(snap.buffer, snap.byteOffset, Math.min(target.byteLength, snap.byteLength));
            ta.set(sa);
            return;
          }
          if (Array.isArray(target) && Array.isArray(snap)) {
            const minLen = Math.min(target.length, snap.length);
            for (let i = 0; i < minLen; i++) {
              if (target[i] && typeof target[i] === "object" && snap[i] && typeof snap[i] === "object") {
                restoreInPlace(target[i], snap[i], visited);
              } else {
                target[i] = cloneBusSnap(snap[i]);
              }
            }
            if (target.length > snap.length) {
              target.length = snap.length;
            } else {
              for (let i = minLen; i < snap.length; i++) {
                target.push(cloneBusSnap(snap[i]));
              }
            }
            return;
          }
          if (!Array.isArray(target) && !Array.isArray(snap)) {
            for (const tk of Object.keys(target)) {
              if (!Object.prototype.hasOwnProperty.call(snap, tk)) {
                delete target[tk];
              }
            }
            for (const [sk, sv] of Object.entries(snap)) {
              if (target[sk] && typeof target[sk] === "object" && sv && typeof sv === "object") {
                restoreInPlace(target[sk], sv, visited);
              } else {
                target[sk] = cloneBusSnap(sv);
              }
            }
          }
        };
        for (const [k, snapVal] of Object.entries(entrySnap)) {
          if (k === "CMD" || k === "FLT" || faultPermittedOut.has(k)) continue;
          const origVal = initialBus[k];
          if (origVal && typeof origVal === "object" && snapVal && typeof snapVal === "object") {
            restoreInPlace(origVal, snapVal);
          }
        }
      }
    }

    return {
      ok: !bus.FLT,
      fault: bus.FLT || null,
      bus,
      activeChips,
      waveform,
      get: (pin) => bus[pin],
    };
  }

  return Object.freeze({
    chips,
    micros: Object.freeze(microsMap),
    wiresText,
    drivenLanes: Object.freeze([...busDriver.keys()]),
    runBusCycle,
  });
}
// <<< /BLOCK mountMotherboard

// >>> BLOCK defineDisplay type=function
// §fn defineDisplay（grep "§fn defineDisplay" で入口へ飛べる）
// @why: [2026-11-01] 実装速度実験（projects/lab-booking-ab §9）で、worker が report を async にし、
//   さらに誰も書かない AUDIT を読んでいたのに、defineDisplay には DRC が無いため例外にならず静かに `{}` を返した。
//   チップ境界だけ早期停止しても、派生ビューが黙って壊れるなら「形はテスト前に止まる」は半分嘘になる。
//   ∴ ①render の戻り値が Promise / undefined なら flushVram で即座に DRC 例外（VRAM は同期ラッチであり非同期を許さない）
//   ②out 接頭辞（yen_ / cnt_ / obj_ 等）を指定した場合は validateSignalValueDrc で出力の型を検査
//   ③明示 watch ピン（spec.watch を手で書いた時）は createHardwareRig 接続時に「チップ出力または initialBus に実在するか」を DRC 検査。
export function defineDisplay(portId, spec) {
  if (!portId || typeof portId !== "string" || !/^[A-Z0-9_]+$/.test(portId)) {
    throw new Error(`defineDisplay: portId "${portId}" must be uppercase hardware port name (e.g. HDMI_3D, DP_MAIN)`);
  }
  const renderFn = typeof spec === "function" ? spec : spec?.render;
  if (typeof renderFn !== "function") {
    throw new Error(`defineDisplay(${portId}): render(vram) function is required`);
  }
  const explicitWatch = Array.isArray(spec?.watch);
  const watch = explicitWatch
    ? [...spec.watch]
    : ["VIEW", "STATE", "CFG", "AUDIT", "FLT"];
  if (watch.length === 0) {
    throw new Error(`defineDisplay(${portId}) DRC Error [watch]: watch list must be non-empty`);
  }
  for (const w of watch) {
    const check = validatePinNameDrc(w);
    if (!check.ok) throw new Error(`defineDisplay(${portId}) DRC Error [watch]: ${check.reason}`);
  }
  const outSignal = spec && typeof spec === "object" && spec.out !== undefined ? spec.out : null;
  if (outSignal !== null) {
    if (typeof outSignal !== "string" || !Object.keys(SIGNAL_PREFIX_RULES).some((p) => outSignal.startsWith(p))) {
      throw new Error(
        `defineDisplay(${portId}) DRC Error [out]: out "${outSignal}" must start with a signal prefix (${Object.keys(SIGNAL_PREFIX_RULES).join(", ")})`
      );
    }
  }

  return Object.freeze({
    portId,
    isHardwareDisplay: true,
    watch,
    explicitWatch,
    outSignal,
    render: renderFn,
  });
}
// <<< /BLOCK defineDisplay

// >>> BLOCK cloneBusSnap type=function
function cloneBusSnap(val, seen = new WeakMap()) {
  if (val === undefined || val === null || typeof val !== "object") return val;
  if (seen.has(val)) return seen.get(val);
  if (val instanceof Date) return new Date(val.getTime());
  if (val instanceof RegExp) return new RegExp(val.source, val.flags);
  if (val instanceof Map) {
    const out = new Map();
    seen.set(val, out);
    for (const [k, v] of val.entries()) {
      out.set(cloneBusSnap(k, seen), cloneBusSnap(v, seen));
    }
    return out;
  }
  if (val instanceof Set) {
    const out = new Set();
    seen.set(val, out);
    for (const v of val.values()) {
      out.add(cloneBusSnap(v, seen));
    }
    return out;
  }
  if (Array.isArray(val)) {
    const out = new Array(val.length);
    seen.set(val, out);
    for (let i = 0; i < val.length; i++) {
      out[i] = cloneBusSnap(val[i], seen);
    }
    return out;
  }
  if (typeof ArrayBuffer !== "undefined") {
    if (val instanceof ArrayBuffer) {
      const out = val.slice(0);
      seen.set(val, out);
      return out;
    }
    if (ArrayBuffer.isView(val)) {
      if (typeof Buffer !== "undefined" && typeof Buffer.isBuffer === "function" && Buffer.isBuffer(val)) {
        const out = Buffer.from(val);
        seen.set(val, out);
        return out;
      }
      const copiedBuf = val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
      if (typeof DataView !== "undefined" && val instanceof DataView) {
        const out = new DataView(copiedBuf);
        seen.set(val, out);
        return out;
      }
      const out = new val.constructor(copiedBuf);
      seen.set(val, out);
      return out;
    }
  }
  const proto = Object.getPrototypeOf(val);
  const out = proto === null ? Object.create(null) : proto === Object.prototype ? {} : Object.create(proto);
  seen.set(val, out);
  for (const k of Object.keys(val)) {
    out[k] = cloneBusSnap(val[k], seen);
  }
  return out;
}

function deepEqualBusVal(a, b, activePairs = new Map()) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  let setForA = activePairs.get(a);
  if (setForA) {
    if (setForA.has(b)) return true;
  } else {
    setForA = new Set();
    activePairs.set(a, setForA);
  }
  setForA.add(b);
  try {
    if (a instanceof Date || b instanceof Date) {
      return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
    }
    if (a instanceof RegExp || b instanceof RegExp) {
      return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
    }
    if (typeof ArrayBuffer !== "undefined") {
      if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
        if (!(a instanceof ArrayBuffer) || !(b instanceof ArrayBuffer) || a.byteLength !== b.byteLength) return false;
        const ua = new Uint8Array(a);
        const ub = new Uint8Array(b);
        for (let i = 0; i < ua.length; i++) {
          if (ua[i] !== ub[i]) return false;
        }
        return true;
      }
      if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
        if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
        if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
        if (typeof DataView !== "undefined" && (a instanceof DataView || b instanceof DataView)) {
          if (!(a instanceof DataView) || !(b instanceof DataView)) return false;
          for (let i = 0; i < a.byteLength; i++) {
            if (a.getUint8(i) !== b.getUint8(i)) return false;
          }
          return true;
        }
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
          if (!Object.is(a[i], b[i])) return false;
        }
        return true;
      }
    }
    if (a instanceof Map || b instanceof Map) {
      if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
      const entriesB = [...b.entries()];
      const usedB = new Uint8Array(entriesB.length);
      for (const [ka, va] of a.entries()) {
        if (b.has(ka) && (ka === null || typeof ka !== "object")) {
          if (!deepEqualBusVal(va, b.get(ka), activePairs)) return false;
          const idx = entriesB.findIndex(([kb], i) => !usedB[i] && Object.is(kb, ka));
          if (idx !== -1) usedB[idx] = 1;
          continue;
        }
        let matched = false;
        for (let i = 0; i < entriesB.length; i++) {
          if (usedB[i]) continue;
          const [kb, vb] = entriesB[i];
          if (deepEqualBusVal(ka, kb, activePairs) && deepEqualBusVal(va, vb, activePairs)) {
            usedB[i] = 1;
            matched = true;
            break;
          }
        }
        if (!matched) return false;
      }
      return true;
    }
    if (a instanceof Set || b instanceof Set) {
      if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
      const arrA = [...a.values()];
      const arrB = [...b.values()];
      const usedB = new Uint8Array(arrB.length);
      for (let i = 0; i < arrA.length; i++) {
        let matched = false;
        for (let j = 0; j < arrB.length; j++) {
          if (usedB[j]) continue;
          if (deepEqualBusVal(arrA[i], arrB[j], activePairs)) {
            usedB[j] = 1;
            matched = true;
            break;
          }
        }
        if (!matched) return false;
      }
      return true;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        const hasA = Object.prototype.hasOwnProperty.call(a, i);
        const hasB = Object.prototype.hasOwnProperty.call(b, i);
        if (hasA !== hasB) return false;
        if (hasA && !deepEqualBusVal(a[i], b[i], activePairs)) return false;
      }
      return true;
    }
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqualBusVal(a[k], b[k], activePairs)) return false;
    }
    return true;
  } finally {
    setForA.delete(b);
  }
}
// <<< /BLOCK cloneBusSnap

// >>> BLOCK parseHidSignal type=function
// §fn parseHidSignal（grep "§fn parseHidSignal" で入口へ飛べる）
export function parseHidSignal(signal, extraPayload) {
  if (signal && typeof signal === "object") {
    let rawStr = "[object]";
    try {
      rawStr = JSON.stringify(signal);
    } catch {
      rawStr = "[circular]";
    }
    return {
      irq: String(signal.irq || signal.type || "HID_EVENT"),
      payload: signal.payload !== undefined ? signal.payload : (extraPayload !== undefined ? extraPayload : signal),
      raw: rawStr,
    };
  }
  const str = String(signal || "").trim();
  const colonIdx = str.indexOf(":");
  if (colonIdx === -1) {
    return {
      irq: str || "NOP",
      payload: extraPayload !== undefined ? extraPayload : null,
      raw: str,
    };
  }
  const irq = str.slice(0, colonIdx).trim();
  const rawVal = str.slice(colonIdx + 1).trim();
  let parsed = rawVal;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rawVal)) {
    parsed = Number(rawVal);
  } else if (rawVal === "true") {
    parsed = true;
  } else if (rawVal === "false") {
    parsed = false;
  }
  return {
    irq,
    payload: extraPayload !== undefined ? extraPayload : parsed,
    raw: str,
  };
}
// <<< /BLOCK parseHidSignal

// >>> BLOCK createHardwareRig type=function
// §fn createHardwareRig（grep "§fn createHardwareRig" で入口へ飛べる）
export function createHardwareRig(config = {}) {
  const { board, chips, initialBus = {}, displays = [], nvram = null } = config;
  const motherboard =
    board ||
    mountMotherboard(chips, {
      externalSignals: Object.keys(initialBus || {}),
      strictExternalSignals: true,
    });
  const connectedDisplays = Array.isArray(displays) ? [...displays] : Object.values(displays || {});

  const drivenSet = new Set([
    ...(motherboard.drivenLanes || []),
    ...Object.keys(initialBus || {}),
    "FLT",
    "CMD",
  ]);
  for (const d of connectedDisplays) {
    if (!d || !d.isHardwareDisplay) {
      throw new Error("createHardwareRig: invalid display object (use defineDisplay)");
    }
    if (d.explicitWatch) {
      for (const w of d.watch) {
        if (!drivenSet.has(w)) {
          throw new Error(
            `createHardwareRig DRC Error [display ${d.portId}]: watched pin "${w}" is never driven by any chip or initialBus`
          );
        }
      }
    }
  }

  // @why: [2026-11-01] 予約台帳 A/B 実験（projects/lab-booking-ab §1）で、CMOS Undo に上限が無いため
  //   「深さ上限50」の1ケースだけ落ち、利用側が12行の自前履歴を書く羽目になった。
  //   maxHistory（または cmos.maxHistory）を既定 50 で内蔵し、0 / Infinity で無制限も選べるようにする。
  const rawMaxHist =
    config.maxHistory !== undefined
      ? config.maxHistory
      : config.cmos && typeof config.cmos === "object" && config.cmos.maxHistory !== undefined
        ? config.cmos.maxHistory
        : 50;
  if (
    rawMaxHist !== Infinity &&
    (typeof rawMaxHist !== "number" || !Number.isInteger(rawMaxHist) || rawMaxHist < 0)
  ) {
    throw new Error(`createHardwareRig: maxHistory must be a non-negative integer or Infinity (got ${rawMaxHist})`);
  }
  const maxHistory = rawMaxHist === 0 ? Infinity : rawMaxHist;

  // @why: [2026-11-11] 長編エディタ・ゲーム向け CMOS 軽量化改修。
  //   既定は後方互換のため全バス（CMD/FLT除く）を保存するが、`cmos: { lanes: ["STATE", "CFG"] }` 指定時は
  //   50世代の履歴リングから巨大な派生 `VIEW` 等を除外してメモリ・クローン負荷を抑え、
  //   Undo/Redo/Seek 復元時に派生レーンを回路から決定論的に再計算（`recompute !== false`）する。
  const cmosCfg = config.cmos && typeof config.cmos === "object" ? config.cmos : null;
  let cmosLanes = null;
  if (cmosCfg && cmosCfg.lanes !== undefined && cmosCfg.lanes !== null) {
    if (!Array.isArray(cmosCfg.lanes) || cmosCfg.lanes.length === 0) {
      throw new Error("createHardwareRig DRC Error [cmos.lanes]: lanes must be a non-empty array of bus/signal names");
    }
    for (const lane of cmosCfg.lanes) {
      if (lane === "CMD" || lane === "FLT") {
        throw new Error(`createHardwareRig DRC Error [cmos.lanes]: transient lane "${lane}" cannot be stored in CMOS history`);
      }
      const lCheck = validatePinNameDrc(lane);
      if (!lCheck.ok) {
        throw new Error(`createHardwareRig DRC Error [cmos.lanes]: ${lCheck.reason}`);
      }
      if (!drivenSet.has(lane)) {
        throw new Error(
          `createHardwareRig DRC Error [cmos.lanes]: lane "${lane}" is never driven by any chip or initialBus`
        );
      }
    }
    cmosLanes = [...new Set(cmosCfg.lanes)];
  }
  const cmosRecompute = cmosLanes ? cmosCfg?.recompute !== false : false;

  // NVRAM (Non-Volatile Flash ROM) configuration
  const nvramKey = typeof nvram === "string" ? nvram : nvram?.key || null;
  const nvramLanes = Array.isArray(nvram?.lanes) ? nvram.lanes : ["STATE", "CFG"];
  const nvramStorage =
    (nvram && typeof nvram === "object" && nvram.storage) ||
    (typeof globalThis !== "undefined" && globalThis.localStorage ? globalThis.localStorage : null);

  for (const [k, v] of Object.entries(initialBus || {})) {
    const pCheck = validatePinNameDrc(k);
    if (!pCheck.ok) throw new Error(`createHardwareRig DRC Error [initialBus]: ${pCheck.reason}`);
    if (v !== null) {
      const vCheck = validateSignalValueDrc(k, v);
      if (!vCheck.ok) throw new Error(`createHardwareRig DRC Error [initialBus]: ${vCheck.reason}`);
    }
  }

  const factoryBus = {
    CMD: null,
    CFG: null,
    STATE: null,
    AUDIT: null,
    VIEW: null,
    FLT: null,
    ...cloneBusSnap(initialBus),
  };

  let currentBus = cloneBusSnap(factoryBus);

  function loadNvram() {
    if (!nvramKey || !nvramStorage || typeof nvramStorage.getItem !== "function") return false;
    try {
      const raw = nvramStorage.getItem(nvramKey);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      // @why: [2026-11-01] W6 修理。localStorage に壊れた型（yen_total: "9999_HACKED" や STATE: null）が
      //   残っていると起動直後から型契約が破綻するため、復元前に全レーンを DRC 検査し、1つでも違反があれば
      //   NVRAM 全体を棄却して factoryBus を維持する（部分復元による不整合も防ぐ）。
      const staged = {};
      for (const lane of nvramLanes) {
        if (!Object.prototype.hasOwnProperty.call(parsed, lane)) continue;
        const val = parsed[lane];
        const vCheck = validateSignalValueDrc(lane, val);
        if (!vCheck.ok) return false;
        const initVal = factoryBus[lane];
        if (initVal !== null && initVal !== undefined && typeof initVal === "object") {
          if (val === null || typeof val !== "object" || Array.isArray(val) !== Array.isArray(initVal)) {
            return false;
          }
        }
        staged[lane] = cloneBusSnap(val);
      }
      for (const [lane, val] of Object.entries(staged)) {
        currentBus[lane] = val;
      }
      return Object.keys(staged).length > 0;
    } catch {
      return false;
    }
  }

  function syncNvram() {
    if (!nvramKey || !nvramStorage || typeof nvramStorage.setItem !== "function") return false;
    try {
      const snap = {};
      for (const lane of nvramLanes) {
        snap[lane] = currentBus[lane];
      }
      nvramStorage.setItem(nvramKey, JSON.stringify(snap));
      return true;
    } catch {
      return false;
    }
  }

  // Auto-restore from NVRAM on rig boot
  const restoredFromNvram = loadNvram();
  let pendingAsyncNvramBoot = false;
  if (restoredFromNvram) {
    // @why: [2026-11-11] 再レビュー修理。NVRAM から `STATE` / `CFG` を復元して起動した直後、
    //   派生レーン（`VIEW` や `yen_*` 等）が initialBus の初期値のまま残り `flushVram()` でスプリットブレインになっていた。
    //   NVRAM 復元レーンを固定したまま、同期投影チップを起動時に1パス走らせて派生レーンを揃える（非同期チップがある場合は hidQueue 先頭へ連結）。
    const lockedSet = new Set(nvramLanes);
    const bootBus = { ...cloneBusSnap(currentBus), CMD: null, FLT: null };
    let aborted = false;
    for (const chip of motherboard.chips) {
      if (!chip || typeof chip.userRunFn !== "function") continue;
      try {
        const busIn = {};
        for (const p of chip.inPins) {
          busIn[p] = cloneBusSnap(bootBus[p]);
        }
        if (chip.enFn) {
          const enRes = chip.enFn(busIn);
          if (enRes && typeof enRes.then === "function") {
            pendingAsyncNvramBoot = true;
            continue;
          }
          if (!enRes) continue;
        }
        let inOk = true;
        for (const p of chip.declaredInPins || []) {
          if (busIn[p] === null) continue;
          if (!validateSignalValueDrc(p, busIn[p]).ok) {
            inOk = false;
            break;
          }
        }
        if (!inOk) {
          aborted = true;
          break;
        }
        const delta = chip.userRunFn(busIn);
        if (delta && typeof delta.then === "function") {
          pendingAsyncNvramBoot = true;
          continue;
        }
        if (!delta || typeof delta !== "object") continue;
        if (delta.FLT) {
          aborted = true;
          break;
        }
        const allowedOut = new Set(chip.outPins || []);
        for (const [k, v] of Object.entries(delta)) {
          if (!allowedOut.has(k) || !validateSignalValueDrc(k, v).ok) {
            aborted = true;
            break;
          }
          if (!lockedSet.has(k) && k !== "CMD" && k !== "FLT") {
            bootBus[k] = cloneBusSnap(v);
          }
        }
        if (aborted) break;
      } catch {
        aborted = true;
        break;
      }
    }
    if (!aborted) {
      currentBus = { ...bootBus, CMD: null, FLT: null };
    }
  }

  const cmosHistory = [];
  const cmosFuture = [];
  const vramOutBuffer = {};
  const dmaUnsubscribers = [];
  let vsyncCount = 0;
  let lastInterrupt = null;
  let lastWaveform = [];
  let lastValidFullSnap = takeFullBusSnapshot(currentBus);
  let hidQueue = pendingAsyncNvramBoot
    ? motherboard
        .runBusCycle({ ...cloneBusSnap(currentBus), CMD: null, FLT: null }, { fastCycle: false })
        .then((reRes) => {
          if (reRes && reRes.ok) {
            const lockedSnap = {};
            for (const lane of nvramLanes) lockedSnap[lane] = cloneBusSnap(currentBus[lane]);
            currentBus = { ...currentBus, ...reRes.bus, ...lockedSnap, CMD: null, FLT: null };
            lastValidFullSnap = takeFullBusSnapshot(currentBus);
          }
        })
        .catch(() => {})
    : Promise.resolve();

  function takeFullBusSnapshot(busObj) {
    const snap = {};
    for (const [k, v] of Object.entries(busObj || {})) {
      if (k === "CMD" || k === "FLT") continue;
      snap[k] = cloneBusSnap(v);
    }
    return snap;
  }

  // @why: [2026-11-01] W4 修理 + [2026-11-11] `cmos.lanes` 軽量スナップショット対応。
  //   既定は CMD / FLT を除く全バスレーン＆全カスタム信号線を保存し、`cmos.lanes` 指定時のみ指定レーンに絞る。
  function takeCmosSnapshot(busObj) {
    if (!cmosLanes) return takeFullBusSnapshot(busObj);
    const snap = {};
    if (busObj && typeof busObj === "object") {
      for (const lane of cmosLanes) {
        if (Object.prototype.hasOwnProperty.call(busObj, lane)) {
          snap[lane] = cloneBusSnap(busObj[lane]);
        }
      }
    }
    return snap;
  }

  function applyPreservedFaultHistory(nextBus) {
    if (currentBus?.AUDIT?.faultHistory && nextBus.AUDIT && typeof nextBus.AUDIT === "object") {
      nextBus.AUDIT = {
        ...nextBus.AUDIT,
        faultCount: currentBus.AUDIT.faultCount,
        faultHistory: cloneBusSnap(currentBus.AUDIT.faultHistory),
      };
    } else if (currentBus?.AUDIT?.faultHistory && !nextBus.AUDIT) {
      nextBus.AUDIT = {
        halted: false,
        faultCode: null,
        faultMessage: null,
        faultCount: currentBus.AUDIT.faultCount,
        faultHistory: cloneBusSnap(currentBus.AUDIT.faultHistory),
      };
    }
  }

  async function restoreFromCmosSnapshot(targetSnap) {
    if (!cmosLanes) {
      const nextBus = { CMD: null, ...cloneBusSnap(targetSnap), FLT: null };
      applyPreservedFaultHistory(nextBus);
      return nextBus;
    }
    const locked = cloneBusSnap(targetSnap);
    let nextBus = { ...cloneBusSnap(factoryBus), ...locked, CMD: null, FLT: null };
    if (cmosRecompute) {
      const reRes = await motherboard.runBusCycle({ ...nextBus, CMD: null, FLT: null }, { fastCycle: false });
      if (reRes.ok) {
        nextBus = { ...nextBus, ...reRes.bus, ...cloneBusSnap(locked), CMD: null, FLT: null };
      }
    }
    applyPreservedFaultHistory(nextBus);
    return nextBus;
  }

  function renderVramStaged(busState, histArr, futArr, irqInfo, fastMode = false, waveformArr = lastWaveform) {
    const nextVsync = vsyncCount + 1;
    const baseBus = fastMode ? busState : cloneBusSnap(busState);
    const frame = Object.freeze({
      ...baseBus,
      vsync: nextVsync,
      canUndo: histArr.length > 0,
      canRedo: futArr.length > 0,
      historyDepth: histArr.length,
      futureDepth: futArr.length,
      restoredFromNvram,
      lastInterrupt: irqInfo,
      waveform: fastMode ? waveformArr : cloneBusSnap(waveformArr),
    });
    const nextVram = {};
    for (const disp of connectedDisplays) {
      const rendered = disp.render(frame);
      if (rendered && typeof rendered.then === "function") {
        throw new Error(
          `Display(${disp.portId}) DRC Violation: render(frame) returned a Promise (VRAM latch must be synchronous)`
        );
      }
      if (rendered === undefined) {
        throw new Error(
          `Display(${disp.portId}) DRC Violation: render(frame) returned undefined (return an explicit value)`
        );
      }
      if (disp.outSignal) {
        const vCheck = validateSignalValueDrc(disp.outSignal, rendered);
        if (!vCheck.ok) {
          throw new Error(`Display(${disp.portId}) Output DRC Violation: ${vCheck.reason}`);
        }
      }
      nextVram[disp.portId] = fastMode ? rendered : cloneBusSnap(rendered);
    }
    vsyncCount = nextVsync;
    for (const k of Object.keys(vramOutBuffer)) delete vramOutBuffer[k];
    Object.assign(vramOutBuffer, nextVram);
    return frame;
  }

  function flushVram() {
    return renderVramStaged(currentBus, cmosHistory, cmosFuture, lastInterrupt, false);
  }

  async function executeHidCycle(signal, extraPayload, options = {}) {
    const decoded = parseHidSignal(signal, extraPayload);

    if (decoded.irq === "NVRAM_RESET") {
      const nextBus = cloneBusSnap(factoryBus);
      const frame = renderVramStaged(nextBus, [], [], decoded);
      if (nvramKey && nvramStorage && typeof nvramStorage.removeItem === "function") {
        try { nvramStorage.removeItem(nvramKey); } catch {}
      }
      cmosHistory.length = 0;
      cmosFuture.length = 0;
      currentBus = nextBus;
      lastValidFullSnap = takeFullBusSnapshot(nextBus);
      lastInterrupt = decoded;
      return { ok: true, irq: decoded.irq, frame, vram: cloneBusSnap(vramOutBuffer) };
    }

    if (decoded.irq === "CMOS_SEEK") {
      const targetDepth =
        decoded.payload && typeof decoded.payload === "object"
          ? Number(decoded.payload.depth ?? decoded.payload.index)
          : Number(decoded.payload);
      const totalSnaps = cmosHistory.length + cmosFuture.length;
      if (!Number.isInteger(targetDepth) || targetDepth < 0 || targetDepth > totalSnaps) {
        const frame = renderVramStaged(currentBus, cmosHistory, cmosFuture, decoded);
        lastInterrupt = decoded;
        return { ok: true, applied: false, irq: decoded.irq, frame, vram: cloneBusSnap(vramOutBuffer) };
      }
      if (targetDepth === cmosHistory.length) {
        const frame = renderVramStaged(currentBus, cmosHistory, cmosFuture, decoded);
        lastInterrupt = decoded;
        return { ok: true, applied: false, irq: decoded.irq, frame, vram: cloneBusSnap(vramOutBuffer) };
      }
      // Reconstruct ordered timeline of snapshots: [...cmosHistory, currentValidSnap, ...cmosFuture.slice().reverse()]
      const curValidSnap = currentBus.FLT ? takeCmosSnapshot(lastValidFullSnap) : takeCmosSnapshot(currentBus);
      const timeline = [
        ...cmosHistory,
        curValidSnap,
        ...cmosFuture.slice().reverse(),
      ];
      const targetSnap = timeline[targetDepth];
      const nextHist = timeline.slice(0, targetDepth);
      const nextFut = timeline.slice(targetDepth + 1).reverse();
      const nextBus = await restoreFromCmosSnapshot(targetSnap);
      const frame = renderVramStaged(nextBus, nextHist, nextFut, decoded);
      cmosHistory.length = 0;
      cmosHistory.push(...nextHist);
      cmosFuture.length = 0;
      cmosFuture.push(...nextFut);
      currentBus = nextBus;
      lastValidFullSnap = takeFullBusSnapshot(nextBus);
      syncNvram();
      lastInterrupt = decoded;
      return { ok: true, applied: true, irq: decoded.irq, frame, vram: cloneBusSnap(vramOutBuffer) };
    }

    if (decoded.irq === "FLT_INJECT") {
      const fltMsg =
        decoded.payload && typeof decoded.payload === "object"
          ? String(decoded.payload.reason || decoded.payload.code || "MANUAL_FAULT_INJECTED")
          : String(decoded.payload || "MANUAL_FAULT_INJECTED");
      const cycleRes = await motherboard.runBusCycle(
        {
          ...currentBus,
          CMD: { irq: "FLT_INJECT", payload: decoded.payload, raw: decoded.raw },
          FLT: fltMsg,
        },
        { fastCycle: false }
      );
      const nextBus = { ...currentBus, ...cycleRes.bus, FLT: fltMsg };
      const frame = renderVramStaged(nextBus, cmosHistory, cmosFuture, decoded, false, cycleRes.waveform);
      currentBus = nextBus;
      lastInterrupt = decoded;
      lastWaveform = cycleRes.waveform || [];
      return {
        ok: false,
        fault: fltMsg,
        irq: decoded.irq,
        activeChips: cycleRes.activeChips,
        waveform: cycleRes.waveform,
        frame,
        vram: cloneBusSnap(vramOutBuffer),
      };
    }

    if (decoded.irq === "CMOS_UNDO") {
      const applied = cmosHistory.length > 0;
      const nextHist = [...cmosHistory];
      const nextFut = [...cmosFuture];
      let nextBus = currentBus;
      if (applied) {
        const curValidSnap = currentBus.FLT ? takeCmosSnapshot(lastValidFullSnap) : takeCmosSnapshot(currentBus);
        nextFut.push(curValidSnap);
        const prev = nextHist.pop();
        nextBus = await restoreFromCmosSnapshot(prev);
      }
      const frame = renderVramStaged(nextBus, nextHist, nextFut, decoded);
      if (applied) {
        cmosHistory.length = 0;
        cmosHistory.push(...nextHist);
        cmosFuture.length = 0;
        cmosFuture.push(...nextFut);
        currentBus = nextBus;
        lastValidFullSnap = takeFullBusSnapshot(nextBus);
        syncNvram();
      }
      lastInterrupt = decoded;
      return { ok: true, applied, irq: decoded.irq, frame, vram: cloneBusSnap(vramOutBuffer) };
    }

    if (decoded.irq === "CMOS_REDO") {
      const applied = cmosFuture.length > 0;
      const nextHist = [...cmosHistory];
      const nextFut = [...cmosFuture];
      let nextBus = currentBus;
      if (applied) {
        const curValidSnap = currentBus.FLT ? takeCmosSnapshot(lastValidFullSnap) : takeCmosSnapshot(currentBus);
        nextHist.push(curValidSnap);
        if (nextHist.length > maxHistory) nextHist.shift();
        const next = nextFut.pop();
        nextBus = await restoreFromCmosSnapshot(next);
      }
      const frame = renderVramStaged(nextBus, nextHist, nextFut, decoded);
      if (applied) {
        cmosHistory.length = 0;
        cmosHistory.push(...nextHist);
        cmosFuture.length = 0;
        cmosFuture.push(...nextFut);
        currentBus = nextBus;
        lastValidFullSnap = takeFullBusSnapshot(nextBus);
        syncNvram();
      }
      lastInterrupt = decoded;
      return { ok: true, applied, irq: decoded.irq, frame, vram: cloneBusSnap(vramOutBuffer) };
    }

    // @why: [2026-11-01] GPU 60fps 高速化。アニメーションティック等で `recordHistory: false` が指定された場合は、
    //   CMOS 履歴への積載と再帰比較（deepEqualBusVal）をスキップする。
    //   ただし [2026-11-02] レビュー指摘（実測）：`!wantHistory` を暗黙に `fastCycle`（ゼロコピー参照渡し）へ
    //   直結すると、チップが STATE を in-place 書き換えした後に描画（renderVramStaged）が例外を投げた場合、
    //   未確定の破壊が currentBus にそのまま残留する（実測: FAST_STATE_AFTER_REJECT {"n":1}）。
    //   ∴ `recordHistory: false` は履歴積載のみをスキップし、`fastCycle` は明示 `options.fast: true` のときだけ有効化する。
    //   さらに `options.fast: true` 時も lastValidFullSnap を退避として保持し、描画例外時はサイクル開始前へ復元する。
    const wantHistory = options.recordHistory !== false;
    const fastMode = Boolean(options.fast);
    const beforeSnap = wantHistory ? (currentBus.FLT ? takeCmosSnapshot(lastValidFullSnap) : takeCmosSnapshot(currentBus)) : null;

    let cycleRes;
    try {
      cycleRes = await motherboard.runBusCycle(
        {
          ...currentBus,
          CMD: {
            irq: decoded.irq,
            payload: decoded.payload,
            raw: decoded.raw,
            ...(decoded.payload && typeof decoded.payload === "object" ? decoded.payload : {}),
          },
          FLT: null,
        },
        { fastCycle: fastMode, entrySnap: lastValidFullSnap }
      );
    } catch (err) {
      if (fastMode) {
        currentBus = { CMD: null, ...cloneBusSnap(lastValidFullSnap), FLT: currentBus.FLT || null };
      }
      throw err;
    }

    const nextBus = {
      ...currentBus,
      ...cycleRes.bus,
    };

    const afterSnap = wantHistory && cycleRes.ok ? takeCmosSnapshot(nextBus) : null;
    const shouldRecord = Boolean(wantHistory && cycleRes.ok && !deepEqualBusVal(beforeSnap, afterSnap));
    const nextHist = shouldRecord ? [...cmosHistory] : cmosHistory;
    let nextFut = shouldRecord ? [] : cmosFuture;
    if (shouldRecord) {
      nextHist.push(beforeSnap);
      if (nextHist.length > maxHistory) nextHist.shift();
    }

    // @why: [2026-11-01] 独立監査第3ラウンド修理。VRAMモニター描画（renderVramStaged）が例外を投げた場合は、
    //   currentBus・cmosHistory・NVRAM を確定させずサイクル開始前の状態を無傷に保つ。
    let frame;
    try {
      frame = renderVramStaged(nextBus, nextHist, nextFut, decoded, fastMode, cycleRes.waveform);
    } catch (err) {
      if (fastMode) {
        currentBus = { CMD: null, ...cloneBusSnap(lastValidFullSnap), FLT: currentBus.FLT || null };
      }
      throw err;
    }

    currentBus = nextBus;
    if (cycleRes.ok) {
      lastValidFullSnap = takeFullBusSnapshot(nextBus);
    }
    lastInterrupt = decoded;
    lastWaveform = cycleRes.waveform || [];
    if (shouldRecord) {
      cmosHistory.length = 0;
      cmosHistory.push(...nextHist);
      cmosFuture.length = 0;
    }
    // @why: [2026-11-04] 第5次レビュー指摘③（実測: `recordHistory: false` で成功した状態変更が NVRAM へ保存されず、
    //   再起動で消えていた）。Undo 履歴への積載抑制（`recordHistory: false`）と NVRAM への永続化を分離し、
    //   サイクル成功時は `options.syncNvram !== false` であれば NVRAM を同期する。
    if (cycleRes.ok && options.syncNvram !== false) {
      syncNvram();
    }

    return {
      ok: cycleRes.ok,
      fault: cycleRes.fault,
      irq: decoded.irq,
      activeChips: cycleRes.activeChips,
      waveform: cycleRes.waveform,
      frame,
      vram: fastMode ? { ...vramOutBuffer } : cloneBusSnap(vramOutBuffer),
    };
  }

  // @why: [2026-11-01] W2 修理。複数の非同期 HID / DMA 割り込みが同時に到着したとき、並列に走ると
  //   後から終わったサイクルが先のサイクルの結果を上書きする（Lost Update）。FIFO キューで厳密に直列化する。
  function dispatchHid(signal, extraPayload, options = {}) {
    const runNext = () => executeHidCycle(signal, extraPayload, options);
    const p = hidQueue.then(runNext, runNext);
    hidQueue = p.catch(() => {});
    return p;
  }

  /**
   * 外部非同期ソース（WebSocket/SSE・AI思考タイマー等）をDMA割り込み線として接続する。
   */
  function connectDma(subscribeFn) {
    if (typeof subscribeFn !== "function") {
      throw new Error("connectDma: subscribeFn((irq, payload) => Promise) is required");
    }
    let active = true;
    const emitDma = (irqOrSignal, payload, options) => {
      if (!active) return Promise.resolve({ ok: false, disconnected: true });
      return dispatchHid(irqOrSignal, payload, options);
    };
    const cleanup = subscribeFn(emitDma);
    const disconnect = () => {
      if (!active) return;
      active = false;
      const idx = dmaUnsubscribers.indexOf(disconnect);
      if (idx !== -1) dmaUnsubscribers.splice(idx, 1);
      if (typeof cleanup === "function") cleanup();
    };
    dmaUnsubscribers.push(disconnect);
    return disconnect;
  }

  function attachDomHid(rootElement) {
    if (!rootElement || typeof rootElement.addEventListener !== "function") {
      return () => {};
    }

    const onClick = (ev) => {
      const target = ev.target?.closest ? ev.target.closest("[data-hid]") : null;
      if (!target) return;
      const sig = target.getAttribute("data-hid");
      if (!sig) return;
      const fromSelector = target.getAttribute("data-hid-from");
      if (fromSelector && rootElement.querySelector) {
        const inpEl = rootElement.querySelector(fromSelector);
        if (inpEl) {
          const val = inpEl.value ?? "";
          inpEl.value = "";
          dispatchHid(sig, val);
          return;
        }
      }
      dispatchHid(sig);
    };

    const onKeyDown = (ev) => {
      if (ev.key !== "Enter" || ev.isComposing) return;
      const target = ev.target?.closest ? ev.target.closest("[data-hid-input]") : null;
      if (!target) return;
      ev.preventDefault();
      const irq = target.getAttribute("data-hid-input");
      const val = target.value ?? "";
      target.value = "";
      dispatchHid(irq, val);
    };

    const onChange = (ev) => {
      const target = ev.target?.closest ? ev.target.closest("[data-hid-range]") : null;
      if (!target) return;
      const irq = target.getAttribute("data-hid-range");
      if (!irq) return;
      const numVal = Number(target.value);
      dispatchHid(irq, Number.isFinite(numVal) ? numVal : target.value);
    };

    rootElement.addEventListener("click", onClick);
    rootElement.addEventListener("keydown", onKeyDown);
    rootElement.addEventListener("change", onChange);

    return () => {
      rootElement.removeEventListener("click", onClick);
      rootElement.removeEventListener("keydown", onKeyDown);
      rootElement.removeEventListener("change", onChange);
    };
  }

  function bindDomAction(actionSpec = {}) {
    const irq = actionSpec.irq || actionSpec.actionId || "DOM_ACTION";
    return createDomActionGuard({
      ...actionSpec,
      actionId: actionSpec.actionId || irq,
      execute: async (snapshot, ctx) => {
        if (typeof actionSpec.execute === "function") {
          return actionSpec.execute(snapshot, ctx, dispatchHid);
        }
        const cmd =
          typeof actionSpec.buildCommand === "function"
            ? actionSpec.buildCommand(snapshot, ctx)
            : actionSpec.payload !== undefined || ctx.payload !== undefined
              ? { irq, payload: ctx.payload !== undefined ? ctx.payload : actionSpec.payload }
              : irq;
        const cycle = await dispatchHid(cmd);
        if (!cycle || cycle.ok === false) {
          const fltMsg = cycle?.fault || cycle?.bus?.FLT || "RIG_BUS_FAULT";
          const err = new Error(String(fltMsg));
          err.cycle = cycle;
          throw err;
        }
        return cycle;
      },
    });
  }

  return Object.freeze({
    motherboard,
    displays: connectedDisplays,
    flushVram,
    dispatchHid,
    attachDomHid,
    bindDomAction,
    connectDma,
    syncNvram,
    // @why: [2026-11-01] W7 修理。浅いコピー（{ ...currentBus }）だと rig.getBus().STATE.items.push(...) で
    //   Rig 内部のバスが直接書き換わってしまうため、deep clone で返す。
    getBus: () => cloneBusSnap(currentBus),
    getVram: () => cloneBusSnap(vramOutBuffer),
    getCmosInfo: () => ({
      maxHistory,
      lanes: cmosLanes ? [...cmosLanes] : null,
      recompute: cmosRecompute,
      historyDepth: cmosHistory.length,
      futureDepth: cmosFuture.length,
      snapshots: cloneBusSnap(cmosHistory),
    }),
  });
}

// §fn formatLogicWaveform（grep "§fn formatLogicWaveform" で入口へ飛べる）
/**
 * ハードウェア・ロジックアナライザ（波形モニター）出力を生成する。
 * どのスロットのICチップが ACTIVE / HIGH_Z / FAULT_TRIPPED / FAULT_BLOCKED になったかと変化ピンを1行ずつ可視化する。
 */
// @why: [2026-11-02] 第4次レビュー（契約の総当たり）。SURFACE.md は「throw しない」と書いているのに、
//   配列でない値（`true` / `{}` / `Symbol`）で `(waveform || []).map is not a function` と落ちていた
//   （`||` は falsy しか拾わない）。表示用の整形関数が落ちると、**表示できない**ではなく**呼び出し元が死ぬ**。
//   ∴ 配列以外は空波形として扱う（何も無い画面は正常な画面）。
// @tags: BUGFIX, CONTRACT, WAVEFORM, TOTALITY
export function formatLogicWaveform(waveform = []) {
  const slots = Array.isArray(waveform)
    ? waveform.filter((w) => w && typeof w === "object" && w.state !== undefined)
    : [];
  const BAR = {
    ACTIVE: "████ ACTIVE       ",
    HIGH_Z: "──── HIGH_Z (EN=0)",
    FAULT_TRIPPED: "⚡⚡⚡ FAULT_TRIPPED",
    FAULT_BLOCKED: "░░░░ FAULT_BLOCKED",
  };
  return slots
    .map((w) => {
      const sig = BAR[w.state] || w.state;
      const delta = w.changedPins && w.changedPins.length ? `Δ[${w.changedPins.join(", ")}]` : "Δ[]";
      return `[Slot ${w.slot}] ${String(w.chipId).padEnd(20)} | ${sig} | ${delta} (${w.durationUs}µs)`;
    })
    .join("\n");
}

function escapeDevHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// §fn renderOscilloscopeOverlayHtml（grep "§fn renderOscilloscopeOverlayHtml" で入口へ飛べる）
// @why: [2026-11-01] 6大進化④「ライブ・オシロスコープ＆タイムマシン DevTools」。
//   ブラウザ上で稼働中のマザーボードの全スロット状態（ACTIVE / HIGH_Z / FAULT_TRIPPED / FAULT_BLOCKED）、
//   マイクロ秒実行時間バー、CMOSタイムトラベル・スライダー（data-hid-range="CMOS_SEEK"）、
//   ワンクリック故障注入ボタン（data-hid="FLT_INJECT:OVERHEAT_TEST"）を1行で描画できるようにする。
//   stealthOrProd: true 指定時は出荷用に空文字（0バイト）を返す。
export function renderOscilloscopeOverlayHtml(frame = {}, options = {}) {
  if (options?.stealth || options?.stripInProd || options?.stealthOrProd) {
    return "";
  }
  const title = escapeDevHtml(options?.title || "AMATERASU LOGIC OSCILLOSCOPE & TIME-MACHINE");
  const vsync = Number(frame?.vsync || 0);
  const histDepth = Number(frame?.historyDepth || 0);
  const futDepth = Number(frame?.futureDepth || 0);
  const totalSnaps = histDepth + futDepth;
  const flt = frame?.FLT ? escapeDevHtml(typeof frame.FLT === "object" ? JSON.stringify(frame.FLT) : String(frame.FLT)) : "";
  const irqName = escapeDevHtml(frame?.lastInterrupt?.irq || "BOOT");
  const waveform = Array.isArray(frame?.waveform) ? frame.waveform : [];
  const totalUs = waveform.reduce((acc, w) => acc + Number(w?.durationUs || 0), 0);
  const maxUs = Math.max(10, ...waveform.map((w) => Number(w?.durationUs || 0)));

  const rowsHtml = waveform
    .map((w) => {
      const st = String(w?.state || "HIGH_Z");
      const ledColor =
        st === "ACTIVE"
          ? "#10b981"
          : st === "FAULT_TRIPPED"
            ? "#ef4444"
            : st === "FAULT_BLOCKED"
              ? "#f59e0b"
              : "#64748b";
      const dur = Number(w?.durationUs || 0);
      const pct = Math.min(100, Math.max(2, Math.round((dur / maxUs) * 100)));
      const delta =
        Array.isArray(w?.changedPins) && w.changedPins.length > 0
          ? escapeDevHtml(w.changedPins.join(", "))
          : "—";
      return `<div class="ama-osc-row" data-slot="${Number(w?.slot || 0)}" data-state="${escapeDevHtml(st)}" style="display:grid;grid-template-columns:56px 160px 120px 1fr 140px;gap:8px;align-items:center;padding:4px 8px;border-bottom:1px solid #1e293b;font-size:12px;">
        <span style="color:#94a3b8;">Slot ${Number(w?.slot || 0)}</span>
        <strong style="color:#f8fafc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeDevHtml(w?.chipId || "")}</strong>
        <span style="display:inline-flex;align-items:center;gap:6px;color:${ledColor};font-weight:600;">
          <span style="width:8px;height:8px;border-radius:50%;background:${ledColor};display:inline-block;"></span>${escapeDevHtml(st)}
        </span>
        <div style="background:#0f172a;border-radius:4px;height:10px;overflow:hidden;position:relative;">
          <div style="width:${pct}%;height:100%;background:${ledColor};"></div>
        </div>
        <span style="color:#cbd5e1;text-align:right;font-variant-numeric:tabular-nums;">${dur}µs | Δ[${delta}]</span>
      </div>`;
    })
    .join("");

  const fltBanner = flt
    ? `<div class="ama-osc-flt" style="background:#7f1d1d;color:#fecaca;padding:6px 10px;border-radius:4px;margin-bottom:8px;font-size:12px;font-weight:700;">⚡ FLT TRIPPED: ${flt}</div>`
    : "";

  return `<section class="ama-oscilloscope-devtools" style="background:#020617;color:#f8fafc;border:1px solid #334155;border-radius:8px;padding:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
  <header style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:8px;flex-wrap:wrap;">
    <div style="display:flex;align-items:center;gap:10px;">
      <strong style="color:#38bdf8;font-size:13px;">🔬 ${title}</strong>
      <span style="background:#1e293b;color:#cbd5e1;padding:2px 6px;border-radius:4px;font-size:11px;">VSYNC #${vsync}</span>
      <span style="background:#1e293b;color:#93c5fd;padding:2px 6px;border-radius:4px;font-size:11px;">IRQ: ${irqName}</span>
      <span style="background:#1e293b;color:#34d399;padding:2px 6px;border-radius:4px;font-size:11px;">Cycle: ${totalUs}µs</span>
    </div>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <button type="button" data-hid="CMOS_UNDO" ${frame?.canUndo ? "" : "disabled"} style="background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:4px;padding:3px 8px;font-size:11px;cursor:pointer;">⏪ Undo</button>
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:11px;color:#94a3b8;">
        <span>CMOS Time-Machine (${histDepth}/${totalSnaps})</span>
        <input type="range" min="0" max="${totalSnaps}" value="${histDepth}" data-hid-range="CMOS_SEEK" style="width:110px;" />
      </label>
      <button type="button" data-hid="CMOS_REDO" ${frame?.canRedo ? "" : "disabled"} style="background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:4px;padding:3px 8px;font-size:11px;cursor:pointer;">Redo ⏩</button>
      <button type="button" data-hid="FLT_INJECT:MANUAL_FAULT_PROBE" style="background:#450a0a;color:#fca5a5;border:1px solid #b91c1c;border-radius:4px;padding:3px 8px;font-size:11px;cursor:pointer;">⚡ Inject FLT</button>
      <button type="button" data-hid="NVRAM_RESET" style="background:#1e293b;color:#cbd5e1;border:1px solid #475569;border-radius:4px;padding:3px 8px;font-size:11px;cursor:pointer;">🔄 Reset</button>
    </div>
  </header>
  ${fltBanner}
  <div class="ama-osc-waveform-list" style="border:1px solid #1e293b;border-radius:6px;overflow:hidden;">
    ${rowsHtml || `<div style="padding:8px;color:#64748b;font-size:12px;">No waveform captured yet (awaiting bus cycle)</div>`}
  </div>
</section>`;
}

// §fn defineOscilloscopeDisplay（grep "§fn defineOscilloscopeDisplay" で入口へ飛べる）
export function defineOscilloscopeDisplay(portId = "DEV_OSCILLOSCOPE", options = {}) {
  return defineDisplay(portId, {
    out: "txt_osc_html",
    render: (frame) => renderOscilloscopeOverlayHtml(frame, options),
  });
}
// <<< /BLOCK createHardwareRig

// >>> BLOCK bakeAsicRom type=function
// @why: [2026-11-01] レビュー指摘 S1 修理。旧 bakeAsicRom は行単位の正規表現と `/\/\*[\s\S]*?\*\//g` で
//   文字列リテラル内の `/* */` を黙って破壊し、複数行 import が残って ROM が SyntaxError になり、
//   全モジュールを単一スコープに平積みするため `const helper` が2モジュールにあるだけで衝突していた。
//   しかもこの問題は m_sealer.mjs の maskJsStringsAndComments（状態機械）で既に解かれていた。
//   bus.mjs は Node 非依存を守るため import できないので、等価な状態機械をここに内蔵し、
//   ①コメントのみ除去（文字列・正規表現・テンプレートリテラルは完全保護）②複数行 import / export 除去
//   ③モジュール毎の独立 IIFE スコープ + 共有 `__asic_exports` による export 引き渡し ④`new Function(romCode)` による構文 pre-flight を行う。
function maskLiteralsAndStripComments(source) {
  const str = String(source || "");
  const vault = [];
  const putVault = (s) => {
    const idx = vault.length;
    vault.push(s);
    const lead = out.length > 0 && /[A-Za-z0-9_$]$/.test(out) ? " " : "";
    return `${lead}__ASIC_LIT_${idx}__`;
  };
  let out = "";
  let i = 0;
  const n = str.length;
  let lastSigChar = "";
  let lastWord = "";

  const isRegexStartAllowed = () => {
    if (!lastSigChar) return true;
    if ("([{:;,=!&|?+-*~^%<>}".includes(lastSigChar)) return true;
    if (lastSigChar === ")") {
      // Distinguish `if (cond) /re/` or `while (cond) /re/` or `for (...) /re/` from `(a + b) / c`
      const before = out.trimEnd();
      let depth = 0;
      let p = before.length - 1;
      while (p >= 0) {
        const ch = before[p];
        if (ch === ")") depth++;
        else if (ch === "(") {
          depth--;
          if (depth === 0) break;
        }
        p--;
      }
      if (p > 0) {
        const kwMatch = before.slice(0, p).trimEnd().match(/([A-Za-z0-9_$]+)$/);
        if (kwMatch && ["if", "while", "for", "with"].includes(kwMatch[1])) {
          return true;
        }
      }
    }
    return (
      lastWord === "return" ||
      lastWord === "typeof" ||
      lastWord === "instanceof" ||
      lastWord === "in" ||
      lastWord === "of" ||
      lastWord === "case" ||
      lastWord === "throw" ||
      lastWord === "void" ||
      lastWord === "delete" ||
      lastWord === "new" ||
      lastWord === "await" ||
      lastWord === "yield" ||
      lastWord === "else" ||
      lastWord === "do"
    );
  };

  const consumeRegexLiteral = (startIdx) => {
    let j = startIdx + 1;
    let inCharClass = false;
    while (j < n) {
      const c = str[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "\n" || c === "\r") return -1;
      if (c === "[") { inCharClass = true; j++; continue; }
      if (c === "]") { inCharClass = false; j++; continue; }
      if (c === "/" && !inCharClass) {
        j++;
        while (j < n && /[a-zA-Z]/.test(str[j])) j++;
        return j;
      }
      j++;
    }
    return -1;
  };

  const consumeTemplateLiteral = (startIdx) => {
    let j = startIdx + 1;
    while (j < n) {
      const ch = str[j];
      if (ch === "\\") { j += 2; continue; }
      if (ch === "`") return j + 1;
      if (ch === "$" && str[j + 1] === "{") {
        j += 2;
        let braceDepth = 1;
        while (j < n && braceDepth > 0) {
          const c = str[j];
          if (c === "\\") { j += 2; continue; }
          if (c === "/" && str[j + 1] === "/") {
            j += 2;
            while (j < n && str[j] !== "\n") j++;
            continue;
          }
          if (c === "/" && str[j + 1] === "*") {
            j += 2;
            while (j < n && !(str[j] === "*" && str[j + 1] === "/")) j++;
            j = Math.min(n, j + 2);
            continue;
          }
          if (c === '"' || c === "'") {
            const q = c;
            j++;
            while (j < n) {
              if (str[j] === "\\") {
                j += str[j + 1] === "\r" && str[j + 2] === "\n" ? 3 : 2;
                continue;
              }
              if (str[j] === q || str[j] === "\n") { if (str[j] === q) j++; break; }
              j++;
            }
            continue;
          }
          if (c === "`") { j = consumeTemplateLiteral(j); continue; }
          if (c === "/" && str[j + 1] !== "/" && str[j + 1] !== "*") {
            const prevNonWs = str.slice(0, j).trimEnd().slice(-1);
            if ("([{:;,=!&|?+-*~^%<>}".includes(prevNonWs)) {
              const rxEnd = consumeRegexLiteral(j);
              if (rxEnd !== -1) {
                j = rxEnd;
                continue;
              }
            }
          }
          if (c === "{") { braceDepth++; j++; continue; }
          if (c === "}") { braceDepth--; j++; continue; }
          j++;
        }
        continue;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const ch = str[i];
    const ch2 = str[i + 1];
    if (ch === "/" && ch2 === "/") {
      i += 2;
      while (i < n && str[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && ch2 === "*") {
      const st = i;
      i += 2;
      while (i < n && !(str[i] === "*" && str[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      const nlCount = (str.slice(st, i).match(/\n/g) || []).length;
      out += nlCount > 0 ? "\n".repeat(nlCount) : " ";
      continue;
    }
    if (ch === "/" && ch2 !== "/" && ch2 !== "*" && isRegexStartAllowed()) {
      const regexEnd = consumeRegexLiteral(i);
      if (regexEnd !== -1) {
        out += putVault(str.slice(i, regexEnd));
        lastSigChar = "/";
        lastWord = "";
        i = regexEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const st = i;
      const q = ch;
      i++;
      while (i < n) {
        if (str[i] === "\\") {
          i += str[i + 1] === "\r" && str[i + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (str[i] === q || str[i] === "\n") { if (str[i] === q) i++; break; }
        i++;
      }
      out += putVault(str.slice(st, i));
      lastSigChar = q;
      lastWord = "";
      continue;
    }
    if (ch === "`") {
      const st = i;
      i = consumeTemplateLiteral(i);
      out += putVault(str.slice(st, i));
      lastSigChar = "`";
      lastWord = "";
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (/[A-Za-z0-9_$]/.test(str[i - 1] || "")) lastWord += ch;
      else lastWord = ch;
      lastSigChar = ch;
    } else if (!/\s/.test(ch)) {
      lastSigChar = ch;
      lastWord = "";
    }
    out += ch;
    i++;
  }

  const restore = (s, transformLiteral = null) => {
    let cur = String(s || "");
    for (let pass = 0; pass < 8 && /__ASIC_LIT_\d+__/.test(cur); pass++) {
      cur = cur.replace(/__ASIC_LIT_(\d+)__/g, (_m, idxStr) => {
        const idx = Number(idxStr);
        const v = vault[idx];
        if (v === undefined) return _m;
        return typeof transformLiteral === "function" ? transformLiteral(v, idx, cur) : v;
      });
    }
    return cur;
  };
  return { masked: out, vault, restore };
}

const ASIC_RESERVED_OR_GLOBALS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "let",
  "new", "null", "return", "super", "switch", "this", "throw", "true",
  "try", "typeof", "var", "void", "while", "with", "yield",
  "async", "of", "static", "get", "set", "from", "as",
  "undefined", "NaN", "Infinity", "arguments", "globalThis", "window", "document", "localStorage",
  "Object", "Array", "Number", "String", "Boolean", "Symbol", "BigInt",
  "Math", "Date", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
  "ReferenceError", "Promise", "Set", "Map", "WeakSet", "WeakMap", "JSON",
  "console", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
  "structuredClone", "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent",
  "Uint8Array", "Int32Array", "Float64Array", "ArrayBuffer", "DataView", " URL", "URL",
  "__asic_exports",
]);

const SAFE_STEALTH_STRINGS = new Set([
  "use strict", "function", "object", "string", "number", "boolean", "undefined", "symbol", "bigint",
]);

function decodeAsicStringLiteral(lit) {
  if (!lit || lit.length < 2) return null;
  const q = lit[0];
  if (q !== '"' && q !== "'" && q !== "`") return null;
  if (lit[lit.length - 1] !== q) return null;
  if (q === '"' && !/\\(?:\r|\n|x|u\{|v|0)/.test(lit)) {
    try { return JSON.parse(lit); } catch {}
  }
  const inner = lit.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    i += 1;
    if (i >= inner.length) break;
    const esc = inner[i];
    // @why: [2026-11-01] 独立監査 S-ROM-6 修理。ECMAScript の LineContinuation（バックスラッシュ＋改行）は
    //   文字ではなく空文字として連結される。実改行をそのまま残すと文字列値が変わるため除去する。
    if (esc === "\r") {
      if (inner[i + 1] === "\n") i += 1;
      continue;
    }
    if (esc === "\n" || esc === "\u2028" || esc === "\u2029") {
      continue;
    }
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "v") out += "\v";
    else if (esc === "0") out += "\0";
    else if (esc === "x" && i + 2 < inner.length) {
      const hex = inner.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
      } else out += esc;
    } else if (esc === "u") {
      if (inner[i + 1] === "{") {
        const close = inner.indexOf("}", i + 2);
        if (close !== -1) {
          const hex = inner.slice(i + 2, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i = close;
            continue;
          }
        }
      } else if (i + 4 < inner.length) {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          continue;
        }
      }
      out += esc;
    } else {
      out += esc;
    }
  }
  return out;
}

function toCharCodeExpr(str) {
  if (!str) return '""';
  const chunks = [];
  const step = 256;
  for (let i = 0; i < str.length; i += step) {
    const slice = str.slice(i, i + step);
    const codes = [];
    for (let j = 0; j < slice.length; j++) codes.push(slice.charCodeAt(j));
    chunks.push(`String.fromCharCode(${codes.join(",")})`);
  }
  return chunks.length === 1 ? chunks[0] : `(${chunks.join("+")})`;
}

function skipRegexInExpr(str, startIdx) {
  const n = str.length;
  let j = startIdx + 1;
  let inCharClass = false;
  while (j < n) {
    const c = str[j];
    if (c === "\\") { j += 2; continue; }
    if (c === "\n" || c === "\r") return -1;
    if (c === "[") { inCharClass = true; j++; continue; }
    if (c === "]") { inCharClass = false; j++; continue; }
    if (c === "/" && !inCharClass) {
      j++;
      while (j < n && /[a-zA-Z]/.test(str[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

function findTemplateInterpolationEnd(inner, startBraceIdx) {
  let depth = 1;
  let m = startBraceIdx;
  while (m < inner.length && depth > 0) {
    const ch = inner[m];
    if (ch === "\\") { m += 2; continue; }
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      m += 1;
      while (m < inner.length) {
        if (inner[m] === "\\") { m += 2; continue; }
        if (inner[m] === q) { m += 1; break; }
        m += 1;
      }
      continue;
    }
    if (ch === "/" && inner[m + 1] !== "/" && inner[m + 1] !== "*") {
      const prevNonWs = inner.slice(0, m).trimEnd().slice(-1);
      if ("([{:;,=!&|?+-*~^%<>".includes(prevNonWs)) {
        const rxEnd = skipRegexInExpr(inner, m);
        if (rxEnd !== -1) {
          m = rxEnd;
          continue;
        }
      }
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    m += 1;
  }
  return m;
}

function extractTemplateExpressions(lit) {
  const inner = lit.slice(1, -1);
  const exprs = [];
  let k = 0;
  while (k < inner.length) {
    if (inner[k] === "\\") {
      k += 2;
      continue;
    }
    if (inner[k] === "$" && inner[k + 1] === "{") {
      const m = findTemplateInterpolationEnd(inner, k + 2);
      const sub = inner.slice(k + 2, m - 1);
      exprs.push(sub);
      // ネストしたテンプレートリテラル内の式も再帰収集
      for (const nested of sub.matchAll(/`(?:\\[\s\S]|[^\\`])*`/g)) {
        if (nested[0].includes("${")) {
          exprs.push(...extractTemplateExpressions(nested[0]));
        }
      }
      k = m;
      continue;
    }
    k += 1;
  }
  return exprs;
}

function rewriteTaggedTemplateExpressions(lit, transformExpr) {
  if (typeof transformExpr !== "function" || !lit.includes("${")) return lit;
  const inner = lit.slice(1, -1);
  let out = "`";
  let k = 0;
  while (k < inner.length) {
    if (inner[k] === "\\") {
      out += inner.slice(k, k + 2);
      k += 2;
      continue;
    }
    if (inner[k] === "$" && inner[k + 1] === "{") {
      const m = findTemplateInterpolationEnd(inner, k + 2);
      const rawExpr = inner.slice(k + 2, m - 1);
      out += "${" + transformExpr(rawExpr) + "}";
      k = m;
      continue;
    }
    out += inner[k];
    k += 1;
  }
  out += "`";
  return out;
}

function encodeStealthTemplateLiteral(lit, transformExpr = null) {
  const inner = lit.slice(1, -1);
  const parts = [];
  let staticRaw = "";
  let k = 0;
  const flushStatic = () => {
    if (!staticRaw) return;
    const dec = decodeAsicStringLiteral("`" + staticRaw + "`");
    parts.push(dec !== null ? toCharCodeExpr(dec) : JSON.stringify(staticRaw));
    staticRaw = "";
  };
  while (k < inner.length) {
    if (inner[k] === "\\") {
      staticRaw += inner.slice(k, k + 2);
      k += 2;
      continue;
    }
    if (inner[k] === "$" && inner[k + 1] === "{") {
      flushStatic();
      const m = findTemplateInterpolationEnd(inner, k + 2);
      const rawExpr = inner.slice(k + 2, m - 1);
      const expr = typeof transformExpr === "function" ? transformExpr(rawExpr) : rawExpr;
      parts.push(`String(${expr})`);
      k = m;
      continue;
    }
    staticRaw += inner[k];
    k += 1;
  }
  flushStatic();
  return parts.length === 0 ? '""' : parts.length === 1 ? parts[0] : `(${parts.join("+")})`;
}

// @why: [2026-11-01] 独立監査 S-ROM-1 修理。トップレベル宣言だけでなく、関数引数・アロー関数引数・
//   オブジェクト/配列の分割代入束縛（`const { a: secretLocal } = ...` / `const [x, y] = ...`）・
//   for-of/in/初期化ループ変数・catch 引数をすべて網羅的に抽出し、Stealth 封印の候補集合へ載せる。
function extractBindingIdentifiersFromPattern(pat, outSet) {
  const t = String(pat || "").trim();
  if (!t) return;
  // トップレベルのデフォルト値 `= ...` を剥がす
  let dp = 0;
  let eqPos = -1;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "(" || c === "[" || c === "{") dp++;
    else if (c === ")" || c === "]" || c === "}") dp = Math.max(0, dp - 1);
    else if (c === "=" && dp === 0 && t[i + 1] !== "=" && t[i - 1] !== "!" && t[i - 1] !== "<" && t[i - 1] !== ">") {
      eqPos = i;
      break;
    }
  }
  const noDef = (eqPos === -1 ? t : t.slice(0, eqPos)).trim().replace(/^\.\.\.\s*/, "");
  if (!noDef) return;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(noDef)) {
    outSet.add(noDef);
    return;
  }
  if ((noDef.startsWith("{") && noDef.endsWith("}")) || (noDef.startsWith("[") && noDef.endsWith("]"))) {
    const isObj = noDef.startsWith("{");
    const inner = noDef.slice(1, -1);
    let d = 0;
    let item = "";
    const parts = [];
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === "(" || c === "[" || c === "{") d++;
      else if (c === ")" || c === "]" || c === "}") d = Math.max(0, d - 1);
      else if (c === "," && d === 0) {
        parts.push(item);
        item = "";
        continue;
      }
      item += c;
    }
    parts.push(item);
    for (const rawPart of parts) {
      const p = rawPart.trim();
      if (!p) continue;
      if (isObj) {
        let dc = 0;
        let colonPos = -1;
        for (let i = 0; i < p.length; i++) {
          const c = p[i];
          if (c === "(" || c === "[" || c === "{") dc++;
          else if (c === ")" || c === "]" || c === "}") dc = Math.max(0, dc - 1);
          else if (c === ":" && dc === 0) {
            colonPos = i;
            break;
          }
        }
        const targetPat = colonPos === -1 ? p : p.slice(colonPos + 1);
        extractBindingIdentifiersFromPattern(targetPat, outSet);
      } else {
        extractBindingIdentifiersFromPattern(p, outSet);
      }
    }
  }
}

function extractBindingIdentifiersFromParamList(paramListStr, outSet) {
  const s = String(paramListStr || "").trim();
  if (!s) return;
  let d = 0;
  let item = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(" || c === "[" || c === "{") d++;
    else if (c === ")" || c === "]" || c === "}") d = Math.max(0, d - 1);
    else if (c === "," && d === 0) {
      extractBindingIdentifiersFromPattern(item, outSet);
      item = "";
      continue;
    }
    item += c;
  }
  extractBindingIdentifiersFromPattern(item, outSet);
}

function readBalancedParenSlice(code, openParenIdx) {
  if (code[openParenIdx] !== "(") return null;
  let depth = 1;
  let k = openParenIdx + 1;
  while (k < code.length && depth > 0) {
    if (code[k] === "(") depth++;
    else if (code[k] === ")") depth--;
    k++;
  }
  if (depth !== 0) return null;
  return { content: code.slice(openParenIdx + 1, k - 1), afterIdx: k };
}

function expandObjectShorthandsAndKeysInModule(maskedCode, vault) {
  const putLit = (s) => {
    const idx = vault.length;
    vault.push(s);
    return `__ASIC_LIT_${idx}__`;
  };
  const rootFrame = { ch: "root", isObjBrace: false, ternaryDepth: 0, inCaseHeader: false };
  const stack = [rootFrame];
  let lastWord = "";
  let lastSig = "";
  let lastColonWasObjOrTernary = false;
  let out = "";
  let i = 0;
  const len = maskedCode.length;
  while (i < len) {
    const ch = maskedCode[i];
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      continue;
    }
    const curFrame = stack[stack.length - 1] || rootFrame;
    if (ch === "{" || ch === "(" || ch === "[") {
      let isObjBrace = false;
      if (ch === "{") {
        const prev2 = maskedCode.slice(Math.max(0, i - 3), i).trim();
        if (prev2.endsWith("=>")) {
          isObjBrace = false;
        } else if (
          "=(,[?!&|+-~".includes(lastSig) ||
          (lastSig === ":" && lastColonWasObjOrTernary) ||
          ["const", "let", "var", "return", "yield", "await", "throw", "typeof", "void", "delete", "in", "of"].includes(lastWord)
        ) {
          isObjBrace = true;
        }
      }
      stack.push({ ch, isObjBrace, ternaryDepth: 0, inCaseHeader: false });
      lastSig = ch;
      lastWord = "";
      lastColonWasObjOrTernary = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      if (stack.length > 1) stack.pop();
      lastSig = ch;
      lastWord = "";
      lastColonWasObjOrTernary = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === "?" && maskedCode[i + 1] !== "." && maskedCode[i + 1] !== "?") {
      curFrame.ternaryDepth += 1;
      lastSig = ch;
      lastWord = "";
      lastColonWasObjOrTernary = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === ":") {
      if (curFrame.ternaryDepth > 0) {
        curFrame.ternaryDepth -= 1;
        lastColonWasObjOrTernary = true;
      } else if (curFrame.inCaseHeader) {
        curFrame.inCaseHeader = false;
        lastColonWasObjOrTernary = false;
      } else if (curFrame.isObjBrace) {
        lastColonWasObjOrTernary = true;
      } else {
        lastColonWasObjOrTernary = false;
      }
      lastSig = ch;
      lastWord = "";
      out += ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const st = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(maskedCode[i])) i++;
      const word = maskedCode.slice(st, i);
      if (word === "case" || word === "default") {
        curFrame.inCaseHeader = true;
      }
      let j = i;
      while (j < len && /\s/.test(maskedCode[j])) j++;
      const nextCh = maskedCode[j] || "";
      if (
        curFrame.isObjBrace &&
        lastSig !== "." &&
        (lastSig === "{" || lastSig === ",") &&
        !word.startsWith("__ASIC_LIT_") &&
        !["async", "get", "set", "static"].includes(word)
      ) {
        if (nextCh === "," || nextCh === "}" || nextCh === "=") {
          // @why: [2026-11-01] 独立監査第2ラウンド修理。`function run({ secretValue })` や `const { secretValue } = obj`、
          //   `return { secretValue }` のオブジェクト省略記法を `__ASIC_LIT_k__: secretValue` へ展開することで、
          //   プロパティキーは `[String.fromCharCode(...)]` へ符号化され、束縛変数 `secretValue` は `_xN` へ完全匿名化される。
          const keyTok = putLit(JSON.stringify(word));
          out += `${keyTok}: ${word}`;
          lastWord = word;
          lastSig = word[word.length - 1];
          continue;
        } else if (nextCh === ":") {
          const keyTok = putLit(JSON.stringify(word));
          out += keyTok;
          lastWord = keyTok;
          lastSig = "_";
          continue;
        }
      }
      out += word;
      lastWord = word;
      lastSig = word[word.length - 1];
      continue;
    }
    if (ch === ";") {
      curFrame.inCaseHeader = false;
    }
    out += ch;
    lastSig = ch;
    lastWord = "";
    lastColonWasObjOrTernary = false;
    i++;
  }
  return out;
}

function collectAllBoundIdentifiers(maskedCode, outSet) {
  // @why: [2026-11-01] 独立監査第2ラウンド修理。引数デフォルト値に `Math.max(1, 2)` のような括弧呼び出しがあっても
  //   最初の `)` で切断されないよう、すべてバランスした括弧スライス `readBalancedParenSlice` で引数リストを取り出す。
  // 1) function 宣言・関数式: `function name(params)` / `function(params)`
  for (const m of maskedCode.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*\(/g)) {
    if (m[1]) outSet.add(m[1]);
    const openIdx = m.index + m[0].length - 1;
    const bal = readBalancedParenSlice(maskedCode, openIdx);
    if (bal) extractBindingIdentifiersFromParamList(bal.content, outSet);
  }
  // 2) class 宣言: `class Name`
  for (const m of maskedCode.matchAll(/\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    outSet.add(m[1]);
  }
  // 3) catch (err)
  for (const m of maskedCode.matchAll(/\bcatch\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1;
    const bal = readBalancedParenSlice(maskedCode, openIdx);
    if (bal) extractBindingIdentifiersFromParamList(bal.content, outSet);
  }
  // 4) 単一識別子アロー関数 `ident =>`
  for (const m of maskedCode.matchAll(/(?:^|[^\w$.])\b(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g)) {
    if (m[1] !== "async") outSet.add(m[1]);
  }
  // 5) 括弧付きアロー関数 `(params) =>`（ネストした分割代入・デフォルト関数呼び出し引数にも対応）
  let idx = 0;
  while ((idx = maskedCode.indexOf("=>", idx)) !== -1) {
    let p = idx - 1;
    while (p >= 0 && /\s/.test(maskedCode[p])) p--;
    if (p >= 0 && maskedCode[p] === ")") {
      let depth = 1;
      let q = p - 1;
      while (q >= 0 && depth > 0) {
        if (maskedCode[q] === ")") depth++;
        else if (maskedCode[q] === "(") depth--;
        q--;
      }
      if (depth === 0) {
        const innerParams = maskedCode.slice(q + 2, p);
        extractBindingIdentifiersFromParamList(innerParams, outSet);
      }
    }
    idx += 2;
  }
  // 6) メソッド定義 `methodName(params) {`
  for (const m of maskedCode.matchAll(/(?:[{,;*}]|\b(?:async|static|get|set))\s*([A-Za-z_$][A-Za-z0-9_$]*|__ASIC_LIT_\d+__)\s*\(/g)) {
    const name = m[1];
    if (!["if", "for", "while", "switch", "catch", "with", "function"].includes(name)) {
      const openIdx = m.index + m[0].length - 1;
      const bal = readBalancedParenSlice(maskedCode, openIdx);
      if (bal) {
        let after = bal.afterIdx;
        while (after < maskedCode.length && /\s/.test(maskedCode[after])) after++;
        if (maskedCode[after] === "{") {
          extractBindingIdentifiersFromParamList(bal.content, outSet);
        }
      }
    }
  }
  // 7) const / let / var 宣言（通常文および for(let ...; / for(const ... of/in ...) をすべて走査）
  const kwRe = /\b(?:const|let|var)\s+/g;
  let km;
  while ((km = kwRe.exec(maskedCode)) !== null) {
    let pos = km.index + km[0].length;
    let depth = 0;
    let seg = "";
    const flushDeclSeg = (s) => {
      let dp = 0;
      let splitAt = -1;
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === "(" || c === "[" || c === "{") dp++;
        else if (c === ")" || c === "]" || c === "}") dp = Math.max(0, dp - 1);
        else if (dp === 0) {
          if (c === "=" && s[i + 1] !== "=") {
            splitAt = i;
            break;
          }
          if (/\s/.test(s[i - 1] || "") && (s.slice(i, i + 3) === "of " || s.slice(i, i + 3) === "in " || s.slice(i, i + 3) === "of\t" || s.slice(i, i + 3) === "in\t")) {
            splitAt = i;
            break;
          }
        }
      }
      const lhs = (splitAt === -1 ? s : s.slice(0, splitAt)).trim();
      extractBindingIdentifiersFromPattern(lhs, outSet);
    };
    while (pos < maskedCode.length) {
      const ch = maskedCode[pos];
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (ch === ";" || ch === "\n")) {
        break;
      } else if (depth === 0 && ch === ",") {
        flushDeclSeg(seg);
        seg = "";
        pos++;
        continue;
      }
      seg += ch;
      pos++;
    }
    flushDeclSeg(seg);
  }
}

// §fn bakeAsicRom（grep "§fn bakeAsicRom" で入口へ飛べる）
/**
 * 複数のESモジュール（bus.mjs + アプリのチップ・モニター定義）を、
 * 外部importゼロ・コメント除去・内部チップ識別子匿名化済みの単一自己完結スクリプト（ASIC ROM）へ焼き込む。
 * `stealth: true` 指定時は、内部関数名・変数名（`_x0`, `_x1`...）の完全封印および文字列リテラルの `String.fromCharCode` 符号化を行う。
 */
export function bakeAsicRom(options = {}) {
  const modules = Array.isArray(options)
    ? options
    : Array.isArray(options?.modules)
      ? options.modules
      : [];
  if (modules.length === 0) {
    throw new Error("bakeAsicRom: options.modules (array of { name, code } or code strings) is required");
  }
  const sealChipIds = Array.isArray(options) ? true : options?.sealChipIds !== false;
  const stealth = Boolean(!Array.isArray(options) && options?.stealth);
  const publicExports = new Set(
    !Array.isArray(options) && Array.isArray(options?.publicExports) ? options.publicExports.map(String) : []
  );
  const globalName = !Array.isArray(options) && typeof options?.globalName === "string" ? options.globalName.trim() : "";

  const preparedModules = [];
  // @why: [2026-11-02] レビュー指摘（実測）。`modules` に無いモジュールから import した名前は、
  //   束縛を一切生成されないまま自由変数として ROM に残る。`new Function(romCode)` の構文 pre-flight は
  //   自由変数を検査しないので **焼き込みは成功し、実行時に ReferenceError** になる（実測: ic-catalog.mjs を
  //   bus.mjs 抜きで焼くと `defineChip is not defined`）。停止はしない（文字列モジュール形式は名前で解決しない
  //   既存用法がある）が、見えないまま配らないために、未解決の import を返り値に名指しする。
  const declaredImports = [];
  const chipIdMap = new Map();
  let chipCounter = 0;
  const knownExports = new Set();
  const namedModIdxByStem = new Map();

  const normalizeModStem = (specStr) => {
    const clean = String(specStr || "")
      .trim()
      .replace(/^['"]|['"]$/g, "")
      .replace(/^\.?\//, "")
      .replace(/\.(?:mjs|js|cjs)$/i, "");
    return clean;
  };

  // @why: [2026-11-02] 再レビュー指摘（実測）。①`modules` 配列内で `b` が後続の `a` を `import { x } from "./a.mjs"` していると、
  //   変換ループ中に名前索引を構築していたため `b` が後方の `a` を見つけられず、かつトポロジカル順序でないため
  //   実行時に `ReferenceError: x is not defined` になっていた。
  //   ②`export { x as y } from "./a.mjs"` や `export * from "./a.mjs"` が空文字へ消去されており、再エクスポートが
  //   無言で欠落していた。
  //   ∴ 先に全モジュールの名前と依存辺を走査して依存先が先になるようトポロジカル整列し、再エクスポート構文も結線する。
  const preEntries = modules.map((mod, origIdx) => {
    const modName = typeof mod === "object" && mod && typeof mod.name === "string" ? mod.name.trim() : "";
    const rawCode = typeof mod === "string" ? mod : String(mod?.code || "");
    const { masked, vault, restore } = maskLiteralsAndStripComments(rawCode);
    return { origIdx, modName, rawCode, masked, vault, restore, deps: new Set() };
  });
  const origIdxByStem = new Map();
  for (const pe of preEntries) {
    if (pe.modName) {
      origIdxByStem.set(pe.modName, pe.origIdx);
      origIdxByStem.set(normalizeModStem(pe.modName), pe.origIdx);
    }
  }
  for (const pe of preEntries) {
    for (const m of pe.masked.matchAll(/\b(?:import|export)\b[\s\S]*?\bfrom\s+(__ASIC_LIT_\d+__)/gm)) {
      const litIdx = Number((m[1].match(/\d+/) || [0])[0]);
      const rawSpec = pe.vault[litIdx] || "";
      const stem = normalizeModStem(rawSpec);
      if (origIdxByStem.has(stem)) {
        const depOrig = origIdxByStem.get(stem);
        if (depOrig !== pe.origIdx) pe.deps.add(depOrig);
      }
    }
  }
  const orderedEntries = [];
  const visitState = new Map();
  const visitEntry = (pe) => {
    const st = visitState.get(pe.origIdx);
    if (st === 2) return;
    if (st === 1) return; // 循環がある場合は元の順序を維持
    visitState.set(pe.origIdx, 1);
    for (const depOrig of pe.deps) {
      visitEntry(preEntries[depOrig]);
    }
    visitState.set(pe.origIdx, 2);
    orderedEntries.push(pe);
  };
  for (const pe of preEntries) visitEntry(pe);

  for (let modIdx = 0; modIdx < orderedEntries.length; modIdx++) {
    const pe = orderedEntries[modIdx];
    if (pe.modName) {
      namedModIdxByStem.set(pe.modName, modIdx);
      namedModIdxByStem.set(normalizeModStem(pe.modName), modIdx);
    }
  }

  for (let modIdx = 0; modIdx < orderedEntries.length; modIdx++) {
    const { masked, vault, restore } = orderedEntries[modIdx];
    const modExports = [];
    const modReExports = [];
    const modStarSources = [];
    const modAliasImports = [];
    const liveImportMap = new Map();
    const explicitImportedLocals = new Set();

    const transformedMasked = masked
      // @why: [2026-11-01] W9 + 第3次再レビュー修理 + [2026-11-04] 第5次レビュー指摘④⑤修理。
      //   ①`import { foo as myFoo } from ...` や `import * as ns from ...`、および複数モジュールが同名 export を持つ場合の
      //   `from "modName"` 解決をモジュール別スコープ `__asic_mod_N__` で正確に結線する。
      //   ②解決先モジュールが存在しても、そこが export していない名前付き記号の import を検出できるよう `imported` 名を記録する。
      //   ③`export let n = 0; n++` の ESM ライブ束縛を維持するため、名前付き import の参照を `__asic_mod_N__.foo` へ結線する。
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)import\s+(?=[A-Za-z0-9_${*])([\s\S]*?)from\s+(__ASIC_LIT_\d+__)\s*;?/gm, (_m, clause, litTok) => {
        const litIdx = Number((litTok.match(/\d+/) || [0])[0]);
        const rawSpec = vault[litIdx] || "";
        const stem = normalizeModStem(rawSpec);
        const targetIdx = namedModIdxByStem.has(stem) ? namedModIdxByStem.get(stem) : null;
        const targetNs = targetIdx !== null ? `__asic_mod_${targetIdx}__` : "__asic_exports";
        const importedLocals = [];
        const importedNames = [];
        declaredImports.push({
          spec: String(rawSpec).trim(),
          stem,
          targetIdx,
          locals: importedLocals,
          importedNames,
          resolved: targetIdx !== null,
        });

        const nsMatch = clause.match(/\*\s+as\s+([A-Za-z0-9_$]+)/);
        if (nsMatch) {
          importedLocals.push(nsMatch[1]);
          importedNames.push("*");
          explicitImportedLocals.add(nsMatch[1]);
          modAliasImports.push(`const ${nsMatch[1]} = ${targetNs};`);
        }
        const namedMatch = clause.match(/\{([\s\S]*?)\}/);
        if (namedMatch) {
          for (const part of namedMatch[1].split(",")) {
            const clean = part.trim();
            if (!clean) continue;
            const segs = clean.split(/\s+as\s+/i).map((s) => s.trim());
            const imported = segs[0];
            const local = segs[1] || segs[0];
            if (!imported || !local) continue;
            importedLocals.push(local);
            importedNames.push(imported);
            if (targetIdx !== null || imported !== local) {
              explicitImportedLocals.add(local);
              const srcExpr = imported === "default" ? `${targetNs}.default` : `${targetNs}.${imported}`;
              liveImportMap.set(local, srcExpr);
            }
          }
        }
        const defOnly = clause.replace(/\{[\s\S]*?\}/, "").replace(/\*\s+as\s+[A-Za-z0-9_$]+/, "").replace(/,/g, "").trim();
        if (defOnly && /^[A-Za-z0-9_$]+$/.test(defOnly)) {
          importedLocals.push(defOnly);
          importedNames.push("default");
          explicitImportedLocals.add(defOnly);
          liveImportMap.set(defOnly, `${targetNs}.default`);
        }
        return "";
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)import\s+__ASIC_LIT_\d+__\s*;?/gm, "")
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+\*\s+(?:as\s+([A-Za-z0-9_$]+)\s+)?from\s+(__ASIC_LIT_\d+__)\s*;?/gm, (_m, nsAlias, litTok) => {
        const litIdx = Number((litTok.match(/\d+/) || [0])[0]);
        const rawSpec = vault[litIdx] || "";
        const stem = normalizeModStem(rawSpec);
        const targetIdx = namedModIdxByStem.has(stem) ? namedModIdxByStem.get(stem) : null;
        const targetNs = targetIdx !== null ? `__asic_mod_${targetIdx}__` : "__asic_exports";
        declaredImports.push({
          spec: String(rawSpec).trim(),
          stem,
          targetIdx,
          locals: nsAlias ? [nsAlias] : ["*"],
          importedNames: ["*"],
          resolved: targetIdx !== null,
        });
        if (nsAlias) {
          const tmpLocal = `__asic_reexp_ns_${modIdx}_${ modExports.length }__`;
          modAliasImports.push(`const ${tmpLocal} = ${targetNs};`);
          modExports.push({ local: tmpLocal, exported: nsAlias });
        } else {
          if (targetIdx !== null) modStarSources.push(targetIdx);
          modReExports.push(
            `Object.defineProperties(__asic_m_${modIdx}__, Object.getOwnPropertyDescriptors(${targetNs})); Object.defineProperties(__asic_exports, Object.getOwnPropertyDescriptors(${targetNs}));`
          );
        }
        return "";
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s*\{([^}]*)\}\s*from\s+(__ASIC_LIT_\d+__)\s*;?/gm, (_m, listStr, litTok) => {
        const litIdx = Number((litTok.match(/\d+/) || [0])[0]);
        const rawSpec = vault[litIdx] || "";
        const stem = normalizeModStem(rawSpec);
        const targetIdx = namedModIdxByStem.has(stem) ? namedModIdxByStem.get(stem) : null;
        const targetNs = targetIdx !== null ? `__asic_mod_${targetIdx}__` : "__asic_exports";
        const importedLocals = [];
        const importedNames = [];
        declaredImports.push({
          spec: String(rawSpec).trim(),
          stem,
          targetIdx,
          locals: importedLocals,
          importedNames,
          resolved: targetIdx !== null,
        });
        for (const part of listStr.split(",")) {
          const clean = part.trim();
          if (!clean) continue;
          const segs = clean.split(/\s+as\s+/i).map((s) => s.trim());
          const imported = segs[0];
          const exported = segs[1] || segs[0];
          if (!imported || !exported) continue;
          importedLocals.push(imported);
          importedNames.push(imported);
          const srcExpr = imported === "default" ? `${targetNs}.default` : `${targetNs}.${imported}`;
          modExports.push({ local: srcExpr, exported });
        }
        return "";
      })
      // @why: [2026-11-01] R2-2 修理。`export default function compute() {}` や `export default class Foo {}` を
      //   `const __asic_default_1__ = function compute()` に変換すると、同一モジュール内で `compute()` を呼んだときに
      //   ReferenceError になり、末尾セミコロン無しで後続文が続くと SyntaxError になる。名前付き宣言はそのまま残す。
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+default\s+async\s+function\s*(\*?)\s*([A-Za-z0-9_$]+)/gm, (_m, star, name) => {
        modExports.push({ local: name, exported: "default" });
        return `async function${star ? " *" : ""} ${name}`;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+default\s+function\s*(\*?)\s*([A-Za-z0-9_$]+)/gm, (_m, star, name) => {
        modExports.push({ local: name, exported: "default" });
        return `function${star ? " *" : ""} ${name}`;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+default\s+class\s+([A-Za-z0-9_$]+)/gm, (_m, name) => {
        modExports.push({ local: name, exported: "default" });
        return `class ${name}`;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+default\s+/gm, () => {
        const defName = `__asic_default_${modIdx + 1}__`;
        modExports.push({ local: defName, exported: "default" });
        return `const ${defName} = `;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+async\s+function\s*(\*?)\s*([A-Za-z0-9_$]+)/gm, (_m, star, name) => {
        modExports.push({ local: name, exported: name });
        return `async function${star ? " *" : ""} ${name}`;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+function\s*(\*?)\s*([A-Za-z0-9_$]+)/gm, (_m, star, name) => {
        modExports.push({ local: name, exported: name });
        return `function${star ? " *" : ""} ${name}`;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+class\s+([A-Za-z0-9_$]+)/gm, (_m, name) => {
        modExports.push({ local: name, exported: name });
        return `class ${name}`;
      })
      // @why: [2026-11-01] W8 & R3-6 修理。`export const a = 1, b = 2;` の複数宣言および
      //   `export const { a, b: aliasB } = obj;` / `export const [x, y] = arr;` の分割代入 export から束縛識別子をすべて抽出する。
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s+(const|let|var)\s+([^;\n]+)/gm, (_m, kw, declRest) => {
        let depth = 0;
        let seg = "";
        const extractPatternBindings = (pat) => {
          const t = pat.trim();
          if (!t) return;
          const mId = t.match(/^(?:\.\.\.)?([A-Za-z0-9_$]+)$/);
          if (mId) {
            modExports.push({ local: mId[1], exported: mId[1] });
            return;
          }
          if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
            const isObj = t.startsWith("{");
            const inner = t.slice(1, -1);
            let d = 0;
            let item = "";
            const parts = [];
            for (let i = 0; i < inner.length; i++) {
              const c = inner[i];
              if (c === "(" || c === "[" || c === "{") d++;
              else if (c === ")" || c === "]" || c === "}") d = Math.max(0, d - 1);
              else if (c === "," && d === 0) {
                parts.push(item);
                item = "";
                continue;
              }
              item += c;
            }
            parts.push(item);
            for (const rawPart of parts) {
              // デフォルト値 `= ...` をトップレベルで剥がす
              let dp = 0;
              let eqPos = -1;
              for (let i = 0; i < rawPart.length; i++) {
                const c = rawPart[i];
                if (c === "(" || c === "[" || c === "{") dp++;
                else if (c === ")" || c === "]" || c === "}") dp = Math.max(0, dp - 1);
                else if (c === "=" && dp === 0) {
                  eqPos = i;
                  break;
                }
              }
              const noDef = (eqPos === -1 ? rawPart : rawPart.slice(0, eqPos)).trim();
              if (!noDef) continue;
              if (isObj) {
                let dc = 0;
                let colonPos = -1;
                for (let i = 0; i < noDef.length; i++) {
                  const c = noDef[i];
                  if (c === "(" || c === "[" || c === "{") dc++;
                  else if (c === ")" || c === "]" || c === "}") dc = Math.max(0, dc - 1);
                  else if (c === ":" && dc === 0) {
                    colonPos = i;
                    break;
                  }
                }
                const targetPat = colonPos === -1 ? noDef : noDef.slice(colonPos + 1);
                extractPatternBindings(targetPat);
              } else {
                extractPatternBindings(noDef);
              }
            }
          }
        };
        const flushSeg = (s) => {
          let dp = 0;
          let eqIdx = -1;
          for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (c === "(" || c === "[" || c === "{") dp++;
            else if (c === ")" || c === "]" || c === "}") dp = Math.max(0, dp - 1);
            else if (c === "=" && dp === 0) {
              eqIdx = i;
              break;
            }
          }
          const lhs = (eqIdx === -1 ? s : s.slice(0, eqIdx)).trim();
          extractPatternBindings(lhs);
        };
        for (let ci = 0; ci < declRest.length; ci++) {
          const ch = declRest[ci];
          if (ch === "(" || ch === "[" || ch === "{") depth++;
          else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
          else if (ch === "," && depth === 0) {
            flushSeg(seg);
            seg = "";
            continue;
          }
          seg += ch;
        }
        flushSeg(seg);
        return `${kw} ${declRest}`;
      })
      .replace(/(?:^[ \t]*|(?<=[;\n}])[ \t]*)export\s*\{([^}]*)\}\s*;?/gm, (_m, listStr) => {
        for (const part of listStr.split(",")) {
          const clean = part.trim();
          if (!clean) continue;
          const segs = clean.split(/\s+as\s+/i).map((s) => s.trim());
          const local = segs[0];
          const exported = segs[1] || segs[0];
          if (local) modExports.push({ local, exported });
        }
        return "";
      });

    let bodyMasked =
      liveImportMap.size > 0
        ? expandObjectShorthandsAndKeysInModule(transformedMasked.trim(), vault)
        : transformedMasked.trim();
    for (const [localIdent, targetExpr] of liveImportMap.entries()) {
      const esc = localIdent.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);
      bodyMasked = bodyMasked.replace(new RegExp(`(?<![.\\w$])${esc}(?![\\w$])`, "g"), targetExpr);
    }
    const aliasLine = modAliasImports.length > 0 ? `${modAliasImports.join("\n")}\n` : "";
    // @why: [2026-11-04] 第5次レビュー指摘⑤（実測: `export let n = 0; export function inc(){ n++; }` で
    //   ROM 化すると値コピーになって更新後の値が読めなかった）。
    //   モジュール名前空間 `__asic_m_N__` と `__asic_exports` の両方に getter を張ることで、
    //   ESM のライブバインディング（更新後の最新値の参照）を維持し、Stealth 時の識別子変換とも整合させる。
    const exportEpilogue = [
      `const __asic_m_${modIdx}__ = Object.create(null);`,
      ...modReExports,
      ...modExports.map(
        (e) =>
          `Object.defineProperty(__asic_m_${modIdx}__, "__ASIC_EXP_${e.exported}__", { get: () => ${e.local}, enumerable: true, configurable: true }); Object.defineProperty(__asic_exports, "__ASIC_EXP_${e.exported}__", { get: () => ${e.local}, enumerable: true, configurable: true });`
      ),
    ].join(" ");
    const priorKnownExports = [...knownExports];
    for (const e of modExports) {
      if (e.exported !== "default") knownExports.add(e.exported);
    }

    // @why: [2026-11-01] R2-1 修理 + Stealth 封印対応。外側と内側で2重のブロックスコープに分け、
    //   オブジェクト分割代入 `{ a } = __asic_exports` ではなく `const a = __asic_exports.a` で束縛することで、
    //   Stealth 時の識別子・プロパティ同時置換（`_x0 = __asic_exports._x0`）とローカルシャドーイングを両立する。
    const paramNames = priorKnownExports.filter(
      (k) => !modExports.some((e) => e.local === k) && !explicitImportedLocals.has(k)
    );
    const outerBindings =
      paramNames.length > 0
        ? `const ${paramNames.map((k) => `${k} = __asic_exports.${k}`).join(", ")};\n`
        : "";

    const headerComment = stealth ? "" : `// [ASIC Module #${modIdx + 1}]\n`;
    const maskedWrapper = `${headerComment}const __asic_mod_${modIdx}__ = (() => {\n${outerBindings}{\n${aliasLine}${bodyMasked}\n${exportEpilogue}\nreturn __asic_m_${modIdx}__;\n}\n})();`;

    preparedModules.push({
      modIdx,
      maskedWrapper,
      vault,
      restore,
      starSources: modStarSources,
      // @why: [2026-11-02] レビュー指摘（実測）。`stealth: true` かつ `publicExports` 未指定だと、
      //   export 名が「生成コード（`__asic_exports.` 直後）だから」という例外でローカルと同じく匿名化され、
      //   焼き上がった ROM の公開面が `_x0` / `_x1` になる（実測: `export function computePrice` →
      //   `__asic_exports._x0`）。呼び出し側は元の名前を知っているのに取得できず、API が静かに消える。
      //   公開名は秘密ではなく契約（消費者が呼ぶ名前）なので、封印対象から外す。
      //   `publicExports` は従来どおり「公開面を絞る/凍結する」指定として残る（役割が重ならない）。
      exportedNames: modExports.map((e) => e.exported),
    });
  }

  let sealedSymbolCount = 0;
  const stealthIdentMap = new Map();
  if (stealth) {
    for (const pm of preparedModules) {
      pm.maskedWrapper = expandObjectShorthandsAndKeysInModule(pm.maskedWrapper, pm.vault);
    }
    const rawTemplateExprs = preparedModules.flatMap((m) =>
      m.vault
        .filter((v) => typeof v === "string" && v.startsWith("`") && v.includes("${"))
        .flatMap((v) => extractTemplateExpressions(v))
    );
    const maskedTemplateExprs = rawTemplateExprs.map((e) => maskLiteralsAndStripComments(e).masked);
    const allMasked = [
      ...preparedModules.map((m) => m.maskedWrapper),
      ...maskedTemplateExprs,
    ].join("\n");

    const candidateIdents = new Set([...knownExports]);
    collectAllBoundIdentifiers(allMasked, candidateIdents);
    // @why: [2026-11-02] export 名は ROM の公開面（呼び出し側が頼る名前）。封印すると API が静かに消える。
    //   ただし `publicExports` で公開面を明示した時は、その外の export は内部結線専用なので従来どおり封印する
    //   （＝「宣言した物だけを公開する」という stealth の意図を弱めない）。
    const exportedApiNames =
      publicExports.size > 0 ? new Set() : new Set(preparedModules.flatMap((m) => m.exportedNames || []));

    const collectObjectKeysAndShorthands = (code) => {
      const protectedIdents = new Set();
      const rootFrame = { ch: "root", isObjBrace: false, ternaryDepth: 0, inCaseHeader: false };
      const stack = [rootFrame];
      let lastWord = "";
      let lastSig = "";
      let lastColonWasObjOrTernary = false;
      let i = 0;
      const len = code.length;
      while (i < len) {
        const ch = code[i];
        if (/\s/.test(ch)) {
          i++;
          continue;
        }
        const curFrame = stack[stack.length - 1] || rootFrame;
        if (ch === "{" || ch === "(" || ch === "[") {
          let isObjBrace = false;
          if (ch === "{") {
            const prev2 = code.slice(Math.max(0, i - 3), i).trim();
            if (prev2.endsWith("=>")) {
              isObjBrace = false;
            } else if (
              "=(,[?!&|+-~".includes(lastSig) ||
              (lastSig === ":" && lastColonWasObjOrTernary) ||
              ["const", "let", "var", "return", "yield", "await", "throw", "typeof", "void", "delete", "in", "of"].includes(lastWord)
            ) {
              isObjBrace = true;
            }
          }
          stack.push({ ch, isObjBrace, ternaryDepth: 0, inCaseHeader: false });
          lastSig = ch;
          lastWord = "";
          lastColonWasObjOrTernary = false;
          i++;
          continue;
        }
        if (ch === "}" || ch === ")" || ch === "]") {
          if (stack.length > 1) stack.pop();
          lastSig = ch;
          lastWord = "";
          lastColonWasObjOrTernary = false;
          i++;
          continue;
        }
        if (ch === "?" && code[i + 1] !== "." && code[i + 1] !== "?") {
          curFrame.ternaryDepth += 1;
          lastSig = ch;
          lastWord = "";
          lastColonWasObjOrTernary = false;
          i++;
          continue;
        }
        if (ch === ":") {
          if (curFrame.ternaryDepth > 0) {
            curFrame.ternaryDepth -= 1;
            lastColonWasObjOrTernary = true;
          } else if (curFrame.inCaseHeader) {
            curFrame.inCaseHeader = false;
            lastColonWasObjOrTernary = false;
          } else if (curFrame.isObjBrace) {
            lastColonWasObjOrTernary = true;
          } else {
            lastColonWasObjOrTernary = false;
          }
          lastSig = ch;
          lastWord = "";
          i++;
          continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
          const st = i;
          i++;
          while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i++;
          const word = code.slice(st, i);
          if (word === "case" || word === "default") {
            curFrame.inCaseHeader = true;
          }
          let j = i;
          while (j < len && /\s/.test(code[j])) j++;
          const nextCh = code[j] || "";
          if (curFrame.isObjBrace && lastSig !== ".") {
            if (
              (lastSig === "{" || lastSig === ",") &&
              (nextCh === "," || nextCh === "}" || nextCh === "=" || nextCh === ":" || nextCh === "(")
            ) {
              protectedIdents.add(word);
            }
          }
          if (nextCh === ":" && (lastSig === "" || ";{}".includes(lastSig)) && lastWord !== "case") {
            protectedIdents.add(word);
          }
          // クラス・オブジェクトのメソッド定義 `ident(...) {`
          if (lastWord !== "function" && nextCh === "(") {
            let pDepth = 1;
            let k = j + 1;
            while (k < len && pDepth > 0) {
              if (code[k] === "(") pDepth++;
              else if (code[k] === ")") pDepth--;
              k++;
            }
            while (k < len && /\s/.test(code[k])) k++;
            if (code[k] === "{") {
              protectedIdents.add(word);
            }
          }
          lastWord = word;
          lastSig = word[word.length - 1];
          continue;
        }
        if (ch === ";") {
          curFrame.inCaseHeader = false;
        }
        lastSig = ch;
        lastWord = "";
        lastColonWasObjOrTernary = false;
        i++;
      }
      return protectedIdents;
    };

    const objProtectedSet = collectObjectKeysAndShorthands(allMasked);
    // @why: [2026-11-01] 独立監査 S-ROM-2 修理。元のコード内に既に `_x0` 等の識別子が存在する場合に
    //   生成名 `_x0` と衝突して値が変わるのを防ぐため、既存トークン集合を予約してから連番を採番する。
    const existingTokens = new Set();
    for (const m of allMasked.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g)) {
      existingTokens.add(m[0]);
    }

    let symSeq = 0;
    const canSealIdent = (ident) => {
      if (!ident || ident.length < 2) return false;
      if (ASIC_RESERVED_OR_GLOBALS.has(ident) || publicExports.has(ident)) return false;
      if (exportedApiNames.has(ident)) return false;
      if (ident.startsWith("__asic_") || ident.startsWith("__ASIC_LIT_")) return false;
      if (objProtectedSet.has(ident)) return false;
      return true;
    };

    for (const ident of candidateIdents) {
      if (canSealIdent(ident)) {
        while (existingTokens.has(`_x${symSeq}`)) symSeq++;
        const obfName = `_x${symSeq++}`;
        existingTokens.add(obfName);
        stealthIdentMap.set(ident, obfName);
      }
    }
    sealedSymbolCount = stealthIdentMap.size;
  }

  const applyStealthIdentMap = (maskedText) => {
    if (!stealth || stealthIdentMap.size === 0) return maskedText;
    let cur = maskedText;
    for (const [origName, obfName] of stealthIdentMap.entries()) {
      const esc = origName.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);
      const identRe = new RegExp(`(?<!(?<!\\.\\.|__asic_exports|__asic_mod_\\d+__|__asic_m_\\d+__)\\.|[\\w$])${esc}(?![\\w$])`, "g");
      cur = cur.replace(identRe, obfName);
    }
    return cur;
  };

  // @why: [2026-11-01] 独立監査 S-ROM-3 修理。テンプレートリテラルの `${...}` 補間式内部の識別子や
  //   文字列リテラルも再帰的にマスク・識別子置換・文字列符号化する。
  const transformStealthExprRecursive = (rawExpr) => {
    const sub = maskLiteralsAndStripComments(rawExpr);
    const rewrittenMasked = applyStealthIdentMap(sub.masked);
    return sub.restore(rewrittenMasked, (lit, idx, curMasked) =>
      transformAsicLiteral(lit, idx, curMasked)
    );
  };

  const transformAsicLiteral = (lit, idx, currentMasked) => {
    let curLit = lit;
    if (sealChipIds && ((curLit.startsWith('"') && curLit.endsWith('"')) || (curLit.startsWith("'") && curLit.endsWith("'")))) {
      const q = curLit[0];
      const inner = curLit.slice(1, -1);
      if (/^m_[a-zA-Z0-9_]+$/.test(inner)) {
        if (!chipIdMap.has(inner)) {
          chipCounter += 1;
          chipIdMap.set(inner, `m_asic_${chipCounter.toString(16).padStart(2, "0")}`);
        }
        curLit = `${q}${chipIdMap.get(inner)}${q}`;
      }
    }
    if (!stealth) {
      if (curLit.startsWith("`") && curLit.endsWith("`") && curLit.includes("${")) {
        return rewriteTaggedTemplateExpressions(curLit, (rawExpr) => {
          const sub = maskLiteralsAndStripComments(rawExpr);
          return sub.restore(sub.masked, (l, i2, cm) => transformAsicLiteral(l, i2, cm));
        });
      }
      return curLit;
    }

    const tokenTag = `__ASIC_LIT_${idx}__`;
    if ((curLit.startsWith('"') && curLit.endsWith('"')) || (curLit.startsWith("'") && curLit.endsWith("'"))) {
      const decoded = decodeAsicStringLiteral(curLit);
      if (decoded === null || decoded.length === 0 || SAFE_STEALTH_STRINGS.has(decoded)) return curLit;
      const expr = toCharCodeExpr(decoded);
      if (new RegExp(`[{,]\\s*${tokenTag}\\s*:`).test(currentMasked)) {
        return `[${expr}]`;
      }
      // @why: [2026-11-01] 独立監査 S-ROM-4 修理。クラス・オブジェクトの文字列メソッド名 `"SECRET_METHOD"() {}` も
      //   計算プロパティ `[String.fromCharCode(...)]() {}` へ変換して平文残留を防ぐ。
      if (new RegExp(`${tokenTag}\\s*\\(`).test(currentMasked)) {
        return `[${expr}]`;
      }
      return expr;
    }
    if (curLit.startsWith("`") && curLit.endsWith("`")) {
      // タグ付きテンプレート `tag`...`` はタグ関数の strings 配列契約を保ちつつ、${...} 内の式だけ再帰変換する
      const beforeMatch = currentMasked.match(new RegExp(`([A-Za-z0-9_$)\\]]+)\\s*${tokenTag}`));
      if (beforeMatch) {
        const prevTok = beforeMatch[1];
        if (!["return", "typeof", "void", "delete", "throw", "new", "await", "yield", "case", "in", "of", "instanceof"].includes(prevTok)) {
          return rewriteTaggedTemplateExpressions(curLit, transformStealthExprRecursive);
        }
      }
      if (!curLit.includes("${")) {
        const decoded = decodeAsicStringLiteral(curLit);
        if (decoded === null || decoded.length === 0 || SAFE_STEALTH_STRINGS.has(decoded)) return curLit;
        return toCharCodeExpr(decoded);
      }
      return encodeStealthTemplateLiteral(curLit, transformStealthExprRecursive);
    }
    return curLit;
  };

  const cleanedChunks = [];
  for (const pm of preparedModules) {
    // @why: [2026-11-01] 独立監査 S-ROM-7 修理。文字列・テンプレートリテラルを復元する前に行 trim を行うことで、
    //   複数行テンプレートリテラル内部のインデント空白を破壊しない。
    const rewrittenMasked = applyStealthIdentMap(pm.maskedWrapper).replace(
      /"__ASIC_EXP_([A-Za-z0-9_$]+)__"/g,
      (_m, expName) => {
        const mapped = stealth ? stealthIdentMap.get(expName) || expName : expName;
        return stealth ? toCharCodeExpr(mapped) : JSON.stringify(mapped);
      }
    );
    const trimmedMasked = stealth
      ? rewrittenMasked
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .join("\n")
      : rewrittenMasked;
    cleanedChunks.push(pm.restore(trimmedMasked, transformAsicLiteral));
  }

  // @why: [2026-11-01] 独立監査 S-ROM-8 修理 + [2026-11-02] 第3次安定性監査修理。
  //   `publicExports` 指定時は stealth / 非stealth を問わず内部モジュール間結線用の非公開 export を
  //   `globalThis[globalName]` へそのまま露出せず、指定された公開キーのみを持つ凍結オブジェクトを公開する。
  let globalAttachLine = "";
  if (globalName) {
    const globalKeyExpr = stealth ? toCharCodeExpr(globalName) : JSON.stringify(globalName);
    if (publicExports.size > 0) {
      const pubEntries = [...publicExports]
        .map((k) => {
          const kExpr = stealth ? toCharCodeExpr(k) : JSON.stringify(k);
          return `[${kExpr}]: { get: () => __asic_exports[${kExpr}], enumerable: true }`;
        })
        .join(", ");
      globalAttachLine = `\nglobalThis[${globalKeyExpr}] = Object.freeze(Object.defineProperties(Object.create(null), { ${pubEntries} }));`;
    } else {
      globalAttachLine = `\nglobalThis[${globalKeyExpr}] = __asic_exports;`;
    }
  }
  const romCode = `(function(){\n"use strict";\nconst __asic_exports = Object.create(null);\n${cleanedChunks.join(stealth ? "\n" : "\n\n")}${globalAttachLine}\n})();\n`;

  try {
    // Syntax pre-flight (works in both Browser and Node without executing the ROM)
    // eslint-disable-next-line no-new-func
    new Function(romCode);
  } catch (err) {
    throw new Error(`bakeAsicRom Syntax DRC Failed: ${err?.message || err}`);
  }

  // FNV-1a 32-bit deterministic ROM fingerprint (Node-free)
  let hash = 0x811c9dc5;
  for (let i = 0; i < romCode.length; i++) {
    hash ^= romCode.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const romId = `ASIC-ROM-${hash.toString(16).padStart(8, "0").toUpperCase()}`;

  // @why: [2026-11-02] 「名前で解決できず、かつ誰も export していない」import、および
  //   [2026-11-04] 第5次レビュー指摘④（解決先モジュールが存在するのに、そこが export していない名前付き import）を未解決として名指しする。
  const effectiveExportsByMod = new Map();
  const getModEffectiveExports = (mIdx, seen = new Set()) => {
    if (effectiveExportsByMod.has(mIdx)) return effectiveExportsByMod.get(mIdx);
    if (seen.has(mIdx)) return new Set();
    seen.add(mIdx);
    const pm = preparedModules[mIdx];
    const set = new Set(pm ? pm.exportedNames : []);
    if (pm && Array.isArray(pm.starSources)) {
      for (const srcIdx of pm.starSources) {
        for (const k of getModEffectiveExports(srcIdx, seen)) {
          if (k !== "default") set.add(k);
        }
      }
    } else if (pm && pm.maskedWrapper.includes("Object.defineProperties(__asic_exports")) {
      for (const k of knownExports) set.add(k);
    }
    effectiveExportsByMod.set(mIdx, set);
    return set;
  };

  const unresolvedImports = [];
  for (const d of declaredImports) {
    if (!d.resolved) {
      const missing = d.locals.filter((local) => local !== "*" && !knownExports.has(local));
      if (missing.length > 0) unresolvedImports.push({ spec: d.spec, missing });
    } else if (typeof d.targetIdx === "number" && Array.isArray(d.importedNames)) {
      const targetExports = getModEffectiveExports(d.targetIdx);
      const missing = d.importedNames.filter((imp) => imp !== "*" && !targetExports.has(imp));
      if (missing.length > 0) unresolvedImports.push({ spec: d.spec, missing });
    }
  }

  return Object.freeze({
    ok: unresolvedImports.length === 0,
    romId,
    byteLength: romCode.length,
    sealedChipCount: chipIdMap.size,
    unresolvedImports,
    stealthSealed: stealth,
    sealedSymbolCount,
    code: romCode,
  });
}

// @why: [2026-11-11] 実測ボトルネック③: 既存DOMアプリ（tatetate等）に1操作足すごとに、AIが毎回60〜90行の
//   `MutationObserver`・IME `compositionstart`/`input`・`Escape`・`focusin/out`・`aria-busy`・古い非同期応答破棄を
//   手書きボイラープレートとして生成していた。Host境界の非同期単一コミット安全装置を標準ICとして1個内蔵する。
// @tags: SPEC, TOKEN_DIET, DOM_ACTION_GUARD, ASYNC_SAFETY, ZERO_NODE
function shallowSnapshotEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

// §fn createDomActionGuard（grep "§fn createDomActionGuard" で入口へ飛べる）
export function createDomActionGuard(spec = {}) {
  const safeSpec = spec && typeof spec === "object" ? spec : {};
  const actionId = typeof safeSpec.actionId === "string" && safeSpec.actionId ? safeSpec.actionId : "dom-action";
  const button = safeSpec.button || null;
  const doc = safeSpec.doc !== undefined ? safeSpec.doc : typeof document !== "undefined" ? document : null;
  const watchNodes = Array.isArray(safeSpec.watchNodes) ? safeSpec.watchNodes.filter(Boolean) : [];
  const cancelOnEscape = safeSpec.cancelOnEscape !== false;
  const cancelOnInput = safeSpec.cancelOnInput !== false;
  const cancelOnFocusDrift = Boolean(safeSpec.cancelOnFocusDrift);
  const timeoutMs = typeof safeSpec.timeoutMs === "number" && safeSpec.timeoutMs > 0 ? safeSpec.timeoutMs : 0;
  const onConcurrent = safeSpec.onConcurrent === "supersede" ? "supersede" : "reject";
  const captureSnapshot = typeof safeSpec.captureSnapshot === "function" ? safeSpec.captureSnapshot : () => null;
  const verifySnapshot =
    typeof safeSpec.verifySnapshot === "function" ? safeSpec.verifySnapshot : shallowSnapshotEqual;
  const executeFn = typeof safeSpec.execute === "function" ? safeSpec.execute : async () => ({});
  const applyFn =
    typeof safeSpec.commit === "function"
      ? safeSpec.commit
      : typeof safeSpec.apply === "function"
        ? safeSpec.apply
        : () => {};
  const onStateChange = typeof safeSpec.onStateChange === "function" ? safeSpec.onStateChange : null;
  const ObserverClass =
    safeSpec.MutationObserverClass || (typeof MutationObserver !== "undefined" ? MutationObserver : null);

  let seq = 0;
  let activeSession = null;

  const setBusyAttributes = (requestId, busy) => {
    if (!button) return;
    if (busy) {
      if (button.dataset) button.dataset.pendingRequest = requestId;
      if (typeof button.setAttribute === "function") button.setAttribute("aria-busy", "true");
    } else if (!button.dataset || !button.dataset.pendingRequest || button.dataset.pendingRequest === requestId) {
      if (button.dataset) delete button.dataset.pendingRequest;
      if (typeof button.removeAttribute === "function") button.removeAttribute("aria-busy");
    }
  };

  const cleanupSession = (session) => {
    if (!session || session.cleaned) return;
    session.cleaned = true;
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    for (const fn of session.teardowns) {
      try {
        fn();
      } catch {
        // ignore listener teardown errors
      }
    }
    session.teardowns.length = 0;
    setBusyAttributes(session.requestId, false);
    if (activeSession === session) {
      activeSession = null;
    }
  };

  const cancel = (reason = "cancelled") => {
    if (!activeSession || activeSession.settled) return false;
    const s = activeSession;
    s.settled = true;
    s.cancelReason = String(reason || "cancelled");
    cleanupSession(s);
    if (s.resolveCancel) s.resolveCancel({ __guardCancelled: true, reason: s.cancelReason });
    if (onStateChange) onStateChange("cancelled", { actionId, requestId: s.requestId, reason: s.cancelReason, payload: s.payload });
    return true;
  };

  const trigger = async (payload) => {
    if (activeSession && !activeSession.settled) {
      if (onConcurrent === "reject") {
        return Object.freeze({
          ok: false,
          status: "already_pending",
          activeRequestId: activeSession.requestId,
        });
      }
      cancel("superseded");
    }
    seq += 1;
    const requestId = `${actionId}#${seq}`;
    const beforeSnapshot = captureSnapshot();
    const initialFocus = doc && doc.activeElement ? doc.activeElement : null;
    let resolveCancel = null;
    const cancelPromise = new Promise((res) => {
      resolveCancel = res;
    });
    const session = {
      requestId,
      payload,
      settled: false,
      cleaned: false,
      cancelReason: null,
      timer: null,
      teardowns: [],
      resolveCancel,
    };
    activeSession = session;
    setBusyAttributes(requestId, true);
    if (onStateChange) onStateChange("pending", { actionId, requestId, payload });

    const cancelThis = (why) => {
      if (session.settled) return;
      session.settled = true;
      session.cancelReason = why;
      cleanupSession(session);
      if (session.resolveCancel) session.resolveCancel({ __guardCancelled: true, reason: why });
      if (onStateChange) onStateChange("cancelled", { actionId, requestId, reason: why, payload });
    };

    if (ObserverClass && watchNodes.length > 0) {
      const obs = new ObserverClass(() => cancelThis("dom_mutated"));
      for (const node of watchNodes) {
        if (node && typeof obs.observe === "function") {
          obs.observe(node, { childList: true, subtree: true, characterData: true });
        }
      }
      session.teardowns.push(() => obs.disconnect && obs.disconnect());
    }

    if (doc && typeof doc.addEventListener === "function" && typeof doc.removeEventListener === "function") {
      if (cancelOnEscape) {
        const onKey = (ev) => {
          if (ev && ev.key === "Escape") cancelThis("escape_key");
        };
        doc.addEventListener("keydown", onKey, true);
        session.teardowns.push(() => doc.removeEventListener("keydown", onKey, true));
      }
      if (cancelOnInput) {
        const onMutInput = () => cancelThis("user_input");
        doc.addEventListener("compositionstart", onMutInput, true);
        doc.addEventListener("input", onMutInput, true);
        session.teardowns.push(() => {
          doc.removeEventListener("compositionstart", onMutInput, true);
          doc.removeEventListener("input", onMutInput, true);
        });
      }
      if (cancelOnFocusDrift && initialFocus) {
        const onFocus = (ev) => {
          if (!ev) return;
          if (ev.type === "focusout" ? ev.target === initialFocus : ev.target !== initialFocus) {
            cancelThis("focus_drift");
          }
        };
        doc.addEventListener("focusin", onFocus, true);
        doc.addEventListener("focusout", onFocus, true);
        session.teardowns.push(() => {
          doc.removeEventListener("focusin", onFocus, true);
          doc.removeEventListener("focusout", onFocus, true);
        });
      }
    }

    if (timeoutMs > 0) {
      session.timer = setTimeout(() => cancelThis("timeout"), timeoutMs);
    }

    const ctx = Object.freeze({
      actionId,
      requestId,
      payload,
      isCancelled: () => session.settled,
    });

    try {
      const raced = await Promise.race([
        Promise.resolve(executeFn(beforeSnapshot, ctx)),
        cancelPromise,
      ]);
      if (raced && typeof raced === "object" && raced.__guardCancelled === true) {
        return Object.freeze({ ok: false, status: "cancelled", requestId, reason: raced.reason || "cancelled" });
      }
      const result = raced;
      if (session.settled || activeSession !== session) {
        return Object.freeze({ ok: false, status: "cancelled", requestId, reason: session.cancelReason || "stale" });
      }
      const afterSnapshot = captureSnapshot();
      if (!verifySnapshot(beforeSnapshot, afterSnapshot)) {
        session.settled = true;
        cleanupSession(session);
        if (onStateChange) onStateChange("stale_snapshot", { actionId, requestId, reason: "snapshot_drift", payload });
        return Object.freeze({ ok: false, status: "stale_snapshot", requestId, reason: "snapshot_drift" });
      }
      session.settled = true;
      cleanupSession(session);
      const applied = await applyFn(result, ctx, afterSnapshot);
      if (onStateChange) onStateChange("committed", { actionId, requestId, payload, result });
      return Object.freeze({ ok: true, status: "committed", requestId, result, applied });
    } catch (err) {
      const wasCancelled = session.settled;
      session.settled = true;
      cleanupSession(session);
      if (wasCancelled) {
        return Object.freeze({ ok: false, status: "cancelled", requestId, reason: session.cancelReason || "cancelled" });
      }
      const errorMsg = String(err?.message || err);
      if (onStateChange) onStateChange("failed", { actionId, requestId, payload, error: errorMsg });
      return Object.freeze({ ok: false, status: "failed", requestId, error: errorMsg });
    }
  };

  let clickOff = null;
  if (button && typeof button.addEventListener === "function" && safeSpec.autoBindClick !== false) {
    const onBtnClick = (ev) => {
      if (ev && typeof ev.preventDefault === "function" && safeSpec.preventDefault) ev.preventDefault();
      trigger(safeSpec.payload);
    };
    button.addEventListener("click", onBtnClick);
    clickOff = () => {
      if (typeof button.removeEventListener === "function") button.removeEventListener("click", onBtnClick);
    };
  }

  return Object.freeze({
    actionId,
    trigger,
    cancel,
    isPending: () => Boolean(activeSession && !activeSession.settled),
    getActiveRequestId: () => (activeSession && !activeSession.settled ? activeSession.requestId : null),
    dispose: () => {
      if (clickOff) {
        clickOff();
        clickOff = null;
      }
      cancel("disposed");
    },
  });
}

// @why: [2026-11-11] 実測ボトルネック⑤: アプリが大きくなっても High-Z 独立なチップ1枚の改修にファイル全体を読む必要はない。
//   任意の JS/MJS ソースから `defineChip` / `defineDisplay` の位置・入出力ピン・バスDRC規格・隣接チップIDだけを抜き出し、
//   AIが常に30〜50行の極小コンテキストでスナイパー編集できるようにする（全域性保証: どんな入力でも throw しない）。
// @tags: SPEC, TOKEN_DIET, SNIPER_CONTEXT, CHIP_EXTRACTOR, TOTALITY
function findMatchingDelimiter(src, openPos, openChar, closeChar) {
  let depth = 0;
  let i = openPos;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "`") {
          i++;
          break;
        }
        if (src[i] === "$" && src[i + 1] === "{") {
          const endExpr = findMatchingDelimiter(src, i + 1, "{", "}");
          i = endExpr > i ? endExpr + 1 : i + 2;
          continue;
        }
        i++;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parsePinListLiteral(specText, keyName) {
  const re = new RegExp(`\\b${keyName}\\s*:\\s*\\[([^\\]]*)\\]`);
  const m = specText.match(re);
  if (!m) return [];
  const out = [];
  const itemRe = /["'`]([^"'`]+)["'`]/g;
  let im;
  while ((im = itemRe.exec(m[1])) !== null) {
    out.push(im[1]);
  }
  return out;
}

function describePinRuleShort(pin) {
  if (Object.prototype.hasOwnProperty.call(SYSTEM_BUS_LANES, pin)) {
    return `${pin}: ${SYSTEM_BUS_LANES[pin]}`;
  }
  for (const [prefix, rule] of Object.entries(SIGNAL_PREFIX_RULES)) {
    if (pin.startsWith(prefix)) return `${pin}: ${rule.desc}`;
  }
  return `${pin}: custom`;
}

// §fn extractChipContext（grep "§fn extractChipContext" で入口へ飛べる）
export function extractChipContext(sourceText, chipId = null) {
  if (typeof sourceText !== "string") {
    return Object.freeze({
      ok: false,
      error: "INVALID_SOURCE_TEXT",
      totalLines: 0,
      chipCount: 0,
      chips: Object.freeze([]),
      displays: Object.freeze([]),
      target: null,
      compactText: "",
    });
  }

  const lineStarts = [0];
  for (let i = 0; i < sourceText.length; i++) {
    if (sourceText[i] === "\n") lineStarts.push(i + 1);
  }
  const totalLines = lineStarts.length;
  const lineAt = (idx) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= idx) lo = mid + 1;
      else hi = mid - 1;
    }
    return hi + 1;
  };

  const chips = [];
  const callRe = /(?:(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*)?\bdefineChip\s*\(\s*["'`](m_[A-Za-z0-9_]+)["'`]\s*,/g;
  let m;
  while ((m = callRe.exec(sourceText)) !== null) {
    const varName = m[1] || null;
    const id = m[2];
    const openParen = sourceText.indexOf("(", m.index + (m[0].indexOf("defineChip")));
    const closeParen = openParen >= 0 ? findMatchingDelimiter(sourceText, openParen, "(", ")") : -1;
    if (closeParen < 0) continue;
    let endIdx = closeParen + 1;
    while (endIdx < sourceText.length && (sourceText[endIdx] === " " || sourceText[endIdx] === "\t")) endIdx++;
    if (sourceText[endIdx] === ";") endIdx++;
    const lineStart = lineAt(m.index);
    const lineEnd = lineAt(Math.max(m.index, endIdx - 1));
    const code = sourceText.slice(m.index, endIdx);
    const specBody = sourceText.slice(m.index + m[0].length, closeParen);
    const inPins = parsePinListLiteral(specBody, "in");
    const outPins = parsePinListLiteral(specBody, "out");
    const hasEn = /\ben\s*(?::|\()/.test(specBody);
    const hasContract = /\bcontract\s*:/.test(specBody);
    const hasExamples = /\bexamples\s*:/.test(specBody);
    chips.push(
      Object.freeze({
        id,
        varName,
        lineStart,
        lineEnd,
        lineCount: lineEnd - lineStart + 1,
        in: Object.freeze(inPins),
        out: Object.freeze(outPins),
        hasEn,
        hasContract,
        hasExamples,
        code,
      })
    );
  }

  const displays = [];
  const dispRe = /\bdefineDisplay\s*\(\s*["'`]([^"'`]+)["'`]/g;
  let dm;
  while ((dm = dispRe.exec(sourceText)) !== null) {
    displays.push(Object.freeze({ portId: dm[1], line: lineAt(dm.index) }));
  }

  const requested = typeof chipId === "string" && chipId.trim() ? chipId.trim() : null;
  if (!requested) {
    const lines = [
      `// CHIP_INDEX: ${chips.length} chips / ${displays.length} displays (${totalLines} lines total)`,
      ...chips.map(
        (c) =>
          `${c.id} L${c.lineStart}-L${c.lineEnd} (${c.lineCount}L) in:[${c.in.join(",")}] out:[${c.out.join(",")}]` +
          `${c.hasEn ? " +en" : ""}${c.hasContract ? " +contract" : ""}${c.hasExamples ? " +examples" : ""}`
      ),
      ...(displays.length > 0 ? [`// DISPLAYS: ${displays.map((d) => `${d.portId}@L${d.line}`).join(", ")}`] : []),
    ];
    return Object.freeze({
      ok: true,
      totalLines,
      chipCount: chips.length,
      chips: Object.freeze(chips),
      displays: Object.freeze(displays),
      target: null,
      compactText: lines.join("\n"),
    });
  }

  const target = chips.find((c) => c.id === requested || c.varName === requested) || null;
  if (!target) {
    return Object.freeze({
      ok: false,
      error: "CHIP_NOT_FOUND",
      requestedChip: requested,
      availableChips: Object.freeze(chips.map((c) => c.id)),
      totalLines,
      chipCount: chips.length,
      chips: Object.freeze(chips),
      displays: Object.freeze(displays),
      target: null,
      compactText: `// CHIP_NOT_FOUND: "${requested}" (available: ${chips.map((c) => c.id).join(", ") || "none"})`,
    });
  }

  const touchedPins = [...new Set([...target.in, ...target.out])];
  const busRules = touchedPins.map(describePinRuleShort);
  const upstreamObjs = chips.filter((c) => c.id !== target.id && c.out.some((p) => target.in.includes(p)));
  const downstreamObjs = chips.filter((c) => c.id !== target.id && c.in.some((p) => target.out.includes(p)));
  const upstream = upstreamObjs.map((c) => `${c.id}(L${c.lineStart}-L${c.lineEnd})`);
  const downstream = downstreamObjs.map((c) => `${c.id}(L${c.lineStart}-L${c.lineEnd})`);

  const sliceLines = [
    `// CHIP_CONTEXT: ${target.id} (L${target.lineStart}-L${target.lineEnd}, ${target.lineCount}/${totalLines} lines)`,
    `// PINS: in=[${target.in.join(", ")}] -> out=[${target.out.join(", ")}]`,
    ...busRules.map((r) => `// DRC: ${r}`),
    `// NEIGHBORS: upstream=[${upstream.join(", ") || "none"}] downstream=[${downstream.join(", ") || "none"}]`,
    target.code,
  ];

  return Object.freeze({
    ok: true,
    totalLines,
    chipCount: chips.length,
    chips: Object.freeze(chips),
    displays: Object.freeze(displays),
    target: Object.freeze({
      ...target,
      busRules: Object.freeze(busRules),
      upstream: Object.freeze(upstream),
      downstream: Object.freeze(downstream),
      upstreamChips: Object.freeze(upstreamObjs.map((c) => c.id)),
      downstreamChips: Object.freeze(downstreamObjs.map((c) => c.id)),
    }),
    compactText: sliceLines.join("\n"),
  });
}
// <<< /BLOCK bakeAsicRom
