// >>> BLOCK m_dsl_compiler type=module
// @why: [2026-10-16] AMATERASU v2 セルフホスティング用システムマイクロ（m_dsl_compiler）。
//   1行配線DSL（Wire DSL）を制約畳み込みルール配列へコンパイルする工程を、
//   完全ユニークピン（m_dsl_compiler.in_dsl -> m_dsl_compiler.out_rules）を持つ純粋マイクロサービスとして分離。
//   クォート内セミコロン・コメント安全分割、>ruleId / >ruleA|ruleB（Diamond Merge OR合流）、MAP、@on_error、
//   同一ルール内先行書込追跡、READ_AFTER_CLEAR 検出メタ付与、第2パス前段マイクロ完了待ち解決をすべて備える。
// @tags: SPEC, AMATERASU_V2, SYSTEM_MICRO, COMPILER, DSL

// §INDEX（このファイルの入口一覧。grep "// §" で境界行が引ける。行番号は書かない＝腐らない）
//   §fn stripLineCommentOutsideQuotes
//   §fn splitStatementsOutsideQuotes
//   §fn compileWires
//   §micro microDslCompiler

import { defineMicro } from "../kernel.mjs";

// §fn stripLineCommentOutsideQuotes（grep "§fn stripLineCommentOutsideQuotes" で入口へ飛べる）
function stripLineCommentOutsideQuotes(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && (inSingle || inDouble)) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * クォートの外側にある ";" だけでステートメントを分割する
 */
