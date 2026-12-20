import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { SiteNav } from "@/components/SiteNav";
import { PinGate } from "@/components/PinGate";
import {
  parseStrategyDescription,
  runStrategyBacktest,
  DEFAULT_SPEC,
  type StrategySpecT,
} from "@/lib/backtest.functions";
import { getBacktestRuns, getBacktestTrades, markBacktestTradeWrong } from "@/lib/market.functions";
import {
  FlaskConical, Sparkles, Play, Loader2, TrendingUp, TrendingDown,
  Target, Shield, Clock, Percent, LineChart as LineChartIcon, AlertTriangle,
} from "lucide-react";

export const Route = createFileRoute("/backtest")({ component: BacktestPage,
  head: () => ({
    meta: [
      { title: "Strategy Backtester · TrendMatrix AI" },
      { name: "description", content: "Describe a trading strategy in plain English and backtest it over the NSE/BSE universe — win rate, expectancy, profit factor and every trade." },
    ],
  }),
});

const PRESETS = [
  {
    label: "Tight-base breakout",
    text: "Buy fresh breakouts from tight 30-week consolidation bases with the price above a rising 30-week SMA. Exit at +10% target or -5% stop loss, maximum 6 months holding. All NSE stocks, last 5 years.",
  },
  {
    label: "Sector leaders near highs",
    text: "Pharma and banking stocks only: breakout above a 6-month base while within 10% of the 52-week high, with a volume surge on the breakout. 12% target, 6% stop loss, 8% trailing stop.",
  },
  {
    label: "Volume + strength, 10y",
    text: "Breakout from weekly consolidation with volume at least 1.5x the recent average and price near 52-week highs. Target 15%, stop 7%, hold maximum 3 months. Last 10 years, 150 symbols.",
  },
];

function fmt(n: number | null | undefined, suffix = "") {
  if (n == null || !Number.isFinite(n)) return "—";
  return `${n}${suffix}`;
}

