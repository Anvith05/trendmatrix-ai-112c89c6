import { createServerFn } from "@tanstack/react-start";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { selectAllPages } from "./sb-page";
import { fetchYahooChart, recommendationQuoteSnapshot } from "./yahoo.server";
import { chatCompletions } from "./ai";
import { mapLimit } from "./concurrency";
import {
  combine, detectBreakout, scoreFundamental, scoreMacro, scoreMonthly, scoreRS, scoreVolume, scoreWeekly,
  TOP_PICK_SWING_THRESHOLD,
} from "./agents.server";

import { z } from "zod";

// Load human-curated rules captured in agent_feedback (role='rule' or
// role='user') for a given agent. Returns text snippets the AI / scoring
// can consult.
async function loadAgentRules(agent: string): Promise<string[]> {
  const { data } = await supabaseAdmin
    .from("agent_feedback")
    .select("message, role")
    .eq("agent", agent)
    .in("role", ["rule", "user"])
    .order("created_at", { ascending: false })
    .limit(20);
  return (data ?? []).map((r) => r.message);
}

const CACHE_TTL_MS = 60 * 1000; // 1 min
const NIFTY = "^NSEI";

async function getBenchmark() {
  const r = await fetchYahooChart(NIFTY, "1y", "1d");
  return r?.candles ?? [];
}

type LibExample = {
  tags: string[];
  label: string;
  monthly_trend?: string;
  weekly_structure?: string;
  volume_behavior?: string;
  quality: number;
};

async function loadTrainingLibrary(): Promise<{ examples: LibExample[]; tagFreq: Record<string, number> }> {
  const { data } = await supabaseAdmin
    .from("training_examples")
    .select("label, tags, features");
  const tagFreq: Record<string, number> = {};
  const examples: LibExample[] = [];
  for (const row of data ?? []) {
    const f = (row.features ?? {}) as any;
    const tags = ((row.tags as string[] | null) ?? []).map((t) => t.toLowerCase());
    for (const t of tags) tagFreq[t] = (tagFreq[t] ?? 0) + 1;
    const labelTag = String(row.label).toLowerCase();
    tagFreq[labelTag] = (tagFreq[labelTag] ?? 0) + 1;
    examples.push({
      tags: Array.from(new Set([...tags, labelTag])),
      label: labelTag,
      monthly_trend: f.monthly_trend,
      weekly_structure: f.weekly_structure,
      volume_behavior: f.volume_behavior,
      quality: typeof f.quality === "number" ? f.quality : 60,
    });
  }
  return { examples, tagFreq };
}

function autoTags(monthly: number, weekly: number, volume: number, rs: number): string[] {
  const tags: string[] = [];
  if (monthly >= 70) tags.push("strong_uptrend");
  if (weekly >= 70) tags.push("tight_base", "weekly_consolidation");
  if (volume >= 70) tags.push("accumulation", "volume_surge");
  if (rs >= 65) tags.push("relative_strength");
  if (monthly >= 70 && weekly >= 65) tags.push("successful_breakout");
  return tags;
}

// Derive structural descriptors from numeric scores so we can compare against
// the vision-extracted features stored on each training example.
function deriveStructure(monthly: number, weekly: number, volume: number) {
  const monthly_trend = monthly >= 60 ? "up" : monthly <= 40 ? "down" : "sideways";
  const weekly_structure =
    weekly >= 70 ? "tight_base" : weekly >= 55 ? "loose_base" : monthly >= 60 ? "expansion" : "downtrend";
  const volume_behavior =
    volume >= 75 ? "climax" : volume >= 60 ? "accumulation" : volume <= 35 ? "dry_up" : "neutral";
  return { monthly_trend, weekly_structure, volume_behavior };
}

function patternMatchScore(
  symbolTags: string[],
  structure: { monthly_trend: string; weekly_structure: string; volume_behavior: string },
  lib: { examples: LibExample[] },
): number {
  if (lib.examples.length === 0) return 55;
  const symSet = new Set(symbolTags.map((t) => t.toLowerCase()));
  let bestScore = 0;
  let weightedSum = 0;
  let weightTotal = 0;
  for (const ex of lib.examples) {
    let s = 0;
    const overlap = ex.tags.filter((t) => symSet.has(t)).length;
    const union = new Set([...ex.tags, ...symSet]).size || 1;
    s += (overlap / union) * 60;
    if (ex.monthly_trend && ex.monthly_trend === structure.monthly_trend) s += 14;
    if (ex.weekly_structure && ex.weekly_structure === structure.weekly_structure) s += 14;
    if (ex.volume_behavior && ex.volume_behavior === structure.volume_behavior) s += 12;
    const qWeight = Math.max(0.3, ex.quality / 100);
    weightedSum += s * qWeight;
    weightTotal += qWeight;
    if (s > bestScore) bestScore = s;
  }
  const avg = weightTotal ? weightedSum / weightTotal : 0;
  const blended = 0.65 * bestScore + 0.35 * avg;
  return Math.round(Math.max(20, Math.min(98, 25 + blended)));
}

export const getQuote = createServerFn({ method: "GET" })
  .inputValidator((d: { symbol: string }) => d)
  .handler(async ({ data }) => {
    const { symbol } = data;
    // Look up universe row
    const { data: u } = await supabaseAdmin.from("stock_universe").select("*").eq("symbol", symbol.toUpperCase()).maybeSingle();
    const yahooSymbol = u?.yahoo_symbol ?? `${symbol.toUpperCase()}.NS`;

    // Cache
    const { data: cached } = await supabaseAdmin.from("price_cache").select("*").eq("symbol", symbol.toUpperCase()).maybeSingle();
    if (cached && Date.now() - new Date(cached.updated_at).getTime() < CACHE_TTL_MS) {
      return cached.payload as any;
    }

    const q = await fetchYahooChart(yahooSymbol, "1y", "1d");
    if (!q) throw new Error(`No data for ${symbol}`);

    const benchmark = await getBenchmark();
    const m = scoreMonthly(q.candles);
    const w = scoreWeekly(q.candles);
    const v = scoreVolume(q.candles);
    const r = scoreRS(q.candles, benchmark);
    const f = scoreFundamental(q);
    const macro = scoreMacro(benchmark);
    const tags = autoTags(m.score, w.score, v.score, r.score);
    const structure = deriveStructure(m.score, w.score, v.score);
    const lib = await loadTrainingLibrary();
    const history = patternMatchScore(tags, structure, lib);

    // Sector score: avg monthly+weekly of sector peers in latest run
    let sector = 60;
    if (u?.sector) {
      const { data: peers } = await supabaseAdmin
        .from("rankings").select("sector_score, monthly_score, weekly_score")
        .eq("sector", u.sector).order("created_at", { ascending: false }).limit(20);
      if (peers && peers.length) {
        sector = Math.round(peers.reduce((a, p) => a + (p.monthly_score + p.weekly_score) / 2, 0) / peers.length);
      }
    }

    const scores = combine({
      monthly: m.score, weekly: w.score, sector, history, fundamental: f.score, macro,
      rs: r.score, volume: v.score,
      reasoning: { monthly: m.reason, weekly: w.reason, volume: v.reason, rs: r.reason, fundamental: f.reason },
    } as any);

    const payload = {
      symbol: symbol.toUpperCase(),
      yahoo_symbol: yahooSymbol,
      name: u?.name ?? q.name ?? symbol,
      sector: u?.sector ?? "Unknown",
      ltp: q.ltp,
      prev_close: q.prevClose,
      change_pct: q.changePct,
      day_high: q.dayHigh,
      day_low: q.dayLow,
      fifty_two_high: q.fiftyTwoHigh,
      fifty_two_low: q.fiftyTwoLow,
      market_cap: q.marketCap,
      currency: q.currency ?? "INR",
      candles: q.candles.slice(-180), // 6mo for chart
      tags,
      scores,
    };

    await supabaseAdmin.from("price_cache").upsert({ symbol: symbol.toUpperCase(), payload, updated_at: new Date().toISOString() });
    return payload;
  });

// === Full-universe agent scan (chunked) ===
// Scans every active NSE symbol (~2500). Because a single serverless function
// has a hard time limit, the scan is chunked: each invocation fetches+scores a
// slice of the universe into scan_staging, advances an optimistic cursor on
// agent_runs, and self-chains (fire-and-forget POST) until every symbol is
// processed. The final invocation analyses the full staged universe, writes
// rankings and runs the LLM deliberation exactly as before.
const SCAN_CHUNK = Number(process.env.SCAN_CHUNK_SIZE ?? 250);
const SCAN_CONCURRENCY = Number(process.env.SCAN_FETCH_CONCURRENCY ?? 12);
const SCAN_BUDGET_MS = Number(process.env.SCAN_BUDGET_MS ?? 240_000);

function selfContinueScan(_runId: string) {
  // Must use the public production alias — raw deployment aliases are SSO-walled (401).
  const host = (process.env.VERCEL_PROJECT_PRODUCTION_URL || "trendmatrix-ai.vercel.app")
    .replace(/^https?:\/\//, "");
  if (!host) return;
  const secret = process.env.CRON_SECRET;
  fetch(`https://${host}/api/public/run-agents?source=continue`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(secret ? { "x-cron-secret": secret } : {}),
    },
    body: "{}",
  }).catch(() => {});
}

