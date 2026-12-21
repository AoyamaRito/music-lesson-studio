// >>> BLOCK amaterasu_v2_kernel type=module
// @why: [2026-10-16] AMATERASU v2（セルフホスティング版）の最小実行カーネル（kernel.mjs）。
//   v1 では hub.mjs（2,686行）に DSL コンパイラ・静的検証器・プロファイラ・HTTP サーバーまで全て混在していたが、
//   v2 では「アマテラス自身をアマテラス方式（独立マイクロサービス群＋配線 .wires）で構築する」ため、
//   ピンボールを回す物理法則の最小核（defineMicro / イベント再生 replayState・applyEventToState / 制約畳み込み foldConstraints / 直列ピンボール実行器 runHub / ストア圧縮・マイクロローダ）だけを純粋なカーネルとして分離した。
//   コンパイラ・検証器・プロファイラ・秘匿化・バンドラ・漏洩監査はすべて system-micros/m_*.mjs の独立マイクロサービスとして実装され、このカーネルの上で動く。
// @spirit: 感覚器と制御の土台は最小に保ち、知能と工程はすべて同じピンボールの法則の上に乗せる
// @tags: SPEC, AMATERASU_V2, KERNEL, SELF_HOSTED, PINBALL, FOLD, EVENT_SOURCE

// §INDEX（このファイルの入口一覧。grep "// §" で境界行が引ける。行番号は書かない＝腐らない）
//   §fn defineMicro
//   §fn parseEventLog
//   §fn parseEventLogTolerant
//   §fn formatEvent
//   §fn isSafeVarName
//   §fn replayState
//   §fn applyEventToState
//   §fn foldConstraints
//   §fn registerKernelHooks
//   §fn runHub
//   §fn compactEventStore
//   §fn loadMicrosFromDir

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_DOMAIN_TYPES = new Set(["number", "integer", "string", "boolean", "array", "object"]);

// §fn defineMicro（grep "§fn defineMicro" で入口へ飛べる）
export function defineMicro(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error("defineMicro: spec must be a plain object");
  }
  const id = String(spec.id || "").trim();
  if (!id || !/^[a-zA-Z0-9_]+$/.test(id)) {
    throw new Error(`defineMicro: invalid micro id "${id}" (must match /^[a-zA-Z0-9_]+$/)`);
  }
  if (typeof spec.run !== "function") {
    throw new Error(`defineMicro(${id}): "run" must be an async/sync function`);
  }
  if (spec.inputs !== undefined && !Array.isArray(spec.inputs)) {
    throw new Error(`defineMicro(${id}): "inputs" must be an array`);
  }
  if (spec.outputs !== undefined && !Array.isArray(spec.outputs)) {
    throw new Error(`defineMicro(${id}): "outputs" must be an array`);
  }
  if (spec.optionalOutputs !== undefined && !Array.isArray(spec.optionalOutputs)) {
    throw new Error(`defineMicro(${id}): "optionalOutputs" must be an array`);
  }

  const inputs = Array.isArray(spec.inputs) ? [...spec.inputs] : [];
  const outputs = Array.isArray(spec.outputs) ? [...spec.outputs] : [];
  const optionalOutputs = Array.isArray(spec.optionalOutputs) ? [...spec.optionalOutputs] : [];
  const inPrefix = `${id}.in_`;
  const outPrefix = `${id}.out_`;

  const seenInputs = new Set();
  for (const pin of inputs) {
    if (typeof pin !== "string" || !pin.startsWith(inPrefix) || pin.length <= inPrefix.length) {
      throw new Error(`defineMicro(${id}): input pin "${pin}" must start with "${inPrefix}"`);
    }
    if (seenInputs.has(pin)) {
      throw new Error(`defineMicro(${id}): duplicate input pin "${pin}"`);
    }
    seenInputs.add(pin);
  }

  const seenOutputs = new Set();
  for (const pin of outputs) {
    if (typeof pin !== "string" || !pin.startsWith(outPrefix) || pin.length <= outPrefix.length) {
      throw new Error(`defineMicro(${id}): output pin "${pin}" must start with "${outPrefix}"`);
    }
    if (seenInputs.has(pin) || seenOutputs.has(pin)) {
      throw new Error(`defineMicro(${id}): duplicate output pin "${pin}"`);
    }
    seenOutputs.add(pin);
  }

  const seenOptOutputs = new Set();
  for (const pin of optionalOutputs) {
    if (typeof pin !== "string" || !pin.startsWith(outPrefix) || pin.length <= outPrefix.length) {
      throw new Error(`defineMicro(${id}): optionalOutput pin "${pin}" must start with "${outPrefix}"`);
    }
    if (seenInputs.has(pin) || seenOutputs.has(pin) || seenOptOutputs.has(pin)) {
      throw new Error(`defineMicro(${id}): duplicate optionalOutput pin "${pin}" (already declared in inputs/outputs/optionalOutputs)`);
    }
    seenOptOutputs.add(pin);
  }

  if (outputs.length === 0 && optionalOutputs.length === 0) {
    throw new Error(`defineMicro(${id}): micro must declare at least one output or optionalOutput pin`);
  }

  const allOutPinsSet = new Set([...outputs, ...optionalOutputs]);
  const allPinsSet = new Set([...inputs, ...allOutPinsSet]);

  let frozenDomain = undefined;
  if (spec.domain !== undefined && spec.domain !== null) {
    if (typeof spec.domain !== "object" || Array.isArray(spec.domain)) {
      throw new Error(`defineMicro(${id}): "domain" must be a plain object mapping declared pins to domain specs`);
    }
    const domCopy = {};
    for (const [pin, dSpec] of Object.entries(spec.domain)) {
      if (!allPinsSet.has(pin)) {
        throw new Error(
          `defineMicro(${id}): domain key "${pin}" is not a declared pin on "${id}" (declared: ${[...allPinsSet].join(", ")})`
        );
      }
      if (typeof dSpec === "string") {
        if (!dSpec.trim()) {
          throw new Error(`defineMicro(${id}): domain for pin "${pin}" cannot be an empty string`);
        }
        domCopy[pin] = dSpec.trim();
      } else if (dSpec && typeof dSpec === "object" && !Array.isArray(dSpec)) {
        const hasAnyKey = Boolean(dSpec.domain || dSpec.type || dSpec.unit);
        if (!hasAnyKey) {
          throw new Error(`defineMicro(${id}): domain object for pin "${pin}" must specify at least one of { domain, type, unit }`);
        }
        if (dSpec.type !== undefined && dSpec.type !== null && !ALLOWED_DOMAIN_TYPES.has(dSpec.type)) {
          throw new Error(
            `defineMicro(${id}): invalid domain.type "${dSpec.type}" for pin "${pin}" (allowed: ${[...ALLOWED_DOMAIN_TYPES].join(", ")})`
          );
        }
        domCopy[pin] = Object.freeze({ ...dSpec });
      } else {
        throw new Error(`defineMicro(${id}): invalid domain spec for pin "${pin}" (must be string or object)`);
      }
    }
    frozenDomain = Object.freeze(domCopy);
  }

  let frozenExclusiveOutputs = undefined;
  if (spec.exclusiveOutputs !== undefined && spec.exclusiveOutputs !== null) {
    if (!Array.isArray(spec.exclusiveOutputs)) {
      throw new Error(`defineMicro(${id}): "exclusiveOutputs" must be an array of pin groups`);
    }
    const groupsCopy = [];
    for (let gIdx = 0; gIdx < spec.exclusiveOutputs.length; gIdx++) {
      const grp = spec.exclusiveOutputs[gIdx];
      if (!Array.isArray(grp) || grp.length < 2) {
        throw new Error(`defineMicro(${id}): exclusiveOutputs[${gIdx}] must be an array of at least 2 output pins`);
      }
      const seenInGrp = new Set();
      for (const pin of grp) {
        if (typeof pin !== "string" || !allOutPinsSet.has(pin)) {
          throw new Error(
            `defineMicro(${id}): exclusiveOutputs[${gIdx}] references undeclared output pin "${pin}" (available outputs: ${[...allOutPinsSet].join(", ")})`
          );
        }
        if (seenInGrp.has(pin)) {
          throw new Error(`defineMicro(${id}): duplicate pin "${pin}" inside exclusiveOutputs[${gIdx}]`);
        }
        seenInGrp.add(pin);
      }
      groupsCopy.push(Object.freeze([...grp]));
    }
    frozenExclusiveOutputs = Object.freeze(groupsCopy);
  }

  const normalized = {
    ...spec,
    id,
    inputs: Object.freeze(inputs),
    outputs: Object.freeze(outputs),
    optionalOutputs: Object.freeze(optionalOutputs),
  };
  if (frozenDomain !== undefined) normalized.domain = frozenDomain;
  if (frozenExclusiveOutputs !== undefined) normalized.exclusiveOutputs = frozenExclusiveOutputs;

  return Object.freeze(normalized);
}

