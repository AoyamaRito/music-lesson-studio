// >>> BLOCK amaterasu_v2_hub type=module
// @why: [2026-10-16] AMATERASU v2 のハブ統合ファサード＆HTTPサーバー（hub.mjs）。
//   v2 では DSL コンパイラ（m_dsl_compiler）・静的検証器（m_verifier）・プロファイラ（m_profiler）が
//   すべて system-micros/ の独立マイクロサービスに分離されている。
//   この hub.mjs は最小カーネル（kernel.mjs）にシステムマイクロのコンパイラ＆検証器フックを接続し、
//   HTTP ハブサーバー（createHubServer）および v1 完全互換の再エクスポートを提供する（また filterCodebase / deploy 時のスタンドアロン hub.mjs としても機能する）。
// @tags: SPEC, AMATERASU_V2, HUB, SERVER, SELF_HOSTED

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import {
  defineMicro,
  parseEventLog,
  parseEventLogTolerant,
  formatEvent,
  replayState,
  applyEventToState,
  foldConstraints,
  runHub as kernelRunHub,
  registerKernelHooks,
  compactEventStore,
  loadMicrosFromDir,
} from "./kernel.mjs";
import { compileWires } from "./system-micros/m_dsl_compiler.mjs";
import { verifyHub } from "./system-micros/m_verifier.mjs";
import { summarizeTrace } from "./system-micros/m_profiler.mjs";

registerKernelHooks({ wireCompiler: compileWires, hubVerifier: verifyHub });

const FORBIDDEN_VAR_KEYS = new Set(["__proto__", "prototype", "constructor"]);
function isSafeVarName(name) {
  if (typeof name !== "string" || !name) return false;
  if (FORBIDDEN_VAR_KEYS.has(name)) return false;
  return !name.split(".").some((part) => FORBIDDEN_VAR_KEYS.has(part));
}

export async function runHub(initialText, options = {}) {
  return kernelRunHub(initialText, {
    ...options,
    wireCompiler: options.wireCompiler || compileWires,
    hubVerifier: options.hubVerifier || verifyHub,
  });
}

// @why: [2026-10-21] 利用側（mini-kakeibo と BoardGameDesigners）が「入力オブジェクト → SET イベント列 → runHub →
//   res.* を取り出す」という同じ15行の糊を2回コピーしていた。3回目で必ずズレる（seq の振り方・lazyLogText の
//   有無・失敗時の扱い）。v10 側に1つの入口として置き、利用側の糊を消す。既存の runHub は一切変えない。
//   seed は毎回 1 から振り直す（1リクエスト＝1断面）。

//   `verify` の既定は runHub と同じ false。壊れた配線を import 時に落としたい場合は利用側で verifyHub を先に呼ぶ
//   （BoardGameDesigners はそうしている）。失敗は throw せず { status, error } で返す（呼び出し側が判断する）。
// @spirit: 同じ糊を2回書いたら、それは利用者の怠慢ではなく入口の不足
// @tags: SPEC, AMATERASU_V10, ENTRY, HUB, ERGONOMICS
export async function runHubOnce({
  micros,
  wires,
  inputs = {},
  by = "inputs",
  maxSteps = 64,
  microTimeoutMs = 30000,
  lazyLogText = true,
  ...rest
} = {}) {
  if (!micros || !wires) {
    throw new Error("runHubOnce: micros と wires が必要です");
  }
  const entries = Object.entries(inputs || {});
  const source = entries
    .map(([variable, val], i) =>
      JSON.stringify({ seq: i + 1, op: "SET", by, var: variable, val })
    )
    .join("\n");
  const result = await runHub(source, {
    micros,
    wires,
    maxSteps,
    microTimeoutMs,
    lazyLogText,
    ...rest,
  });
  const vars = result?.state?.vars || {};
  return {
    ok: result?.status === "completed",
    status: result?.status,
    vars,
    // 変数名をそのまま引けるようにする（res.catalog 等）。無ければ undefined。
    get: (name) => vars[name],
    error: result?.error || null,
    errors: result?.errors || [],
    warnings: result?.warnings || [],
    steps: result?.steps ?? 0,
    trace: result?.trace || [],
    result,
  };
}
export {
  defineMicro,
  parseEventLog,
  parseEventLogTolerant,
  formatEvent,
  compileWires,
  verifyHub,
  replayState,
  applyEventToState,
  foldConstraints,
  summarizeTrace,
  compactEventStore,
  loadMicrosFromDir,
};