export const runAgents = createServerFn({ method: "POST" })
  .inputValidator((d: { source?: string }) => d ?? {})
  .handler(async ({ data }) => {
    const t0 = Date.now();

    // ---- resolve run: continue an in-flight scan or start a new one ----
    let run: any = null;
    const { data: activeRun } = await supabaseAdmin
      .from("agent_runs").select("*").eq("status", "running")
      .order("started_at", { ascending: false }).limit(1).maybeSingle();
    if (activeRun) {
      const ageMs = Date.now() - new Date(activeRun.started_at).getTime();
      if (ageMs > 90 * 60_000) {
        await supabaseAdmin.from("agent_runs").update({
          status: "error", error: "stale run abandoned", finished_at: new Date().toISOString(),
        }).eq("id", activeRun.id);
      } else {
        run = activeRun;
      }
    }
    if (!run) {
      const { data: created } = await supabaseAdmin
        .from("agent_runs").insert({ source: data?.source ?? "manual", status: "running" })
        .select().single();
      if (!created) throw new Error("Failed to create run");
      run = created;
    }

    const progress = (phase: string, scanned: number, total: number) => ({
      run_id: run.id, phase, scanned, total, ranked: 0, new_picks: 0,
    });

    try {
      const universe = await selectAllPages<any>((from, to) =>
        supabaseAdmin
          .from("stock_universe").select("*").eq("active", true)
          .order("symbol", { ascending: true }).range(from, to),
      );
      if (!universe.length) throw new Error("Empty universe");

      const benchmark = await getBenchmark();
      const macro = scoreMacro(benchmark);
      const lib = await loadTrainingLibrary();

      const lastClose = (cs: any[], step: number, n: number) => {
        const out: number[] = [];
        for (let i = cs.length - 1; i >= 0 && out.length < n; i -= step) out.unshift(Number(cs[i].c.toFixed(2)));
        return out;
      };

      // ---- fetch + score in chunks, persisting each chunk to scan_staging ----
      let cursor = Number(run.cursor ?? 0);
      while (cursor < universe.length && Date.now() - t0 < SCAN_BUDGET_MS) {
        const chunk = universe.slice(cursor, cursor + SCAN_CHUNK);
        const payloads = await mapLimit(chunk, SCAN_CONCURRENCY, async (u: any) => {
          try {
            const q = await fetchYahooChart(u.yahoo_symbol, "1y", "1d");
            if (!q) return null;
            const m = scoreMonthly(q.candles);
            const w = scoreWeekly(q.candles);
            const v = scoreVolume(q.candles);
            const r = scoreRS(q.candles, benchmark);
            const f = scoreFundamental(q);
            const tags = autoTags(m.score, w.score, v.score, r.score);
            const structure = deriveStructure(m.score, w.score, v.score);
            const history = patternMatchScore(tags, structure, lib);
            const breakout = detectBreakout(q.candles);
            return {
              symbol: u.symbol, name: u.name, sector: u.sector, kind: u.kind ?? "stock",
              yahoo_symbol: u.yahoo_symbol,
              ltp: q.ltp, change_pct: q.changePct, price_as_of: q.priceAsOf,
              monthly_score: m.score, weekly_score: w.score, volume_score: v.score,
              rs_score: r.score, fundamental_score: f.score, history_score: history,
              reasons: {
                monthly: m.reason, weekly: w.reason, volume: v.reason,
                rs: r.reason, fundamental: f.reason,
              },
              tags, breakout,
              monthly_closes: lastClose(q.candles, 21, 12),
              weekly_closes: lastClose(q.candles, 5, 26),
            };
          } catch {
            return null;
          }
        });
        const stagingRows = payloads.filter(Boolean).map((p: any) => ({
          run_id: run.id, symbol: p.symbol, payload: p,
        }));
        for (let k = 0; k < stagingRows.length; k += 250) {
          const { error: stErr } = await supabaseAdmin
            .from("scan_staging").upsert(stagingRows.slice(k, k + 250), { onConflict: "run_id,symbol" });
          if (stErr) throw new Error(`scan_staging upsert failed: ${stErr.message}`);
        }
        const advanceTo = cursor + chunk.length;
        const { data: advanced } = await supabaseAdmin
          .from("agent_runs")
          .update({ cursor: advanceTo, scanned: advanceTo })
          .eq("id", run.id).eq("cursor", cursor)
          .select("id");
        if (!advanced || !advanced.length) {
          // Another invocation took over this run — stand down.
          return progress("handed_off", cursor, universe.length);
        }
        cursor = advanceTo;
      }

      if (cursor < universe.length) {
        // Budget exhausted — chain another invocation to continue the scan.
        void selfContinueScan(run.id);
        return progress("fetching", cursor, universe.length);
      }

      // ---- finalise: analyse the full staged universe in one pass ----
      const results: any[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data: page } = await supabaseAdmin
          .from("scan_staging").select("payload").eq("run_id", run.id)
          .order("symbol", { ascending: true }).range(offset, offset + 999);
        results.push(...(page ?? []).map((p: any) => p.payload));
        if (!page || page.length < 1000) break;
      }

      // Sector aggregates
      const sectorAvg: Record<string, number> = {};
      const sectorCount: Record<string, number> = {};
      for (const x of results) {
        const s = x.sector;
        sectorAvg[s] = (sectorAvg[s] ?? 0) + (x.monthly_score + x.weekly_score) / 2;
        sectorCount[s] = (sectorCount[s] ?? 0) + 1;
      }
      const sectorScore: Record<string, number> = {};
      for (const k of Object.keys(sectorAvg)) sectorScore[k] = Math.round(sectorAvg[k] / sectorCount[k]);

      const scoreStaged = (x: any) => {
        const sector = sectorScore[x.sector] ?? 60;
        const s = combine({
          monthly: x.monthly_score, weekly: x.weekly_score, sector, history: x.history_score,
          fundamental: x.fundamental_score, macro, rs: x.rs_score, volume: x.volume_score,
          reasoning: x.reasons,
        } as any);
        return { s, sector };
      };

      const rows = results.map((x) => {
        const { s } = scoreStaged(x);
        return {
          run_id: run.id,
          symbol: x.symbol, name: x.name, sector: x.sector,
          ltp: x.ltp, change_pct: x.change_pct,
          monthly_score: s.monthly, weekly_score: s.weekly, sector_score: s.sector,
          history_score: s.history, fundamental_score: s.fundamental, macro_score: s.macro,
          rs_score: s.rs, volume_score: s.volume, swing_score: s.swing,
          status: s.status, reasoning: s.reasoning,
        };
      });

      await supabaseAdmin.from("rankings").delete().eq("run_id", run.id);
      for (let k = 0; k < rows.length; k += 500) {
        await supabaseAdmin.from("rankings").insert(rows.slice(k, k + 500));
      }

      // === Strong recommendations pipeline ===
      // 1a) Archive expired active recommendations (time-based)
      await supabaseAdmin
        .from("recommendations")
        .update({ status: "historical", archived_at: new Date().toISOString(), outcome: "expired" })
        .eq("status", "active")
        .lt("expires_at", new Date().toISOString());

      // 1b) Archive picks that have run more than +10% above their entry
      //     (breakout line) — too extended, no longer a clean entry.
      const breakoutBySymbol = new Map(results.map((x) => [x.symbol, x.breakout]));
      const { data: liveActive } = await supabaseAdmin
        .from("recommendations").select("id, symbol, entry_price, ltp")
        .eq("status", "active");
      const extendedIds: string[] = [];
      for (const row of liveActive ?? []) {
        const br = breakoutBySymbol.get(row.symbol) as any;
        const ref = Number(row.entry_price ?? br?.breakout_price ?? 0);
        const r = results.find((x) => x.symbol === row.symbol);
        const last = r?.ltp ?? Number(row.ltp ?? 0);
        if (ref > 0 && last > 0 && ((last - ref) / ref) * 100 > 10) extendedIds.push(row.id);
      }
      if (extendedIds.length) {
        await supabaseAdmin.from("recommendations")
          .update({ status: "historical", archived_at: new Date().toISOString(), outcome: "extended" })
          .in("id", extendedIds);
      }

      // 2) Pick top breakout candidates — must (a) match a training pattern,
      //    (b) have actually broken out of a base in the last ~3 weeks, and
      //    (c) still trade within +10% of the breakout line. Macro and
      //    historical-pattern scores are EXCLUDED (info-only).
      const learning = await loadOutcomeAdjustments();
      const candidates = results
        .map((x) => {
          const { s, sector } = scoreStaged(x);
          const learned = learning.adjust(x.sector, x.tags ?? []);
          const quality = s.swing * 0.7 + x.volume_score * 0.2 + x.weekly_score * 0.1 + learned;
          return { x, s, sector, quality, learned };
        })
        .filter(({ s, x, quality }) =>
          x.breakout?.in_window &&                  // within breakout → +10% zone
          x.breakout.bars_since <= 25 &&           // breakout is recent
          s.swing >= TOP_PICK_SWING_THRESHOLD &&   // 70+ swing
          x.monthly_score >= 60 &&                 // monthly trend up
          x.weekly_score >= 55 &&                  // some base structure
          x.volume_score >= 55 &&                  // volume not drying badly
          quality >= 72 &&
          x.tags.length > 0,
        )
        .sort((a, b) => b.quality - a.quality)
        .slice(0, 3);

      // 3) Avoid re-suggesting a stock that is already in flight.
      const { data: activeRows } = await supabaseAdmin
        .from("recommendations").select("symbol").eq("status", "active");
      const { data: runningRows } = await supabaseAdmin
        .from("journal_entries").select("symbol").eq("status", "in_progress");
      const activeSet = new Set([
        ...(activeRows ?? []).map((r) => r.symbol),
        ...(runningRows ?? []).map((r) => r.symbol),
      ]);

      // 4) AGENTIC DELIBERATION. The quantitative engine only builds a
      //    shortlist; real LLM agents then debate it and the Master agent
      //    makes the final call. Falls back to the quant filter if the AI
      //    desk is unavailable.
      const shortlist = results
        .map((x) => {
          const { s, sector } = scoreStaged(x);
          return { x, s, sector, quality: s.swing + learning.adjust(x.sector, x.tags ?? []) };
        })
        .filter(({ x }) => !activeSet.has(x.symbol) && x.breakout?.in_window && x.breakout.bars_since <= 25 && x.monthly_score >= 55)
        .sort((a, b) => b.quality - a.quality)
        .slice(0, 8);

      let deliberation: any = null;
      let approvedMap = new Map<string, any>();
      if (shortlist.length) {
        try {
          const { deliberate } = await import("./deliberation.server");
          const agentIds = ["sector", "monthly", "weekly", "history", "fundamental", "macro", "master"];
          const rules: Record<string, string[]> = {};
          const lessonRules = await loadAgentRules("outcome_learning");
          for (const id of agentIds) {
            rules[id] = await loadAgentRules(id === "weekly" ? "weekly_consolidation" : id);
          }
          const ex = lib.examples.slice(0, 40).map((e) =>
            `${e.label}: trend=${e.monthly_trend ?? "?"}, base=${e.weekly_structure ?? "?"}, vol=${e.volume_behavior ?? "?"}, tags=${e.tags.join("|")}`);
          const bc = benchmark.map((c: any) => c.c);
          const nRet = bc.length > 30 ? ((bc[bc.length - 1] - bc[bc.length - 31]) / bc[bc.length - 31]) * 100 : 0;
          let sentinel = "(macro sentinel unavailable)";
          try {
            const { data: mc } = await supabaseAdmin.from("price_cache").select("payload").eq("symbol", "__MACRO_REGIME__").maybeSingle();
            const r: any = mc?.payload;
            if (r) sentinel = `Global risk ${r.risk_score}/100 (${r.regime}). Flags: ${(r.flags ?? []).join("; ") || "none"}. ` + (r.indicators ?? []).map((i: any) => `${i.label} ${i.value?.toFixed?.(2) ?? "n/a"} (1m ${i.chg1m?.toFixed?.(1) ?? "n/a"}%)`).join(", ") + (r.yield_curve != null ? `. US 10Y-2Y spread ${r.yield_curve.toFixed(2)}` : "");
          } catch {}
          const { getFundamentals } = await import("./fundamentals.server");
          const risky = new Set<string>();
          for (const it of shortlist) {
            const f = await getFundamentals(it.x.symbol, it.x.yahoo_symbol).catch(() => null);
            // Quality gate: never pick risky companies (loss-making, weak financials or heavy debt).
            if (f && (!f.profitable || f.score < 50 || (f.debtToEquity != null && f.debtToEquity > 2))) { risky.add(it.x.symbol); continue; }
            if (f) { (it.s.reasoning as any).fundamental = `REAL FINANCIALS (annual report ${f.asOf}): score ${f.score}/100 — ${f.reason}. Price-quality: ${(it.s.reasoning as any).fundamental}`; it.s.fundamental = Math.round((it.s.fundamental + f.score) / 2); }
          }
          for (let i = shortlist.length - 1; i >= 0; i--) if (risky.has(shortlist[i].x.symbol)) shortlist.splice(i, 1);
          deliberation = await deliberate({
            candidates: shortlist.map(({ x, s, sector }) => ({
              symbol: x.symbol, name: x.name, sector: x.sector, ltp: x.ltp, change_pct: x.change_pct,
              scores: { monthly: s.monthly, weekly: s.weekly, sector, history: s.history, fundamental: s.fundamental, rs: s.rs, volume: s.volume, swing: s.swing },
              reasons: s.reasoning as any, tags: x.tags,
              breakout: x.breakout, sector_score: sector,
              monthly_closes: x.monthly_closes,
              weekly_closes: x.weekly_closes,
            })),
            rules,
            trainingSummary: ex.length ? ex.join("\n") : "(no training examples yet)",
            journalLessons: lessonRules.length ? lessonRules.map((r) => "- " + r).join("\n") : "(no lessons yet)",
            macroContext: `Nifty 50 macro score ${macro}/100, Nifty 30-day return ${nRet.toFixed(1)}%. Sector scores: ${JSON.stringify(sectorScore)}\nGLOBAL MACRO SENTINEL: ${sentinel}`,
            maxPicks: 3,
          });
          approvedMap = new Map(deliberation.approved.map((d: any) => [d.symbol, d]));
        } catch (e: any) {
          console.error("[deliberation]", e);
          deliberation = { error: String(e?.message ?? e), status: e?.status ?? 500 };
        }
      }

      const aiOk = deliberation && !deliberation.error;
      const chosen = aiOk
        ? shortlist.filter(({ x }) => approvedMap.has(x.symbol)).map(({ x, s }) => ({ x, s }))
        : candidates.filter(({ x }) => !activeSet.has(x.symbol)).map(({ x, s }) => ({ x, s }));

      const newPicks = chosen.map(({ x, s }) => {
        const d = approvedMap.get(x.symbol);
        const quoteSnapshot = recommendationQuoteSnapshot({ ltp: x.ltp, priceAsOf: x.price_as_of });
        const agentNotes: Record<string, string> = {};
        if (aiOk) {
          for (const [id, sp] of Object.entries<any>(deliberation.specialists)) {
            const o = sp.opinions?.find((o: any) => o.symbol === x.symbol);
            if (o) agentNotes[`ai_${id}`] = `${o.verdict} (${Math.round(o.score)}): ${o.reasoning}`;
          }
        }
        return {
          symbol: x.symbol, name: x.name, sector: x.sector,
          ltp: x.ltp,
          ...quoteSnapshot,
          swing_score: d ? d.conviction : s.swing,
          monthly_score: s.monthly, weekly_score: s.weekly,
          history_score: s.history, volume_score: s.volume, rs_score: s.rs,
          tags: x.tags,
          reasoning: {
            ...s.reasoning,
            ...agentNotes,
            ...(d ? { master: `Conviction ${d.conviction}: ${d.thesis}`, key_risk: d.key_risk, stop_loss: `₹${Number(d.stop_loss).toFixed(2)}`, aim_target_pct: Math.round(Number(d.aim_target_pct) || 10), decided_by: "ai_agents" } : { decided_by: "quant_fallback" }),
            breakout: `Broke out ${x.breakout.bars_since}d ago from ₹${x.breakout.breakout_price.toFixed(2)}; now ${x.breakout.pct_above >= 0 ? "+" : ""}${x.breakout.pct_above.toFixed(1)}% above.`,
          },
          status: "active",
        };
      });
      if (newPicks.length) {
        const { data: inserted } = await supabaseAdmin
          .from("recommendations").insert(newPicks)
          .select("id, symbol, name, sector, ltp, swing_score, tags");
        // Journal every new pick the moment it is suggested — the journal is
        // the ledger of record for trades (UNIQUE(recommendation_id) keeps it
        // 1:1 with recommendations, so re-runs can't duplicate rows).
        const journalRows = (inserted ?? []).map((r) => ({
          recommendation_id: r.id,
          symbol: r.symbol,
          name: r.name,
          sector: r.sector,
          entry_price: Number(r.ltp ?? 0),
          status: "in_progress",
          suggested_at: new Date().toISOString(),
          swing_score: r.swing_score ?? null,
          tags: (r.tags as string[] | null) ?? null,
        }));
        if (journalRows.length) {
          await supabaseAdmin
            .from("journal_entries")
            .upsert(journalRows, { onConflict: "recommendation_id", ignoreDuplicates: true });
        }
      }

      // Persist the full debate so the Agents page shows what each AI actually said.
      await supabaseAdmin.from("price_cache").upsert({
        symbol: "__DELIBERATION__",
        payload: {
          run_id: run.id, at: new Date().toISOString(),
          shortlist: shortlist.map(({ x }) => x.symbol),
          scanned: results.length,
          ...(deliberation ?? { skipped: "no breakout candidates in the entry window" }),
          picked: newPicks.map((p) => p.symbol),
        },
        updated_at: new Date().toISOString(),
      });

      await supabaseAdmin.from("agent_runs").update({
        finished_at: new Date().toISOString(), status: "success",
        scanned: universe.length, ranked: rows.length,
      }).eq("id", run.id);

      // Staging rows are only needed while the scan is in flight.
      await supabaseAdmin.from("scan_staging").delete().eq("run_id", run.id);

      return {
        run_id: run.id, scanned: universe.length, ranked: rows.length, new_picks: newPicks.length,
      };
    } catch (e: any) {
      console.error("[runAgents]", e);
      await supabaseAdmin.from("agent_runs").update({
        finished_at: new Date().toISOString(), status: "error", error: String(e?.message ?? e),
      }).eq("id", run.id);
      throw e;
    }
  });