// §fn parseEventLog（grep "§fn parseEventLog" で入口へ飛べる）
// @why: [2026-11-02] 第4次レビュー（安定性・契約の総当たり）。2つ直した:
//   ① 非文字列（true / {} / 数値）で `text.trim is not a function` と落ちていた → 文字列以外は String() で受ける
//      （壊れた入力でも「壊れた行」として扱い、型エラーのスタックに変えない）。
//   ② SURFACE.md は「壊れた行は読み飛ばす（全体を失えない）」と書いていたが、実装は**1行の壊れで全体を捨てていた**
//      （実測: 途中に `{ broken json` があると JSON.parse が投げ、replay が全損）。**既定は厳格のまま**にする
//      （黙って飛ばすとイベントソースの意味が静かに変わる＝もっと悪い）。代わりに復旧用の
//      `parseEventLogTolerant` を用意し、飛ばした行を**名指しで返す**（切り詰められた末尾からの復旧路）。
// @tags: BUGFIX, KERNEL, EVENT_SOURCE, RECOVERY, TOTALITY
export function parseEventLog(text) {
  const src = typeof text === "string" ? text : text === undefined || text === null ? "" : String(text);
  if (!src.trim()) return [];
  // @why: [2026-11-02] 行が JSON として読めても**オブジェクトでない**（`0` / `true` / `"x"` / `[1]`）なら
  //   イベントではない。旧実装はこれを「イベント」として通し、replay 側が `.op` の undefined を静かに読んでいた。
  //   厳格側は名指しで落とす（壊れた追記に気づける）、緩和側は skipped に理由つきで載せる。
  return src
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, idx) => {
      const ev = JSON.parse(line);
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
        throw new TypeError(
          `event log line ${idx + 1} is not an event object (got ${Array.isArray(ev) ? "array" : typeof ev}): ${line.slice(0, 80)}`
        );
      }
      return ev;
    });
}

// §fn parseEventLogTolerant（grep "§fn parseEventLogTolerant" で入口へ飛べる）
// @why: [2026-11-02] 追記型ストアは**書き込み途中のクラッシュで末尾が切れ得る**（実際に起きる唯一の壊れ方）。
//   その時 `parseEventLog` は全損するので、復旧路が要る。飛ばした行は黙って捨てず、行番号と理由を返す
//   （「読めた範囲」と「読めなかった範囲」を呼び出し側が区別できる）。ok は常に返し、throw しない。
// @spirit: 復旧とは、失った行を隠すことではなく、どこから先が失われたかを言えることだ
// @tags: KERNEL, RECOVERY, EVENT_SOURCE, TRUNCATION, HONESTY
export function parseEventLogTolerant(text) {
  const src = typeof text === "string" ? text : text === undefined || text === null ? "" : String(text);
  const lines = src.split("\n").map((line) => line.trim()).filter(Boolean);
  const events = [];
  const skipped = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const ev = JSON.parse(lines[i]);
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
        throw new TypeError(`not an event object (got ${Array.isArray(ev) ? "array" : typeof ev})`);
      }
      events.push(ev);
    } catch (err) {
      skipped.push({ line: i + 1, text: lines[i].slice(0, 120), reason: String((err && err.message) || err) });
    }
  }
  return { ok: skipped.length === 0, events, skipped, totalLines: lines.length };
}

// §fn formatEvent（grep "§fn formatEvent" で入口へ飛べる）
export function formatEvent(ev) {
  return JSON.stringify(ev);
}

const FORBIDDEN_VAR_KEYS = new Set(["__proto__", "prototype", "constructor"]);
// §fn isSafeVarName（grep "§fn isSafeVarName" で入口へ飛べる）
function isSafeVarName(name) {
  if (typeof name !== "string" || !name) return false;
  if (FORBIDDEN_VAR_KEYS.has(name)) return false;
  return !name.split(".").some((part) => FORBIDDEN_VAR_KEYS.has(part));
}

// §fn replayState（grep "§fn replayState" で入口へ飛べる）
export function replayState(text) {
  const events = parseEventLog(text);
  let startIdx = 0;
  let vars = Object.create(null);
  let flags = new Set();

  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].op === "SNAPSHOT") {
      startIdx = i + 1;
      const cloned = structuredClone(events[i].vars || {});
      vars = Object.assign(Object.create(null), cloned);
      flags = new Set(events[i].flags || []);
      break;
    }
  }

  for (let i = startIdx; i < events.length; i++) {
    applyEventToState(events[i], vars, flags);
  }

  return { eventsCount: events.length, lastSnapshotIdx: startIdx > 0 ? startIdx - 1 : -1, vars, flags };
}

/**
 * 1件のイベントをインメモリ状態（vars, flags）へ O(1) で増分適用する。
 */