function BacktestPage() {
  const parse = useServerFn(parseStrategyDescription);
  const run = useServerFn(runStrategyBacktest);
  const fetchRuns = useServerFn(getBacktestRuns);
  const fetchTrades = useServerFn(getBacktestTrades);
  const markWrong = useServerFn(markBacktestTradeWrong);

  const [description, setDescription] = useState("");
  const [spec, setSpec] = useState<StrategySpecT>(DEFAULT_SPEC);
  const [parsing, setParsing] = useState(false);
  const [parseSource, setParseSource] = useState<"ai" | "local" | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ stats: any; trades: any[]; runId: string } | null>(null);
  const [runs, setRuns] = useState<any[]>([]);
  const resultRef = useRef<HTMLDivElement>(null);

  const loadRuns = useCallback(() => {
    fetchRuns().then((r: any) => setRuns(r.runs ?? [])).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { loadRuns(); }, [loadRuns]);

  const setEntry = (k: keyof StrategySpecT["entry"], v: any) =>
    setSpec((s) => ({ ...s, entry: { ...s.entry, [k]: v } }));
  const setExit = (k: keyof StrategySpecT["exit"], v: any) =>
    setSpec((s) => ({ ...s, exit: { ...s.exit, [k]: v } }));
  const setUniverse = (k: keyof StrategySpecT["universe"], v: any) =>
    setSpec((s) => ({ ...s, universe: { ...s.universe, [k]: v } }));

  async function understand(text: string) {
    if (!text.trim()) return;
    setParsing(true); setError(null);
    try {
      const r = await parse({ data: { text } }) as any;
      setSpec(r.spec);
      setParseSource(r.source ?? "ai");
    } catch (e) {
      setError(`Could not parse the strategy (${String((e as Error)?.message ?? e)}). You can still set the rules manually below.`);
    } finally {
      setParsing(false);
    }
  }

  async function runIt() {
    setRunning(true); setError(null);
    try {
      const res = await run({ data: { spec, description: description || undefined } }) as any;
      const t = await fetchTrades({ data: { runId: res.runId } }) as any;
      setResult({ stats: res.stats, trades: t.trades ?? [], runId: res.runId });
      loadRuns();
      setTimeout(() => resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    } catch (e) {
      setError(`Backtest failed: ${String((e as Error)?.message ?? e)}`);
    } finally {
      setRunning(false);
    }
  }

  async function loadSaved(r: any) {
    const t = await fetchTrades({ data: { runId: r.id } }) as any;
    if (r.stats) setResult({ stats: r.stats, trades: t.trades ?? [], runId: r.id });
    setTimeout(() => resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }

  async function markWrongRow(t: any) {
    const reason = window.prompt(`Why is the ${t.symbol} trade from ${t.entry_date} wrong?`);
    if (!reason?.trim()) return;
    try {
      await markWrong({ data: { id: t.id, reason: reason.trim() } });
      setResult((res) => res && { ...res, trades: res.trades.map((x) => x.id === t.id ? { ...x, marked_wrong: true } : x) });
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }

  const numOrNull = (v: string) => (v === "" ? null : Number(v));
  const stats = result?.stats;

  return (
    <div className="min-h-screen">
      <SiteNav />
      <PinGate area="Backtest Lab">
        <div className="mx-auto max-w-7xl px-4 py-8">
          {/* header */}
          <div className="mb-6 flex items-start gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--gradient-primary)] glow">
              <FlaskConical className="h-5 w-5 text-primary-foreground" />
            </div>
            <div>
              <h1 className="font-display text-3xl font-bold">Strategy Backtester</h1>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                Describe your strategy in plain English — the AI turns it into precise rules and the engine tests it
                over real weekly candles on the NSE/BSE universe. Win rate, expectancy, drawdown and every trade.
              </p>
            </div>
          </div>

          {/* composer */}
          <div className="rounded-xl glass p-5">
            <div className="mb-2 flex items-center justify-between">
              <label className="text-sm font-semibold">1 · Describe your strategy</label>
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((p) => (
                  <button key={p.label} type="button"
                    onClick={() => { setDescription(p.text); understand(p.text); }}
                    className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground transition hover:border-primary/50 hover:text-foreground">
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              placeholder="e.g. Buy when a stock breaks out of a tight weekly base in an uptrend with volume. Take 10% profit, stop out at -5%, never hold more than 6 months. Only pharma stocks."
              className="w-full rounded-lg border border-border bg-card/60 px-3 py-2.5 text-sm outline-none focus:border-primary/60"
            />
            <div className="mt-3 flex items-center gap-2">
              <button type="button" onClick={() => understand(description)} disabled={parsing || !description.trim()}
                className="inline-flex items-center gap-2 rounded-md border border-primary/40 px-4 py-2 text-sm font-semibold text-primary transition hover:bg-primary/10 disabled:opacity-50">
                {parsing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                {parsing ? "Reading your strategy…" : "Understand strategy"}
              </button>
              <span className="text-xs text-muted-foreground">or edit the rules directly below</span>
              {parseSource && !parsing && (
                <span className="text-[11px] text-muted-foreground">
                  · rules {parseSource === "ai" ? "read by the AI" : "inferred from keywords (AI offline)"} — fine-tune below
                </span>
              )}
            </div>
          </div>

          {/* rules */}
          <div className="mt-4 rounded-xl glass p-5">
            <div className="mb-4 flex items-center justify-between">
              <label className="text-sm font-semibold">2 · Rules the engine will test</label>
              <span className="rounded-full border border-border px-2.5 py-0.5 text-[11px] font-mono text-muted-foreground">{spec.label}</span>
            </div>
            <div className="grid gap-x-6 gap-y-4 md:grid-cols-3">
              {/* universe */}
              <div className="space-y-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Universe</div>
                <Field label="Scope">
                  <select value={spec.universe.kind} onChange={(e) => setUniverse("kind", e.target.value)}
                    className={inputCls}>
                    <option value="all">All NSE stocks</option>
                    <option value="sector">Sectors</option>
                    <option value="symbols">Specific symbols</option>
                  </select>
                </Field>
                {spec.universe.kind === "sector" && (
                  <Field label="Sectors (comma-separated)">
                    <input value={spec.universe.sectors.join(", ")}
                      onChange={(e) => setUniverse("sectors", e.target.value.split(",").map((s) => s.trim()).filter(Boolean))}
                      placeholder="Pharma, Banking" className={inputCls} />
                  </Field>
                )}
                {spec.universe.kind === "symbols" && (
                  <Field label="Symbols (comma-separated)">
                    <input value={spec.universe.symbols.join(", ")}
                      onChange={(e) => setUniverse("symbols", e.target.value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))}
                      placeholder="CIPLA, DIVISLAB" className={inputCls} />
                  </Field>
                )}
                <Field label="Max symbols scanned">
                  <input type="number" min={10} max={200} value={spec.universe.maxSymbols}
                    onChange={(e) => setUniverse("maxSymbols", Number(e.target.value))}
                    className={inputCls} />
                </Field>
                <Field label="History">
                  <select value={String(spec.rangeYears)} onChange={(e) => setSpec((s) => ({ ...s, rangeYears: e.target.value === "max" ? "max" : Number(e.target.value) as any }))}
                    className={inputCls}>
                    <option value="2">Last 2 years</option>
                    <option value="3">Last 3 years</option>
                    <option value="5">Last 5 years</option>
                    <option value="10">Last 10 years</option>
                    <option value="max">Maximum history</option>
                  </select>
                </Field>
              </div>

              {/* entry */}
              <div className="space-y-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Entry rules</div>
                <Toggle label="Fresh breakout above base high" checked={spec.entry.breakout}
                  onChange={(v) => setEntry("breakout", v)} />
                <Field label="Base length (weekly bars)">
                  <input type="number" min={10} max={80} value={spec.entry.baseBars}
                    onChange={(e) => setEntry("baseBars", Number(e.target.value))} className={inputCls} />
                </Field>
                <Field label="Max base height % (tightness)">
                  <input type="number" min={2} max={80} value={spec.entry.baseMaxRangePct ?? ""}
                    onChange={(e) => setEntry("baseMaxRangePct", numOrNull(e.target.value))}
                    placeholder="any" className={inputCls} />
                </Field>
                <Toggle label="Price above rising weekly SMA" checked={spec.entry.requireUptrend}
                  onChange={(v) => setEntry("requireUptrend", v)} />
                <Field label="Breakout volume ≥ × recent avg">
                  <input type="number" step="0.1" min={1} max={6} value={spec.entry.volumeSurgeMult ?? ""}
                    onChange={(e) => setEntry("volumeSurgeMult", numOrNull(e.target.value))}
                    placeholder="any" className={inputCls} />
                </Field>
                <Field label="Within % of 52-week high">
                  <input type="number" min={1} max={60} value={spec.entry.nearHighPct ?? ""}
                    onChange={(e) => setEntry("nearHighPct", numOrNull(e.target.value))}
                    placeholder="any" className={inputCls} />
                </Field>
              </div>

              {/* exit */}
              <div className="space-y-3">
                <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground">Exit rules</div>
                <Field label="Profit target %">
                  <input type="number" min={1} max={200} value={spec.exit.targetPct}
                    onChange={(e) => setExit("targetPct", Number(e.target.value))} className={inputCls} />
                </Field>
                <Field label="Stop loss %">
                  <input type="number" min={1} max={50} value={spec.exit.stopPct}
                    onChange={(e) => setExit("stopPct", Number(e.target.value))} className={inputCls} />
                </Field>
                <Field label="Trailing stop % (optional)">
                  <input type="number" min={1} max={60} value={spec.exit.trailingStopPct ?? ""}
                    onChange={(e) => setExit("trailingStopPct", numOrNull(e.target.value))}
                    placeholder="off" className={inputCls} />
                </Field>
                <Field label="Max hold (weekly bars)">
                  <input type="number" min={2} max={260} value={spec.exit.timeStopBars}
                    onChange={(e) => setExit("timeStopBars", Number(e.target.value))} className={inputCls} />
                </Field>
              </div>
            </div>

            <div className="mt-5 flex items-center gap-3">
              <button type="button" onClick={runIt} disabled={running}
                className="inline-flex items-center gap-2 rounded-md bg-[var(--gradient-primary)] px-5 py-2.5 text-sm font-semibold text-primary-foreground glow transition hover:scale-[1.02] disabled:opacity-60">
                {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                {running ? "Running backtest…" : "Run backtest"}
              </button>
              {running && (
                <span className="text-xs text-muted-foreground">
                  scanning up to {spec.universe.maxSymbols} symbols{spec.rangeYears === "max" ? " over max history" : ` over ${spec.rangeYears}y`} — usually under a minute
                </span>
              )}
            </div>
            {error && (
              <div className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
              </div>
            )}
          </div>

          {/* results */}
          {stats && (
            <div ref={resultRef} className="mt-6">
              <div className="rounded-xl glass p-6">
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <div>
                    <div className="text-xs font-mono uppercase tracking-wider text-muted-foreground">Backtest result</div>
                    <div className="mt-1 flex items-baseline gap-3">
                      <div className="font-display text-6xl font-bold text-gradient">{fmt(stats.winRate, "%")}</div>
                      <div className="text-sm text-muted-foreground">
                        win rate · {stats.totalTrades} trades over {stats.symbolsTraded} symbols
                        <span className="ml-1 text-xs">({stats.symbolsScanned} scanned)</span>
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-sm md:grid-cols-3">
                    <Stat icon={<TrendingUp className="h-3.5 w-3.5" />} label="Avg return / trade" value={fmt(stats.avgReturn, "%")} tone={stats.avgReturn >= 0 ? "up" : "down"} />
                    <Stat icon={<Target className="h-3.5 w-3.5" />} label="Target hit rate" value={fmt(stats.targetHitRate, "%")} />
                    <Stat icon={<Percent className="h-3.5 w-3.5" />} label="Profit factor" value={stats.profitFactor == null ? "∞" : fmt(stats.profitFactor)} />
                    <Stat icon={<Shield className="h-3.5 w-3.5" />} label="Max drawdown" value={fmt(stats.maxDrawdownPct, "%")} tone="down" />
                    <Stat icon={<Clock className="h-3.5 w-3.5" />} label="Avg hold" value={`${fmt(stats.avgBarsHeld)} wks`} />
                    <Stat icon={<LineChartIcon className="h-3.5 w-3.5" />} label="Compounded total" value={fmt(stats.finalEquityPct, "%")} tone={stats.finalEquityPct >= 0 ? "up" : "down"} />
                  </div>
                </div>

                <div className="mt-5 grid gap-4 text-xs md:grid-cols-2">
                  <div className="rounded-lg border border-border p-3">
                    <div className="mb-2 flex justify-between text-muted-foreground">
                      <span>Trade sequence · compounded return</span>
                      <span>best {fmt(stats.best, "%")} · worst {fmt(stats.worst, "%")} · avg win {fmt(stats.avgWin, "%")} · avg loss {fmt(stats.avgLoss, "%")}</span>
                    </div>
                    <EquityCurve trades={result?.trades ?? []} />
                  </div>
                  <div className="rounded-lg border border-border p-3">
                    <div className="mb-2 text-muted-foreground">Win rate by entry year</div>
                    <div className="space-y-1.5">
                      {(stats.byYear ?? []).map((y: any) => (
                        <div key={y.key} className="flex items-center gap-2">
                          <span className="w-8 font-mono text-muted-foreground">{y.key}</span>
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-secondary">
                            <div className="h-full rounded-full bg-[var(--gradient-primary)]" style={{ width: `${Math.min(100, y.winRate)}%` }} />
                          </div>
                          <span className="w-24 text-right font-mono text-muted-foreground">{y.winRate}% · {y.trades} trades</span>
                        </div>
                      ))}
                      {(stats.byYear ?? []).length === 0 && <div className="text-muted-foreground">no trades</div>}
                    </div>
                    <div className="mb-2 mt-4 text-muted-foreground">By sector</div>
                    <div className="flex flex-wrap gap-1.5">
                      {(stats.bySector ?? []).map((s: any) => (
                        <span key={s.key} className="rounded-full border border-border px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {s.key} · {s.winRate}% of {s.trades}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* trades */}
              <div className="mt-4 overflow-hidden rounded-xl glass">
                <div className="flex items-center justify-between border-b border-border px-4 py-3">
                  <div className="text-sm font-semibold">Trades <span className="text-xs font-normal text-muted-foreground">(newest first{result && result.trades.length > 150 ? ` · first 150 of ${result.trades.length} shown` : ""})</span></div>
                  <div className="text-xs text-muted-foreground">mark wrong picks to train the AI</div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="border-b border-border bg-card/40 font-mono uppercase tracking-wider text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 text-left">Symbol</th>
                        <th className="px-3 py-2 text-left">Sector</th>
                        <th className="px-3 py-2 text-left">Entry</th>
                        <th className="px-3 py-2 text-right">Price</th>
                        <th className="px-3 py-2 text-left">Exit</th>
                        <th className="px-3 py-2 text-right">Price</th>
                        <th className="px-3 py-2 text-right">Return</th>
                        <th className="px-3 py-2 text-right">Held</th>
                        <th className="px-3 py-2 text-left">Outcome</th>
                        <th className="px-3 py-2 text-right"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {(result?.trades ?? []).slice(0, 150).map((t: any) => (
                        <tr key={t.id} className="border-b border-border/40 transition hover:bg-secondary/30">
                          <td className="px-3 py-2 font-mono font-semibold">{t.symbol}</td>
                          <td className="px-3 py-2 text-muted-foreground">{t.sector ?? "—"}</td>
                          <td className="px-3 py-2 font-mono text-muted-foreground">{t.entry_date}</td>
                          <td className="px-3 py-2 text-right font-mono">₹{Number(t.entry_price).toFixed(2)}</td>
                          <td className="px-3 py-2 font-mono text-muted-foreground">{t.exit_date}</td>
                          <td className="px-3 py-2 text-right font-mono">₹{Number(t.exit_price).toFixed(2)}</td>
                          <td className={`px-3 py-2 text-right font-mono font-semibold ${Number(t.return_pct) >= 0 ? "text-success" : "text-destructive"}`}>
                            {Number(t.return_pct) >= 0 ? "+" : ""}{Number(t.return_pct).toFixed(2)}%
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-muted-foreground">{t.bars_held}w</td>
                          <td className="px-3 py-2">
                            {t.marked_wrong
                              ? <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-mono uppercase text-muted-foreground">marked wrong</span>
                              : t.outcome === "winner"
                                ? <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10px] font-mono uppercase text-success">winner</span>
                                : t.outcome === "loser"
                                  ? <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-[10px] font-mono uppercase text-destructive">loser</span>
                                  : <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-mono uppercase text-muted-foreground">flat</span>}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {!t.marked_wrong && (
                              <button type="button" onClick={() => markWrongRow(t)}
                                className="text-[11px] text-muted-foreground underline-offset-2 transition hover:text-destructive hover:underline">
                                mark wrong
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* saved runs */}
          <div className="mt-6 rounded-xl glass p-5">
            <div className="mb-3 flex items-center justify-between">
              <div className="text-sm font-semibold">Saved backtest runs</div>
              <button type="button" onClick={loadRuns} className="text-xs text-primary hover:underline">refresh</button>
            </div>
            {runs.length === 0 && (
              <div className="text-sm text-muted-foreground">No runs yet — describe a strategy above and hit Run.</div>
            )}
            <div className="space-y-2">
              {runs.map((r) => (
                <button key={r.id} type="button" onClick={() => loadSaved(r)}
                  className="flex w-full items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5 text-left transition hover:border-primary/40">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold">{r.label ?? r.description ?? "Backtest run"}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {r.description ? `${r.description.slice(0, 90)}${r.description.length > 90 ? "…" : ""} · ` : ""}
                      {r.from_date} → {r.to_date} · {r.total_trades} trades
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="font-mono text-lg font-bold text-gradient">{Number(r.win_rate * 100).toFixed(1)}%</div>
                    <div className="text-[10px] font-mono uppercase text-muted-foreground">win rate</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      </PinGate>
    </div>
  );
}

const inputCls = "w-full rounded-md border border-border bg-card/60 px-2.5 py-1.5 text-sm outline-none focus:border-primary/60";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between rounded-md border border-border px-2.5 py-1.5 text-left text-sm transition hover:border-primary/40">
      <span>{label}</span>
      <span className={`relative h-4 w-7 rounded-full transition ${checked ? "bg-primary" : "bg-secondary"}`}>
        <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-background transition ${checked ? "left-3.5" : "left-0.5"}`} />
      </span>
    </button>
  );
}

function Stat({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: string; tone?: "up" | "down" }) {
  return (
    <div>
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">{icon}{label}</div>
      <div className={`font-mono text-base font-semibold ${tone === "up" ? "text-success" : tone === "down" ? "text-destructive" : ""}`}>{value}</div>
    </div>
  );
}

function EquityCurve({ trades }: { trades: any[] }) {
  const seq = [...trades].sort((a, b) => String(a.exit_date).localeCompare(String(b.exit_date)));
  if (seq.length < 2) return <div className="py-8 text-center text-muted-foreground">not enough trades to plot</div>;
  let eq = 1;
  const pts = seq.map((t) => {
    eq *= 1 + Number(t.return_pct) / 100;
    return eq;
  });
  const min = Math.min(1, ...pts);
  const max = Math.max(1, ...pts);
  const span = max - min || 1;
  const W = 300, H = 110, PAD = 6;
  const coords = pts.map((p, i) => {
    const x = PAD + (i / (pts.length - 1)) * (W - 2 * PAD);
    const y = PAD + (1 - (p - min) / span) * (H - 2 * PAD);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const zeroY = PAD + (1 - (1 - min) / span) * (H - 2 * PAD);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" preserveAspectRatio="none" style={{ height: 130 }}>
      <defs>
        <linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="oklch(0.78 0.18 195 / 0.35)" />
          <stop offset="100%" stopColor="oklch(0.78 0.18 195 / 0)" />
        </linearGradient>
      </defs>
      <line x1={PAD} y1={zeroY} x2={W - PAD} y2={zeroY} stroke="oklch(0.5 0 0 / 0.3)" strokeDasharray="3 3" />
      <polygon points={`${PAD},${H - PAD} ${coords.join(" ")} ${W - PAD},${H - PAD}`} fill="url(#eqfill)" />
      <polyline points={coords.join(" ")} fill="none" stroke="oklch(0.78 0.18 195)" strokeWidth="1.6" />
    </svg>
  );
}