export const getLatestRankings = createServerFn({ method: "GET" }).handler(async () => {
  const { data: lastRun } = await supabaseAdmin
    .from("agent_runs").select("*").eq("status", "success")
    .order("finished_at", { ascending: false }).limit(1).maybeSingle();
  if (!lastRun) return { run: null, rankings: [] as any[], stats: { total: 0, bullishMonthly: 0, tightWeekly: 0, highConv: 0, syncSectors: 0, topSectors: [] as any[] } };
  const rows = await selectAllPages<any>((from, to) =>
    supabaseAdmin
      .from("rankings").select("*").eq("run_id", lastRun.id)
      .order("swing_score", { ascending: false }).order("symbol", { ascending: true }).range(from, to),
  );
  // Aggregate counts server-side and ship only the top of the table — this
  // used to push all ~2,500 rows to the browser on every dashboard load.
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
  const bySector = new Map<string, any[]>();
  for (const r of rows) {
    const sec = r.sector ?? "Unknown";
    if (!bySector.has(sec)) bySector.set(sec, []);
    bySector.get(sec)!.push(r);
  }
  const topSectors = Array.from(bySector.entries())
    .map(([name, list]) => {
      const sync = avg(list.map((r) => r.sector_score ?? 0)) || avg(list.map((r) => ((r.monthly_score ?? 0) + (r.weekly_score ?? 0)) / 2));
      return {
        id: name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
        name,
        syncScore: sync,
        basingCount: list.filter((r) => (r.weekly_score ?? 0) >= 65 && (r.monthly_score ?? 0) >= 60).length,
        totalStocks: list.length,
      };
    })
    .sort((a, b) => b.syncScore - a.syncScore)
    .slice(0, 8);
  const stats = {
    total: rows.length,
    bullishMonthly: rows.filter((r) => (r.monthly_score ?? 0) >= 65).length,
    tightWeekly: rows.filter((r) => (r.weekly_score ?? 0) >= 70).length,
    highConv: rows.filter((r) => (r.swing_score ?? 0) >= TOP_PICK_SWING_THRESHOLD).length,
    syncSectors: new Set(rows.filter((r) => (r.sector_score ?? 0) >= 70).map((r) => r.sector)).size,
    topSectors,
  };
  return { run: lastRun, rankings: rows.slice(0, 200), stats };
});

export const searchUniverse = createServerFn({ method: "GET" })
  .inputValidator((d: { q: string }) => d)
  .handler(async ({ data }) => {
    const q = data.q.trim();
    if (!q) return [] as any[];
    const { data: rows } = await supabaseAdmin
      .from("stock_universe").select("symbol, name, sector")
      .or(`symbol.ilike.%${q}%,name.ilike.%${q}%`).limit(10);
    return rows ?? [];
  });

export const getRecommendations = createServerFn({ method: "GET" }).handler(async () => {
  // Auto-archive expired before reading
  await supabaseAdmin
    .from("recommendations")
    .update({ status: "historical", archived_at: new Date().toISOString(), outcome: "expired" })
    .eq("status", "active")
    .lt("expires_at", new Date().toISOString());

  const { data: active } = await supabaseAdmin
    .from("recommendations").select("*").eq("status", "active")
    .order("swing_score", { ascending: false }).limit(3);
  const { data: history } = await supabaseAdmin
    .from("recommendations").select("*").eq("status", "historical")
    .order("archived_at", { ascending: false }).limit(50);
  return { active: active ?? [], history: history ?? [] };
});