// §fn applyEventToState（grep "§fn applyEventToState" で入口へ飛べる）
export function applyEventToState(ev, vars, flags) {
  const unconsumeMicroIfInput = (varName) => {
    if (!varName) return;
    const dot = varName.indexOf(".");
    if (dot > 0) {
      const prefix = varName.slice(0, dot);
      const pin = varName.slice(dot + 1);
      if (pin.startsWith("in_") || pin === "in") {
        flags.delete("consumed:" + prefix);
        flags.delete("done:" + prefix);
      }
    }
  };

  if (ev.op === "SET" || ev.op === "EMIT") {
    if (!isSafeVarName(ev.var)) return;
    if (ev.val !== undefined) {
      vars[ev.var] = ev.val;
      flags.add("has:" + ev.var);
    } else {
      delete vars[ev.var];
      flags.delete("has:" + ev.var);
    }
    if (ev.op === "SET") {
      unconsumeMicroIfInput(ev.var);
    }
    if (ev.op === "EMIT" && ev.by) {
      flags.add("done:" + ev.by);
      flags.add("consumed:" + ev.by);
    }
    if (ev.flag) flags.add(ev.flag);
  } else if (ev.op === "COPY") {
    if (!isSafeVarName(ev.from) || !isSafeVarName(ev.to)) return;
    if (vars[ev.from] !== undefined) {
      vars[ev.to] = structuredClone(vars[ev.from]);
      flags.add("has:" + ev.to);
    } else {
      delete vars[ev.to];
      flags.delete("has:" + ev.to);
    }
    unconsumeMicroIfInput(ev.to);
    if (ev.clearFrom) {
      delete vars[ev.from];
      flags.delete("has:" + ev.from);
      unconsumeMicroIfInput(ev.from);
    }
    if (ev.flag) flags.add(ev.flag);
  } else if (ev.op === "SWAP") {
    if (!isSafeVarName(ev.a) || !isSafeVarName(ev.b)) return;
    const tmp = vars[ev.a];
    vars[ev.a] = vars[ev.b];
    vars[ev.b] = tmp;
    if (vars[ev.a] !== undefined) flags.add("has:" + ev.a);
    else flags.delete("has:" + ev.a);
    if (vars[ev.b] !== undefined) flags.add("has:" + ev.b);
    else flags.delete("has:" + ev.b);
    unconsumeMicroIfInput(ev.a);
    unconsumeMicroIfInput(ev.b);
    if (ev.flag) flags.add(ev.flag);
  } else if (ev.op === "CLEAR") {
    for (const v of ev.vars || []) {
      if (!isSafeVarName(v)) continue;
      delete vars[v];
      flags.delete("has:" + v);
      const dot = v.indexOf(".");
      if (dot > 0) {
        flags.delete("done:" + v.slice(0, dot));
      }
      unconsumeMicroIfInput(v);
    }
    if (ev.flag) flags.add(ev.flag);
  } else if (ev.op === "FLAG") {
    if (ev.add) for (const f of ev.add) flags.add(f);
    if (ev.del) for (const f of ev.del) flags.delete(f);
  } else if (ev.op === "RESET_EPHEMERAL") {
    // 永続ドメイン変数 (state.*) と、直近クライアント入力として再セットする前の状態以外（エフェメラルな flag:*, done:*, consumed:*, error:*, <micro>.*）をクリアする
    const keepPrefixes = new Set(ev.keepPrefixes || ["state"]);
    const keepVarsSet = new Set(ev.keepVars || []);
    const keepFlagsSet = new Set(ev.keepFlags || []);
    for (const k of Object.keys(vars)) {
      const dot = k.indexOf(".");
      const prefix = dot > 0 ? k.slice(0, dot) : "";
      if (!keepPrefixes.has(prefix) && !keepVarsSet.has(k)) {
        delete vars[k];
        flags.delete("has:" + k);
      }
    }
    for (const f of [...flags]) {
      if (keepFlagsSet.has(f)) continue;
      if (
        f.startsWith("flag:") ||
        f.startsWith("done:") ||
        f.startsWith("consumed:") ||
        f.startsWith("error:")
      ) {
        flags.delete(f);
      }
    }
  } else if (ev.op === "SNAPSHOT") {
    for (const k of Object.keys(vars)) delete vars[k];
    Object.assign(vars, structuredClone(ev.vars || {}));
    flags.clear();
    for (const f of ev.flags || []) flags.add(f);
  } else if (ev.op === "STATE_SEAL" && ev.vars && typeof ev.vars === "object") {
    for (const [k, v] of Object.entries(ev.vars)) {
      if (!isSafeVarName(k)) continue;
      if (v !== undefined) {
        vars[k] = structuredClone(v);
        flags.add("has:" + k);
      } else {
        delete vars[k];
        flags.delete("has:" + k);
      }
    }
  }
}

/**
 * 制約畳み込み関数 f(S)
 * - require: すべて flags に含まれていること (AND)
 * - requireAny: 各 OR グループ [[[flagA, doneA], [flagB, doneB]]] のうち少なくとも1つのブランチの全フラグが満たされていること (Diamond Merge 用)
 * - exclude: 1つでも flags に含まれていたら除外 (NOT)
 */
// §fn foldConstraints（grep "§fn foldConstraints" で入口へ飛べる）
export function foldConstraints(rules, flags, options = {}) {
  const matched = [];
  for (const r of rules) {
    const reqOk = (r.require || []).every((f) => flags.has(f));
    if (!reqOk) continue;
    if (Array.isArray(r.requireAny) && r.requireAny.length > 0) {
      const anyOk = r.requireAny.every((orBranches) =>
        orBranches.some((branchFlags) => branchFlags.every((f) => flags.has(f)))
      );
      if (!anyOk) continue;
    }
    const excHit = (r.exclude || []).some((f) => flags.has(f));
    if (excHit) continue;
    matched.push(r);
  }

  if (matched.length === 0) {
    return { status: "idle", matched: [] };
  }
  if (matched.length === 1) {
    return { status: "ok", rule: matched[0], matched };
  }

  const seenTargets = new Set();
  let hasTargetOverlap = false;
  for (const r of matched) {
    for (const t of r.targets || []) {
      if (seenTargets.has(t)) hasTargetOverlap = true;
      seenTargets.add(t);
    }
  }

  if (hasTargetOverlap) {
    return { status: "conflict", matched };
  }
  // @why: [2026-10-16] AMATERASU v5 動的テストメッシュトポロジー・スケジューラ（Dynamic Mesh Rotation）:
  //   並列可能な候補（parallel_safe）が複数ある場合、meshSeed と step に基づく決定論的ハッシュで
  //   選択順序をローテーションし、最終出力 _O* の決定論的一貫性を100%保ったまま実行トレース上のトポロジーを動的に変化させる。
  // @why: [2026-10-17] 上の保証はtarget重複検査だけでは成立しなかった。COPY/SET・CLEAR・FLAG依存を跨ぐseed差を再現。
  //   既定優先順を飛び越すには、不成立の先行ルールも含めた全効果と独立であることを要求する。
  //   MAP・micro・未知イベントは効果をここで証明できないため障壁。未知を安全扱いせず、独立した有限イベントだけを回転する。
  const effects = new Map();
  const effectOf = (r) => {
    if (effects.has(r)) return effects.get(r);
    const e = { reads: new Set(r.sources || []), writes: new Set(r.writeTargets || r.targets || []),
      // @why: [2026-10-17] マッチ層が無視する非配列requireAnyを効果層だけで例外にしない。
      flagReads: new Set([...(r.require || []), ...(r.exclude || []), ...(Array.isArray(r.requireAny) ? r.requireAny.flat(Infinity) : [])]),
      flagWrites: new Set(), known: Array.isArray(r.events) && r.kind !== "micro" };
    effects.set(r, e);
    const writeVar = (name, resetInput = true) => {
      if (typeof name !== "string" || !name) { e.known = false; return; }
      e.writes.add(name);
      e.flagWrites.add("has:" + name);
      const dot = name.indexOf(".");
      const pin = name.slice(dot + 1);
      if (resetInput && dot > 0 && (pin.startsWith("in_") || pin === "in")) {
        e.flagWrites.add("done:" + name.slice(0, dot));
        e.flagWrites.add("consumed:" + name.slice(0, dot));
      }
    };
    for (const ev of r.events || []) {
      if (ev.flag) e.flagWrites.add(ev.flag);
      if (ev.op === "SET" || ev.op === "EMIT") {
        writeVar(ev.var, ev.op === "SET");
        if (ev.op === "EMIT") {
          const by = ev.by || "hub:" + r.id;
          e.flagWrites.add("done:" + by); e.flagWrites.add("consumed:" + by);
        }
      } else if (ev.op === "COPY") {
        e.reads.add(ev.from); writeVar(ev.to);
        if (ev.clearFrom) writeVar(ev.from);
      } else if (ev.op === "SWAP") {
        e.reads.add(ev.a); e.reads.add(ev.b); writeVar(ev.a); writeVar(ev.b);
      } else if (ev.op === "CLEAR") {
        for (const v of ev.vars || []) {
          writeVar(v);
          if (typeof v === "string" && v.indexOf(".") > 0) e.flagWrites.add("done:" + v.slice(0, v.indexOf(".")));
        }
      } else if (ev.op === "FLAG") {
        for (const f of [...(ev.add || []), ...(ev.del || [])]) e.flagWrites.add(f);
      } else if (ev.op === "STATE_SEAL") {
        for (const v of Object.keys(ev.vars || {})) writeVar(v, false);
      } else e.known = false;
    }
    return e;
  };
  const overlaps = (a, b) => { for (const k of a) if (b.has(k)) return true; return false; };
  const independent = (a, b) => a.known && b.known &&
    !overlaps(a.writes, b.reads) && !overlaps(a.reads, b.writes) && !overlaps(a.writes, b.writes) &&
    !overlaps(a.flagWrites, b.flagReads) && !overlaps(a.flagReads, b.flagWrites) && !overlaps(a.flagWrites, b.flagWrites);
  // @why: [2026-10-17] 候補ごとの全先行走査は8000ルールで秒単位になった。先行効果の和集合を1回で積み、候補自身の集合だけを照合する。
  const priorEffects = { known: true, reads: new Set(), writes: new Set(), flagReads: new Set(), flagWrites: new Set() };
  const matchedSet = new Set(matched);
  const rotatable = [];
  for (const r of rules) {
    const e = effectOf(r);
    if (matchedSet.has(r) && (r === matched[0] || independent(e, priorEffects))) rotatable.push(r);
    priorEffects.known = priorEffects.known && e.known;
    for (const key of ["reads", "writes", "flagReads", "flagWrites"]) {
      for (const value of e[key]) priorEffects[key].add(value);
    }
  }
  if (options && options.meshSeed && rotatable.length > 1) {
    const seedStr = String(options.meshSeed) + ":" + String(options.step || 0);
    const scored = rotatable.map((r, idx) => {
      const key = seedStr + ":" + String(r.id || idx);
      let h = 2166136261;
      for (let i = 0; i < key.length; i++) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return { r, score: h >>> 0 };
    });
    scored.sort((a, b) => a.score - b.score);
    return { status: "parallel_safe", rule: scored[0].r, matched };
  }
  return { status: rotatable.length > 1 ? "parallel_safe" : "ordered", rule: matched[0], matched };
}

