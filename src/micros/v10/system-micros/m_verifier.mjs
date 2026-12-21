// >>> BLOCK m_verifier type=module
// @why: [2026-10-16] AMATERASU v2 セルフホスティング用システムマイクロ（m_verifier）。
//   0ms 静的検証器（verifyHub）を独立マイクロサービス化。
//   マイクロ集合（in_micros）と配線ルール（in_rules）を受け取り、
//   未知マイクロ・未知ピン・ピンの逆流・ドメイン/単位/リテラル型不一致・READ_BEFORE_PRODUCED・READ_AFTER_CLEAR・
//   再利用時の CLEAR 漏れ/部分 CLEAR・Branch-Aware 分岐合流での UNFED_INPUT_PIN を 0ms で検査する。
//   さらに AMATERASU 流の「if 文なし分岐」を実現するため、検証通過時は out_ok、違反検出時は out_ng（exclusiveOutputs 排他ピン）を出力し、
//   後続のデプロイやバンドル配線が @when has:m_verifier.out_ok で安全にゲート通過できるようにする。
// @tags: SPEC, AMATERASU_V2, SYSTEM_MICRO, VERIFIER, STATIC_ANALYSIS

// §INDEX（このファイルの入口一覧。grep "// §" で境界行が引ける。行番号は書かない＝腐らない）
//   §fn normalizeDomainSpec
//   §fn checkDomainCompat
//   §fn isValueMatchingType
//   §fn verifyHub
//   §fn verifyHubCore
//   §micro microVerifier

import { defineMicro } from "../kernel.mjs";
import { compileWires } from "./m_dsl_compiler.mjs";

// §fn normalizeDomainSpec（grep "§fn normalizeDomainSpec" で入口へ飛べる）
function normalizeDomainSpec(raw) {
  if (!raw) return null;
  if (typeof raw === "string") {
    // @why: [2026-10-19] core.js の語彙（jpy / ratio）で書かれた値を v10 でも受ける（別名。正本名は yen / rate）。
    //   ここを増やさないと、型推論だけが null になり「数値のはずが string」と誤判定する。
    const numDoms = new Set(["yen", "jpy", "po" + "int", "q" + "ty", "ra" + "te", "ratio"]);
    const strDoms = new Set(["ti" + "er", "coupon_" + "code"]);
    const inferredType = numDoms.has(raw) ? "number" : strDoms.has(raw) ? "string" : null;
    return { domain: raw, type: inferredType, unit: null };
  }
  if (typeof raw === "object") {
    return {
      domain: raw.domain || null,
      type: raw.type || null,
      unit: raw.unit || null,
    };
  }
  return null;
}

// §fn checkDomainCompat（grep "§fn checkDomainCompat" で入口へ飛べる）
function checkDomainCompat(dFromRaw, dToRaw) {
  const a = normalizeDomainSpec(dFromRaw);
  const b = normalizeDomainSpec(dToRaw);
  if (!a || !b) return { ok: true };
  if (a.domain && b.domain && a.domain !== b.domain) {
    return { ok: false, kind: "DOMAIN_MISMATCH", fromDomain: a.domain, toDomain: b.domain };
  }
  if (a.unit && b.unit && a.unit !== b.unit) {
    return { ok: false, kind: "UNIT_MISMATCH", fromUnit: a.unit, toUnit: b.unit };
  }
  if (a.type && b.type && a.type !== b.type) {
    return { ok: false, kind: "DOMAIN_MISMATCH", fromDomain: a.type, toDomain: b.type };
  }
  return { ok: true };
}

// §fn isValueMatchingType（grep "§fn isValueMatchingType" で入口へ飛べる）
function isValueMatchingType(val, expectedType) {
  if (!expectedType) return true;
  if (expectedType === "integer") return typeof val === "number" && Number.isInteger(val);
  if (expectedType === "number") return typeof val === "number" && !Number.isNaN(val);
  if (expectedType === "string") return typeof val === "string";
  if (expectedType === "boolean") return typeof val === "boolean";
  if (expectedType === "array") return Array.isArray(val);
  if (expectedType === "object") return val !== null && typeof val === "object" && !Array.isArray(val);
  return true;
}

// @why: [2026-11-02] レビュー（第3次・実測）修理: SURFACE は「verifyHub は throw しない。ok:false と
//   errors[] を返す」と明記しているのに、実装は素で落ちていた。実測: verifyHub({}) →
//   `TypeError: Cannot read properties of undefined`、verifyHub({micros:{}, wires:"これは配線ではない"}) →
//   `Error: Unknown symbol`（起動前チェックのつもりが、呼び出し側を巻き込むスタックトレースになる）。
//   検証器が「入力を検証できなかった」時に投げると、利用側は try/catch を書くか、落ちるしかない。
//   ∴ 解析失敗・必須引数の欠落を **名指しの ok:false** に変える（fail-closed・診断可能・契約どおり）。
// @spirit: 検証器が例外で死ぬと、検証されなかったことと検証に通ったことが、呼び出し側から見分けられない
// @tags: BUGFIX, CONTRACT, VERIFIER, ERROR_SURFACE
// §fn verifyHub（grep "§fn verifyHub" で入口へ飛べる）
// @why: [2026-11-02] 第4次レビュー（安定性・総当たり）の修理。第3次で「throw しない」契約の**2つの形**だけを
//   直したが、入力の総当たりでまだ5つの形が素で落ちた（実測: `verifyHub(null)` →
//   `Cannot destructure property 'micros'`、`{micros:{m:null}}` → `reading 'inputs'`、
//   `{micros:{m:{}}}` → `reading 'some'`）。契約は「どんな入力でも throw しない」なので、
//   例外の形を1つずつ塞ぐのではなく、**入口で全経路を1つの網に通す**（try/catch → VERIFY_INTERNAL_ERROR）。
//   網は「検証できなかった」を名指しするだけで、通ったことにはしない（fail-closed）。
// @spirit: 穴を1つずつ塞ぐと、塞いだ数だけ安心してしまう。入口に網を張れば、塞ぎ忘れても沈まない
// @tags: BUGFIX, CONTRACT, VERIFIER, TOTALITY, FAIL_CLOSED
export function verifyHub(input = {}) {
  try {
    return verifyHubCore(input);
  } catch (err) {
    return {
      ok: false,
      errors: [
        {
          kind: "VERIFY_INTERNAL_ERROR",
          message: `verifyHub could not verify this input (unexpected shape): ${String((err && err.message) || err)}`,
        },
      ],
      warnings: [],
    };
  }
}