// §fn splitStatementsOutsideQuotes（grep "§fn splitStatementsOutsideQuotes" で入口へ飛べる）
function splitStatementsOutsideQuotes(line) {
  const out = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && (inSingle || inDouble)) {
      cur += ch + (line[i + 1] || "");
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (!inSingle && !inDouble && ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// §fn compileWires（grep "§fn compileWires" で入口へ飛べる）
export function compileWires(dslText) {
  if (Array.isArray(dslText)) {
    return dslText;
  }
  const trimmedDsl = String(dslText || "").trim();
  if (!trimmedDsl) {
    return [];
  }
  if (trimmedDsl.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmedDsl);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // JSON配列でない場合は通常のDSL行としてパース継続
    }
  }
  const rawLines = trimmedDsl
    .split("\n")
    .map((l) => stripLineCommentOutsideQuotes(l).trim())
    .filter(Boolean);

  const rules = [];
  const rulesById = new Map();
  let prevRuleId = null;

  for (let idx = 0; idx < rawLines.length; idx++) {
    let line = rawLines[idx];
    let chainRuleId = null;
    let chainRuleIds = [];

    // 先頭が ">ruleId " または ">ruleA|ruleB "（Diamond Merge OR合流・パイプ前後のスペース許容）なら指定ルールの完了＋給電先マイクロの完了を require、単なる ">" または "->" なら直前行を require
    const explicitChain = line.match(/^(?:->|>)([a-zA-Z0-9_]+(?:\s*\|\s*[a-zA-Z0-9_]+)*)\s+(.+)$/);
    if (explicitChain) {
      chainRuleIds = explicitChain[1].split("|").map((s) => s.trim()).filter(Boolean);
      chainRuleId = chainRuleIds.length === 1 ? chainRuleIds[0] : chainRuleIds.join("|");
      line = explicitChain[2].trim();
    } else if (line.startsWith("->")) {
      chainRuleId = prevRuleId;
      chainRuleIds = prevRuleId ? [prevRuleId] : [];
      line = line.slice(2).trim();
    } else if (line.startsWith(">")) {
      chainRuleId = prevRuleId;
      chainRuleIds = prevRuleId ? [prevRuleId] : [];
      line = line.slice(1).trim();
    }

    // ルールID（省略時は w1, w2...）
    let id = `w${idx + 1}`;
    const colonMatch = line.match(/^([a-zA-Z0-9_]+)\s*:\s*(.+)$/);
    if (colonMatch) {
      id = colonMatch[1];
      line = colonMatch[2].trim();
    }

    const doneFlag = `flag:${id}_done`;
    const requireSet = new Set();
    const excludeSet = new Set([doneFlag]);
    const targetsSet = new Set();
    const writeTargetsSet = new Set();
    const sourcesSet = new Set();
    const verifySourcesSet = new Set();
    const clearedInThisRule = new Set();
    const writtenInThisRule = new Set();
    const readAfterClearVarsSet = new Set();
    const events = [];
    let hasConditionalWhen = false;
    let isErrorHandler = false;

    if (chainRuleIds.length === 1) {
      requireSet.add(`flag:${chainRuleIds[0]}_done`);
    }

    const stmts = splitStatementsOutsideQuotes(line);

    for (const stmt of stmts) {
      if (stmt === "@on_error" || stmt.startsWith("@on_error ")) {
        hasConditionalWhen = true;
        isErrorHandler = true;
        const rest = stmt.slice(9).trim();
        if (!rest) {
          requireSet.add("error:any");
        } else {
          for (const v of rest.split(",").map((s) => s.trim()).filter(Boolean)) {
            requireSet.add(v.startsWith("error:") ? v : `error:${v}`);
          }
        }
        continue;
      }
      if (stmt.startsWith("@when ")) {
        hasConditionalWhen = true;
        for (const v of stmt.slice(6).split(",").map((s) => s.trim()).filter(Boolean)) {
          if (v.startsWith("has:")) {
            const pin = v.slice(4);
            requireSet.add(v);
            sourcesSet.add(pin);
            verifySourcesSet.add(pin);
          } else if (v.includes(":")) {
            requireSet.add(v);
          } else {
            requireSet.add(`has:${v}`);
            sourcesSet.add(v);
            verifySourcesSet.add(v);
          }
        }
        continue;
      }
      if (stmt.startsWith("@exclude ")) {
        for (const v of stmt.slice(9).split(",").map((s) => s.trim()).filter(Boolean)) {
          if (v.startsWith("has:")) {
            const pin = v.slice(4);
            excludeSet.add(v);
            sourcesSet.add(pin);
            verifySourcesSet.add(pin);
          } else if (v.includes(":")) {
            excludeSet.add(v);
          } else {
            excludeSet.add(`has:${v}`);
            sourcesSet.add(v);
            verifySourcesSet.add(v);
          }
        }
        continue;
      }

      // MAP <microId> OVER <srcArrayVar> [USING <inPin> [-> <outPin>]] INTO <dstArrayVar>
      const mapMatch = stmt.match(
        /^MAP\s+([a-zA-Z0-9_]+)\s+OVER\s+([a-zA-Z0-9_.]+)(?:\s+USING\s+([a-zA-Z0-9_.]+)(?:\s*->\s*([a-zA-Z0-9_.]+))?)?\s+INTO\s+([a-zA-Z0-9_.]+)$/i
      );
      if (mapMatch) {
        const [, microId, fromArr, inPin, outPin, toArr] = mapMatch;
        verifySourcesSet.add(fromArr);
        if (clearedInThisRule.has(fromArr) && !writtenInThisRule.has(fromArr)) {
          readAfterClearVarsSet.add(fromArr);
        }
        if (!clearedInThisRule.has(fromArr) && !writtenInThisRule.has(fromArr)) {
          requireSet.add(`has:${fromArr}`);
          sourcesSet.add(fromArr);
        }
        targetsSet.add(toArr);
        writeTargetsSet.add(toArr);
        writtenInThisRule.add(toArr);
        clearedInThisRule.delete(toArr);
        events.push({
          op: "MAP",
          microId,
          from: fromArr,
          inPin: inPin || null,
          outPin: outPin || null,
          to: toArr,
        });
        continue;
      }

      // CLEAR a, b
      if (/^CLEAR\s+/i.test(stmt)) {
        const vars = stmt
          .replace(/^CLEAR\s+/i, "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const v of vars) {
          targetsSet.add(v);
          clearedInThisRule.add(v);
          writtenInThisRule.delete(v);
        }
        events.push({ op: "CLEAR", vars });
        continue;
      }

      // SWAP a <-> b
      const swapMatch = stmt.match(/^(?:SWAP\s+)?([a-zA-Z0-9_.]+)\s*<->\s*([a-zA-Z0-9_.]+)$/i);
      if (swapMatch) {
        const [, a, b] = swapMatch;
        verifySourcesSet.add(a);
        verifySourcesSet.add(b);
        if (clearedInThisRule.has(a) && !writtenInThisRule.has(a)) {
          readAfterClearVarsSet.add(a);
        }
        if (clearedInThisRule.has(b) && !writtenInThisRule.has(b)) {
          readAfterClearVarsSet.add(b);
        }
        if (!clearedInThisRule.has(a) && !writtenInThisRule.has(a)) {
          requireSet.add(`has:${a}`);
          sourcesSet.add(a);
        }
        if (!clearedInThisRule.has(b) && !writtenInThisRule.has(b)) {
          requireSet.add(`has:${b}`);
          sourcesSet.add(b);
        }
        targetsSet.add(a);
        targetsSet.add(b);
        writeTargetsSet.add(a);
        writeTargetsSet.add(b);
        writtenInThisRule.add(a);
        writtenInThisRule.add(b);
        clearedInThisRule.delete(a);
        clearedInThisRule.delete(b);
        events.push({ op: "SWAP", a, b });
        continue;
      }

      // COPY to <- from
      const copyMatch = stmt.match(/^(?:COPY\s+)?([a-zA-Z0-9_.]+)\s*<-\s*([a-zA-Z0-9_.]+)$/i);
      if (copyMatch) {
        const [, to, from] = copyMatch;
        if (to !== from) {
          verifySourcesSet.add(from);
        }
        if (clearedInThisRule.has(from) && !writtenInThisRule.has(from)) {
          readAfterClearVarsSet.add(from);
        }
        if (!clearedInThisRule.has(from) && !writtenInThisRule.has(from)) {
          requireSet.add(`has:${from}`);
          sourcesSet.add(from);
        }
        targetsSet.add(to);
        writeTargetsSet.add(to);
        writtenInThisRule.add(to);
        clearedInThisRule.delete(to);
        events.push({ op: "COPY", from, to });
        continue;
      }

      // SET var = val
      const setMatch = stmt.match(/^(?:SET\s+)?([a-zA-Z0-9_.]+)\s*=\s*(.+)$/i);
      if (setMatch) {
        const [, variable, rawVal] = setMatch;
        let val;
        try {
          val = JSON.parse(rawVal);
        } catch {
          val = rawVal;
        }
        targetsSet.add(variable);
        writeTargetsSet.add(variable);
        writtenInThisRule.add(variable);
        clearedInThisRule.delete(variable);
        events.push({ op: "SET", var: variable, val });
        continue;
      }

      throw new Error(`Unknown wire statement in [${id}]: "${stmt}"`);
    }

    if (events.length === 0) {
      throw new Error(`Wire rule [${id}] has no events`);
    }
    events[events.length - 1].flag = doneFlag;

    // 先頭に書かれた exports 退避以外の、最後に書かれた入力ピンのマイクロを「このステージの主起動対象マイクロ（primaryMicro）」とする
    // もし exports 退避ではない入力ピン書き込みが複数マイクロに跨る場合（例: 1行で m_a と m_b に初期値を同時給電）は、その全てを fedMicros とする。
    // 直前に CLEAR <m.out> を伴う再利用ルールでは、CLEAR されたマイクロ自身（CLEAR 前に書かれた自己フィードバック in <- out を含む）および CLEAR 後に書かれたマイクロをすべて fedMicros に含める（新穴7修理）。
    // なお、後段で MAP <microId> の共通定数ピンとして給電されるマイクロ（mapMicroPrefixes）は単体マイクロ規則としては発火しないため fedMicros の完了待ち対象から除外する。
    const clearedMicroPrefixes = new Set();
    for (const cv of clearedInThisRule) {
      const dot = cv.indexOf(".");
      if (dot > 0) clearedMicroPrefixes.add(cv.slice(0, dot));
    }
    // CLEAR の後に同じ変数へ再書き込みされた場合でも「そのルール内で CLEAR が宣言されたマイクロ」として把握できるようイベントからも抽出
    for (const ev of events) {
      if (ev.op === "CLEAR") {
        for (const cv of ev.vars || []) {
          const dot = cv.indexOf(".");
          if (dot > 0) clearedMicroPrefixes.add(cv.slice(0, dot));
        }
      }
    }
    const mapMicroPrefixesInRule = new Set();
    for (const ev of events) {
      if (ev.op === "MAP" && ev.microId) {
        mapMicroPrefixesInRule.add(ev.microId);
      }
    }
    const postClearFedMicros = new Set();
    const allFedMicros = new Set();
    let seenClearInRule = false;
    for (const ev of events) {
      if (ev.op === "CLEAR") {
        seenClearInRule = true;
        continue;
      }
      const targetVars =
        ev.op === "SET" ? [ev.var] : ev.op === "COPY" ? [ev.to] : ev.op === "SWAP" ? [ev.a, ev.b] : [];
      for (const wt of targetVars) {
        if (!wt) continue;
        const dot = wt.indexOf(".");
        if (dot > 0) {
          const prefix = wt.slice(0, dot);
          const pinPart = wt.slice(dot + 1);
          if ((pinPart.startsWith("in_") || pinPart === "in") && !mapMicroPrefixesInRule.has(prefix)) {
            allFedMicros.add(prefix);
            if (seenClearInRule || clearedMicroPrefixes.has(prefix)) {
              postClearFedMicros.add(prefix);
            }
          }
        }
      }
    }
    const fedMicros =
      seenClearInRule && postClearFedMicros.size > 0 ? [...postClearFedMicros] : [...allFedMicros];
    const primaryMicro = fedMicros.length > 0 ? fedMicros[fedMicros.length - 1] : null;

    const ruleObj = {
      id,
      chainRuleId,
      chainRuleIds,
      primaryMicro,
      fedMicros,
      clearedMicroPrefixes: [...clearedMicroPrefixes],
      hasConditionalWhen,
      isErrorHandler,
      clearedVars: [...clearedInThisRule],
      readAfterClearVars: [...readAfterClearVarsSet],
      require: [...requireSet],
      requireAny: [],
      exclude: [...excludeSet],
      targets: [...targetsSet],
      writeTargets: [...writeTargetsSet],
      sources: [...sourcesSet],
      verifySources: [...verifySourcesSet],
      events,
    };
    rules.push(ruleObj);
    rulesById.set(id, ruleObj);

    prevRuleId = id;
  }

  // 第2パス：全ルール走査後に >chainRuleId および >ruleA|ruleB (Diamond Merge) の前段マイクロ完了フラグ（done:<microId>）を解決する。
  // これにより ①前方参照（定義順が逆の >ruleId）、②1ルール複数マイクロ同時給電時の全マイクロ完了待ち、③分岐合流（>ruleA|ruleB）がすべて解決する。
  // 新発見3＋第3巡レビュー修理:
  // 1. 同一マイクロを複数のルールにまたがって分割給電する場合（例: w1 で m_calc.in_a、>w1 w2 で m_calc.in_b を給電、または MAP 用の定数ピン m_tax.in_rate だけを事前準備）、
  //    前段ルール w1 の終了時点ではまだ残りの入力ピンが給電されていない（または後続のチェーン先ルールで初めて新規入力ピンが給電される）ため、
  //    w1 の直後で done:<microId> を要求すると、まだ発火できないマイクロの完了を待ってデッドロックする。
  // 2. 逆に、MAP <microId> USING <inPin> の対象になっているマイクロであっても、あるルール r がそのイテレータピン <inPin> 自体を直接給電している場合
  //    （例: w1 で m_tax.in_amount と m_tax.in_rate の両方を給電して単体実行し、>w1 w2 で MAP m_tax を使うハイブリッド配線）は、
  //    r の直後に単体マイクロとして確実に発火するため、fedMicros に残して done:<microId> を待たせる。
  const mapIteratorPinsByMicro = new Map();
  for (const r of rules) {
    for (const ev of r.events || []) {
      if (ev.op === "MAP" && ev.microId) {
        if (!mapIteratorPinsByMicro.has(ev.microId)) {
          mapIteratorPinsByMicro.set(ev.microId, new Set());
        }
        if (ev.inPin) {
          mapIteratorPinsByMicro.get(ev.microId).add(ev.inPin);
        }
      }
    }
  }

  const writtenPinsInRule = (r, mId) => {
    const s = new Set();
    for (const wt of r.writeTargets || []) {
      if (typeof wt === "string" && wt.startsWith(mId + ".")) {
        const rest = wt.slice(mId.length + 1);
        if (rest.startsWith("in_") || rest === "in") s.add(wt);
      }
    }
    return s;
  };

  const getCumulativeWrittenPins = (ruleId, mId, visited = new Set()) => {
    if (visited.has(ruleId)) return new Set();
    visited.add(ruleId);
    const r = rulesById.get(ruleId);
    if (!r) return new Set();
    const acc = new Set();
    for (const cid of r.chainRuleIds || []) {
      for (const p of getCumulativeWrittenPins(cid, mId, new Set(visited))) {
        acc.add(p);
      }
    }
    if ((r.clearedMicroPrefixes || []).includes(mId)) {
      for (const cv of r.clearedVars || []) {
        acc.delete(cv);
      }
    }
    for (const p of writtenPinsInRule(r, mId)) {
      acc.add(p);
    }
    return acc;
  };

  const childrenByRuleId = new Map();
  for (const r of rules) {
    for (const cid of r.chainRuleIds || []) {
      if (!childrenByRuleId.has(cid)) childrenByRuleId.set(cid, []);
      childrenByRuleId.get(cid).push(r.id);
    }
  }

  const hasSubsequentPartialFeedWithoutClear = (startRuleId, mId, alreadyFedPins) => {
    const queue = [...(childrenByRuleId.get(startRuleId) || [])];
    const seen = new Set();
    while (queue.length > 0) {
      const nextId = queue.shift();
      if (seen.has(nextId)) continue;
      seen.add(nextId);
      const nextRule = rulesById.get(nextId);
      if (!nextRule) continue;
      if ((nextRule.clearedMicroPrefixes || []).includes(mId)) continue;
      const nextPins = writtenPinsInRule(nextRule, mId);
      for (const np of nextPins) {
        if (!alreadyFedPins.has(np)) {
          return true;
        }
      }
      for (const chId of childrenByRuleId.get(nextId) || []) {
        queue.push(chId);
      }
    }
    return false;
  };

  for (const r of rules) {
    const clearedPrefixes = new Set(r.clearedMicroPrefixes || []);
    r.fedMicros = (r.fedMicros || []).filter((fm) => {
      const cumPins = getCumulativeWrittenPins(r.id, fm);
      if (hasSubsequentPartialFeedWithoutClear(r.id, fm, cumPins)) {
        return false;
      }
      if (mapIteratorPinsByMicro.has(fm) && !clearedPrefixes.has(fm)) {
        const iterPins = mapIteratorPinsByMicro.get(fm);
        if (iterPins.size > 0) {
          const feedsIterPin = [...iterPins].some((ip) => cumPins.has(ip));
          if (!feedsIterPin) return false;
        } else {
          return false;
        }
      }
      return true;
    });
    r.primaryMicro = r.fedMicros.length > 0 ? r.fedMicros[r.fedMicros.length - 1] : null;
  }

  for (const r of rules) {
    if (r.chainRuleIds.length === 1) {
      const cid = r.chainRuleIds[0];
      const prevRule = rulesById.get(cid);
      const reqSet = new Set(r.require);
      reqSet.add(`flag:${cid}_done`);
      if (prevRule && Array.isArray(prevRule.fedMicros)) {
        for (const fm of prevRule.fedMicros) {
          reqSet.add(`done:${fm}`);
        }
      }
      r.require = [...reqSet];
    } else if (r.chainRuleIds.length > 1) {
      const branches = [];
      for (const cid of r.chainRuleIds) {
        const prevRule = rulesById.get(cid);
        const branchFlags = [`flag:${cid}_done`];
        if (prevRule && Array.isArray(prevRule.fedMicros)) {
          for (const fm of prevRule.fedMicros) {
            branchFlags.push(`done:${fm}`);
          }
        }
        branches.push(branchFlags);
      }
      r.requireAny.push(branches);
    }
  }

  return rules;
}

// §micro microDslCompiler の契約（inputs/outputs/domain）と run。外から見える面
export const microDslCompiler = defineMicro({
  id: "m_dsl_compiler",
  inputs: ["m_dsl_compiler.in_dsl"],
  outputs: ["m_dsl_compiler.out_rules"],
  domain: {
    "m_dsl_compiler.in_dsl": "wire_dsl",
    "m_dsl_compiler.out_rules": { domain: "wire_rules", type: "array" },
  },
  async run(inp) {
    const rawDsl = inp["m_dsl_compiler.in_dsl"];
    const rules = compileWires(rawDsl);
    return {
      "m_dsl_compiler.out_rules": rules,
    };
  },
});
// <<< /BLOCK m_dsl_compiler