/**
 * ハブ実行エンジン
 */
let _defaultWireCompiler = null;
let _defaultHubVerifier = null;
// §fn registerKernelHooks（grep "§fn registerKernelHooks" で入口へ飛べる）
export function registerKernelHooks({ wireCompiler, hubVerifier } = {}) {
  if (typeof wireCompiler === "function") _defaultWireCompiler = wireCompiler;
  if (typeof hubVerifier === "function") _defaultHubVerifier = hubVerifier;
}

// §fn runHub（grep "§fn runHub" で入口へ飛べる）
export async function runHub(
  initialText,
  {
    micros,
    wires,
    maxSteps = 64,
    snapshotEvery = 0,
    verify = false,
    autoResetEphemeral = true,
    microTimeoutMs = 30000,
    lazyLogText = false,
    meshSeed = "",
    wireCompiler = null,
    hubVerifier = null,
  } = {}
) {
  const compileFn = wireCompiler || _defaultWireCompiler;
  const verifyFn = hubVerifier || _defaultHubVerifier;
  // @why: [2026-11-04] 第5次レビュー指摘②（実測: `await runHub("broken", { micros: {}, wires: [] })` が
  //   SyntaxError で reject され、SURFACE.md の「throw しない」契約に違反していた）。
  //   初期イベントログの再生（replayState / parseEventLog）や wires コンパイルの例外を入口で捕捉し、
  //   throw ではなく status (`invalid_event_log` / `wire_compile_error`) で返す。
  let compiledWires;
  try {
    compiledWires =
      typeof wires === "string"
        ? compileFn
          ? compileFn(wires)
          : JSON.parse(wires)
        : Array.isArray(wires)
          ? wires
          : [];
  } catch (err) {
    return {
      status: "wire_compile_error",
      error: String(err?.message || err),
      steps: 0,
      text: String(initialText ?? ""),
      state: { vars: {}, flags: {}, eventsCount: 0, lastSnapshotIdx: -1 },
      trace: [],
    };
  }

  let text = String(initialText ?? "").trim();
  let initialReplayState;
  let rawEvents;
  try {
    initialReplayState = replayState(text);
    rawEvents = parseEventLog(text);
  } catch (err) {
    return {
      status: "invalid_event_log",
      error: String(err?.message || err),
      steps: 0,
      text: String(initialText ?? ""),
      state: { vars: {}, flags: {}, eventsCount: 0, lastSnapshotIdx: -1 },
      trace: [],
    };
  }

  // @why: [2026-11-22] レビュー指摘: `microMicroTimeout` はタイマー（Promise）なので、実行が同期で
  //   ブロックしている間は発火できない。つまり同期マイクロは timeout を**超えても止まらない**。
  //   「止まらない」を黙っていると、呼び出し側は「時間で守られている」と誤解する（静かな失敗）。
  //   ∴ 止められないことは変えずに、**超えたことを記録する**（戻り値の warnings に実測値つきで出す）。
  //   強制はしない（編集・実行を止めない）。予算で止めたい時は micro を VM/Worker へ置く。
  const microOverrunWarnings = [];
  const invokeMicroWithTimeout = async (m, localIn) => {
    const ms = Number(m.timeoutMs || microTimeoutMs || 0);
    if (!ms || ms <= 0) {
      return (await m.run(localIn)) || {};
    }
    const startedMs = Date.now();
    const noteOverrun = () => {
      const elapsedMs = Date.now() - startedMs;
      if (elapsedMs > ms) {
        microOverrunWarnings.push({
          kind: "MICRO_TIMEOUT_NOT_PREEMPTIBLE",
          microId: m.id,
          limitMs: ms,
          elapsedMs,
          message: `Micro "${m.id}" ran ${elapsedMs}ms against a ${ms}ms limit and could not be stopped (synchronous execution is not preemptible). The result is used as-is.`,
        });
      }
    };
    // @why: [2026-10-19] 独立レビュー（中 M-5）: Promise.race だけではタイムアウト後も非同期 micro が外部 I/O 等を
    //   継続できる。第2引数に AbortSignal を渡し、タイムアウト確定時に controller.abort() で通知する（第1引数のみの既存 micro と完全互換）。
    // @why: [2026-10-19] 実測: この変更で Snowball #16（ブラウザ想定の vm サンドボックスでバンドルを走らせる）が
    //   `AbortController is not defined` で落ちた。バンドルは**ブラウザでも古い環境でも動く**必要があるので、
    //   AbortController の有無を実行時に見る（無ければ signal を渡さず、タイムアウトの Promise.race だけは従来どおり効く）。
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timer = null;
    try {
      const res = await Promise.race([
        Promise.resolve(controller ? m.run(localIn, { signal: controller.signal }) : m.run(localIn)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            if (controller) controller.abort(new Error(`Micro "${m.id}" timed out after ${ms}ms`));
            reject(new Error(`Micro "${m.id}" timed out after ${ms}ms`));
          }, ms);
        }),
      ]);
      noteOverrun();
      return res || {};
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  // @why: [2026-10-18] 再レビューで実測: `verify: true` を渡しても検証器が未接続なら、壊れた配線
  //   （存在しない micro への接続）が `completed` で通り、steps も進んだ。既定の検証器は hub.mjs の
  //   import 副作用で登録されるため、「検証した」が import 順という見えない前提に依存していた。
  //   検証を頼まれたのに検証できない時は、走らせずに名指しで止める（静かな成功を作らない）。
  //   矯正ではなく fail-closed: 検証器を繋げば従来どおり動き、意味は変わらない（status だけ増える）。
  if (verify && !verifyFn) {
    return {
      status: "verify_unavailable",
      errors: [
        {
          code: "NO_VERIFIER",
          message:
            "verify:true was requested but no hubVerifier is registered. Pass options.hubVerifier (e.g. verifyHub) or registerKernelHooks({ hubVerifier }).",
        },
      ],
      warnings: [],
      steps: 0,
      text: initialText,
      state: initialReplayState,
      trace: [],
    };
  }

  if (verify && verifyFn) {
    const check = verifyFn({ micros, wires: compiledWires });
    if (!check.ok) {
      return {
        status: "verify_failed",
        errors: check.errors,
        warnings: check.warnings,
        steps: 0,
        text: initialText,
        state: initialReplayState,
        trace: [],
      };
    }
  }

  const state = initialReplayState;
  let seq =
    rawEvents.length > 0 ? rawEvents[rawEvents.length - 1].seq || rawEvents.length : 0;

  // @why: [2026-10-16] 巨大ペイロード（長文原稿・AST・配列等）を引き回す際、毎ステップの text += "\n" + formatEvent(ev) による
  //   O(Steps × PayloadSize) の文字列再割り当て・JSONシリアライズ負荷を解消するため、lazyLogText オプションを導入。
  //   lazyLogText: true のときは実行中に生イベントオブジェクトを配列にのみ積み、text プロパティが参照された瞬間だけ遅延結合する（既定 false の動作も line 配列収集で O(N^2) 文字列再割り当てを排除）。
  const initialBaseText = text;
  const appendedEvents = [];
  const appendedLines = [];

  const appendEvent = (ev) => {
    seq += 1;
    let fullEv = { seq, ...ev };
    if (lazyLogText) {
      // @why: [2026-11-02] 第3次安定性監査修理。①`lazyLogText: true` のときも `formatEvent`（JSON化）の成否と
      //   JSON ラウンドトリップ正規化をイベント積載時に確定させ、`r.text` 遅延参照時に初めて例外が飛ぶ穴と
      //   `r.state.vars` と `replayState(r.text).vars` が食い違う問題（NaN→null、Map→{}、Function→消失）の両方を塞ぐ。
      fullEv = JSON.parse(formatEvent(fullEv));
      appendedEvents.push(fullEv);
    } else {
      const line = formatEvent(fullEv);
      appendedLines.push(line);
      fullEv = JSON.parse(line);
    }
    applyEventToState(fullEv, state.vars, state.flags);
    state.eventsCount += 1;
    if (fullEv.op === "SNAPSHOT") {
      state.lastSnapshotIdx = state.eventsCount - 1;
    }
  };

  const finalizeHubResult = (resObj) => {
    // @why: [2026-11-22] 止められなかった超過（同期実行）を結果に載せる。journal には残さず戻り値だけに出す
    //   （イベントログの意味を変えない＝既存の replay と一致）。成功した実行にも警告として付く。
    if (microOverrunWarnings.length > 0) {
      resObj.warnings = [...(resObj.warnings || []), ...microOverrunWarnings];
    }
    if (lazyLogText) {
      let cachedText = null;
      Object.defineProperty(resObj, "text", {
        enumerable: true,
        configurable: true,
        get() {
          if (cachedText === null) {
            const tail = appendedEvents.map((e) => formatEvent(e)).join("\n");
            cachedText = initialBaseText ? (tail ? initialBaseText + "\n" + tail : initialBaseText) : tail;
          }
          return cachedText;
        },
      });
      return resObj;
    }
    const tail = appendedLines.join("\n");
    resObj.text = initialBaseText ? (tail ? initialBaseText + "\n" + tail : initialBaseText) : tail;
    return resObj;
  };

  // 穴4/壁①＋新穴2＋新発見5修理: 既に1回以上のシリーズ実行（または0ステップ終了のリクエスト）が完了した単一イベントログの末尾に新しいリクエスト入力（SET / COPY / SWAP / FLAG 等）が追記されて渡された場合、
  // 過去のエフェメラル制御フラグ（flag:w*_done, done:*, consumed:*, error:*）や前リクエストの未消費エフェメラル変数（req.* 等）が残っていると即死またはリクエスト間データ漏洩が起きる。
  // そこで最後のハブ/マイクロイベント（SNAPSHOT, RESET_EPHEMERAL, EMIT, by="hub..." を含む）を探し、それ以前のハブ境界が存在する場合には、
  // 境界以降にクライアントが積んだ SET/COPY/SWAP/FLAG だけを保護しつつ古いエフェメラル状態を RESET_EPHEMERAL イベントでクリーンアップしてから新シリーズを開始する。
  let lastHubIdx = -1;
  for (let i = rawEvents.length - 1; i >= 0; i--) {
    const ev = rawEvents[i];
    if (
      ev.op === "EMIT" ||
      ev.op === "SNAPSHOT" ||
      ev.op === "RESET_EPHEMERAL" ||
      (ev.flag && String(ev.flag).startsWith("flag:")) ||
      (ev.by && (ev.by === "hub" || ev.by.startsWith("hub:") || Object.hasOwn(micros, ev.by)))
    ) {
      lastHubIdx = i;
      break;
    }
  }

  // @why: [2026-10-16] AMATERASU v4 穴③修理（バッチ境界保護）:
  //   Input Gate が複数回アクションを連続記録したイベントストリーム（途中にハブの EMIT / RESET_EPHEMERAL が挟まらない純粋入力ログ、
  //   またはハブ実行後にさらに2バッチ以上の入力が積まれたログ）を再生する際、
  //   末尾イベントが batch 識別子（例: "b3"）を持つ場合は、前のバッチ（"b1", "b2"）のエフェメラル入力スロットが
  //   現在バッチに混入して汚染しないよう、直近バッチの開始位置の直前を事実上のリクエスト境界として扱う。
  let effectiveStartIdx = lastHubIdx + 1;
  if (rawEvents.length > effectiveStartIdx) {
    const tailBatch = rawEvents[rawEvents.length - 1]?.batch;
    if (tailBatch) {
      let batchStart = rawEvents.length - 1;
      while (batchStart > effectiveStartIdx && rawEvents[batchStart - 1]?.batch === tailBatch) {
        batchStart -= 1;
      }
      if (batchStart > effectiveStartIdx) {
        effectiveStartIdx = batchStart;
      }
    }
  }

  const hasEphemeralFlags = [...state.flags].some(
    (f) => f.startsWith("flag:") || f.startsWith("done:") || f.startsWith("consumed:") || f.startsWith("error:")
  );

  if (autoResetEphemeral && (hasEphemeralFlags || lastHubIdx >= 0 || effectiveStartIdx > 0)) {
    const trailingVarsSet = new Set();
    const trailingFlagsSet = new Set();
    for (let i = effectiveStartIdx; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      if (ev.op === "SET" && ev.var) {
        trailingVarsSet.add(ev.var);
      } else if (ev.op === "COPY" && ev.to) {
        trailingVarsSet.add(ev.to);
      } else if (ev.op === "SWAP") {
        if (ev.a) trailingVarsSet.add(ev.a);
        if (ev.b) trailingVarsSet.add(ev.b);
      } else if (ev.op === "FLAG" && Array.isArray(ev.add)) {
        for (const f of ev.add) trailingFlagsSet.add(f);
      }
    }
    const hasStaleEphemeralVars = Object.keys(state.vars).some((k) => {
      const dot = k.indexOf(".");
      const prefix = dot > 0 ? k.slice(0, dot) : "";
      return prefix !== "state" && !trailingVarsSet.has(k);
    });
    if (hasEphemeralFlags || hasStaleEphemeralVars) {
      appendEvent({
        op: "RESET_EPHEMERAL",
        by: "hub",
        keepPrefixes: ["state"],
        keepVars: [...trailingVarsSet],
        ...(trailingFlagsSet.size > 0 ? { keepFlags: [...trailingFlagsSet] } : {}),
      });
    }
  }

  // 新発見4修理: @on_error 補償配線ルールが「特定のマイクロ mId に対して」存在するかを判定する関数（壁③ Saga 補償トランザクション用）
  // 無関係なマイクロの @on_error があるだけで未処理マイクロの例外まで compensated_error に偽装される穴を塞ぐ。
  const hasErrorHandlerForMicro = (microId) =>
    compiledWires.some(
      (w) =>
        Array.isArray(w.require) &&
        (w.require.includes(`error:${microId}`) || w.require.includes("error:any"))
    );
  let compensatedErrorInfo = null;

  // 新発見1修理: 単体マイクロ実行と MAP 要素マイクロ実行の両方で共通使用する出力契約検証ヘルパー
  const validateMicroOutputContract = (m, outMap, step) => {
    const allowedOuts = new Set([...(m.outputs || []), ...(m.optionalOutputs || [])]);
    const outEntries = Object.entries(outMap || {});
    for (const [outVar, outVal] of outEntries) {
      if (!allowedOuts.has(outVar)) {
        return {
          ok: false,
          status: "undeclared_output_pin",
          steps: step,
          microId: m.id,
          undeclaredPin: outVar,
        };
      }
      if (typeof outVal === "function" || typeof outVal === "symbol") {
        return {
          ok: false,
          status: "micro_runtime_error",
          steps: step,
          microId: m.id,
          error: `Output pin "${outVar}" returned a non-JSON-serializable ${typeof outVal}`,
        };
      }
    }
    for (const reqOut of m.outputs || []) {
      if (!(reqOut in outMap) || outMap[reqOut] === undefined) {
        return {
          ok: false,
          status: "missing_required_output_pin",
          steps: step,
          microId: m.id,
          missingPin: reqOut,
        };
      }
    }
    if (Array.isArray(m.exclusiveOutputs)) {
      for (const grp of m.exclusiveOutputs) {
        const emittedInGrp = (grp || []).filter((p) => p in outMap && outMap[p] !== undefined);
        if (emittedInGrp.length > 1) {
          return {
            ok: false,
            status: "exclusive_output_violation",
            steps: step,
            microId: m.id,
            exclusiveGroup: grp,
            emittedPins: emittedInGrp,
          };
        }
      }
    }
    return { ok: true, outEntries };
  };

  const microRules = Object.values(micros).map((m) => {
    const allOuts = [...(m.outputs || []), ...(m.optionalOutputs || [])];
    return {
      id: "micro:" + m.id,
      kind: "micro",
      micro: m,
      require: (m.inputs || []).map((v) => "has:" + v),
      exclude: ["done:" + m.id, "consumed:" + m.id, "error:" + m.id, ...allOuts.map((v) => "has:" + v)],
      targets: allOuts,
    };
  });

  const wireRules = compiledWires.map((w) => ({
    ...w,
    kind: "wire",
    targets: w.targets || [],
  }));

  const allRules = [...wireRules, ...microRules];

  const trace = [];
  for (let step = 1; step <= maxSteps; step++) {
    const decision = foldConstraints(allRules, state.flags, { meshSeed, step });

    if (decision.status === "idle") {
      if (compensatedErrorInfo) {
        // 新発見4修理: 補償ルールが実際に1ステップ以上発火したときのみ compensated_error とし、未発火なら micro_runtime_error を返す
        if (compensatedErrorInfo.compensationSteps > 0) {
          return finalizeHubResult({
            status: "compensated_error",
            steps: step - 1,
            microId: compensatedErrorInfo.microId,
            error: compensatedErrorInfo.error,
            text,
            state,
            trace,
          });
        }
        return finalizeHubResult({
          status: "micro_runtime_error",
          steps: step - 1,
          microId: compensatedErrorInfo.microId,
          error: compensatedErrorInfo.error,
          text,
          state,
          trace,
        });
      }
      return finalizeHubResult({ status: "completed", steps: step - 1, text, state, trace });
    }
    if (decision.status === "conflict") {
      return finalizeHubResult({
        status: "conflict",
        steps: step - 1,
        conflictIds: decision.matched.map((r) => r.id),
        text,
        state,
        trace,
      });
    }

    const chosen = decision.rule;
    if (compensatedErrorInfo) {
      const matchesErrorRule =
        chosen.isErrorHandler &&
        Array.isArray(chosen.require) &&
        (chosen.require.includes(`error:${compensatedErrorInfo.microId}`) ||
          chosen.require.includes("error:any"));
      if (matchesErrorRule) {
        compensatedErrorInfo.compensationSteps = (compensatedErrorInfo.compensationSteps || 0) + 1;
      }
    }
    const traceEntry = {
      step,
      chosenId: chosen.id,
      kind: chosen.kind,
      parallelCandidates: decision.matched.map((r) => r.id),
      durationMs: 0,
    };
    trace.push(traceEntry);
    const nowMs = () =>
      typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    const stepStartMs = nowMs();

    if (chosen.kind === "wire") {
      let mapAbortedToErrorHandler = false;
      for (const ev of chosen.events) {
        if (ev.op === "MAP") {
          // 壁②＋新発見1修理: 配列・コレクションを単一要素マイクロへ直列ピンボール反復させる MAP プリミティブ（出力契約検査＆@on_error Saga補償対応）
          const m = micros[ev.microId];
          if (!m) {
            return finalizeHubResult({
              status: "micro_runtime_error",
              steps: step,
              microId: ev.microId,
              error: `MAP target micro "${ev.microId}" not found`,
              text,
              state,
              trace,
            });
          }
          const srcArr = state.vars[ev.from];
          if (!Array.isArray(srcArr)) {
            return finalizeHubResult({
              status: "micro_runtime_error",
              steps: step,
              microId: ev.microId,
              error: `MAP source "${ev.from}" is not an array`,
              text,
              state,
              trace,
            });
          }
          const targetInPin = ev.inPin || m.inputs[0];
          const targetOutPin = ev.outPin || (m.outputs && m.outputs[0]) || (m.optionalOutputs && m.optionalOutputs[0]) || null;
          const mappedResults = [];
          if (!traceEntry.mapMicroCalls) traceEntry.mapMicroCalls = [];
          for (let idx = 0; idx < srcArr.length; idx++) {
            const item = srcArr[idx];
            const localIn = {};
            for (const k of m.inputs) {
              if (k in state.vars) localIn[k] = structuredClone(state.vars[k]);
            }
            if (item !== null && typeof item === "object" && !Array.isArray(item) && !ev.inPin) {
              const itemKeys = Object.keys(item);
              const aliasMap = ev.itemKeyMap && typeof ev.itemKeyMap === "object" ? ev.itemKeyMap : null;
              for (const k of m.inputs) {
                const shortK = k.slice(m.id.length + 1);
                const bareK = shortK.startsWith("in_") ? shortK.slice(3) : shortK;
                const aliasK = aliasMap ? aliasMap[k] : null;
                if (k in item) localIn[k] = structuredClone(item[k]);
                else if (shortK in item) localIn[k] = structuredClone(item[shortK]);
                else if (bareK in item) localIn[k] = structuredClone(item[bareK]);
                else if (aliasK && aliasK in item) localIn[k] = structuredClone(item[aliasK]);
                else if (aliasK && `in_${aliasK}` in item) localIn[k] = structuredClone(item[`in_${aliasK}`]);
              }
              // 盲点②修理: sealPins: true（_M0.in_p0, _M0.in_p1 への完全記号封印）により bareK ("p0", "p1") と
              // クライアント入力オブジェクトのキー（例: { price: 100, qty: 2 }）が一致しなくなった場合、
              // 定義順（inputs[i] <-> itemKeys[i]）でフォールバックバインドする
              const allUnbound = m.inputs.length > 0 && m.inputs.every((k) => !(k in localIn));
              if (allUnbound && itemKeys.length > 0) {
                if (m.inputs.length === 1) {
                  localIn[targetInPin] = structuredClone(item);
                } else {
                  for (let pIdx = 0; pIdx < m.inputs.length && pIdx < itemKeys.length; pIdx++) {
                    localIn[m.inputs[pIdx]] = structuredClone(item[itemKeys[pIdx]]);
                  }
                }
              } else if (!(targetInPin in localIn) && m.inputs.length === 1) {
                localIn[targetInPin] = structuredClone(item);
              }
            } else if (targetInPin) {
              localIn[targetInPin] = structuredClone(item);
            }
            Object.defineProperty(localIn, "_idempotencyKey", {
              value: `${m.id}:map:${seq + 1}:${idx}`,
              enumerable: false,
            });
            Object.freeze(localIn);
            const mapItemStartMs = nowMs();
            let itemOut;
            try {
              itemOut = await invokeMicroWithTimeout(m, localIn);
            } catch (err) {
              const mapItemElapsedMs = Number((nowMs() - mapItemStartMs).toFixed(3));
              traceEntry.mapMicroCalls.push({ microId: m.id, durationMs: mapItemElapsedMs, error: true });
              traceEntry.durationMs = Number((nowMs() - stepStartMs).toFixed(3));
              // @why: [2026-11-02] レビュー指摘（実測）。マイクロが `throw null` や `throw undefined` 等（Error 以外の値）を
              //   投げたとき、`err.message` の参照自体が TypeError を投げて `micro_runtime_error` / `@on_error` 補償へ
              //   進めず reject していた。オプショナルチェーン `err?.message ?? err` で安全に正規化する。
              const errMsg = String(err?.message ?? err);
              if (hasErrorHandlerForMicro(m.id)) {
                compensatedErrorInfo = { microId: m.id, error: errMsg, compensationSteps: 0 };
                appendEvent({
                  op: "SET",
                  by: m.id,
                  var: "state._last_error",
                  val: { microId: m.id, error: errMsg, step, mapIndex: idx },
                });
                appendEvent({
                  op: "FLAG",
                  by: m.id,
                  add: ["error:" + m.id, "error:any", "consumed:" + m.id, `flag:${chosen.id}_done`],
                });
                mapAbortedToErrorHandler = true;
                break;
              }
              return finalizeHubResult({
                status: "micro_runtime_error",
                steps: step,
                microId: m.id,
                error: errMsg,
                text,
                state,
                trace,
              });
            }
            const mapItemElapsedMs = Number((nowMs() - mapItemStartMs).toFixed(3));
            traceEntry.mapMicroCalls.push({ microId: m.id, durationMs: mapItemElapsedMs });
            const contractCheck = validateMicroOutputContract(m, itemOut, step);
            if (!contractCheck.ok) {
              traceEntry.durationMs = Number((nowMs() - stepStartMs).toFixed(3));
              const { ok: _ok, ...errPayload } = contractCheck;
              return finalizeHubResult({
                ...errPayload,
                text,
                state,
                trace,
              });
            }
            if (targetOutPin && targetOutPin in itemOut) {
              mappedResults.push(itemOut[targetOutPin]);
            } else {
              mappedResults.push(itemOut);
            }
          }
          if (mapAbortedToErrorHandler) {
            break;
          }
          const mapSetEv = {
            by: `hub:${chosen.id}:map:${m.id}`,
            op: "SET",
            var: ev.to,
            val: mappedResults,
            ...(ev.flag ? { flag: ev.flag } : {}),
          };
          try {
            appendEvent(mapSetEv);
          } catch (serErr) {
            traceEntry.durationMs = Number((nowMs() - stepStartMs).toFixed(3));
            return finalizeHubResult({
              status: "micro_runtime_error",
              steps: step,
              microId: m.id,
              error: String(serErr?.message ?? serErr),
              text,
              state,
              trace,
            });
          }
        } else {
          appendEvent({ by: "hub:" + chosen.id, ...ev });
        }
      }
      traceEntry.durationMs = Number((nowMs() - stepStartMs).toFixed(3));
      if (mapAbortedToErrorHandler) {
        continue;
      }
    } else if (chosen.kind === "micro") {
      const m = chosen.micro;
      const localIn = {};
      for (const k of m.inputs) {
        localIn[k] = structuredClone(state.vars[k]);
      }
      // 壁③修理: 外部I/O副作用の冪等リトライのために非列挙の _idempotencyKey を自動注入（Object.keys や JSON 比較を汚さない）
      Object.defineProperty(localIn, "_idempotencyKey", {
        value: `${m.id}:step:${step}:seq:${seq + 1}`,
        enumerable: false,
      });
      Object.freeze(localIn);
      let outMap;
      try {
        outMap = await invokeMicroWithTimeout(m, localIn);
      } catch (err) {
        const elapsedMsOnErr = Number((nowMs() - stepStartMs).toFixed(3));
        traceEntry.durationMs = elapsedMsOnErr;
        const errMsg = String(err?.message ?? err);
        if (hasErrorHandlerForMicro(m.id)) {
          compensatedErrorInfo = { microId: m.id, error: errMsg, compensationSteps: 0 };
          appendEvent({
            op: "SET",
            by: m.id,
            var: "state._last_error",
            val: { microId: m.id, error: errMsg, step },
          });
          appendEvent({
            op: "FLAG",
            by: m.id,
            add: ["error:" + m.id, "error:any", "consumed:" + m.id],
          });
          continue;
        }
        return finalizeHubResult({
          status: "micro_runtime_error",
          steps: step,
          microId: m.id,
          error: errMsg,
          text,
          state,
          trace,
        });
      }
      const elapsedMs = Number((nowMs() - stepStartMs).toFixed(3));
      traceEntry.durationMs = elapsedMs;
      const contractCheck = validateMicroOutputContract(m, outMap, step);
      if (!contractCheck.ok) {
        const { ok: _ok, ...errPayload } = contractCheck;
        return finalizeHubResult({
          ...errPayload,
          text,
          state,
          trace,
        });
      }
      const outEntries = contractCheck.outEntries;

      if (outEntries.length === 0) {
        appendEvent({ op: "FLAG", by: m.id, add: ["done:" + m.id, "consumed:" + m.id], durationMs: elapsedMs });
      } else {
        try {
          // @why: [2026-11-02] 再レビュー指摘（実測）。マイクロが `BigInt` や循環参照など JSON 化不能な値を返したとき、
          //   `formatEvent(fullEv)` の `JSON.stringify` が try/catch の外で TypeError を投げて `runHub` 自体が reject し、
          //   `micro_runtime_error` や `@on_error` 補償ハンドラへ進めなかった。また lazyLogText: true のときも
          //   事前にシリアライズ可能性を検査して通常実行と同じエラー契約に揃える。
          if (lazyLogText) {
            for (let i = 0; i < outEntries.length; i++) {
              JSON.stringify(outEntries[i][1]);
            }
          }
          for (let i = 0; i < outEntries.length; i++) {
            const [outVar, val] = outEntries[i];
            appendEvent({
              op: "EMIT",
              by: m.id,
              var: outVar,
              val,
              ...(i === outEntries.length - 1 ? { durationMs: elapsedMs } : {}),
            });
          }
        } catch (serErr) {
          const errMsg = String(serErr?.message ?? serErr);
          if (hasErrorHandlerForMicro(m.id)) {
            compensatedErrorInfo = { microId: m.id, error: errMsg, compensationSteps: 0 };
            appendEvent({
              op: "SET",
              by: m.id,
              var: "state._last_error",
              val: { microId: m.id, error: errMsg, step },
            });
            appendEvent({
              op: "FLAG",
              by: m.id,
              add: ["error:" + m.id, "error:any", "consumed:" + m.id],
            });
            continue;
          }
          return finalizeHubResult({
            status: "micro_runtime_error",
            steps: step,
            microId: m.id,
            error: errMsg,
            text,
            state,
            trace,
          });
        }
      }
    }

    if (snapshotEvery > 0 && seq % snapshotEvery === 0) {
      appendEvent({
        op: "SNAPSHOT",
        by: "hub",
        vars: structuredClone(state.vars),
        flags: [...state.flags],
      });
    }
  }

  return finalizeHubResult({ status: "max_steps_exceeded", steps: maxSteps, text, state, trace });
}


