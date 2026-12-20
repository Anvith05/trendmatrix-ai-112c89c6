// === Strategy Backtester ===
// The user describes a strategy in plain English; the AI turns it into a
// structured rule spec (StrategySpec); a deterministic engine walks weekly
// candles over the NSE/BSE universe and produces win rate, expectancy, profit
// factor, drawdown and the full trade list. Results persist in backtest_runs /
// backtest_trades so runs are reproducible and trades can be marked wrong
// (which feeds the training library).
import { z } from "zod";
import { createServerFn } from "@tanstack/react-start";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { fetchYahooChart, type Candle } from "./yahoo.server";
import { detectBreakout } from "./agents.server";
import { mapLimit } from "./concurrency";
import { chatJSON } from "./ai";

// ---------------------------------------------------------------- spec types

export const StrategySpec = z.object({
  label: z.string().max(120).default("Custom strategy"),
  universe: z.object({
    kind: z.enum(["all", "sector", "symbols"]).default("all"),
    sectors: z.array(z.string()).default([]),
    symbols: z.array(z.string()).default([]),
    maxSymbols: z.number().int().min(10).max(200).default(120),
  }).default({}),
  rangeYears: z.union([z.literal(2), z.literal(3), z.literal(5), z.literal(10), z.literal("max")]).default(5),
  entry: z.object({
    breakout: z.boolean().default(true),
    baseBars: z.number().int().min(10).max(80).default(30),
    baseMaxRangePct: z.number().min(2).max(80).nullable().default(null),
    requireUptrend: z.boolean().default(false),
    smaBars: z.number().int().min(5).max(100).default(30),
    volumeSurgeMult: z.number().min(1).max(6).nullable().default(null),
    nearHighPct: z.number().min(1).max(60).nullable().default(null),
  }).default({}),
  exit: z.object({
    targetPct: z.number().min(1).max(200).default(10),
    stopPct: z.number().min(1).max(50).default(5),
    trailingStopPct: z.number().min(1).max(60).nullable().default(null),
    timeStopBars: z.number().int().min(2).max(260).default(26),
  }).default({}),
});

export type StrategySpecT = z.infer<typeof StrategySpec>;
export const DEFAULT_SPEC: StrategySpecT = StrategySpec.parse({});

// ------------------------------------------------------------- AI → spec

const STRATEGY_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "label", "universe_kind", "sectors", "symbols", "max_symbols", "range_years",
    "breakout", "base_bars", "base_max_range_pct", "require_uptrend", "sma_bars",
    "volume_surge_mult", "near_high_pct", "target_pct", "stop_pct",
    "trailing_stop_pct", "time_stop_bars",
  ],
  properties: {
    label: { type: "string", description: "2-5 word name for the strategy" },
    universe_kind: { type: "string", enum: ["all", "sector", "symbols"] },
    sectors: { type: "array", items: { type: "string" }, description: "e.g. Pharma, Banking, IT, Auto, Defence" },
    symbols: { type: "array", items: { type: "string" }, description: "explicit NSE tickers if the user named any" },
    max_symbols: { type: "integer", description: "cap of symbols to scan, 10-200, default 120" },
    range_years: { type: "integer", description: "2, 3, 5, 10 or 0 meaning max history" },
    breakout: { type: "boolean", description: "enter on a fresh breakout above the base high" },
    base_bars: { type: "integer", description: "base/consolidation lookback in weekly bars, default 30" },
    base_max_range_pct: { type: ["number", "null"], description: "max height % of the base (tightness filter)" },
    require_uptrend: { type: "boolean", description: "price above a rising weekly SMA" },
    sma_bars: { type: "integer", description: "SMA period in weekly bars, default 30" },
    volume_surge_mult: { type: ["number", "null"], description: "breakout volume must exceed this multiple of 20-bar average" },
    near_high_pct: { type: ["number", "null"], description: "close within this % of the 52-week high" },
    target_pct: { type: ["number", "null"], description: "profit target % from entry, default 10" },
    stop_pct: { type: ["number", "null"], description: "stop loss % below entry, default 5" },
    trailing_stop_pct: { type: ["number", "null"], description: "optional trailing stop % from running peak" },
    time_stop_bars: { type: "integer", description: "max holding period in weekly bars, default 26" },
  },
};