export type DeliberationOpinion = { symbol: string; verdict: "bullish" | "neutral" | "bearish"; score: number; reasoning: string };
export type DeliberationSpecialist = { summary: string; opinions: DeliberationOpinion[]; error?: string };
export type DeliberationDecision = {
  symbol: string; approve: boolean; conviction: number; stop_loss: number;
  thesis: string; key_risk: string; aim_target_pct: number;
};
export type DeliberationView = {
  at: string | null;
  model: string | null;
  run_id: string | null;
  scanned: number | null;
  shortlist: string[];
  picked: string[];
  error: string | null;
  specialists: Record<string, DeliberationSpecialist>;
  master: { summary: string; decisions: DeliberationDecision[] } | null;
  names: Record<string, string>;
};

// Full agent-debate transcript of the latest scan, for the AI Debate page.
export const getDeliberation = createServerFn({ method: "GET" }).handler(async (): Promise<DeliberationView> => {
  const empty: DeliberationView = {
    at: null, model: null, run_id: null, scanned: null, shortlist: [], picked: [],
    error: null, specialists: {}, master: null, names: {},
  };
  const { data } = await supabaseAdmin
    .from("price_cache").select("payload, updated_at").eq("symbol", "__DELIBERATION__").maybeSingle();
  const p: any = data?.payload;
  if (!p) return empty;

  const symbols = new Set<string>([
    ...(Array.isArray(p.shortlist) ? p.shortlist : []),
    ...(Array.isArray(p.picked) ? p.picked : []),
  ]);
  for (const s of Object.values<any>(p.specialists ?? {}))
    for (const o of s?.opinions ?? []) if (o?.symbol) symbols.add(o.symbol);
  for (const d of p.master?.decisions ?? []) if (d?.symbol) symbols.add(d.symbol);

  const names: Record<string, string> = {};
  const list = [...symbols];
  for (let i = 0; i < list.length; i += 200) {
    const { data: rows } = await supabaseAdmin
      .from("stock_universe").select("symbol, name").in("symbol", list.slice(i, i + 200));
    for (const r of rows ?? []) names[r.symbol] = r.name ?? r.symbol;
  }

  return {
    at: p.at ?? data?.updated_at ?? null,
    model: p.model ?? null,
    run_id: p.run_id ?? null,
    scanned: p.scanned ?? null,
    shortlist: p.shortlist ?? [],
    picked: p.picked ?? [],
    error: p.error ?? null,
    specialists: p.specialists ?? {},
    master: p.master ?? null,
    names,
  };
});

export const TOP_PICK_THRESHOLD = TOP_PICK_SWING_THRESHOLD;

// User removes a pick → archive with reason + optional uploaded chart.
// The screenshot becomes a 'failed_breakout' training example so the AI
// doesn't repeat the same mistake.
export const removePick = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; reason: string; image_path?: string }) => d)
  .handler(async ({ data }) => {
    const { data: rec } = await supabaseAdmin
      .from("recommendations").select("*").eq("id", data.id).single();
    if (!rec) throw new Error("not found");

    await supabaseAdmin.from("recommendations").update({
      status: "historical",
      archived_at: new Date().toISOString(),
      outcome: "user_removed",
      removed_reason: data.reason,
      removed_image_path: data.image_path ?? null,
    }).eq("id", data.id);

    if (data.image_path) {
      await supabaseAdmin.from("training_examples").insert({
        image_path: data.image_path,
        label: "failed_breakout",
        symbol: rec.symbol, sector: rec.sector,
        note: `User removed pick · reason: ${data.reason}`,
      });
    }
    await supabaseAdmin.from("agent_feedback").insert({
      agent: "weekly_consolidation",
      role: "rule",
      message: `Avoid lookalikes of ${rec.symbol} (${rec.sector}). Reason: ${data.reason}`,
      context: { symbol: rec.symbol, sector: rec.sector, swing_score: rec.swing_score },
    });
    return { ok: true };
  });

// Mark a pick as "read": remove it from Top Picks without any negative
// feedback. The journal entry keeps tracking it.
export const markPickRead = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await supabaseAdmin.from("recommendations").update({
      status: "historical",
      archived_at: new Date().toISOString(),
      outcome: "read",
    }).eq("id", data.id);
    return { ok: true };
  });

export const getAgentChat = createServerFn({ method: "GET" })
  .inputValidator((d: { agent: string }) => d)
  .handler(async ({ data }) => {
    const { data: rows } = await supabaseAdmin
      .from("agent_feedback").select("*")
      .eq("agent", data.agent)
      .order("created_at", { ascending: true })
      .limit(100);
    return rows ?? [];
  });

export const sendAgentChat = createServerFn({ method: "POST" })
  .inputValidator((d: { agent: string; message: string }) => d)
  .handler(async ({ data }) => {
    await supabaseAdmin.from("agent_feedback").insert({
      agent: data.agent, role: "user", message: data.message,
    });

    const { data: history } = await supabaseAdmin
      .from("agent_feedback").select("role, message")
      .eq("agent", data.agent)
      .order("created_at", { ascending: true })
      .limit(40);

    const agentDescriptions: Record<string, string> = {
      data: "live market data ingestion (NSE/BSE OHLCV, delivery %, freshness)",
      sector: "sector sync — detect when ≥40% of a sector's members are basing while the sector trend remains bullish",
      monthly: "monthly trend strength — higher highs/lows, EMA50/200 stack, 6-month return",
      weekly: "weekly consolidation — multi-month tight bases, range tightness, breakout proximity",
      weekly_consolidation: "weekly consolidation — multi-month tight bases, range tightness, breakout proximity",
      history: "historical pattern matching against the user-curated training library",
      fundamental: "fundamental quality — ROCE, earnings momentum, distance from 52-week high",
      macro: "macro / news regime — Nifty trend, sector tailwinds, policy signals",
      master: "master conviction — weighted ensemble of all upstream agents",
    };
    const desc = agentDescriptions[data.agent] ?? data.agent.replace(/_/g, " ");
    const system = `You are the "${data.agent.replace(/_/g, " ")}" agent for an Indian-equities swing-trading AI.
Specialty: ${desc}.
The user is teaching you. Listen carefully to mistakes (e.g. "you missed ADANIPORTS — long flat base, breakout at 1600").
Reply concisely (max 6 lines): (1) what you understood, (2) the new rule you'll apply, (3) one concrete heuristic / threshold change.
End with a single line:
RULE: <one-line rule the scoring engine should remember>`;

    const messages = [
      { role: "system", content: system },
      ...(history ?? [])
        .filter((h) => h.role === "user" || h.role === "assistant")
        .map((h) => ({ role: h.role, content: h.message })),
    ];

    const json: any = await chatCompletions({ messages });
    const reply: string = json.choices?.[0]?.message?.content ?? "(no reply)";

    await supabaseAdmin.from("agent_feedback").insert({
      agent: data.agent, role: "assistant", message: reply,
    });
    const ruleMatch = reply.match(/RULE:\s*(.+)/i);
    if (ruleMatch) {
      await supabaseAdmin.from("agent_feedback").insert({
        agent: data.agent, role: "rule", message: ruleMatch[1].trim(),
      });
    }
    return { reply };
  });

// Top sectors — ranked by LIVE scan aggregates (no synthetic scores), so what
// shows on /sectors matches what shows on /picks. For each top sector we pull
// the top stocks (by swing_score) from the latest rankings run whose sector
// matches by name (case-insensitive substring either way).
export const getTopSectors = createServerFn({ method: "GET" }).handler(async () => {
  const { data: lastRun } = await supabaseAdmin
    .from("agent_runs").select("*").eq("status", "success")
    .order("finished_at", { ascending: false }).limit(1).maybeSingle();

  const rows = lastRun
    ? await selectAllPages<any>((from, to) =>
        supabaseAdmin.from("rankings").select("*").eq("run_id", lastRun.id)
          .order("symbol", { ascending: true }).range(from, to),
      )
    : [];

  const uni = await selectAllPages<any>((from, to) =>
    supabaseAdmin.from("stock_universe").select("symbol, kind, sector").order("symbol", { ascending: true }).range(from, to),
  );
  const kindMap = new Map(uni.map((u) => [u.symbol, u.kind ?? "stock"]));

  // Rank sectors by LIVE scan data — no synthetic scores.
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
  const bySector = new Map<string, any[]>();
  for (const r of rows) {
    const sec = r.sector ?? "Unknown";
    if (!bySector.has(sec)) bySector.set(sec, []);
    bySector.get(sec)!.push(r);
  }
  const topSectorList = Array.from(bySector.entries())
    .map(([name, list]) => ({
      name,
      syncScore: avg(list.map((r) => r.sector_score ?? 0)) || avg(list.map((r) => ((r.monthly_score ?? 0) + (r.weekly_score ?? 0)) / 2)),
      monthlyTrend: avg(list.map((r) => r.monthly_score ?? 0)),
      rs: avg(list.map((r) => (r.rs_score ?? 50) - 50)),
    }))
    .sort((a, b) => b.syncScore - a.syncScore)
    .slice(0, 3);

  const sectors = topSectorList.map((s) => {
    const needle = s.name.toLowerCase();
    const matches = rows.filter((r) => {
      const sec = (r.sector ?? "").toLowerCase();
      return sec && (sec.includes(needle) || needle.includes(sec));
    });
    const topStocks = matches
      .filter((m) => (kindMap.get(m.symbol) ?? "stock") === "stock")
      .sort((a, b) => (b.swing_score ?? 0) - (a.swing_score ?? 0))
      .slice(0, 3);
    const etf = matches.find((m) => kindMap.get(m.symbol) === "etf") ?? null;
    return {
      sector: s.name,
      avg_sector_score: s.syncScore,
      monthly_trend: s.monthlyTrend,
      rs: s.rs,
      stocks: topStocks,
      etf: etf ? { ...etf, kind: "etf" } : null,
    };
  });

  return { sectors };
});

// Live ticker strip: top swing scorers from the latest scan (light query —
// replaces the old hardcoded fake index prices).
export const getTickerMovers = createServerFn({ method: "GET" }).handler(async () => {
  const { data: lastRun } = await supabaseAdmin
    .from("agent_runs").select("*").eq("status", "success")
    .order("finished_at", { ascending: false }).limit(1).maybeSingle();
  if (!lastRun) return { asOf: null, items: [] as any[] };
  const { data: rows } = await supabaseAdmin
    .from("rankings")
    .select("symbol, name, sector, ltp, change_pct, swing_score")
    .eq("run_id", lastRun.id)
    .order("swing_score", { ascending: false }).limit(14);
  return { asOf: lastRun.finished_at ?? lastRun.started_at, items: rows ?? [] };
});