// @why: [2026-11-01] レビュー実測: 0600 のイベントストアを compactEventStore で圧縮すると、書き直し後の権限が
//   umask（022）依存の 0644 に緩んだ（実測: before 600 → after 644）。圧縮は「内容を畳む」操作であって
//   「守りを緩める」操作ではないのに、rename が新しい inode の既定権限を持ち込んでいた。
//   ∴ 元ファイルの権限を引き継ぎ、fsync してから rename する（部分書き込み・電源断で壊れた本体を残さない）。
function writeStoreAtomically(storePath, newText) {
  const tmpPath = `${storePath}.tmp.${process.pid}.${Date.now()}`;
  let mode = 0o600;
  try {
    mode = fs.statSync(storePath).mode & 0o777;
  } catch {
    // 既存が無ければ 0600（イベントストアの既定の守り）
  }
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "w", mode);
    fs.writeFileSync(fd, newText + "\n", "utf-8");
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      // chmod を持たない環境では既定権限のまま（守りの強制ではなく報告の層）
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, storePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 既に閉じている
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 掃除の失敗は元の失敗を隠さない
    }
    throw err;
  }
}

// §fn compactEventStore（grep "§fn compactEventStore" で入口へ飛べる）
export function compactEventStore(storePath, { keepTailEvents = 0 } = {}) {
  if (!storePath || !fs.existsSync(storePath)) {
    return { compacted: false, beforeEvents: 0, afterEvents: 0, text: "" };
  }
  const rawText = fs.readFileSync(storePath, "utf-8").trim();
  if (!rawText) {
    return { compacted: false, beforeEvents: 0, afterEvents: 0, text: "" };
  }
  const events = parseEventLog(rawText);
  const lastSeq = events.length > 0 ? events[events.length - 1].seq || events.length : 0;

  if (keepTailEvents > 0 && events.length > keepTailEvents) {
    const prefixEvents = events.slice(0, events.length - keepTailEvents);
    const tailEvents = events.slice(events.length - keepTailEvents);
    const prefixText = prefixEvents.map((e) => formatEvent(e)).join("\n");
    const prefixState = replayState(prefixText);
    const snapSeq = prefixEvents[prefixEvents.length - 1].seq || prefixEvents.length;
    const snapEvent = {
      seq: snapSeq,
      op: "SNAPSHOT",
      by: "hub",
      vars: prefixState.vars,
      flags: [...prefixState.flags],
    };
    const compactedLines = [formatEvent(snapEvent), ...tailEvents.map((e) => formatEvent(e))];
    const newText = compactedLines.join("\n");
    writeStoreAtomically(storePath, newText);
    return {
      compacted: true,
      beforeEvents: events.length,
      afterEvents: compactedLines.length,
      lastSeq,
      text: newText,
    };
  }

  const fullState = replayState(rawText);
  const snapEvent = {
    seq: lastSeq || 1,
    op: "SNAPSHOT",
    by: "hub",
    vars: fullState.vars,
    flags: [...fullState.flags],
  };
  const newText = formatEvent(snapEvent);
  writeStoreAtomically(storePath, newText);
  return {
    compacted: true,
    beforeEvents: events.length,
    afterEvents: 1,
    lastSeq: snapEvent.seq,
    text: newText,
  };
}