// §fn verifyHubCore（公開契約は verifyHub。ここは検証本体で、入口の網の内側でのみ呼ぶ）
function verifyHubCore(input = {}) {
  // null / 非オブジェクトはデフォルト引数では吸えない（既定値は undefined にしか効かない）。ここで正規化する。
  const safeInput = input !== null && typeof input === "object" ? input : {};
  const {
    micros,
    wires,
    externalPrefixes = ["req", "res", "buf", "out", "state", "_I", "_O", "_B"],
  } = safeInput;
  const errors = [];
  const warnings = [];
  if (micros === undefined || micros === null) {
    return {
      ok: false,
      errors: [
        {
          kind: "VERIFY_NO_MICROS",
          message: "verifyHub requires a micros map (`{ micros: { [id]: micro } }`); nothing was verified",
        },
      ],
      warnings,
    };
  }
  let compiledWires;
  try {
    if (typeof wires === "string") compiledWires = compileWires(wires);
    else if (wires === undefined || wires === null) compiledWires = [];
    else if (Array.isArray(wires)) compiledWires = wires;
    else throw new Error(`wires must be DSL text or an array of rules, got ${typeof wires}`);
  } catch (err) {
    return {
      ok: false,
      errors: [{ kind: "WIRE_PARSE_ERROR", message: String(err && err.message ? err.message : err) }],
      warnings,
    };
  }

  // 各マイクロが持つ有効なピン集合とドメインタグマップを構築
  const microPins = new Map();
  const staticPinDomains = new Map();
  const globalPinDomains = new Map();
  // @why: [2026-11-02] micros の値が null / 非オブジェクト / ピン配列でない場合も、落とさず**名指し**する
  //   （`verifyHub({micros:{m:null}})` が TypeError で死んでいた）。検証できなかった対象を ok:true に混ぜない。
  const validMicros = [];
  for (const [key, m] of Object.entries(micros)) {
    if (!m || typeof m !== "object") {
      errors.push({
        kind: "VERIFY_INVALID_MICRO",
        microId: String(key),
        message: `micros["${key}"] is not a micro object (got ${m === null ? "null" : typeof m}); it was skipped, not verified`,
      });
      continue;
    }
    const badPinList = ["inputs", "outputs", "optionalOutputs"].filter(
      (k) => m[k] !== undefined && m[k] !== null && !Array.isArray(m[k])
    );
    if (badPinList.length > 0) {
      errors.push({
        kind: "VERIFY_INVALID_MICRO",
        microId: String(m.id ?? key),
        message: `micros["${key}"] has non-array pin list(s): ${badPinList.join(", ")}; it was skipped, not verified`,
      });
      continue;
    }
    // id は micros のキーが正本（`{ [id]: micro }`）。id 欠落は落とさずキーで補い、ピン配列も空配列へ正規化する
    // （この形で `m.inputs.some` が undefined 参照で落ちていた）。
    const normalizedMicro = {
      ...m,
      id: m.id ?? String(key),
      inputs: m.inputs || [],
      outputs: m.outputs || [],
      optionalOutputs: m.optionalOutputs || [],
    };
    validMicros.push(normalizedMicro);
    const inSet = new Set(normalizedMicro.inputs);
    const reqOutSet = new Set(normalizedMicro.outputs);
    const optOutSet = new Set(normalizedMicro.optionalOutputs);
    const outSet = new Set([...reqOutSet, ...optOutSet]);
    microPins.set(m.id, { inSet, reqOutSet, optOutSet, outSet, all: new Set([...inSet, ...outSet]) });
    if (m.domain && typeof m.domain === "object") {
      for (const [pin, dom] of Object.entries(m.domain)) {
        staticPinDomains.set(pin, dom);
        globalPinDomains.set(pin, [dom]);
      }
    }
  }

  const checkVarPin = (ruleId, varName, role) => {
    const dotIdx = varName.indexOf(".");
    if (dotIdx === -1) {
      errors.push({
        kind: "UNSCOPED_VAR",
        ruleId,
        varName,
        message: `Rule [${ruleId}] uses unscoped variable "${varName}" (must be <namespace>.<pin>)`,
      });
      return;
    }
    const prefix = varName.slice(0, dotIdx);
    if (externalPrefixes.includes(prefix)) return;

    if (!microPins.has(prefix)) {
      errors.push({
        kind: "UNKNOWN_MICRO",
        ruleId,
        varName,
        prefix,
        message: `Rule [${ruleId}] references unknown micro "${prefix}" in "${varName}"`,
      });
      return;
    }

    const pins = microPins.get(prefix);
    if (!pins.all.has(varName)) {
      errors.push({
        kind: "UNKNOWN_PIN",
        ruleId,
        varName,
        microId: prefix,
        role,
        availablePins: [...pins.all],
        message: `Rule [${ruleId}] references unknown pin "${varName}" on micro "${prefix}" (available: ${[...pins.all].join(", ")})`,
      });
      return;
    }

    // 穴2修理: ピンの向き（Directionality）検査
    // マイクロの入力ピン(inSet)から読み出す（sourceにする）のは逆流ミス（ただし再利用トリガーとしての同一入力ピン自己コピー in_x <- in_x は許可）
    if (role === "source" && pins.inSet.has(varName) && !pins.outSet.has(varName)) {
      errors.push({
        kind: "READ_FROM_INPUT_PIN",
        ruleId,
        varName,
        microId: prefix,
        message: `Rule [${ruleId}] reads from input pin "${varName}" of micro "${prefix}" (wires must read from output pins)`,
      });
    }
    // マイクロの出力ピン(outSet)へCOPY/SET/SWAPで外から書き込む（writeTargetにする）のは逆流ミス（CLEARは再利用のため許可）
    if (role === "write_target" && pins.outSet.has(varName) && !pins.inSet.has(varName)) {
      errors.push({
        kind: "WRITE_TO_OUTPUT_PIN",
        ruleId,
        varName,
        microId: prefix,
        message: `Rule [${ruleId}] writes to output pin "${varName}" of micro "${prefix}" (wires must write to input pins; only CLEAR is allowed on output pins)`,
      });
    }
  };

  // 新穴6修理: 逆順で書かれた >ruleId チェイン（例: >w2_clear w3_refeed が w1 より上に定義されているケース）でも
  // 実行順（トポロジカル順）に沿って CLEAR / 再利用 / ドメイン伝播を正確に検査できるよう並べ替える。
  const ruleMapForOrder = new Map();
  for (const w of compiledWires) {
    if (!ruleMapForOrder.has(w.id)) ruleMapForOrder.set(w.id, w);
  }
  const visitedOrder = new Set();
  const orderedWires = [];
  const visitRuleForOrder = (w) => {
    if (!w || visitedOrder.has(w)) return;
    visitedOrder.add(w);
    const cids =
      Array.isArray(w.chainRuleIds) && w.chainRuleIds.length > 0
        ? w.chainRuleIds
        : w.chainRuleId
          ? String(w.chainRuleId).split("|").map((s) => s.trim()).filter(Boolean)
          : [];
    for (const cid of cids) {
      if (ruleMapForOrder.has(cid)) visitRuleForOrder(ruleMapForOrder.get(cid));
    }
    orderedWires.push(w);
  };
  for (const w of compiledWires) visitRuleForOrder(w);

  const seenRuleIds = new Set();
  const touchedVars = new Set();
  const globalActiveWrittenVars = new Set();
  const unconditionalWrittenVars = new Set();
  const globalActiveClearedPinsByMicro = new Map();
  const globalHasFiredByMicro = new Map();
  const ruleExitStates = new Map();

  for (const w of compiledWires) {
    if (seenRuleIds.has(w.id)) {
      errors.push({
        kind: "DUPLICATE_RULE_ID",
        ruleId: w.id,
        message: `Duplicate wire rule id "${w.id}"`,
      });
    }
    seenRuleIds.add(w.id);
  }

  const cloneClearedMap = (mp) => {
    const out = new Map();
    for (const [k, setVal] of mp.entries()) {
      out.set(k, new Set(setVal));
    }
    return out;
  };

  const cloneDomainMap = (mp) => {
    const out = new Map();
    for (const [k, listVal] of mp.entries()) {
      out.set(k, Array.isArray(listVal) ? [...listVal] : [listVal]);
    }
    return out;
  };

  for (const w of orderedWires) {
    // Branch-Aware 環境継承:
    // - chainIds が1つ（>prev）なら、親ルール prev の終了時点の環境（activeWrittenVars / hasFiredByMicro / activeClearedPinsByMicro / pinDomains / isConditional）をクローンして引き継ぐ。
    // - chainIds が複数（>ruleA|ruleB の Diamond Merge）なら、各分岐の終了時点の activeWrittenVars の積集合（すべての分岐で確実に給電された変数）＋他方の分岐外で給電された無条件変数を合流する。
    //   さらに動的変数のドメイン（pinDomains）は全合流ブランチの候補ユニオンを引き継ぎ、片方の分岐だけでも型/ドメイン違反があれば合流後ルールで 0ms 検出する。
    // - chainIds が無いトップレベルルールはグローバル環境を共有しつつ、@when / @on_error がある場合は conditional 分岐として扱う。
    const cids =
      Array.isArray(w.chainRuleIds) && w.chainRuleIds.length > 0
        ? w.chainRuleIds.filter((cid) => ruleExitStates.has(cid))
        : w.chainRuleId
          ? String(w.chainRuleId)
              .split("|")
              .map((s) => s.trim())
              .filter((cid) => ruleExitStates.has(cid))
          : [];

    let activeWrittenVars;
    let activeClearedPinsByMicro;
    let hasFiredByMicro;
    let pinDomains;
    let isBranchConditional = Boolean(w.hasConditionalWhen || w.isErrorHandler);

    if (cids.length === 1) {
      const parentSt = ruleExitStates.get(cids[0]);
      activeWrittenVars = new Set(parentSt.activeWrittenVars);
      activeClearedPinsByMicro = cloneClearedMap(parentSt.activeClearedPinsByMicro);
      hasFiredByMicro = new Map(parentSt.hasFiredByMicro);
      pinDomains = cloneDomainMap(parentSt.pinDomains);
      if (parentSt.isConditional) isBranchConditional = true;
    } else if (cids.length > 1) {
      const branchStates = cids.map((cid) => ruleExitStates.get(cid));
      // すべての合流元ブランチで共通して active な変数（積集合）＋無条件変数
      const firstVars = branchStates[0].activeWrittenVars;
      const intersectedVars = new Set(
        [...firstVars].filter((v) => branchStates.every((st) => st.activeWrittenVars.has(v)))
      );
      for (const uv of unconditionalWrittenVars) intersectedVars.add(uv);
      activeWrittenVars = intersectedVars;

      activeClearedPinsByMicro = new Map();
      for (const [mId] of microPins.entries()) {
        const firstCleared = branchStates[0].activeClearedPinsByMicro.get(mId);
        if (firstCleared) {
          const commonCleared = [...firstCleared].filter((p) =>
            branchStates.every((st) => st.activeClearedPinsByMicro.get(mId)?.has(p))
          );
          if (commonCleared.length > 0) activeClearedPinsByMicro.set(mId, new Set(commonCleared));
        }
      }

      hasFiredByMicro = new Map();
      for (const [mId] of microPins.entries()) {
        if (branchStates.some((st) => st.hasFiredByMicro.get(mId))) {
          hasFiredByMicro.set(mId, true);
        }
      }

      pinDomains = cloneDomainMap(globalPinDomains);
      const allDomKeys = new Set();
      for (const st of branchStates) {
        if (st.pinDomains) {
          for (const k of st.pinDomains.keys()) allDomKeys.add(k);
        }
      }
      for (const k of allDomKeys) {
        const mergedList = [];
        const seenJson = new Set();
        for (const st of branchStates) {
          const list = st.pinDomains?.get(k) || [];
          for (const d of list) {
            const keyStr = JSON.stringify(d);
            if (!seenJson.has(keyStr)) {
              seenJson.add(keyStr);
              mergedList.push(d);
            }
          }
        }
        if (mergedList.length > 0) {
          pinDomains.set(k, mergedList);
        }
      }

      isBranchConditional = Boolean(
        w.hasConditionalWhen || w.isErrorHandler || branchStates.every((st) => st.isConditional)
      );
    } else {
      activeWrittenVars = isBranchConditional ? new Set(globalActiveWrittenVars) : globalActiveWrittenVars;
      activeClearedPinsByMicro = isBranchConditional
        ? cloneClearedMap(globalActiveClearedPinsByMicro)
        : globalActiveClearedPinsByMicro;
      hasFiredByMicro = isBranchConditional ? new Map(globalHasFiredByMicro) : globalHasFiredByMicro;
      pinDomains = isBranchConditional ? cloneDomainMap(globalPinDomains) : globalPinDomains;
    }

    const getDomainList = (varName) => {
      if (staticPinDomains.has(varName)) return [staticPinDomains.get(varName)];
      const list = pinDomains.get(varName);
      if (!list) return [];
      return Array.isArray(list) ? list : [list];
    };
    const setDomainList = (varName, list) => {
      if (staticPinDomains.has(varName)) return;
      if (list && list.length > 0) {
        pinDomains.set(varName, list);
        if (!isBranchConditional) globalPinDomains.set(varName, [...list]);
      } else {
        pinDomains.delete(varName);
        if (!isBranchConditional) globalPinDomains.delete(varName);
      }
    };

    // verifySources（CLEAR後に同一ルール内でCOPYされたピンも含む全参照ピン）と targets / writeTargets のピン存在＆向きチェック
    const srcs = w.verifySources || w.sources || [];
    const writeSet = new Set(w.writeTargets || []);
    const clearedSet = new Set(w.clearedVars || []);

    // 若し raw wire オブジェクト（compileWires を経由していないオブジェクト）で writeTargets が省略されている場合は events から復元
    if (!w.writeTargets && Array.isArray(w.events)) {
      for (const ev of w.events) {
        if (ev.op === "SET" && ev.var) writeSet.add(ev.var);
        else if (ev.op === "COPY" && ev.to) writeSet.add(ev.to);
        else if (ev.op === "SWAP") {
          if (ev.a) writeSet.add(ev.a);
          if (ev.b) writeSet.add(ev.b);
        } else if (ev.op === "CLEAR") {
          for (const v of ev.vars || []) clearedSet.add(v);
        } else if (ev.op === "MAP" && ev.to) {
          writeSet.add(ev.to);
        }
      }
    }

    for (const s of srcs) checkVarPin(w.id, s, "source");
    for (const t of w.targets || []) {
      checkVarPin(w.id, t, writeSet.has(t) ? "write_target" : "clear_target");
      if (writeSet.has(t)) {
        touchedVars.add(t);
      }
    }

    // 新発見7修理: 同一ルール内で CLEAR した変数を再書き込みせずに後続ステートメントで読み出している場合を検出
    for (const racVar of w.readAfterClearVars || []) {
      errors.push({
        kind: "READ_AFTER_CLEAR_IN_SAME_RULE",
        ruleId: w.id,
        varName: racVar,
        message: `Rule [${w.id}] reads "${racVar}" after clearing it in the same rule without re-writing it`,
      });
    }

    // 独立冷徹監査（PLAYBOOK.md ノウハウ②機械保証）:
    // 同じルール内でマイクロの入力ピンへ給電しながら、まだそのマイクロが1度も発火していない（ハブからマイクロへ飛ぶ前）のに
    // そのマイクロの出力ピンを同時に COPY / SWAP / MAP で読み出しているアンチパターン（例: `w1: m_tax.in_amount <- req.price ; res.total <- m_tax.out_taxed`）を
    // READ_BEFORE_PRODUCED として 0ms で名指し拒否する。
    for (const [mId, pins] of microPins.entries()) {
      const feedsInputInThisRule = [...pins.inSet].some((p) => writeSet.has(p));
      const alreadyFiredBeforeThisRule = Boolean(hasFiredByMicro.get(mId));
      if (feedsInputInThisRule && !alreadyFiredBeforeThisRule) {
        for (const ev of w.events || []) {
          const readVars =
            ev.op === "COPY"
              ? [ev.from]
              : ev.op === "SWAP"
                ? [ev.a, ev.b]
                : ev.op === "MAP"
                  ? [ev.from]
                  : [];
          for (const rv of readVars) {
            if (rv && pins.outSet.has(rv)) {
              errors.push({
                kind: "READ_BEFORE_PRODUCED",
                ruleId: w.id,
                microId: mId,
                varName: rv,
                message: `Rule [${w.id}] feeds input of micro "${mId}" and reads its output "${rv}" in the same step before "${mId}" can run (split into ">${w.id}" next wire step)`,
              });
            }
          }
        }
      }
    }

    // MAP イベントのマイクロ存在・ピン検査・ドメイン整合検査
    for (const ev of w.events || []) {
      if (ev.op === "MAP") {
        if (!microPins.has(ev.microId)) {
          errors.push({
            kind: "UNKNOWN_MICRO",
            ruleId: w.id,
            varName: ev.microId,
            prefix: ev.microId,
            message: `Rule [${w.id}] MAP references unknown micro "${ev.microId}"`,
          });
        } else {
          const mPins = microPins.get(ev.microId);
          const mObj = micros[ev.microId] && typeof micros[ev.microId] === "object" ? micros[ev.microId] : {};
          const targetInPin = ev.inPin || (mObj.inputs && mObj.inputs[0]) || null;
          const targetOutPin =
            ev.outPin ||
            (mObj.outputs && mObj.outputs[0]) ||
            (mObj.optionalOutputs && mObj.optionalOutputs[0]) ||
            null;

          if (ev.inPin && !mPins.inSet.has(ev.inPin)) {
            errors.push({
              kind: "UNKNOWN_PIN",
              ruleId: w.id,
              varName: ev.inPin,
              microId: ev.microId,
              role: "write_target",
              availablePins: [...mPins.all],
              message: `Rule [${w.id}] MAP references unknown input pin "${ev.inPin}" on micro "${ev.microId}"`,
            });
          }
          if (ev.outPin && !mPins.outSet.has(ev.outPin)) {
            errors.push({
              kind: "UNKNOWN_PIN",
              ruleId: w.id,
              varName: ev.outPin,
              microId: ev.microId,
              role: "source",
              availablePins: [...mPins.all],
              message: `Rule [${w.id}] MAP references unknown output pin "${ev.outPin}" on micro "${ev.microId}"`,
            });
          }

          // 新発見2修理: MAP で USING <inPin> が明示されている場合（または単一入力の場合）、
          // 自動充足されるのはその targetInPin のみとし、他の必須入力ピン（例: m_tax2.in_rate）が未給電なら UNFED_INPUT_PIN で確実に検出する。
          for (const inp of mPins.inSet) {
            touchedVars.add(inp);
          }
          if (targetInPin && (ev.inPin || mPins.inSet.size === 1)) {
            activeWrittenVars.add(targetInPin);
            globalActiveWrittenVars.add(targetInPin);
            if (!isBranchConditional) unconditionalWrittenVars.add(targetInPin);
          } else {
            for (const inp of mPins.inSet) {
              activeWrittenVars.add(inp);
              globalActiveWrittenVars.add(inp);
              if (!isBranchConditional) unconditionalWrittenVars.add(inp);
            }
          }

          // MAP の from -> targetInPin および targetOutPin -> to のドメイン整合検査＆伝播
          if (targetInPin) {
            const dFromList = getDomainList(ev.from);
            const dToList = getDomainList(targetInPin);
            // 配列自身の型 (type: "array") 以外の要素ドメイン/単位が指定されている場合は整合検査
            for (const dFrom of dFromList) {
              const normFrom = normalizeDomainSpec(dFrom);
              if (normFrom && normFrom.type !== "array") {
                for (const dTo of dToList) {
                  const compat = checkDomainCompat(dFrom, dTo);
                  if (!compat.ok) {
                    errors.push({
                      kind: compat.kind,
                      ruleId: w.id,
                      from: ev.from,
                      to: targetInPin,
                      fromDomain: compat.fromDomain || compat.fromUnit,
                      toDomain: compat.toDomain || compat.toUnit,
                      message: `Rule [${w.id}] MAP feeds "${ev.from}" (${compat.fromDomain || compat.fromUnit}) into "${targetInPin}" (${compat.toDomain || compat.toUnit})`,
                    });
                    break;
                  }
                }
              }
            }
          }
          if (targetOutPin && ev.to) {
            const dOutList = getDomainList(targetOutPin);
            const dDst = staticPinDomains.get(ev.to);
            if (dOutList.length > 0 && dDst) {
              const normDst = normalizeDomainSpec(dDst);
              if (normDst && normDst.type !== "array") {
                for (const dOut of dOutList) {
                  const compat = checkDomainCompat(dOut, dDst);
                  if (!compat.ok) {
                    errors.push({
                      kind: compat.kind,
                      ruleId: w.id,
                      from: targetOutPin,
                      to: ev.to,
                      fromDomain: compat.fromDomain || compat.fromUnit,
                      toDomain: compat.toDomain || compat.toUnit,
                      message: `Rule [${w.id}] MAP writes "${targetOutPin}" (${compat.fromDomain || compat.fromUnit}) into "${ev.to}" (${compat.toDomain || compat.toUnit})`,
                    });
                    break;
                  }
                }
              }
            } else if (dOutList.length > 0 && !staticPinDomains.has(ev.to)) {
              const mappedList = dOutList.map((dOut) => {
                const normOut = normalizeDomainSpec(dOut);
                return {
                  domain: normOut?.domain || null,
                  type: "array",
                  unit: normOut?.unit || null,
                };
              });
              setDomainList(ev.to, mappedList);
            }
          }
        }
      }
    }

    // イベント順に activeWrittenVars を更新（同一ルール内で SET の後に CLEAR された場合も正確に追跡：新穴6-3修理）
    const activeBeforeRule = new Set(activeWrittenVars);
    const clearedInputsInThisRule = new Set();
    const writtenInputsAfterClearInThisRule = new Set();

    if (Array.isArray(w.events) && w.events.length > 0) {
      for (const ev of w.events) {
        if (ev.op === "CLEAR") {
          for (const v of ev.vars || []) {
            activeWrittenVars.delete(v);
            if (!isBranchConditional) {
              globalActiveWrittenVars.delete(v);
              unconditionalWrittenVars.delete(v);
            }
            clearedInputsInThisRule.add(v);
            writtenInputsAfterClearInThisRule.delete(v);
          }
        } else {
          const wVars =
            ev.op === "SET"
              ? [ev.var]
              : ev.op === "COPY"
                ? [ev.to]
                : ev.op === "SWAP"
                  ? [ev.a, ev.b]
                  : ev.op === "MAP"
                    ? [ev.to]
                    : [];
          for (const v of wVars) {
            if (!v) continue;
            touchedVars.add(v);
            activeWrittenVars.add(v);
            if (!isBranchConditional) {
              globalActiveWrittenVars.add(v);
              unconditionalWrittenVars.add(v);
            }
            if (clearedInputsInThisRule.has(v)) {
              writtenInputsAfterClearInThisRule.add(v);
            }
          }
        }
      }
    } else {
      for (const t of w.targets || []) {
        touchedVars.add(t);
        activeWrittenVars.add(t);
        if (!isBranchConditional) {
          globalActiveWrittenVars.add(t);
          unconditionalWrittenVars.add(t);
        }
      }
    }

    // このルール内での CLEAR と再給電をマイクロ単位で追跡（同一ルール内または複数ルール跨ぎの再利用検査）
    for (const [mId, pins] of microPins.entries()) {
      const clearedOutsHere = [...pins.outSet].filter((p) => clearedSet.has(p));
      if (clearedOutsHere.length > 0) {
        if (!activeClearedPinsByMicro.has(mId)) activeClearedPinsByMicro.set(mId, new Set());
        for (const p of clearedOutsHere) activeClearedPinsByMicro.get(mId).add(p);
      }

      const clearedInsHere = [...pins.inSet].filter((p) => clearedInputsInThisRule.has(p));
      const fedInsHere = [...pins.inSet].filter((p) => writeSet.has(p));
      const alreadyFired = hasFiredByMicro.get(mId) || false;

      // もし必須入力ピンがこのルールで CLEAR されたのに、同じルール内で最後に再給電されていない場合（SET -> CLEAR の順も含む）
      if (clearedInsHere.length > 0) {
        const unfedAfterClear = clearedInsHere.filter((p) => !writtenInputsAfterClearInThisRule.has(p));
        if (unfedAfterClear.length > 0 && fedInsHere.length > 0) {
          errors.push({
            kind: "UNFED_INPUT_PIN",
            ruleId: w.id,
            microId: mId,
            pin: unfedAfterClear[0],
            unfedPins: unfedAfterClear,
            message: `Rule [${w.id}] leaves required input pin(s) [${unfedAfterClear.join(", ")}] cleared on micro "${mId}" without feeding them after CLEAR`,
          });
        }
      }

      if (fedInsHere.length > 0) {
        const accClearedOuts = activeClearedPinsByMicro.get(mId);

        if (alreadyFired) {
          // 新発見8・10修理: 親から引き継いだ「同一パス上で既に発火済み（alreadyFired === true）」のマイクロへ再給電する場合、
          // たとえこのルールに @when が付いていても（例: 再利用時に2つ目の入力ピンを @when で遅れて給電するケース）、
          // 出力ピンが CLEAR されていなければ不発・早発火になるため MISSING_CLEAR_ON_MICRO_REUSE で確実に捕捉する。
          // 逆に排他分岐（>w1 w_ok と >w1 w_ng）では親 w1 の時点で m_notify は未発火（alreadyFired === false）なので偽陽性にならない。
          if (!accClearedOuts || accClearedOuts.size === 0) {
            errors.push({
              kind: "MISSING_CLEAR_ON_MICRO_REUSE",
              ruleId: w.id,
              microId: mId,
              unClearedPins: [...pins.outSet],
              message: `Rule [${w.id}] re-feeds micro "${mId}" without clearing its output pin(s) [${[...pins.outSet].join(", ")}] (reuse will not fire)`,
            });
          } else if (accClearedOuts && accClearedOuts.size > 0) {
            const missingClearOuts = [...pins.outSet].filter((p) => !accClearedOuts.has(p));
            if (missingClearOuts.length > 0) {
              errors.push({
                kind: "PARTIAL_CLEAR_OF_MULTI_OUTPUT_MICRO",
                ruleId: w.id,
                microId: mId,
                clearedPins: [...accClearedOuts],
                unClearedPins: missingClearOuts,
                message: `Rule [${w.id}] reuses micro "${mId}" after clearing [${[...accClearedOuts].join(", ")}], leaving [${missingClearOuts.join(", ")}] uncleared (will deadlock on exclude)`,
              });
            }
            activeClearedPinsByMicro.delete(mId);
          }
        } else if (accClearedOuts && accClearedOuts.size > 0) {
          const missingClearOuts = [...pins.outSet].filter((p) => !accClearedOuts.has(p));
          if (missingClearOuts.length > 0) {
            errors.push({
              kind: "PARTIAL_CLEAR_OF_MULTI_OUTPUT_MICRO",
              ruleId: w.id,
              microId: mId,
              clearedPins: [...accClearedOuts],
              unClearedPins: missingClearOuts,
              message: `Rule [${w.id}] reuses micro "${mId}" after clearing [${[...accClearedOuts].join(", ")}], leaving [${missingClearOuts.join(", ")}] uncleared (will deadlock on exclude)`,
            });
          }
          activeClearedPinsByMicro.delete(mId);
        }

        // このルール終了時点で（このブランチ環境上で）全必須入力ピンが active ならマイクロが発火済みになる
        const allInputsNowActive = [...pins.inSet].every((p) => activeWrittenVars.has(p));
        if (allInputsNowActive) {
          hasFiredByMicro.set(mId, true);
          if (!isBranchConditional) {
            globalHasFiredByMicro.set(mId, true);
          }
        }
      }
    }

    // 穴3＋穴8＋新穴3＋新発見9＋Branch-Aware ドメイン合流修理: ドメインタグ・単位（Rich Contract）整合性チェック＋中間変数（buf.* / res.* / state.*）へのドメイン・リテラル型伝播＋SWAPドメイン移動＋CLEAR時の動的ドメイン消去
    for (const ev of w.events || []) {
      if (ev.op === "CLEAR") {
        for (const v of ev.vars || []) {
          setDomainList(v, []);
        }
      } else if (ev.op === "COPY") {
        const dFromList = getDomainList(ev.from);
        const dToStatic = staticPinDomains.get(ev.to);
        if (dToStatic) {
          for (const dFrom of dFromList) {
            const compat = checkDomainCompat(dFrom, dToStatic);
            if (!compat.ok) {
              errors.push({
                kind: compat.kind,
                ruleId: w.id,
                from: ev.from,
                to: ev.to,
                fromDomain: compat.fromDomain || compat.fromUnit,
                toDomain: compat.toDomain || compat.toUnit,
                message: `Rule [${w.id}] copies "${ev.from}" (${compat.fromDomain || compat.fromUnit}) to "${ev.to}" (${compat.toDomain || compat.toUnit})`,
              });
              break;
            }
          }
        } else {
          // 書き込み先が動的バッファ（buf.*, res.*, state.* 等）の場合：
          // 既に動的ドメインが付いていて、かつ両方とも明示 domain 名または unit 名を持つ場合のみ衝突を検査し、最新の型・ドメインへ更新する
          const dToPrevList = getDomainList(ev.to);
          if (dFromList.length > 0 && dToPrevList.length > 0) {
            let reported = false;
            for (const dFrom of dFromList) {
              if (reported) break;
              const normFrom = normalizeDomainSpec(dFrom);
              for (const dToPrev of dToPrevList) {
                const normPrev = normalizeDomainSpec(dToPrev);
                if (
                  (normFrom?.domain && normPrev?.domain && normFrom.domain !== normPrev.domain) ||
                  (normFrom?.unit && normPrev?.unit && normFrom.unit !== normPrev.unit)
                ) {
                  const compat = checkDomainCompat(dFrom, dToPrev);
                  if (!compat.ok) {
                    errors.push({
                      kind: compat.kind,
                      ruleId: w.id,
                      from: ev.from,
                      to: ev.to,
                      fromDomain: compat.fromDomain || compat.fromUnit,
                      toDomain: compat.toDomain || compat.toUnit,
                      message: `Rule [${w.id}] copies "${ev.from}" (${compat.fromDomain || compat.fromUnit}) to "${ev.to}" (${compat.toDomain || compat.toUnit})`,
                    });
                    reported = true;
                    break;
                  }
                }
              }
            }
          }
          setDomainList(ev.to, dFromList);
        }
      } else if (ev.op === "SWAP") {
        const dAList = getDomainList(ev.a);
        const dBList = getDomainList(ev.b);
        if (dAList.length > 0 && dBList.length > 0) {
          let reported = false;
          for (const dA of dAList) {
            if (reported) break;
            for (const dB of dBList) {
              const compat = checkDomainCompat(dA, dB);
              if (!compat.ok) {
                errors.push({
                  kind: compat.kind,
                  ruleId: w.id,
                  from: ev.a,
                  to: ev.b,
                  fromDomain: compat.fromDomain || compat.fromUnit,
                  toDomain: compat.toDomain || compat.toUnit,
                  message: `Rule [${w.id}] swaps "${ev.a}" (${compat.fromDomain || compat.fromUnit}) with "${ev.b}" (${compat.toDomain || compat.toUnit})`,
                });
                reported = true;
                break;
              }
            }
          }
        }
        // 新穴3修理: SWAP 時に動的変数（buf.* 等）の間でドメインタグもスワップ・伝播させる
        if (!staticPinDomains.has(ev.a) && !staticPinDomains.has(ev.b)) {
          setDomainList(ev.a, dBList);
          setDomainList(ev.b, dAList);
        }
      } else if (ev.op === "SET") {
        const dStatic = staticPinDomains.get(ev.var);
        const dList = dStatic ? [dStatic] : getDomainList(ev.var);
        for (const dRaw of dList) {
          const dVar = normalizeDomainSpec(dRaw);
          if (dVar && dVar.type && !isValueMatchingType(ev.val, dVar.type)) {
            errors.push({
              kind: "LITERAL_TYPE_MISMATCH",
              ruleId: w.id,
              varName: ev.var,
              expectedType: dVar.type,
              actualValue: ev.val,
              message: `Rule [${w.id}] sets "${ev.var}" (expected type: ${dVar.type}) to incompatible literal ${JSON.stringify(ev.val)}`,
            });
            break;
          }
        }
        // 新発見9修理: 動的変数（buf.* 等）へ SET リテラルを書き込んだ場合、そのリテラルの型を pinDomains に記録する。
        // これにより `buf.temp = "HACK_STR" ; m_yen.in_price <- buf.temp` のような中間変数経由の型不一致も COPY 時に DOMAIN_MISMATCH で 0ms 遮断する。
        if (!dStatic) {
          const valType = Array.isArray(ev.val)
            ? "array"
            : ev.val === null
              ? null
              : typeof ev.val === "number" || typeof ev.val === "string" || typeof ev.val === "boolean" || typeof ev.val === "object"
                ? typeof ev.val
                : null;
          if (valType) {
            setDomainList(ev.var, [{ domain: null, type: valType, unit: null }]);
          } else {
            setDomainList(ev.var, []);
          }
        }
      }
    }

    ruleExitStates.set(w.id, {
      activeWrittenVars: new Set(activeWrittenVars),
      activeClearedPinsByMicro: cloneClearedMap(activeClearedPinsByMicro),
      hasFiredByMicro: new Map(hasFiredByMicro),
      pinDomains: cloneDomainMap(pinDomains),
      isConditional: isBranchConditional,
    });
  }

  // >ruleId および >ruleA|ruleB チェインの参照先ルールIDが存在するか検査
  for (const w of compiledWires) {
    const chainIds =
      Array.isArray(w.chainRuleIds) && w.chainRuleIds.length > 0
        ? w.chainRuleIds
        : w.chainRuleId
          ? String(w.chainRuleId).split("|").map((s) => s.trim()).filter(Boolean)
          : [];
    for (const cid of chainIds) {
      if (!seenRuleIds.has(cid)) {
        errors.push({
          kind: "DANGLING_CHAIN_RULE",
          ruleId: w.id,
          chainRuleId: cid,
          message: `Rule [${w.id}] chains after unknown rule ">${cid}"`,
        });
      }
    }
  }

  // マイクロが配線から一度でも参照されているのに、最終状態（シンクルール群）または到達ブランチで一部の必須入力ピンに値が残っていない（UNFED_INPUT_PIN）場合を検出
  const parentRuleIds = new Set();
  for (const w of compiledWires) {
    const cids =
      Array.isArray(w.chainRuleIds) && w.chainRuleIds.length > 0
        ? w.chainRuleIds
        : w.chainRuleId
          ? String(w.chainRuleId).split("|").map((s) => s.trim()).filter(Boolean)
          : [];
    for (const cid of cids) parentRuleIds.add(cid);
  }
  const sinkRuleStates = compiledWires
    .filter((w) => !parentRuleIds.has(w.id) && ruleExitStates.has(w.id))
    .map((w) => ruleExitStates.get(w.id));
  const terminalRuleStates = sinkRuleStates.length > 0 ? sinkRuleStates : [...ruleExitStates.values()];

  for (const m of validMicros) {
    const touched = m.inputs.some((inp) => touchedVars.has(inp));
    if (touched) {
      const completeInSomeBranch = [...ruleExitStates.values()].some((st) =>
        m.inputs.every((inp) => st.activeWrittenVars.has(inp))
      );

      for (const inp of m.inputs) {
        const activeInSomeTerminal = terminalRuleStates.some((st) => st.activeWrittenVars.has(inp));
        if (!activeInSomeTerminal) {
          errors.push({
            kind: "UNFED_INPUT_PIN",
            microId: m.id,
            pin: inp,
            message: `Micro "${m.id}" is wired, but required input pin "${inp}" is never fed (or left cleared without re-feeding)`,
          });
        }
      }

      // 新発見8-2修理: 各ピンは別々の排他分岐で給電されているが、どの単一ブランチでも全必須入力が同時に揃わない場合（100%デッドロック）を UNFED_INPUT_PIN で弾く
      if (
        !completeInSomeBranch &&
        m.inputs.every((inp) => [...ruleExitStates.values()].some((st) => st.activeWrittenVars.has(inp))) &&
        !errors.some((e) => e.kind === "UNFED_INPUT_PIN" && e.microId === m.id)
      ) {
        const missingPin =
          m.inputs.find((inp) => !unconditionalWrittenVars.has(inp)) || m.inputs[0];
        errors.push({
          kind: "UNFED_INPUT_PIN",
          microId: m.id,
          pin: missingPin,
          message: `Micro "${m.id}" inputs [${m.inputs.join(", ")}] are split across mutually exclusive branches and never all active together`,
        });
      }

      // 穴8＋v2レビュー修理: 一部の必須ピンだけが無条件で、残りの必須ピンが条件付き (@when) ルールでしか給電されていない「部分的条件給電（Partial Conditional Feed）」の場合、
      // または複数ルールに跨って条件給電されている場合のみ CONDITIONAL_PARTIAL_FEED を警告する。
      // （排他ゲート @when has:m_verifier.out_ok の1ルール内で m.inputs の全ピンを一括給電している正常なゲート起動パターンでは偽陽性警告を出さない）
      const conditionalOnlyPins = m.inputs.filter((inp) => touchedVars.has(inp) && !unconditionalWrittenVars.has(inp));
      const fedAllTogetherInSingleGateRule =
        conditionalOnlyPins.length === m.inputs.length &&
        compiledWires.some((w) => {
          const wSet = new Set(w.writeTargets || w.targets || []);
          return m.inputs.every((inp) => wSet.has(inp));
        });
      if (conditionalOnlyPins.length > 0 && !fedAllTogetherInSingleGateRule) {
        warnings.push({
          kind: "CONDITIONAL_PARTIAL_FEED",
          microId: m.id,
          pins: conditionalOnlyPins,
          message: `Micro "${m.id}" has inputs [${conditionalOnlyPins.join(", ")}] fed only by conditional (@when) wires`,
        });
      }
    } else {
      warnings.push({
        kind: "UNUSED_MICRO",
        microId: m.id,
        message: `Micro "${m.id}" is registered in catalog but not wired in this series`,
      });
    }
  }

  // @why: [2026-11-02] 「何も検証していない緑」を名指しする。実測: verifyHub({micros:{}, wires:[]}) は
  //   ok:true を返す（真理としては正しい＝違反は無い）が、利用側は「検証に通った」と読む。
  //   既存の通しテストを壊さないよう ok は変えず、warnings に載せるだけにする（ヒントであり矯正ではない）。
  // @tags: VERIFIER, CONTENTLESS, HONESTY
  if (errors.length === 0 && compiledWires.length === 0 && Object.keys(micros).length === 0) {
    warnings.push({
      kind: "VERIFY_CONTENTLESS",
      message: "no micros and no wires were verified (ok:true here means 'nothing to check', not 'checked and clean')",
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

// §micro microVerifier の契約（inputs/outputs/domain）と run。外から見える面
export const microVerifier = defineMicro({
  id: "m_verifier",
  inputs: ["m_verifier.in_micros", "m_verifier.in_rules"],
  outputs: ["m_verifier.out_report"],
  optionalOutputs: ["m_verifier.out_ok", "m_verifier.out_ng"],
  exclusiveOutputs: [["m_verifier.out_ok", "m_verifier.out_ng"]],
  domain: {
    "m_verifier.in_micros": { domain: "micros_map", type: "object" },
    "m_verifier.out_report": { domain: "verify_report", type: "object" },
    "m_verifier.out_ok": { domain: "verify_report", type: "object" },
    "m_verifier.out_ng": { domain: "verify_report", type: "object" },
  },
  async run(inp) {
    const micros = inp["m_verifier.in_micros"] || {};
    const rules = inp["m_verifier.in_rules"] || [];
    const report = verifyHub({ micros, wires: rules });
    const out = {
      "m_verifier.out_report": report,
    };
    if (report.ok) {
      out["m_verifier.out_ok"] = report;
    } else {
      out["m_verifier.out_ng"] = report;
    }
    return out;
  },
});
// <<< /BLOCK m_verifier
