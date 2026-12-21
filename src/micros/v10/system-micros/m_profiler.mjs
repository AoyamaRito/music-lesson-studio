// >>> BLOCK m_profiler type=module
// @why: [2026-10-16] AMATERASU v2 セルフホスティング用システムマイクロ（m_profiler）。
//   直列ピンボール実行結果（runResult）からマイクロ別の実行時間・呼び出し回数・MAP内反復集計・イベント内訳・最遅ボトルネックを算出する独立マイクロ。
// @tags: SPEC, AMATERASU_V2, SYSTEM_MICRO, PROFILER

import { defineMicro, parseEventLog } from "../kernel.mjs";

export function summarizeTrace(runResult) {
  const trace = Array.isArray(runResult?.trace) ? runResult.trace : [];
  const events = typeof runResult?.text === "string" ? parseEventLog(runResult.text) : [];
  const microStats = Object.create(null);
  let wireSteps = 0;
  let microSteps = 0;
  let totalDurationMs = 0;

  const recordMicroCall = (mId, dur) => {
    if (!mId) return;
    if (!microStats[mId]) {
      microStats[mId] = { microId: mId, calls: 0, totalMs: 0, maxMs: 0 };
    }
    microStats[mId].calls += 1;
    microStats[mId].totalMs = Number((microStats[mId].totalMs + dur).toFixed(3));
    if (dur > microStats[mId].maxMs) microStats[mId].maxMs = dur;
  };

  for (const t of trace) {
    const dur = Number(t.durationMs || 0);
    totalDurationMs += dur;
    if (t.kind === "wire") {
      wireSteps += 1;
      if (Array.isArray(t.mapMicroCalls) && t.mapMicroCalls.length > 0) {
        for (const mc of t.mapMicroCalls) {
          microSteps += 1;
          recordMicroCall(mc.microId, Number(mc.durationMs || 0));
        }
      }
    } else if (t.kind === "micro") {
      microSteps += 1;
      const mId = String(t.chosenId || "").replace(/^micro:/, "");
      recordMicroCall(mId, dur);
    }
  }

  const eventCountsByOp = Object.create(null);
  for (const ev of events) {
    const op = ev.op || "UNKNOWN";
    eventCountsByOp[op] = (eventCountsByOp[op] || 0) + 1;
  }

  const ranking = Object.values(microStats).sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls);
  return {
    status: runResult?.status || "unknown",
    totalSteps: trace.length,
    wireSteps,
    microSteps,
    totalDurationMs: Number(totalDurationMs.toFixed(3)),
    slowestMicro: ranking[0] || null,
    microBreakdown: ranking,
    eventCountsByOp,
  };
}

export const microProfiler = defineMicro({
  id: "m_profiler",
  inputs: ["m_profiler.in_run_result"],
  outputs: ["m_profiler.out_summary"],
  domain: {
    "m_profiler.in_run_result": { domain: "run_result", type: "object" },
    "m_profiler.out_summary": { domain: "profile_summary", type: "object" },
  },
  async run(inp) {
    const summary = summarizeTrace(inp["m_profiler.in_run_result"]);
    return {
      "m_profiler.out_summary": summary,
    };
  },
});
// <<< /BLOCK m_profiler