/**
 * 指定ディレクトリ内のマイクロサービス（*.mjs）をすべて自動検出・ロードする。
 * AIが新しいマイクロを1ファイル置くだけで、ハブのカタログに自動登録される。
 */
// §fn loadMicrosFromDir（grep "§fn loadMicrosFromDir" で入口へ飛べる）
export async function loadMicrosFromDir(dirOrDirs) {
  const dirs = (Array.isArray(dirOrDirs) ? dirOrDirs : [dirOrDirs])
    .flatMap((d) => String(d || "").split(","))
    .map((d) => d.trim())
    .filter(Boolean);
  const micros = Object.create(null);
  const sourceFileById = new Map();
  for (const singleDir of dirs) {
    if (!fs.existsSync(singleDir)) continue;
    const entries = fs.readdirSync(singleDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".mjs")) continue;
      const fullPath = path.resolve(singleDir, ent.name);
      const mod = await import(pathToFileURL(fullPath).href);
      const seenInThisModule = new Set();
      for (const exported of Object.values(mod)) {
        if (exported && typeof exported === "object" && typeof exported.id === "string" && typeof exported.run === "function") {
          if (seenInThisModule.has(exported)) continue;
          seenInThisModule.add(exported);
          const validated = defineMicro(exported);
          if (Object.hasOwn(micros, validated.id)) {
            throw new Error(
              `Duplicate micro id "${validated.id}" detected in ${ent.name} (already defined in ${sourceFileById.get(validated.id) || "same file"})`
            );
          }
          micros[validated.id] = validated;
          sourceFileById.set(validated.id, fullPath);
        }
      }
    }
  }
  return micros;
}
// <<< /BLOCK amaterasu_v2_kernel