export function createHubServer({
  microsDir,
  defaultWires = "",
  storePath = "",
  dashboardPath = "",
  maxStoreEvents = 0,
  maxCachedShards = 256,
  // @why: [2026-11-01] レビュー指摘 S2 修理。旧実装は POST /run で body.wires と body.verify:false を
  //   無条件に受け入れており、クライアントがサーバーの配線契約を上書きし静的検証まで無効化できた。
  //   既定は両方 false（サーバー側の defaultWires 固定・verify:true 強制）とし、明示許可時のみ開く。
  allowRemoteWires = false,
  allowClientVerifyOverride = false,
}) {
  // TOP 3（壁⑥修理）: streamKey ごとのパーティション並行ロック＆シャード別ストアキャッシュ
  // streamKey が異なるリクエスト同士はロック待ちゼロで完全並列に走り、同一 streamKey 内は厳密に直列化される。
  const storeLocks = new Map();
  const cachedStoreTextByShard = new Map();
  const MAX_CACHED_SHARDS = Math.max(1, Number(maxCachedShards || 256));

  const setShardCache = (shardKey, textVal) => {
    if (cachedStoreTextByShard.has(shardKey)) {
      cachedStoreTextByShard.delete(shardKey);
    } else if (cachedStoreTextByShard.size >= MAX_CACHED_SHARDS) {
      const oldestKey = cachedStoreTextByShard.keys().next().value;
      if (oldestKey !== undefined) cachedStoreTextByShard.delete(oldestKey);
    }
    cachedStoreTextByShard.set(shardKey, textVal);
  };

  // 単射（全単射・可逆）エスケープ: [a-zA-Z0-9-] 以外のすべての文字（'_' を含む）を `_x<hex>_` に変換する。
  // '_' 自身も `_x5f_` に変換されるため、"shop/A" -> "shop_x2f_A" と "shop_x2f_A" -> "shop_x5f_x2f_x5f_A" は絶対に衝突しない。
  const normalizeStreamKey = (rawKey) => {
    if (!rawKey) return "";
    const trimmed = String(rawKey).trim();
    if (!trimmed) return "";
    return trimmed.replace(/[^a-zA-Z0-9-]/g, (ch) => `_x${ch.codePointAt(0).toString(16)}_`);
  };

  const resolveShardStorePath = (streamKey) => {
    if (!storePath) return "";
    const cleanKey = normalizeStreamKey(streamKey);
    if (!cleanKey) return storePath;
    const ext = path.extname(storePath);
    const base = ext ? storePath.slice(0, -ext.length) : storePath;
    return `${base}.${cleanKey}${ext || ".jsonl"}`;
  };

  const withStoreLock = (streamKey, fn) => {
    const lockKey = normalizeStreamKey(streamKey) || "__default__";
    const prev = storeLocks.get(lockKey) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.catch(() => {}).finally(() => {
      if (storeLocks.get(lockKey) === tracked) {
        storeLocks.delete(lockKey);
      }
    });
    storeLocks.set(lockKey, tracked);
    return next;
  };

  // 壁⑤＋新穴1修理: インメモリキャッシュ（storePath がある場合は初回のみ読み込み、以降は fs.appendFileSync で O(1) 追記）
  const getPersistedText = (streamKey = "") => {
    const targetPath = resolveShardStorePath(streamKey);
    if (!targetPath) return "";
    const shardKey = normalizeStreamKey(streamKey) || "__default__";
    if (cachedStoreTextByShard.has(shardKey)) {
      const val = cachedStoreTextByShard.get(shardKey);
      setShardCache(shardKey, val);
      return val;
    }
    const loaded = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf-8").trim() : "";
    setShardCache(shardKey, loaded);
    return loaded;
  };

  return http.createServer(async (req, res) => {
    const sendJson = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    };

    try {
      const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const queryStreamKey = parsedUrl.searchParams.get("streamKey") || "";

      if (req.method === "GET" && pathname === "/health") {
        return sendJson(200, { ok: true, status: "healthy" });
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/dashboard")) {
        const htmlFile = dashboardPath || path.resolve(microsDir, "../dashboard.html");
        if (!fs.existsSync(htmlFile)) {
          return sendJson(200, { ok: true, status: "running", dashboard: false });
        }
        const html = fs.readFileSync(htmlFile, "utf-8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(html);
      }

      if (req.method === "GET" && pathname === "/state") {
        const currentText = getPersistedText(queryStreamKey);
        const st = replayState(currentText);
        return sendJson(200, {
          ok: true,
          streamKey: queryStreamKey ? String(queryStreamKey).trim() : null,
          shardKey: normalizeStreamKey(queryStreamKey) || null,
          activeLocksCount: storeLocks.size,
          cachedShardsCount: cachedStoreTextByShard.size,
          eventsCount: st.eventsCount,
          lastSnapshotIdx: st.lastSnapshotIdx,
          vars: st.vars,
          flags: [...st.flags],
          text: currentText,
        });
      }

      const micros = await loadMicrosFromDir(microsDir);

      if (req.method === "GET" && pathname === "/catalog") {
        // 新穴9修理: domain および exclusiveOutputs もカタログレスポンスに含める
        const catalog = Object.values(micros).map((m) => ({
          id: m.id,
          inputs: m.inputs,
          outputs: m.outputs,
          optionalOutputs: m.optionalOutputs || [],
          domain: m.domain || null,
          exclusiveOutputs: m.exclusiveOutputs || null,
        }));
        return sendJson(200, { ok: true, count: catalog.length, catalog });
      }

      // @why: [2026-11-01] 第5次精査 R5-1 修理。旧実装は `bodyRaw += chunk` で文字列結合していたため、
      //   マルチバイト UTF-8 文字（日本語・絵文字）が TCP チャンク境界で分断された瞬間に U+FFFD（）へ文字化けしてデータが破損していた。
      //   Buffer のまま蓄積して最後に `Buffer.concat(bodyChunks).toString("utf-8")` で一括デコードする。
      const bodyChunks = [];
      let bodyBytes = 0;
      const MAX_BODY_BYTES = 1024 * 1024;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf-8");
        bodyBytes += buf.length;
        if (bodyBytes > MAX_BODY_BYTES) {
          return sendJson(413, { ok: false, error: "payload_too_large" });
        }
        bodyChunks.push(buf);
      }
      const bodyRaw = bodyChunks.length > 0 ? Buffer.concat(bodyChunks).toString("utf-8") : "";
      let body = {};
      if (bodyRaw) {
        try {
          const parsedBody = JSON.parse(bodyRaw);
          if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
            return sendJson(400, { ok: false, error: "invalid_json_body" });
          }
          body = parsedBody;
        } catch {
          return sendJson(400, { ok: false, error: "invalid_json_body" });
        }
      }

      if (req.method === "POST" && pathname === "/verify") {
        const check = verifyHub({ micros, wires: body.wires || defaultWires });
        return sendJson(check.ok ? 200 : 400, check);
      }

      if (req.method === "POST" && pathname === "/run") {
        if (body.wires !== undefined && !allowRemoteWires) {
          return sendJson(403, {
            ok: false,
            status: "forbidden_remote_wires",
            error: "Client-supplied wires are forbidden on /run by default (set allowRemoteWires: true to permit)",
          });
        }
        if (body.verify === false && !allowClientVerifyOverride) {
          return sendJson(403, {
            ok: false,
            status: "forbidden_verify_override",
            error: "Client cannot disable hub verification on /run by default (set allowClientVerifyOverride: true to permit)",
          });
        }
        const streamKey = body.streamKey || queryStreamKey || "";
        const shardKey = normalizeStreamKey(streamKey) || "__default__";
        const shardStorePath = resolveShardStorePath(streamKey);

        const responsePayload = await withStoreLock(streamKey, async () => {
          const existingStoreText = getPersistedText(streamKey);
          const existingEvents = parseEventLog(existingStoreText);
          let seq =
            existingEvents.length > 0 ? existingEvents[existingEvents.length - 1].seq || existingEvents.length : 0;

          // 新穴1修理: 既存の storePath ログ全文に対してクライアント初期イベントを連番追記して runHub に直接渡す。
          // これにより runHub が自動的に RESET_EPHEMERAL を発行してエフェメラル変数を掃除しつつ state.* を保持するため、
          // /run の返却 state.vars と GET /state (replayState(storeText)) が 100% 完全一致する（スプリットブレイン根絶）。
          // なお HTTP 経由の initialText からはハブ内部制御イベント（SNAPSHOT / EMIT / RESET_EPHEMERAL 等）や予約フラグ（done: / consumed: / error: / flag:*_done）の偽装注入を遮断し、by:"client" に強制正規化する。
          const isReservedSystemFlag = (f) => {
            const s = String(f || "");
            return (
              s.startsWith("done:") ||
              s.startsWith("consumed:") ||
              s.startsWith("error:") ||
              s.startsWith("has:") ||
              (s.startsWith("flag:") && s.endsWith("_done"))
            );
          };
          const clientAddedLines = [];
          if (body.initialText && String(body.initialText).trim()) {
            const ALLOWED_CLIENT_OPS = new Set(["SET", "COPY", "SWAP", "CLEAR", "FLAG"]);
            for (const ev of parseEventLog(body.initialText)) {
              if (!ALLOWED_CLIENT_OPS.has(ev.op)) continue;
              if (ev.op === "SET" && !isSafeVarName(ev.var)) continue;
              if (ev.op === "COPY" && (!isSafeVarName(ev.from) || !isSafeVarName(ev.to))) continue;
              if (ev.op === "SWAP" && (!isSafeVarName(ev.a) || !isSafeVarName(ev.b))) continue;
              const sanitized = { ...ev, by: "client" };
              if (sanitized.flag && isReservedSystemFlag(sanitized.flag)) {
                delete sanitized.flag;
              }
              if (sanitized.op === "FLAG") {
                if (Array.isArray(sanitized.add)) {
                  sanitized.add = sanitized.add.filter((f) => !isReservedSystemFlag(f));
                }
                if (Array.isArray(sanitized.del)) {
                  sanitized.del = sanitized.del.filter((f) => !isReservedSystemFlag(f));
                }
              }
              seq += 1;
              clientAddedLines.push(formatEvent({ ...sanitized, seq }));
            }
          }
          if (body.initialVars && typeof body.initialVars === "object") {
            for (const [k, v] of Object.entries(body.initialVars)) {
              if (!isSafeVarName(k)) continue;
              seq += 1;
              clientAddedLines.push(formatEvent({ seq, op: "SET", by: "client", var: k, val: v }));
            }
          }

          const combinedInputText = [existingStoreText, ...clientAddedLines].filter(Boolean).join("\n");

          const result = await runHub(combinedInputText, {
            micros,
            wires: allowRemoteWires && body.wires !== undefined ? body.wires : defaultWires,
            snapshotEvery: body.snapshotEvery || 0,
            verify: allowClientVerifyOverride ? body.verify !== false : true,
          });

          if ((result.status === "completed" || result.status === "compensated_error") && shardStorePath) {
            fs.mkdirSync(path.dirname(shardStorePath), { recursive: true });
            const deltaText = existingStoreText
              ? result.text.slice(existingStoreText.length).replace(/^\n+/, "")
              : result.text;
            if (deltaText) {
              fs.appendFileSync(shardStorePath, deltaText + "\n", "utf-8");
            }
            setShardCache(shardKey, result.text);

            if (maxStoreEvents > 0 && result.state.eventsCount > maxStoreEvents) {
              const comp = compactEventStore(shardStorePath, { keepTailEvents: Math.floor(maxStoreEvents / 2) });
              if (comp.compacted) {
                setShardCache(shardKey, comp.text);
                // 新発見11修理: 自動コンパクションが走った場合、POST /run の返り値もコンパクション後のイベント数・テキストへ完全同期させる
                result.text = comp.text;
                result.state = replayState(comp.text);
              }
            }
          }

          return result;
        });

        const isOkStatus =
          responsePayload.status === "completed" || responsePayload.status === "compensated_error";
        return sendJson(isOkStatus ? 200 : 400, {
          status: responsePayload.status,
          streamKey: streamKey ? String(streamKey).trim() : null,
          shardKey: normalizeStreamKey(streamKey) || null,
          steps: responsePayload.steps,
          trace: responsePayload.trace.map((t) => t.chosenId),
          vars: responsePayload.state.vars,
          eventsCount: responsePayload.state.eventsCount,
          text: responsePayload.text,
          errors: responsePayload.errors || null,
          error: responsePayload.error || null,
        });
      }

      return sendJson(404, { ok: false, error: "not_found" });
    } catch (err) {
      return sendJson(500, { ok: false, error: String(err?.message ?? err) });
    }
  });
}
// <<< /BLOCK amaterasu_v2_hub