// Everything the landing page needs in one light call — all live.
export const getLandingSnapshot = createServerFn({ method: "GET" }).handler(async () => {
  const { count: universeCount } = await supabaseAdmin
    .from("stock_universe").select("symbol", { count: "exact", head: true });
  const { data: lastRun } = await supabaseAdmin
    .from("agent_runs").select("*").eq("status", "success")
    .order("finished_at", { ascending: false }).limit(1).maybeSingle();

  let topRanked: any[] = [];
  let topSectors: any[] = [];
  if (lastRun) {
    const { data: rows } = await supabaseAdmin
      .from("rankings").select("symbol, name, sector, ltp, monthly_score, weekly_score, rs_score, swing_score, sector_score")
      .eq("run_id", lastRun.id)
      .order("swing_score", { ascending: false }).limit(40);
    topRanked = (rows ?? []).slice(0, 6);
    const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
    const bySector = new Map<string, any[]>();
    for (const r of rows ?? []) {
      const sec = r.sector ?? "Unknown";
      if (!bySector.has(sec)) bySector.set(sec, []);
      bySector.get(sec)!.push(r);
    }
    topSectors = Array.from(bySector.entries())
      .map(([name, list]) => {
        const sync = avg(list.map((r) => r.sector_score ?? 0)) || avg(list.map((r) => ((r.monthly_score ?? 0) + (r.weekly_score ?? 0)) / 2));
        return {
          id: name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
          name,
          syncScore: sync,
          basingCount: list.filter((r) => (r.weekly_score ?? 0) >= 65 && (r.monthly_score ?? 0) >= 60).length,
          totalStocks: list.length,
        };
      })
      .sort((a, b) => b.syncScore - a.syncScore)
      .slice(0, 6);
  }

  const { data: recs } = await supabaseAdmin
    .from("recommendations").select("*").eq("status", "active")
    .order("swing_score", { ascending: false }).limit(3);
  const topPicks = (recs ?? []).map((r: any) => ({
    symbol: r.symbol,
    name: r.name ?? r.symbol,
    conviction: r.swing_score,
    aim_target_pct: (r.reasoning ?? {}).aim_target_pct ?? null,
    sector: r.sector ?? "",
  }));

  return {
    universeCount: universeCount ?? 0,
    lastRun: lastRun ? { id: lastRun.id, finished_at: lastRun.finished_at, scanned: lastRun.scanned ?? lastRun.ranked ?? null } : null,
    topRanked,
    topSectors,
    topPicks,
  };
});

// === Backtest (2000 → present) ===
// Walk weekly candles for each stock in the universe, find consolidation→breakout
// events using the same detector logic as the live engine, then track forward
// 90-bar return. Persist trades so the user can mark wrong picks with reasons.
const BacktestInput = z.object({
  from: z.string().optional(),                   // YYYY-MM-DD; default 2000-01-01
  symbols: z.array(z.string()).optional(),       // limit scan to subset
  maxSymbols: z.number().int().min(1).max(200).optional(),
});

export const runBacktest = createServerFn({ method: "POST" })
  .inputValidator((d) => BacktestInput.parse(d))
  .handler(async ({ data }) => {
    const fromDate = data.from ?? "2000-01-01";
    const toDate = new Date().toISOString().slice(0, 10);

    const { data: uni } = await supabaseAdmin
      .from("stock_universe").select("symbol, yahoo_symbol, name, sector, kind, active")
      .eq("active", true);
    let universe = (uni ?? []).filter((u) => (u.kind ?? "stock") === "stock");
    if (data.symbols?.length) {
      const set = new Set(data.symbols.map((s) => s.toUpperCase()));
      universe = universe.filter((u) => set.has(u.symbol.toUpperCase()));
    }
    if (data.maxSymbols) universe = universe.slice(0, data.maxSymbols);

    const { data: runRow, error: runErr } = await supabaseAdmin
      .from("backtest_runs")
      .insert({ from_date: fromDate, to_date: toDate })
      .select("*").single();
    if (runErr || !runRow) throw runErr ?? new Error("backtest run create failed");

    const allTrades: any[] = [];
    const fromMs = new Date(fromDate).getTime();

    for (const u of universe) {
      const quote = await fetchYahooChart(u.yahoo_symbol, "max", "1wk");
      if (!quote?.candles?.length) continue;
      const candles = quote.candles.filter((c) => c.t * 1000 >= fromMs);
      if (candles.length < 50) continue;

      // Slide forward; whenever a new breakout fires (bars_since === 0), open a
      // trade. Don't reopen while a trade is live.
      let i = 40;
      while (i < candles.length - 1) {
        const window = candles.slice(0, i + 1);
        const bk = detectBreakout(window, 30, 4);
        if (bk.broke_out && bk.bars_since === 0) {
          const entryBar = candles[i];
          const entry = entryBar.c;
          const baseHigh = bk.breakout_price;
          const range = baseHigh ? ((baseHigh - Math.min(...candles.slice(Math.max(0, i - 30), i).map((c) => c.l))) / baseHigh) * 100 : 0;
          // Forward window — up to 90 bars (~weeks) or until +30% / -15% stop.
          let peak = entry, exitIdx = i, exitPrice = entry;
          for (let j = i + 1; j < Math.min(candles.length, i + 91); j++) {
            const c = candles[j];
            peak = Math.max(peak, c.h);
            exitIdx = j; exitPrice = c.c;
            if (c.h >= entry * 1.30) { exitPrice = entry * 1.30; break; }
            if (c.l <= entry * 0.85) { exitPrice = entry * 0.85; break; }
          }
          const ret = ((exitPrice - entry) / entry) * 100;
          const outcome = ret >= 30 ? "winner" : ret <= -10 ? "loser" : "neutral";
          allTrades.push({
            run_id: runRow.id, symbol: u.symbol, name: u.name, sector: u.sector,
            entry_date: new Date(entryBar.t * 1000).toISOString().slice(0, 10),
            entry_price: Number(entry.toFixed(2)),
            exit_date: new Date(candles[exitIdx].t * 1000).toISOString().slice(0, 10),
            exit_price: Number(exitPrice.toFixed(2)),
            peak_price: Number(peak.toFixed(2)),
            return_pct: Number(ret.toFixed(2)),
            bars_held: exitIdx - i,
            outcome,
            pattern: "weekly_consolidation_breakout",
            base_range_pct: Number(range.toFixed(2)),
          });
          i = exitIdx + 1; // skip past this trade
        } else {
          i++;
        }
      }
    }

    if (allTrades.length) {
      // Insert in batches of 500 to avoid payload limits
      for (let k = 0; k < allTrades.length; k += 500) {
        await supabaseAdmin.from("backtest_trades").insert(allTrades.slice(k, k + 500));
      }
    }

    const winners = allTrades.filter((t) => t.outcome === "winner").length;
    const losers = allTrades.filter((t) => t.outcome === "loser").length;
    const decided = winners + losers;
    const avgReturn = allTrades.length
      ? allTrades.reduce((a, t) => a + (t.return_pct ?? 0), 0) / allTrades.length : 0;
    const winRate = decided ? winners / decided : 0;

    await supabaseAdmin.from("backtest_runs").update({
      finished_at: new Date().toISOString(),
      total_trades: allTrades.length,
      winners, losers,
      win_rate: Number(winRate.toFixed(4)),
      avg_return: Number(avgReturn.toFixed(2)),
    }).eq("id", runRow.id);

    return { runId: runRow.id, total: allTrades.length, winners, losers, winRate, avgReturn };
  });

export const getBacktestRuns = createServerFn({ method: "GET" }).handler(async () => {
  const { data } = await supabaseAdmin
    .from("backtest_runs").select("*")
    .order("started_at", { ascending: false }).limit(20);
  return { runs: data ?? [] };
});

export const getBacktestTrades = createServerFn({ method: "GET" })
  .inputValidator((d: { runId?: string }) => d)
  .handler(async ({ data }) => {
    let q = supabaseAdmin.from("backtest_trades").select("*")
      .order("entry_date", { ascending: false }).limit(2000);
    if (data.runId) q = q.eq("run_id", data.runId);
    const { data: trades } = await q;
    return { trades: trades ?? [] };
  });

export const markBacktestTradeWrong = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; reason: string }) => d)
  .handler(async ({ data }) => {
    if (!data.reason?.trim()) throw new Error("reason required");
    await supabaseAdmin.from("backtest_trades").update({
      marked_wrong: true, wrong_reason: data.reason.trim(),
      wrong_marked_at: new Date().toISOString(),
    }).eq("id", data.id);
    // Save as feedback so future scoring can learn from it.
    const { data: t } = await supabaseAdmin.from("backtest_trades")
      .select("symbol, sector, entry_date, return_pct, outcome").eq("id", data.id).maybeSingle();
    await supabaseAdmin.from("agent_feedback").insert({
      agent: "backtest",
      role: "user",
      message: `WRONG PICK: ${t?.symbol} (${t?.sector}) on ${t?.entry_date} — outcome ${t?.outcome} (${t?.return_pct}%). Reason: ${data.reason.trim()}`,
      context: { trade_id: data.id, trade: t },
    });
    return { ok: true };
  });


// User deletes a losing/unwanted trade from the journal. The row is removed,
// the linked recommendation is archived, and the AI stores a rule so it avoids
// repeating the same kind of setup.
export const discardJournalTrade = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; reason?: string }) => d)
  .handler(async ({ data }) => {
    const { data: e } = await supabaseAdmin
      .from("journal_entries").select("*").eq("id", data.id).maybeSingle();
    if (!e) throw new Error("not found");

    const entry = Number(e.entry_price ?? 0);
    const cur = Number(e.current_price ?? 0);
    const retPct = entry && cur ? ((cur - entry) / entry) * 100 : 0;
    const reason = (data.reason ?? "").trim() || "User judged this setup not worth investing in.";

    if (e.recommendation_id) {
      await supabaseAdmin.from("recommendations").update({
        status: "historical",
        archived_at: new Date().toISOString(),
        outcome: "user_discarded",
        removed_reason: reason,
      }).eq("id", e.recommendation_id);
    }

    await supabaseAdmin.from("agent_feedback").insert({
      agent: "master",
      role: "rule",
      message: `REJECTED SETUP: ${e.symbol} (${e.sector ?? "unknown sector"}, ${e.kind}) entered at ₹${entry.toFixed(2)} was discarded by the user at ${retPct.toFixed(1)}%. Do not suggest this stock or lookalike setups (same sector, similar score band and tags) again. Reason: ${reason}`,
      context: {
        symbol: e.symbol, sector: e.sector, kind: e.kind,
        entry_price: entry, return_pct: retPct,
        swing_score: e.swing_score, tags: e.tags, source: "journal_discard",
      },
    });

    await supabaseAdmin.from("journal_entries").delete().eq("id", data.id);
    return { ok: true };
  });

