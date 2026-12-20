import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { SiteNav } from "@/components/SiteNav";
import { Ticker } from "@/components/Ticker";
import { getLandingSnapshot } from "@/lib/market.functions";
import { ArrowRight, Brain, LineChart, Layers, Radar, Sparkles, Zap, Activity, Cpu, Loader2 } from "lucide-react";

export const Route = createFileRoute("/")({ component: Landing,
  head: () => ({
    meta: [
      { title: "TrendMatrix AI — Indian Swing Trading Intelligence" },
      { name: "description", content: "Multi-agent AI platform combining monthly trend analysis, weekly consolidation intelligence, and sector-wide accumulation detection for Indian swing trading." },
      { property: "og:title", content: "TrendMatrix AI — Indian Swing Trading Intelligence" },
      { property: "og:description", content: "Multi-agent analysis for Indian swing trading, combining monthly trends, weekly consolidations, and sector strength." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
});

const STAGES = [
  { id: "data", name: "Market Data" },
  { id: "sector", name: "Sector Sync" },
  { id: "monthly", name: "Monthly Trend" },
  { id: "weekly", name: "Weekly Base" },
  { id: "history", name: "Pattern History" },
  { id: "fundamental", name: "Fundamentals" },
  { id: "macro", name: "Macro Regime" },
  { id: "master", name: "Master Call" },
];

function fmtWhen(s: string | null | undefined) {
  if (!s) return null;
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }) + " IST";
}

function Landing() {
  const fetchSnapshot = useServerFn(getLandingSnapshot);
  const [snap, setSnap] = useState<any | null>(null);

  useEffect(() => {
    fetchSnapshot().then(setSnap).catch(() => setSnap(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lastScan = fmtWhen(snap?.lastRun?.finished_at);
  const scanned = snap?.lastRun?.scanned ?? snap?.universeCount ?? null;

  return (
    <div className="min-h-screen">
      <SiteNav />
      <Ticker />

      {/* HERO */}
      <section className="relative overflow-hidden">
        <div className="absolute inset-0 grid-bg opacity-30" />
        <div className="absolute inset-0" style={{ background: "var(--gradient-hero)" }} />
        <div className="relative mx-auto max-w-7xl px-4 py-20 md:py-32">
          <div className="mx-auto max-w-4xl text-center">
            <div className="mx-auto mb-6 inline-flex items-center gap-2 rounded-full glass px-3 py-1 text-xs font-mono text-muted-foreground">
              <Sparkles className="h-3 w-3 text-primary" />
              8 autonomous agents · {snap ? `${snap.universeCount.toLocaleString("en-IN")} NSE/BSE stocks` : "full NSE/BSE universe"}
              {lastScan ? ` · last scan ${lastScan}` : ""}
            </div>
            <h1 className="font-display text-4xl font-bold leading-[1.05] tracking-tight md:text-6xl lg:text-7xl">
              AI Agents Detecting India's Next{" "}
              <span className="text-gradient">Sector-Wide Breakout</span>{" "}
              Before The Rally Starts.
            </h1>
            <p className="mx-auto mt-6 max-w-2xl text-base text-muted-foreground md:text-lg">
              Institutional-grade multi-agent intelligence combining monthly trend analysis,
              weekly consolidation detection, sector-wide accumulation, historical pattern learning,
              and macro-economic context — purpose-built for high-conviction Indian swing trading.
            </p>
            <div className="mt-8 flex flex-wrap justify-center gap-3">
              <Link to="/dashboard" className="group inline-flex items-center gap-2 rounded-md bg-[var(--gradient-primary)] px-5 py-3 text-sm font-semibold text-primary-foreground glow transition hover:scale-[1.02]">
                Open Terminal <ArrowRight className="h-4 w-4 transition group-hover:translate-x-0.5" />
              </Link>
              <Link to="/debate" className="inline-flex items-center gap-2 rounded-md glass px-5 py-3 text-sm font-semibold text-foreground transition hover:bg-secondary">
                <Cpu className="h-4 w-4" /> Watch the AI debate
              </Link>
              <Link to="/training" className="inline-flex items-center gap-2 rounded-md glass px-5 py-3 text-sm font-semibold text-foreground transition hover:bg-secondary">
                <Brain className="h-4 w-4" /> Train the AI
              </Link>
            </div>
          </div>

          {/* Pipeline flow — real stages of the scan */}
          <div className="mt-16 glass rounded-2xl p-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-mono text-muted-foreground">
                <Cpu className="h-4 w-4 text-primary" /> LIVE AGENT WORKFLOW
              </div>
              <div className="text-xs font-mono text-muted-foreground">
                {snap ? (lastScan ? `last scan ${lastScan}` : "no scan yet — run one from the dashboard") : "loading scan status…"}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-8">
              {STAGES.map((a, i) => (
                <div key={a.id} className="relative rounded-lg glass p-3 text-center animate-float" style={{ animationDelay: `${i * 0.2}s` }}>
                  <div className="mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-md bg-[var(--gradient-primary)] animate-pulse-ring">
                    <Zap className="h-4 w-4 text-primary-foreground" />
                  </div>
                  <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground">{a.id}</div>
                  <div className="mt-1 text-xs font-semibold leading-tight">{a.name}</div>
                </div>
              ))}
            </div>
            {scanned != null && (
              <div className="mt-4 text-center text-[11px] font-mono text-muted-foreground">
                {scanned.toLocaleString("en-IN")} stocks scanned in the latest run
              </div>
            )}
          </div>
        </div>
      </section>

      {/* PHILOSOPHY */}
      <section className="mx-auto max-w-7xl px-4 py-20">
        <div className="mb-10 max-w-2xl">
          <div className="mb-2 text-xs font-mono uppercase tracking-wider text-primary">Core Philosophy</div>
          <h2 className="font-display text-3xl font-bold md:text-4xl">
            Strong monthly trend + clean weekly base + sector synchronization = high probability swing.
          </h2>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {[
            { icon: LineChart, title: "Monthly Trend Verification", text: "Identify multi-year structures with higher highs, institutional accumulation and macro confirmation." },
            { icon: Layers, title: "Weekly Consolidation Detection", text: "Tight ranges, volatility contraction, volume dry-up and compression zones before expansion." },
            { icon: Radar, title: "Sector-Wide Accumulation", text: "When 40-50% of a sector consolidates together with bullish monthly trends — a major rally is brewing." },
          ].map((c) => (
            <div key={c.title} className="group rounded-xl glass p-6 transition hover:border-primary/40">
              <c.icon className="h-6 w-6 text-primary" />
              <h3 className="mt-4 text-lg font-semibold">{c.title}</h3>
              <p className="mt-2 text-sm text-muted-foreground">{c.text}</p>
            </div>
          ))}
        </div>
      </section>

      {/* TOP PICKS — live */}
      {snap?.topPicks?.length > 0 && (
        <section className="mx-auto max-w-7xl px-4 py-10">
          <div className="mb-6 flex items-end justify-between">
            <div>
              <div className="text-xs font-mono uppercase tracking-wider text-primary">Current Top Picks</div>
              <h2 className="mt-1 font-display text-2xl font-bold">Strong-conviction setups on the board</h2>
            </div>
            <Link to="/picks" className="text-sm text-primary hover:underline">All picks →</Link>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            {snap.topPicks.map((p: any) => (
              <div key={p.symbol} className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-5">
                <div className="flex items-start justify-between">
                  <div>
                    <div className="font-display text-lg font-semibold">{p.symbol}</div>
                    <div className="mt-0.5 text-xs text-muted-foreground">{p.name}</div>
                  </div>
                  <div className="text-right">
                    <div className="font-mono text-2xl font-bold text-gradient">{p.conviction}</div>
                    <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground">conviction</div>
                  </div>
                </div>
                <div className="mt-3 text-[11px] text-muted-foreground">
                  {p.sector}{p.aim_target_pct ? ` · target +${Math.round(p.aim_target_pct)}%` : ""}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* HEATMAP PREVIEW — live */}
      <section className="mx-auto max-w-7xl px-4 py-10">
        <div className="mb-6 flex items-end justify-between">
          <div>
            <div className="text-xs font-mono uppercase tracking-wider text-primary">Sector Sync Heatmap</div>
            <h2 className="mt-1 font-display text-2xl font-bold">Hottest synchronized sectors right now</h2>
          </div>
          <Link to="/sectors" className="text-sm text-primary hover:underline">View all →</Link>
        </div>
        {!snap ? (
          <div className="flex items-center justify-center gap-2 rounded-xl glass p-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading live sector scores…
          </div>
        ) : snap.topSectors?.length ? (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
            {snap.topSectors.map((s: any) => {
              const intensity = Math.min(1, s.syncScore / 100);
              return (
                <Link to="/sectors/$sectorId" params={{ sectorId: s.id }} key={s.id}
                  className="group rounded-xl border border-border p-4 transition hover:scale-[1.02]"
                  style={{ background: `linear-gradient(135deg, oklch(0.78 0.18 195 / ${intensity * 0.25}), oklch(0.70 0.22 295 / ${intensity * 0.18}))` }}>
                  <div className="text-sm font-semibold">{s.name}</div>
                  <div className="mt-3 font-mono text-2xl font-bold text-gradient">{s.syncScore}</div>
                  <div className="mt-1 text-[11px] text-muted-foreground">{s.basingCount}/{s.totalStocks} basing on weekly</div>
                </Link>
              );
            })}
          </div>
        ) : (
          <div className="rounded-xl glass p-10 text-center text-sm text-muted-foreground">
            No sector data yet — the heatmap fills in after the first live scan (dashboard → Run agents).
          </div>
        )}
      </section>

      {/* TOP RANKED — live */}
      <section className="mx-auto max-w-7xl px-4 py-20">
        <div className="mb-6 flex items-end justify-between">
          <div>
            <div className="text-xs font-mono uppercase tracking-wider text-primary">Master AI Conviction</div>
            <h2 className="mt-1 font-display text-2xl font-bold">Top swing setups from the latest scan</h2>
          </div>
          <Link to="/dashboard" className="text-sm text-primary hover:underline">Full terminal →</Link>
        </div>
        {snap?.topRanked?.length ? (
          <div className="overflow-hidden rounded-xl glass">
            <table className="w-full text-sm">
              <thead className="border-b border-border bg-card/40 text-xs font-mono uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="px-4 py-3 text-left">Symbol</th>
                  <th className="px-4 py-3 text-left">Sector</th>
                  <th className="px-4 py-3 text-right">Monthly</th>
                  <th className="px-4 py-3 text-right">Weekly</th>
                  <th className="px-4 py-3 text-right">RS</th>
                  <th className="px-4 py-3 text-right">Swing</th>
                </tr>
              </thead>
              <tbody>
                {snap.topRanked.map((s: any) => (
                  <tr key={s.symbol} className="border-b border-border/50 transition hover:bg-secondary/40">
                    <td className="px-4 py-3 font-mono font-semibold">{s.symbol}</td>
                    <td className="px-4 py-3 text-muted-foreground">{s.sector}</td>
                    <td className="px-4 py-3 text-right font-mono">{s.monthly_score}</td>
                    <td className="px-4 py-3 text-right font-mono">{s.weekly_score}</td>
                    <td className={`px-4 py-3 text-right font-mono ${(s.rs_score ?? 50) >= 50 ? "text-success" : "text-destructive"}`}>{(s.rs_score ?? 50) - 50 >= 0 ? "+" : ""}{(s.rs_score ?? 50) - 50}</td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-gradient">{s.swing_score}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="rounded-xl glass p-10 text-center text-sm text-muted-foreground">
            Rankings appear here after the first live scan — open the dashboard and hit <span className="font-semibold text-primary">Run agents</span>.
          </div>
        )}
      </section>

      <footer className="border-t border-border py-10">
        <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-4 px-4 text-xs text-muted-foreground md:flex-row">
          <div className="flex items-center gap-2"><Activity className="h-3 w-3 text-primary" /> TrendMatrix AI · For swing & positional trading on NSE/BSE</div>
          <div className="font-mono">live data · scheduled scans 9:15 AM & 4:15 PM IST</div>
        </div>
      </footer>
    </div>
  );
}