function num(v: unknown, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

/** Turn the AI's flat JSON into a validated StrategySpec. */
function specFromAI(raw: any): StrategySpecT {
  const ry = Number(raw.range_years);
  const rangeYears = ry === 2 || ry === 3 || ry === 5 || ry === 10 ? (ry as 2 | 3 | 5 | 10) : "max";
  return StrategySpec.parse({
    label: String(raw.label ?? "").slice(0, 120) || "Custom strategy",
    universe: {
      kind: ["all", "sector", "symbols"].includes(raw.universe_kind) ? raw.universe_kind : "all",
      sectors: (raw.sectors ?? []).map((s: any) => String(s)).slice(0, 8),
      symbols: (raw.symbols ?? []).map((s: any) => String(s).toUpperCase()).slice(0, 40),
      maxSymbols: Math.min(200, Math.max(10, Math.round(num(raw.max_symbols, 120)))),
    },
    rangeYears,
    entry: {
      breakout: raw.breakout !== false,
      baseBars: Math.round(num(raw.base_bars, 30)),
      baseMaxRangePct: raw.base_max_range_pct == null ? null : num(raw.base_max_range_pct, 15),
      requireUptrend: raw.require_uptrend === true,
      smaBars: Math.round(num(raw.sma_bars, 30)),
      volumeSurgeMult: raw.volume_surge_mult == null ? null : num(raw.volume_surge_mult, 1.5),
      nearHighPct: raw.near_high_pct == null ? null : num(raw.near_high_pct, 10),
    },
    exit: {
      targetPct: num(raw.target_pct, 10),
      stopPct: num(raw.stop_pct, 5),
      trailingStopPct: raw.trailing_stop_pct == null ? null : num(raw.trailing_stop_pct, 8),
      timeStopBars: Math.round(num(raw.time_stop_bars, 26)),
    },
  });
}

// ---------------------------------------------- offline keyword parser
// Deterministic fallback so "describe your strategy" still works when every
// AI key is cooling down. Extracts the common phrases; anything it can't find
// keeps its default and the user can fine-tune the rule card.

const SECTOR_WORDS: [RegExp, string][] = [
  [/\bpharma\b/i, "Pharma"], [/\bbank(?:ing|s)?\b/i, "Banking"], [/\b(?:\bit|information tech)\b/i, "IT"],
  [/\bauto(?:mobile)?\b/i, "Auto"], [/\bfmcg\b/i, "FMCG"], [/\bdefen[cs]e\b/i, "Defence"],
  [/\bcapital goods\b/i, "Capital Goods"], [/\bpsu\b/i, "PSU Bank"], [/\bmetal/i, "Metals"],
  [/\breal(?:ty|estate)\b/i, "Realty"], [/\benergy\b/i, "Energy"], [/\bchemical/i, "Chemicals"],
  [/\bmanufactur/i, "Manufacturing"], [/\binsurance\b/i, "Insurance"], [/\bmedia\b/i, "Media"],
];

function matchNum(re: RegExp, text: string): number | null {
  const m = text.match(re);
  const v = m ? Number((m[1] ?? m[2] ?? m[3] ?? "").replace(/[^\d.]/g, "")) : NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function specFromLocal(text: string): StrategySpecT {
  const t = text.slice(0, 2000);
  const sectors = SECTOR_WORDS.filter(([re]) => re.test(t)).map(([, name]) => name);

  const targetPct = matchNum(/(?:target|profit|gain|exit at \+|take)\D{0,12}?(\d+(?:\.\d+)?)\s*%|(\d+(?:\.\d+)?)\s*%\s*(?:profit\s*)?target|\+(\d+(?:\.\d+)?)\s*%/i, t);
  const stopPct = matchNum(/stop(?:\s*loss)?\D{0,8}?(\d+(?:\.\d+)?)\s*%|-(\d+(?:\.\d+)?)\s*%\s*stop/i, t);
  const trailing = matchNum(/trailing\s*stop\D{0,8}?(\d+(?:\.\d+)?)\s*%/i, t);
  const nearHigh = matchNum(/within\s*(\d+(?:\.\d+)?)\s*%\s*of\s*(?:the\s*)?52/i, t);
  const volMult = matchNum(/volume\D{0,14}?(\d+(?:\.\d+)?)\s*x|(\d+(?:\.\d+)?)\s*x\D{0,10}?volume/i, t);

  let timeStopBars: number | null = null;
  const hold = t.match(/(\d+)\s*(month|week|year)s?(?:\s*(?:hold(?:ing)?|max(?:imum)?|holding period))?|(?:hold(?:ing)?|never hold(?: more than)?)\D{0,10}?(\d+)\s*(month|week|year)/i);
  if (hold) {
    const v = Number(hold[1] ?? hold[3]);
    const unit = (hold[2] ?? hold[4] ?? "").toLowerCase();
    if (Number.isFinite(v) && v > 0) {
      timeStopBars = unit.startsWith("month") ? Math.round(v * 4.33) : unit.startsWith("year") ? Math.round(v * 52) : v;
    }
  }

  let rangeYears: 2 | 3 | 5 | 10 | "max" = "max";
  const yr = t.match(/(?:last|past|over)\s*(2|3|5|10)\s*year/i);
  if (yr) rangeYears = Number(yr[1]) as 2 | 3 | 5 | 10;

  let smaBars = matchNum(/(\d+)\s*[- ]?week(?:ly)?\s*SMA|SMA\s*(?:of\s*)?(\d+)/i, t) ?? 30;
  let baseBars = matchNum(/(\d+)\s*[- ]?week(?:ly)?\s*(?:consolidation\s*)?base|base\s*(?:of\s*)?(\d+)\s*[- ]?week/i, t) ?? 30;
  const maxSymbols = matchNum(/(?:at most|up to|max(?:imum)?)\s*(\d+)\s*symbol/i, t);

  const requireUptrend = /above\s*(?:a\s*)?(?:rising\s*)?(?:\d+\s*[- ]?week(?:ly)?\s*)?(?:SMA|moving average)|rising\s*SMA|in an? uptrend|uptrend/i.test(t);
  const tightBase = /tight(?:ly)?\s*(?:consolidat|base|rang)/i.test(t);
  const volumeInPlay = volMult != null || /volume/i.test(t);
  const nearHighInPlay = nearHigh != null || /52\s*[- ]?week high/i.test(t);

  const label = sectors.length
    ? `${sectors[0]} ${targetPct ?? 10}% breakout`.slice(0, 60)
    : `${targetPct ?? 10}% breakout strategy`.slice(0, 60);

  return StrategySpec.parse({
    label,
    universe: {
      kind: sectors.length ? "sector" : "all",
      sectors,
      symbols: [],
      maxSymbols: maxSymbols ?? 120,
    },
    rangeYears,
    entry: {
      breakout: true,
      baseBars: Math.min(80, Math.max(10, Math.round(baseBars))),
      baseMaxRangePct: tightBase ? 15 : null,
      requireUptrend,
      smaBars: Math.min(100, Math.max(5, Math.round(smaBars))),
      volumeSurgeMult: volumeInPlay ? (volMult ?? 1.5) : null,
      nearHighPct: nearHighInPlay ? (nearHigh ?? 10) : null,
    },
    exit: {
      targetPct: targetPct ?? 10,
      stopPct: stopPct ?? 5,
      trailingStopPct: trailing,
      timeStopBars: timeStopBars ?? 26,
    },
  });
}

// ------------------------------------------------------------- simulation

type SimTrade = {
  symbol: string; name: string | null; sector: string | null;
  entry_date: string; entry_price: number;
  exit_date: string; exit_price: number; peak_price: number;
  return_pct: number; bars_held: number; outcome: string;
  pattern: string; base_range_pct: number; target_hit: boolean;
};

const day = (t: number) => new Date(t).toISOString().slice(0, 10); // Candle.t is ms

function smaAt(closes: number[], endIdx: number, period: number): number | null {
  if (endIdx + 1 < period) return null;
  let s = 0;
  for (let k = endIdx - period + 1; k <= endIdx; k++) s += closes[k];
  return s / period;
}

function simulateSymbol(
  candles: Candle[],
  spec: StrategySpecT,
  meta: { symbol: string; name: string | null; sector: string | null },
  fromMs: number,
): SimTrade[] {
  const trades: SimTrade[] = [];
  const e = spec.entry;
  const x = spec.exit;
  const closes = candles.map((c) => c.c);
  const start = Math.max(e.baseBars + 10, e.smaBars + 12);
  let i = start;
  while (i < candles.length - 1) {
    const window = candles.slice(0, i + 1);
    const bk = detectBreakout(window, e.baseBars, 4);
    let pass = bk.broke_out && bk.bars_since === 0;
    let range = 0;

    if (pass) {
      // Base tightness: height of the base as % of its high.
      const baseStart = Math.max(0, i - e.baseBars);
      let baseHigh = 0, baseLow = Infinity;
      for (let k = baseStart; k < i; k++) {
        baseHigh = Math.max(baseHigh, candles[k].h);
        baseLow = Math.min(baseLow, candles[k].l);
      }
      range = baseHigh > 0 ? ((baseHigh - baseLow) / baseHigh) * 100 : 0;
      if (e.baseMaxRangePct != null && range > e.baseMaxRangePct) pass = false;

      if (pass && e.requireUptrend) {
        const sma = smaAt(closes, i, e.smaBars);
        const smaPrev = smaAt(closes, i - 10, e.smaBars);
        if (sma == null || smaPrev == null || candles[i].c <= sma || sma <= smaPrev) pass = false;
      }

      if (pass && e.volumeSurgeMult != null) {
        let vSum = 0, n = 0;
        for (let k = Math.max(0, i - 20); k < i; k++) { vSum += candles[k].v; n++; }
        const avgV = n ? vSum / n : 0;
        if (!avgV || candles[i].v < avgV * e.volumeSurgeMult) pass = false;
      }

      if (pass && e.nearHighPct != null) {
        let hi = 0;
        for (let k = Math.max(0, i - 52); k <= i; k++) hi = Math.max(hi, candles[k].h);
        if (candles[i].c < hi * (1 - e.nearHighPct / 100)) pass = false;
      }
    }

    if (!pass) { i++; continue; }

    // ---- forward simulation. Exit priority per bar (conservative):
    // stop -> trailing stop -> target -> time stop at close.
    const entryBar = candles[i];
    const entry = entryBar.c;
    const target = entry * (1 + x.targetPct / 100);
    const stop = entry * (1 - x.stopPct / 100);
    let peak = entry;
    let exitIdx = i, exitPrice = entry, targetHit = false;
    for (let j = i + 1; j < Math.min(candles.length, i + 1 + x.timeStopBars); j++) {
      const bar = candles[j];
      peak = Math.max(peak, bar.h);
      exitIdx = j; exitPrice = bar.c;
      if (bar.l <= stop) { exitPrice = Math.min(bar.o, stop); break; }
      if (x.trailingStopPct != null && peak > entry) {
        const lvl = peak * (1 - x.trailingStopPct / 100);
        if (bar.l <= lvl) { exitPrice = bar.o < lvl ? bar.o : lvl; break; }
      }
      if (bar.h >= target) { exitPrice = target; targetHit = true; break; }
    }

    const ret = ((exitPrice - entry) / entry) * 100;
    trades.push({
      ...meta,
      entry_date: day(entryBar.t), entry_price: Number(entry.toFixed(2)),
      exit_date: day(candles[exitIdx].t), exit_price: Number(exitPrice.toFixed(2)),
      peak_price: Number(peak.toFixed(2)),
      return_pct: Number(ret.toFixed(2)), bars_held: exitIdx - i,
      outcome: ret > 0 ? "winner" : ret < 0 ? "loser" : "neutral",
      pattern: spec.label.slice(0, 60), base_range_pct: Number(range.toFixed(2)),
      target_hit: targetHit,
    });
    i = exitIdx + 1; // one live trade per symbol at a time
  }
  return trades;
}

function computeStats(trades: SimTrade[], scanned: number, durationMs: number) {
  const wins = trades.filter((t) => t.return_pct > 0);
  const losses = trades.filter((t) => t.return_pct < 0);
  const grossWin = wins.reduce((a, t) => a + t.return_pct, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.return_pct, 0));
  const avg = (a: SimTrade[]) => (a.length ? a.reduce((s, t) => s + t.return_pct, 0) / a.length : 0);

  // Compounded equity curve over trades in exit order → max drawdown.
  const seq = [...trades].sort((a, b) => a.exit_date.localeCompare(b.exit_date));
  let eq = 1, peakEq = 1, maxDd = 0;
  for (const t of seq) {
    eq *= 1 + t.return_pct / 100;
    peakEq = Math.max(peakEq, eq);
    maxDd = Math.max(maxDd, (peakEq - eq) / peakEq);
  }

  const group = (keyFn: (t: SimTrade) => string) => {
    const m = new Map<string, SimTrade[]>();
    for (const t of trades) {
      const k = keyFn(t);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(t);
    }
    return Array.from(m.entries())
      .map(([k, list]) => ({
        key: k,
        trades: list.length,
        winRate: Number(((list.filter((t) => t.return_pct > 0).length / list.length) * 100).toFixed(1)),
        avgReturn: Number(avg(list).toFixed(2)),
      }))
      .sort((a, b) => b.trades - a.trades);
  };

  return {
    totalTrades: trades.length,
    winners: wins.length,
    losers: losses.length,
    flat: trades.length - wins.length - losses.length,
    winRate: trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0,
    targetHitRate: trades.length ? Number(((trades.filter((t) => t.target_hit).length / trades.length) * 100).toFixed(1)) : 0,
    avgReturn: Number(avg(trades).toFixed(2)),
    avgWin: Number(avg(wins).toFixed(2)),
    avgLoss: Number(avg(losses).toFixed(2)),
    best: trades.length ? Number(Math.max(...trades.map((t) => t.return_pct)).toFixed(2)) : 0,
    worst: trades.length ? Number(Math.min(...trades.map((t) => t.return_pct)).toFixed(2)) : 0,
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : null,
    expectancy: Number(avg(trades).toFixed(2)),
    avgBarsHeld: trades.length ? Number((trades.reduce((a, t) => a + t.bars_held, 0) / trades.length).toFixed(1)) : 0,
    maxDrawdownPct: Number((maxDd * 100).toFixed(1)),
    finalEquityPct: Number(((eq - 1) * 100).toFixed(1)),
    symbolsScanned: scanned,
    symbolsTraded: new Set(trades.map((t) => t.symbol)).size,
    byYear: group((t) => t.entry_date.slice(0, 4)),
    bySector: group((t) => t.sector ?? "—").slice(0, 10),
    durationMs,
  };
}

function pickSpread<T>(arr: T[], n: number): T[] {
  if (arr.length <= n) return arr;
  const out: T[] = [];
  const step = arr.length / n;
  for (let i = 0; i < n; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

// ------------------------------------------------------------- the run

export async function executeBacktest(spec: StrategySpecT, description?: string) {
  const started = Date.now();
  const toDate = new Date().toISOString().slice(0, 10);
  const years = spec.rangeYears === "max" ? 30 : spec.rangeYears;
  const fromDate = new Date(Date.now() - years * 365.25 * 86400_000).toISOString().slice(0, 10);
  const fromMs = new Date(fromDate).getTime();

  const { data: uni } = await supabaseAdmin
    .from("stock_universe").select("symbol, yahoo_symbol, name, sector, kind, active")
    .eq("active", true);
  let universe = (uni ?? []) as { symbol: string; yahoo_symbol: string; name: string | null; sector: string | null; kind: string | null }[];

  const u = spec.universe;
  if (u.kind === "symbols" && u.symbols.length) {
    const want = new Set(u.symbols.map((s) => s.toUpperCase()));
    universe = universe.filter((x) => want.has(x.symbol.toUpperCase()));
  } else if (u.kind === "sector" && u.sectors.length) {
    const qs = u.sectors.map((s) => s.toLowerCase().trim()).filter(Boolean);
    universe = universe.filter((x) => {
      const sec = (x.sector ?? "").toLowerCase();
      return sec && qs.some((q) => sec.includes(q) || q.includes(sec));
    });
    universe = universe.filter((x) => (x.kind ?? "stock") === "stock" || x.symbol.toUpperCase().endsWith("BEES"));
  } else {
    universe = universe.filter((x) => (x.kind ?? "stock") === "stock");
  }
  universe.sort((a, b) => a.symbol.localeCompare(b.symbol));
  universe = pickSpread(universe, u.maxSymbols);

  const { data: runRow, error: runErr } = await supabaseAdmin
    .from("backtest_runs")
    .insert({
      from_date: fromDate, to_date: toDate,
      label: spec.label, description: description ?? null,
      strategy: spec as any,
    })
    .select("id").single();
  if (runErr || !runRow) throw runErr ?? new Error("backtest run create failed");

  const results = await mapLimit(universe, 6, async (s) => {
    const quote = await fetchYahooChart(s.yahoo_symbol, "max", "1wk");
    if (!quote?.candles?.length) return [] as SimTrade[];
    const candles = quote.candles.filter((c) => c.t >= fromMs);
    if (candles.length < spec.entry.baseBars + 15) return [] as SimTrade[];
    return simulateSymbol(candles, spec, { symbol: s.symbol, name: s.name, sector: s.sector }, fromMs);
  });
  const trades = results.flat();

  if (trades.length) {
    for (let k = 0; k < trades.length; k += 500) {
      await supabaseAdmin.from("backtest_trades").insert(
        trades.slice(k, k + 500).map((t) => ({
          run_id: runRow.id, symbol: t.symbol, name: t.name, sector: t.sector,
          entry_date: t.entry_date, entry_price: t.entry_price,
          exit_date: t.exit_date, exit_price: t.exit_price, peak_price: t.peak_price,
          return_pct: t.return_pct, bars_held: t.bars_held, outcome: t.outcome,
          pattern: t.pattern, base_range_pct: t.base_range_pct,
        })),
      );
    }
  }

  const stats = computeStats(trades, universe.length, Date.now() - started);
  await supabaseAdmin.from("backtest_runs").update({
    finished_at: new Date().toISOString(),
    total_trades: stats.totalTrades,
    winners: stats.winners,
    losers: stats.losers,
    win_rate: stats.totalTrades ? Number((stats.winners / stats.totalTrades).toFixed(4)) : 0,
    avg_return: stats.avgReturn,
    stats: stats as any,
  }).eq("id", runRow.id);

  return {
    runId: runRow.id as string,
    stats,
    trades: trades.sort((a, b) => b.entry_date.localeCompare(a.entry_date)).slice(0, 500),
  };
}

// ------------------------------------------------------------- server fns

export const runStrategyBacktest = createServerFn({ method: "POST" })
  .inputValidator((d: { spec: unknown; description?: string }) => d)
  .handler(async ({ data }) => {
    const spec = StrategySpec.parse(data.spec ?? {});
    return executeBacktest(spec, data.description);
  });

export const parseStrategyDescription = createServerFn({ method: "POST" })
  .inputValidator((d: { text: string }) => d)
  .handler(async ({ data }) => {
    const text = String(data.text ?? "").slice(0, 2000).trim();
    if (!text) throw new Error("Describe your strategy first.");
    try {
      const raw = await chatJSON<any>({
        kind: "chat",
        system:
          "You convert a plain-English stock trading strategy into a JSON rule spec for a weekly-bar backtester over Indian NSE/BSE stocks. " +
          "Output ONLY the JSON object. Use null for anything the user did not specify. " +
          "Percentages are plain numbers (10 means 10%). 'range_years' is 2, 3, 5, 10 or 0 for maximum history. " +
          "universe_kind is 'sector' when the user names sectors (use official sector names like Pharma, Banking, IT, Auto, FMCG, Defence, Capital Goods, PSU Bank, Manufacturing, Metals), " +
          "'symbols' when the user names specific tickers, else 'all'. " +
          "Breakout entries mean buying when price closes above the recent consolidation base high; base_bars is the base length in weekly bars. " +
          "Default exits if unspecified: target_pct 10, stop_pct 5, time_stop_bars 26.",
        user: text,
        schema: STRATEGY_JSON_SCHEMA,
        schemaName: "strategy_spec",
      });
      return { spec: specFromAI(raw), source: "ai" as const };
    } catch {
      // AI unavailable (quota/cooldown) — the deterministic keyword parser
      // still turns the description into usable rules.
      return { spec: specFromLocal(text), source: "local" as const };
    }
  });