// === Journal ===
// Target = +10% within 3 months. Winners include still-running positives,
// losers include still-running negatives (only a hit target closes a trade).
export const getJournal = createServerFn({ method: "GET" }).handler(async () => {
  const { data } = await supabaseAdmin
    .from("journal_entries").select("*")
    .neq("status", "archived")
    .order("suggested_at", { ascending: false }).limit(300);

  // History is immutable: every closed trade (TP hit / loser) stays in the log
  // forever, even if the same symbol is suggested again later. We only collapse
  // (a) exact duplicate rows of the same trade (same symbol, day and entry) and
  // (b) multiple still-running rows of one symbol.
  const rows = data ?? [];
  // A closed trade is identified by symbol + entry price + close date. The same
  // trade can have been logged on several scan days before it closed, so we keep
  // only the earliest suggestion of each closed trade.
  const closedKeep = new Map<string, any>();
  for (const e of rows) {
    if (e.status === "in_progress") continue;
    const closedDay = e.closed_at ? new Date(e.closed_at).toISOString().slice(0, 10) : e.status;
    const key = `${e.symbol}|${Number(e.entry_price).toFixed(2)}|${closedDay}`;
    const prev = closedKeep.get(key);
    if (!prev || new Date(e.suggested_at) < new Date(prev.suggested_at)) closedKeep.set(key, e);
  }
  const keepIds = new Set([...closedKeep.values()].map((e) => e.id));
  const seenRunning = new Set<string>();
  const entries = rows.filter((e) => {
    if (e.status !== "in_progress") return keepIds.has(e.id);
    if (seenRunning.has(e.symbol)) return false;
    seenRunning.add(e.symbol);
    return true;
  });




  const ret = (e: any) => {
    const entry = Number(e.entry_price ?? 0);
    const cur = Number(e.current_price ?? 0);
    if (!entry || !cur) return 0;
    return ((cur - entry) / entry) * 100;
  };

  const total = entries.length;
  // TP hit = closed trades that reached the +10% target.
  const tpHit = entries.filter((e) => e.status === "winner").length;
  // Winners = still-running trades currently in profit (TP hits are counted separately).
  const winners = entries.filter((e) => e.status === "in_progress" && ret(e) > 0).length;
  const losers = entries.filter((e) => e.status === "loser" || (e.status === "in_progress" && ret(e) < 0)).length;
  const inProgress = entries.filter((e) => e.status === "in_progress").length;
  const graded = tpHit + winners + losers;
  const winRate = graded ? (tpHit + winners) / graded : 0;
  const withPrice = entries.filter((e) => Number(e.current_price ?? 0) > 0);
  const avgReturn = withPrice.length
    ? withPrice.reduce((a, e) => a + ret(e), 0) / withPrice.length
    : 0;
  const totalReturn = withPrice.reduce((a, e) => a + ret(e), 0);

  return {
    entries,
    stats: { total, tpHit, winners, losers, inProgress, winRate, avgReturn, totalReturn },
  };
});

// Refreshes outcomes: fetches latest price for every in-progress entry and
// applies winner (≥10% from entry) / loser (after 90d still negative) rules.
export const updateJournalOutcomes = createServerFn({ method: "POST" }).handler(async () => {
  const { data: entries } = await supabaseAdmin
    .from("journal_entries").select("*");
  let promoted = 0, busted = 0, updated = 0;
  for (const e of entries ?? []) {
    const isRunning = e.status === "in_progress";
    // Backfill legacy closed losers that never had their maximum price saved.
    if (!isRunning && !(e.status === "loser" && e.peak_price == null)) continue;
    const { data: u } = await supabaseAdmin.from("stock_universe")
      .select("yahoo_symbol").eq("symbol", e.symbol).maybeSingle();
    const ys = u?.yahoo_symbol ?? `${e.symbol}.NS`;
    const q = await fetchYahooChart(ys, isRunning ? "1y" : "max", "1d");
    if (!q) continue;
    const last = Number(q.ltp ?? 0);
    const entry = Number(e.entry_price ?? 0);
    if (entry <= 0 || last <= 0) continue;
    const suggestedMs = new Date(e.suggested_at).getTime();
    // Trades are never closed in loss: they run until a target is hit.
    // Target starts at +10% and rises +5% for every 90 days the trade runs,
    // so slow trades must earn more to compensate for the extra time.
    const DAY = 86400000;
    // Per-stock realistic step: half the stock's own median 3-month upside over
    // the past year (clamped 2-8%), and never above 5% beyond its 1-year high.
    const cs = (q.candles ?? []).filter((c: any) => Number.isFinite(c.c) && Number.isFinite(c.h));
    const moves: number[] = [];
    for (let i = 0; i + 63 < cs.length; i += 5) {
      const hi = Math.max(...cs.slice(i + 1, i + 64).map((c: any) => Number(c.h)));
      moves.push(hi / Number(cs[i].c) - 1);
    }
    moves.sort((a, b) => a - b);
    const med = moves.length ? moves[Math.floor(moves.length / 2)] : 0.1;
    const step = Math.min(0.08, Math.max(0.02, med / 2));
    const yHigh = cs.length ? Math.max(...cs.map((c: any) => Number(c.h))) : entry * 1.1;
    const cap = Math.max(1.10, (yHigh * 1.05) / entry);
    const targetAt = (t: number) => entry * Math.min(cap, 1.10 + step * Math.floor(Math.max(0, t - suggestedMs) / (90 * DAY)));
    const closedMs = e.closed_at ? new Date(e.closed_at).getTime() : Date.now();
    const since = (q.candles ?? []).filter((c: any) =>
      c.t >= suggestedMs && (isRunning || c.t <= closedMs) && Number.isFinite(c.h),
    );
    const histPeak = since.length ? Math.max(...since.map((c: any) => Number(c.h))) : 0;
    const peak = Math.max(Number(e.peak_price ?? 0), histPeak, isRunning ? last : 0);
    if (!isRunning) {
      await supabaseAdmin.from("journal_entries").update({
        peak_price: peak || null,
        last_checked_at: new Date().toISOString(),
      }).eq("id", e.id);
      updated++;
      continue;
    }
    const hitCandle = since.find((c: any) => Number(c.h) >= targetAt(c.t));
    const ageMs = Date.now() - suggestedMs;
    let status = "in_progress";
    let closed_at: string | null = null;
    let target = targetAt(Date.now());
    if (hitCandle) {
      status = "winner";
      target = targetAt(hitCandle.t);
      closed_at = new Date(hitCandle.t).toISOString();
      promoted++;
    } else { updated++; }
    await supabaseAdmin.from("journal_entries").update({
      current_price: last, peak_price: peak, status,
      target_price: Number(target.toFixed(2)),
      closed_at: closed_at ?? e.closed_at,
      last_checked_at: new Date().toISOString(),
    }).eq("id", e.id);
    // close out the live recommendation too, so the pick stops being shown
    if (closed_at && e.recommendation_id) {
      await supabaseAdmin.from("recommendations").update({
        status: "archived",
        outcome: status === "winner" ? "target_hit" : "failed",
        archived_at: closed_at,
        removed_reason: status === "winner"
          ? `Target +${((target / entry - 1) * 100).toFixed(0)}% hit in ${Math.max(1, Math.round(ageMs / 86400000))} days`
          : "closed",
      }).eq("id", e.recommendation_id);
    }
  }
  return { checked: entries?.length ?? 0, promoted, busted, updated };
});


export const getCategoryStocks = createServerFn({ method: "GET" })
  .inputValidator((d: { category: "bullish_monthly" | "weekly_consolidation" | "synced_sector" | "high_conviction" }) => d)
  .handler(async ({ data }) => {
    const { data: lastRun } = await supabaseAdmin
      .from("agent_runs").select("*").eq("status", "success")
      .order("finished_at", { ascending: false }).limit(1).maybeSingle();
    if (!lastRun) return [] as any[];
    let query = supabaseAdmin.from("rankings").select("*").eq("run_id", lastRun.id);
    if (data.category === "bullish_monthly")      query = query.gte("monthly_score", 65);
    if (data.category === "weekly_consolidation") query = query.gte("weekly_score", 70);
    if (data.category === "synced_sector")        query = query.gte("sector_score", 70);
    if (data.category === "high_conviction")      query = query.gte("swing_score", TOP_PICK_SWING_THRESHOLD);
    const { data: rows } = await query.order("swing_score", { ascending: false }).limit(50);
    return rows ?? [];
  });

// Backtest the weekly consolidation detector against the user's training
// library. For every example with a known symbol we re-fetch candles,
// re-run scoreWeekly, and check whether the score (above the chosen
// threshold) actually correlates with a successful breakout vs a failed
// one (removed picks land in training_examples as 'failed_breakout').
export const backtestWeekly = createServerFn({ method: "POST" })
  .inputValidator((d: { threshold?: number }) => d ?? {})
  .handler(async ({ data }) => {
    const threshold = data?.threshold ?? 70;
    const { data: examples } = await supabaseAdmin
      .from("training_examples")
      .select("symbol, sector, label, tags, features, note, image_path")
      .not("symbol", "is", null)
      .limit(200);

    const rows: any[] = [];
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (const ex of examples ?? []) {
      const u = await supabaseAdmin
        .from("stock_universe").select("yahoo_symbol").eq("symbol", String(ex.symbol).toUpperCase()).maybeSingle();
      const ys = u.data?.yahoo_symbol ?? `${String(ex.symbol).toUpperCase()}.NS`;
      const q = await fetchYahooChart(ys, "2y", "1d");
      if (!q) continue;
      const w = scoreWeekly(q.candles);
      const positive = String(ex.label).toLowerCase() === "successful_breakout";
      const predicted = w.score >= threshold;
      if (positive && predicted) tp++;
      else if (!positive && predicted) fp++;
      else if (positive && !predicted) fn++;
      else tn++;
      rows.push({
        symbol: ex.symbol, sector: ex.sector, label: ex.label,
        weekly_score: w.score, predicted_breakout: predicted,
        correct: positive === predicted, reason: w.reason, note: ex.note,
      });
    }

    const total = tp + fp + fn + tn;
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const accuracy = total ? (tp + tn) / total : 0;

    // Simple parameter recommendation
    const recs: string[] = [];
    if (precision < 0.6 && fp > 0) {
      recs.push(`Raise threshold from ${threshold} → ${threshold + 5}: too many false positives (${fp}).`);
    }
    if (recall < 0.6 && fn > 0) {
      recs.push(`Lower threshold from ${threshold} → ${Math.max(50, threshold - 5)}: missing ${fn} successful breakouts.`);
    }
    if (precision >= 0.75 && recall >= 0.75) {
      recs.push(`Threshold ${threshold} is well-calibrated (P=${(precision*100).toFixed(0)}%, R=${(recall*100).toFixed(0)}%).`);
    }
    if (!recs.length) recs.push("Need more training examples for a meaningful recommendation (aim for 20+ labeled charts).");

    // Persist a summary line so the agent can learn from it
    if (total >= 5) {
      await supabaseAdmin.from("agent_feedback").insert({
        agent: "weekly_consolidation",
        role: "rule",
        message: `Backtest @ threshold=${threshold}: P=${(precision*100).toFixed(0)}% R=${(recall*100).toFixed(0)}% on ${total} examples. ${recs[0]}`,
        context: { threshold, precision, recall, accuracy, tp, fp, fn, tn },
      });
    }

    return {
      threshold, total, tp, fp, fn, tn,
      precision, recall, accuracy,
      recommendations: recs,
      rows: rows.sort((a, b) => Number(b.weekly_score) - Number(a.weekly_score)),
    };
  });

// === Journal Analyst Agent ===
// A real analyst agent with read access to the whole platform's data:
// journal entries + stats, live recommendations, latest rankings, sector
// scores, training library and agent rules. It reasons over the actual rows.
export const getJournalChat = createServerFn({ method: "GET" }).handler(async () => {
  const { data: rows } = await supabaseAdmin
    .from("agent_feedback").select("*")
    .eq("agent", "journal_analyst")
    .order("created_at", { ascending: true })
    .limit(100);
  return (rows ?? []).filter((r) => r.role === "user" || r.role === "assistant");
});

export const sendJournalChat = createServerFn({ method: "POST" })
  .inputValidator((d: { message: string }) => d)
  .handler(async ({ data }) => {
    await supabaseAdmin.from("agent_feedback").insert({
      agent: "journal_analyst", role: "user", message: data.message,
    });

    // --- gather live context from every part of the platform ---
    const [journal, recs, lastRunRes, training, rules] = await Promise.all([
      supabaseAdmin.from("journal_entries").select("*").order("suggested_at", { ascending: false }).limit(300),
      supabaseAdmin.from("recommendations").select("*").order("recommended_at", { ascending: false }).limit(60),
      supabaseAdmin.from("agent_runs").select("*").eq("status", "success").order("finished_at", { ascending: false }).limit(1).maybeSingle(),
      supabaseAdmin.from("training_examples").select("symbol, label, tags, note").order("created_at", { ascending: false }).limit(60),
      supabaseAdmin.from("agent_feedback").select("agent, message").eq("role", "rule").order("created_at", { ascending: false }).limit(40),
    ]);

    const lastRun = (lastRunRes as any)?.data ?? null;
    const { data: rankings } = lastRun
      ? await supabaseAdmin.from("rankings").select("*").eq("run_id", lastRun.id).order("swing_score", { ascending: false }).limit(40)
      : { data: [] as any[] };

    const jEntries = journal.data ?? [];
    const ret = (e: any) => {
      const en = Number(e.entry_price ?? 0), cu = Number(e.current_price ?? 0);
      return en && cu ? ((cu - en) / en) * 100 : 0;
    };
    const tpHit = jEntries.filter((e) => e.status === "winner");
    const running = jEntries.filter((e) => e.status === "in_progress");
    const losers = jEntries.filter((e) => e.status === "loser");
    const days = (a: string, b: string | null) =>
      Math.max(0, Math.round(((b ? new Date(b).getTime() : Date.now()) - new Date(a).getTime()) / 86400000));

    const context = {
      journal_stats: {
        total: jEntries.length,
        tp_hit: tpHit.length,
        running_positive: running.filter((e) => ret(e) > 0).length,
        running_negative: running.filter((e) => ret(e) < 0).length,
        closed_losers: losers.length,
        avg_days_to_target: tpHit.length
          ? Math.round(tpHit.reduce((s, e) => s + days(e.suggested_at, e.closed_at), 0) / tpHit.length)
          : null,
        avg_return_pct: jEntries.length
          ? Number((jEntries.reduce((s, e) => s + ret(e), 0) / jEntries.length).toFixed(2))
          : 0,
      },
      journal_entries: jEntries.slice(0, 120).map((e) => ({
        symbol: e.symbol, sector: e.sector, kind: e.kind, status: e.status,
        entry: Number(e.entry_price), current: e.current_price, peak: e.peak_price,
        return_pct: Number(ret(e).toFixed(2)),
        suggested_at: e.suggested_at, closed_at: e.closed_at,
        days_held: days(e.suggested_at, e.closed_at),
        swing_score: e.swing_score, tags: e.tags,
      })),
      active_recommendations: (recs.data ?? []).filter((r) => r.status === "active").map((r) => ({
        symbol: r.symbol, sector: r.sector, swing_score: r.swing_score,
        entry_price: r.entry_price, ltp: r.ltp, tags: r.tags, recommended_at: r.recommended_at,
      })),
      archived_recommendations: (recs.data ?? []).filter((r) => r.status !== "active").slice(0, 20).map((r) => ({
        symbol: r.symbol, outcome: r.outcome, removed_reason: r.removed_reason,
      })),
      latest_run: lastRun ? { finished_at: lastRun.finished_at, scanned: lastRun.scanned ?? null } : null,
      top_rankings: (rankings ?? []).map((r: any) => ({
        symbol: r.symbol, sector: r.sector, swing: r.swing_score, monthly: r.monthly_score,
        weekly: r.weekly_score, sector_score: r.sector_score, rs: r.rs_score,
        volume: r.volume_score, history: r.history_score, status: r.status,
      })),
      training_library: training.data ?? [],
      active_agent_rules: rules.data ?? [],
    };

    const { data: history } = await supabaseAdmin
      .from("agent_feedback").select("role, message")
      .eq("agent", "journal_analyst")
      .order("created_at", { ascending: true })
      .limit(30);

    const system = `You are the Journal Analyst — the senior analyst agent of TrendMatrix AI, an Indian-equities (NSE/BSE) swing-trading platform.

You have READ ACCESS to the platform's live data, supplied below as JSON. Always answer from that data — quote real symbols, real returns, real dates, real scores. Never invent numbers, and say plainly when the data does not contain the answer.

Rules of the strategy you are evaluating:
- Setup = strong monthly trend + weekly consolidation + sector sync.
- Target = +10% from entry within 3 months; hitting it closes the trade as "TP hit".
- Running trades in profit are "winners in progress"; running trades in loss are "losers in progress".
- Trades are never closed in loss; they run until the target is hit. Target starts at +10% and, for every 90 days the trade runs, rises by a step set from that stock's own typical 3-month move (2-8%), capped near its 1-year high. Picks skip loss-making, weak-financial or heavily indebted companies.

Behave like a real analyst: compute stats on request (win rate by sector, by score band, by kind, hold times, drawdowns), spot patterns in what worked and what failed, and give concrete, quantified recommendations for parameter changes. Use markdown, tables where useful, and keep it tight.

PLATFORM DATA (JSON):
${JSON.stringify(context)}`;

    const messages = [
      { role: "system", content: system },
      ...(history ?? [])
        .filter((h) => h.role === "user" || h.role === "assistant")
        .map((h) => ({ role: h.role, content: h.message })),
    ];

    const json: any = await chatCompletions({ messages });
    const reply: string = json.choices?.[0]?.message?.content ?? "(no reply)";
    await supabaseAdmin.from("agent_feedback").insert({
      agent: "journal_analyst", role: "assistant", message: reply,
    });
    return { reply };
  });

// === Live sector intelligence ===
// Aggregates the latest agent run's rankings into a per-sector heatmap so the
// /sectors pages reflect real-time agent output instead of static seed data.
export const getSectorHeatmap = createServerFn({ method: "GET" }).handler(async () => {
  const { data: lastRun } = await supabaseAdmin
    .from("agent_runs").select("*").eq("status", "success")
    .order("finished_at", { ascending: false }).limit(1).maybeSingle();
  if (!lastRun) return { run: null, sectors: [] as any[] };

  const rows = await selectAllPages<any>((from, to) =>
    supabaseAdmin.from("rankings").select("*").eq("run_id", lastRun.id)
      .order("symbol", { ascending: true }).range(from, to),
  );

  const bySector = new Map<string, any[]>();
  for (const r of rows) {
    const s = r.sector ?? "Unknown";
    if (!bySector.has(s)) bySector.set(s, []);
    bySector.get(s)!.push(r);
  }

  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);

  const sectors = Array.from(bySector.entries()).map(([name, list]) => {
    const monthly = avg(list.map((r) => r.monthly_score ?? 0));
    const weekly = avg(list.map((r) => r.weekly_score ?? 0));
    const sync = avg(list.map((r) => r.sector_score ?? 0));
    const rs = avg(list.map((r) => (r.rs_score ?? 50) - 50));
    const basing = list.filter((r) => (r.weekly_score ?? 0) >= 65 && (r.monthly_score ?? 0) >= 60).length;
    return {
      id: name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
      name,
      monthlyTrend: monthly,
      weeklyConsolidation: weekly,
      syncScore: sync || Math.round((monthly + weekly) / 2),
      basingCount: basing,
      totalStocks: list.length,
      rs,
    };
  }).sort((a, b) => b.syncScore - a.syncScore);

  return { run: lastRun, sectors };
});

export const getSectorDetail = createServerFn({ method: "GET" })
  .inputValidator((d: { sectorId: string }) => d)
  .handler(async ({ data }) => {
    const { data: lastRun } = await supabaseAdmin
      .from("agent_runs").select("*").eq("status", "success")
      .order("finished_at", { ascending: false }).limit(1).maybeSingle();
    if (!lastRun) return { run: null, sector: null, stocks: [] as any[] };

    const rk = await selectAllPages<any>((from, to) =>
      supabaseAdmin.from("rankings").select("*").eq("run_id", lastRun.id)
        .order("symbol", { ascending: true }).range(from, to),
    );
    const slug = (n: string) => n.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const list = (rk ?? []).filter((r) => slug(r.sector ?? "") === data.sectorId);
    if (!list.length) return { run: lastRun, sector: null, stocks: [] as any[] };

    const uni = await selectAllPages<any>((from, to) =>
      supabaseAdmin.from("stock_universe").select("symbol, kind").order("symbol", { ascending: true }).range(from, to),
    );
    const kindMap = new Map(uni.map((u) => [u.symbol, u.kind ?? "stock"]));
    const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);

    const stocks = list
      .map((r) => ({
        symbol: r.symbol,
        name: r.name ?? r.symbol,
        kind: kindMap.get(r.symbol) ?? "stock",
        ltp: Number(r.ltp ?? 0),
        changePct: Number(r.change_pct ?? 0),
        monthlyScore: r.monthly_score ?? 0,
        weeklyScore: r.weekly_score ?? 0,
        rs: (r.rs_score ?? 50) - 50,
        swingScore: r.swing_score ?? 0,
        status: r.status ?? "watch",
      }))
      .sort((a, b) => b.swingScore - a.swingScore);

    const sector = {
      id: data.sectorId,
      name: list[0].sector ?? data.sectorId,
      monthlyTrend: avg(list.map((r) => r.monthly_score ?? 0)),
      weeklyConsolidation: avg(list.map((r) => r.weekly_score ?? 0)),
      syncScore: avg(list.map((r) => r.sector_score ?? 0)),
      basingCount: stocks.filter((s) => s.weeklyScore >= 65 && s.monthlyScore >= 60).length,
      totalStocks: stocks.length,
      rs: avg(stocks.map((s) => s.rs)),
    };

    return { run: lastRun, sector, stocks };
  });


// === Outcome learning: study losers and winners, feed lessons back ===
// Deterministic performance stats per sector / tag / score-band, computed from
// the real journal history. Used both by the UI and by the scanner to bias
// future picks away from patterns that keep failing.
type OutcomeStats = {
  sectors: Record<string, { wins: number; losses: number; rate: number }>;
  tags: Record<string, { wins: number; losses: number; rate: number }>;
  scoreBands: Record<string, { wins: number; losses: number; rate: number }>;
  totals: { graded: number; wins: number; losses: number; rate: number };
};

function bandOf(s: number) {
  if (s >= 85) return "85+";
  if (s >= 78) return "78-84";
  if (s >= 72) return "72-77";
  return "<72";
}

export async function computeOutcomeStats(): Promise<{ stats: OutcomeStats; losers: any[]; winners: any[] }> {
  const { data } = await supabaseAdmin
    .from("journal_entries").select("*")
    .order("suggested_at", { ascending: false }).limit(500);
  const rows = data ?? [];
  const ret = (e: any) => {
    const en = Number(e.entry_price ?? 0), cu = Number(e.current_price ?? 0);
    return en && cu ? ((cu - en) / en) * 100 : 0;
  };
  const isWin = (e: any) => e.status === "winner";
  // A "failure" = closed loser, or a running trade more than 45 days old and
  // still under water (it is on track to be graded a loser).
  const ageDays = (e: any) => Math.max(0, (Date.now() - new Date(e.suggested_at).getTime()) / 86400000);
  const isFail = (e: any) => e.status === "loser" || (e.status === "in_progress" && ageDays(e) >= 45 && ret(e) < -2);

  const graded = rows.filter((e) => isWin(e) || isFail(e));
  const mk = () => ({ wins: 0, losses: 0, rate: 0 });
  const stats: OutcomeStats = { sectors: {}, tags: {}, scoreBands: {}, totals: { graded: 0, wins: 0, losses: 0, rate: 0 } };

  for (const e of graded) {
    const win = isWin(e);
    const sec = e.sector ?? "Unknown";
    stats.sectors[sec] ??= mk();
    win ? stats.sectors[sec].wins++ : stats.sectors[sec].losses++;
    const band = bandOf(Number(e.swing_score ?? 0));
    stats.scoreBands[band] ??= mk();
    win ? stats.scoreBands[band].wins++ : stats.scoreBands[band].losses++;
    for (const t of ((e.tags as string[] | null) ?? [])) {
      stats.tags[t] ??= mk();
      win ? stats.tags[t].wins++ : stats.tags[t].losses++;
    }
    win ? stats.totals.wins++ : stats.totals.losses++;
    stats.totals.graded++;
  }
  const fin = (o: any) => { o.rate = o.wins + o.losses ? o.wins / (o.wins + o.losses) : 0; };
  Object.values(stats.sectors).forEach(fin);
  Object.values(stats.tags).forEach(fin);
  Object.values(stats.scoreBands).forEach(fin);
  fin(stats.totals);

  return {
    stats,
    losers: graded.filter(isFail),
    winners: graded.filter(isWin),
  };
}

// Score adjustment applied by the scanner: sectors and tags with a proven poor
// hit rate (>=3 graded trades, <35% win rate) get penalised; proven strong ones
// get a small boost. Keeps the scanner honest instead of repeating mistakes.
export async function loadOutcomeAdjustments() {
  const { stats } = await computeOutcomeStats();
  const delta = (o?: { wins: number; losses: number; rate: number }): number => {
    if (!o) return 0;
    const n = o.wins + o.losses;
    if (n < 3) return 0;
    if (o.rate < 0.35) return -6;
    if (o.rate < 0.5) return -3;
    if (o.rate >= 0.75) return 3;
    return 0;
  };
  return {
    stats,
    adjust(sector: string | null | undefined, tags: string[]) {
      let d: number = delta(stats.sectors[sector ?? "Unknown"]);
      const tagDeltas: number[] = tags.map((t) => delta(stats.tags[t])).filter((v) => v !== 0);
      if (tagDeltas.length) d += tagDeltas.reduce((a, b) => a + b, 0) / tagDeltas.length;
      return Math.max(-10, Math.min(6, d));
    },
  };

}

export const getOutcomeLearning = createServerFn({ method: "GET" }).handler(async () => {
  const { stats } = await computeOutcomeStats();
  const { data: lessons } = await supabaseAdmin
    .from("agent_feedback").select("*")
    .eq("agent", "outcome_learning").eq("role", "rule")
    .order("created_at", { ascending: false }).limit(20);
  return { stats, lessons: lessons ?? [] };
});

// AI post-mortem: for every failing trade decide whether the pick was a genuine
// setup that simply did not work, or a repeatable mistake in the selection
// logic — and extract what winners had in common. Lessons are stored as agent
// rules so every later scan can consult them.
export const analyzeOutcomes = createServerFn({ method: "POST" }).handler(async () => {
  const { stats, losers, winners } = await computeOutcomeStats();
  if (!losers.length && !winners.length) {
    return { verdicts: [], lessons: [], stats, note: "No graded trades yet." };
  }

  const slim = (e: any) => ({
    symbol: e.symbol, sector: e.sector, kind: e.kind,
    suggested_at: e.suggested_at, entry: Number(e.entry_price),
    current: Number(e.current_price ?? 0), peak: Number(e.peak_price ?? 0),
    return_pct: e.entry_price ? Number(((((e.current_price ?? 0) - e.entry_price) / e.entry_price) * 100).toFixed(1)) : 0,
    max_fav_pct: e.entry_price && e.peak_price ? Number((((e.peak_price - e.entry_price) / e.entry_price) * 100).toFixed(1)) : 0,
    days: Math.round((Date.now() - new Date(e.suggested_at).getTime()) / 86400000),
    swing_score: e.swing_score, tags: e.tags, status: e.status,
  });

  const payload = {
    strategy: "Strong monthly trend + weekly consolidation + sector sync; entry at breakout line; target +10% within 90 days.",
    performance_stats: stats,
    failing_trades: losers.slice(0, 40).map(slim),
    winning_trades: winners.slice(0, 40).map(slim),
  };

  const body = {
    model: undefined,
    messages: [
      { role: "system", content: "You are the post-mortem agent of an Indian swing-trading system. For every failing trade decide honestly whether it was a GENUINE setup that just did not work (market/sector drift, no edge broken) or a MISTAKE in the selection logic (chased extended price, weak volume, thin base, wrong sector timing, low score band). Then extract what the winners had in common. Only output what the supplied data supports. Respond by calling post_mortem." },
      { role: "user", content: JSON.stringify(payload) },
    ],
    tools: [{
      type: "function",
      function: {
        name: "post_mortem",
        description: "Loser diagnosis and lessons",
        parameters: {
          type: "object",
          properties: {
            verdicts: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  symbol: { type: "string" },
                  verdict: { type: "string", enum: ["genuine", "mistake"] },
                  reason: { type: "string" },
                  fix: { type: "string", description: "What to change next time; empty for genuine" },
                },
                required: ["symbol", "verdict", "reason", "fix"],
              },
            },
            winner_pattern: { type: "array", items: { type: "string" }, description: "What winners consistently had" },
            lessons: { type: "array", items: { type: "string" }, description: "Concrete selection-rule changes, quantified" },
          },
          required: ["verdicts", "winner_pattern", "lessons"],
        },
      },
    }],
    tool_choice: { type: "function", function: { name: "post_mortem" } },
  };

  const json: any = await chatCompletions(body);
  const call = json.choices?.[0]?.message?.tool_calls?.[0];
  const out = call ? JSON.parse(call.function.arguments) : null;
  if (!out) throw new Error("No analysis returned");

  const rows = [
    ...(out.lessons ?? []).map((m: string) => ({ agent: "outcome_learning", role: "rule", message: m, context: { kind: "lesson" } })),
    ...(out.winner_pattern ?? []).map((m: string) => ({ agent: "outcome_learning", role: "rule", message: `Winner pattern: ${m}`, context: { kind: "winner_pattern" } })),
    ...(out.verdicts ?? []).filter((v: any) => v.verdict === "mistake").map((v: any) => ({
      agent: "outcome_learning", role: "rule",
      message: `${v.symbol} failed by mistake — ${v.reason}. Fix: ${v.fix}`,
      context: { kind: "loser_fix", symbol: v.symbol },
    })),
  ];
  if (rows.length) await supabaseAdmin.from("agent_feedback").insert(rows);

  return { ...out, stats };
});

// Latest real AI-agent debate (what each LLM agent actually said on the last scan).
export const getLatestDeliberation = createServerFn({ method: "GET" }).handler(async () => {
  const { data } = await supabaseAdmin.from("price_cache").select("payload, updated_at")
    .eq("symbol", "__DELIBERATION__").maybeSingle();
  return (data?.payload as any) ?? null;
});
