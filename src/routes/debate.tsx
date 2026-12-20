import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { SiteNav } from "@/components/SiteNav";
import {
  getDeliberation,
  type DeliberationView,
  type DeliberationSpecialist,
  type DeliberationDecision,
  type DeliberationOpinion,
} from "@/lib/market.functions";
import { Scale, Bot, CheckCircle2, XCircle, TrendingUp, Minus, TrendingDown, Loader2 } from "lucide-react";

export const Route = createFileRoute("/debate")({
  component: DebatePage,
  head: () => ({ meta: [
    { title: "AI Debate Room · TrendMatrix AI" },
    { name: "description", content: "Watch the specialist AI agents debate every candidate and see exactly why the Master agent approved or rejected each pick." },
    { property: "og:title", content: "AI Debate Room · TrendMatrix AI" },
    { property: "og:description", content: "The full deliberation transcript between the specialist agents and the Master Conviction agent." },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary" },
  ] }),
});

const SPECIALIST_META: Record<string, { label: string; blurb: string }> = {
  sector:      { label: "Sector Strategist",    blurb: "Is the stock riding a leading sector?" },
  monthly:     { label: "Monthly Trend Analyst", blurb: "6-month trend quality and EMA structure." },
  weekly:      { label: "Weekly Structure",      blurb: "Base quality, range position, breakouts." },
  history:     { label: "Pattern Historian",     blurb: "How similar setups resolved in the past." },
  fundamental: { label: "Fundamentals Analyst",  blurb: "Earnings quality, debt and liquidity." },
  macro:       { label: "Macro Sentinel",        blurb: "Does the global regime support longs?" },
};

function fmtIST(s: string | null) {
  if (!s) return "—";
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return "—";
  return d.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }) + " IST";
}

function ScoreBar({ score, tone }: { score: number; tone: "bull" | "flat" | "bear" | "muted" }) {
  const w = Math.max(2, Math.min(100, Math.round(score)));
  const color = tone === "bull" ? "bg-emerald-500" : tone === "bear" ? "bg-rose-500" : tone === "flat" ? "bg-amber-500" : "bg-slate-400";
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${w}%` }} />
      </div>
      <span className="w-8 text-right text-xs tabular-nums text-muted-foreground">{Math.round(score)}</span>
    </div>
  );
}

function VerdictBadge({ verdict }: { verdict: DeliberationOpinion["verdict"] }) {
  const map = {
    bullish: { cls: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20", icon: TrendingUp, text: "Bullish" },
    neutral: { cls: "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20", icon: Minus, text: "Neutral" },
    bearish: { cls: "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20", icon: TrendingDown, text: "Bearish" },
  } as const;
  const v = map[verdict] ?? map.neutral;
  const Icon = v.icon;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${v.cls}`}>
      <Icon className="h-3 w-3" /> {v.text}
    </span>
  );
}

function OpinionRow({ o, name }: { o: DeliberationOpinion; name: string }) {
  return (
    <div className="rounded-lg border border-border/60 bg-background/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold">{o.symbol} <span className="font-normal text-muted-foreground">· {name}</span></div>
        </div>
        <div className="flex items-center gap-3">
          <VerdictBadge verdict={o.verdict} />
          <ScoreBar score={o.score} tone={o.verdict === "bullish" ? "bull" : o.verdict === "bearish" ? "bear" : "flat"} />
        </div>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{o.reasoning}</p>
    </div>
  );
}

function SpecialistCard({ id, s, names }: { id: string; s: DeliberationSpecialist; names: Record<string, string> }) {
  const meta = SPECIALIST_META[id] ?? { label: id.replace(/_/g, " "), blurb: "" };
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border/60 bg-card/40 p-4">
      <header className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <Bot className="h-4.5 w-4.5" />
        </div>
        <div>
          <h3 className="font-display text-sm font-semibold leading-tight">{meta.label}</h3>
          <p className="text-xs text-muted-foreground">{meta.blurb}</p>
        </div>
      </header>
      {s.error ? (
        <p className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-500">Unavailable — {s.error}</p>
      ) : (
        <>
          {s.summary && <p className="text-xs italic leading-relaxed text-foreground/80">“{s.summary}”</p>}
          <div className="space-y-2">
            {(s.opinions ?? []).map((o) => (
              <OpinionRow key={o.symbol} o={o} name={names[o.symbol] ?? o.symbol} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function DecisionCard({ d, name, picked }: { d: DeliberationDecision; name: string; picked: boolean }) {
  return (
    <div className={`rounded-xl border p-4 ${picked ? "border-emerald-500/30 bg-emerald-500/5" : "border-border/60 bg-card/30"}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-display text-base font-semibold">
            {d.symbol} <span className="text-sm font-normal text-muted-foreground">· {name}</span>
          </div>
          <div className="mt-1 flex items-center gap-3">
            {picked ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" /> APPROVED
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/10 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                <XCircle className="h-3.5 w-3.5" /> Rejected
              </span>
            )}
            <ScoreBar score={d.conviction} tone={picked ? "bull" : "muted"} />
          </div>
        </div>
        {picked && (
          <div className="flex gap-4 text-right">
            <div>
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Target</div>
              <div className="font-display text-lg font-semibold text-emerald-600 dark:text-emerald-400">+{Math.round(d.aim_target_pct || 10)}%</div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Stop loss</div>
              <div className="font-display text-lg font-semibold text-rose-500">₹{Number(d.stop_loss ?? 0).toFixed(2)}</div>
            </div>
          </div>
        )}
      </div>
      {picked ? (
        <div className="mt-3 space-y-1.5 text-xs leading-relaxed">
          <p><span className="font-semibold text-foreground/80">Thesis: </span><span className="text-muted-foreground">{d.thesis}</span></p>
          <p><span className="font-semibold text-foreground/80">Key risk: </span><span className="text-muted-foreground">{d.key_risk}</span></p>
        </div>
      ) : (
        <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{d.thesis || "Did not meet the strong-conviction bar."}</p>
      )}
    </div>
  );
}

function DebatePage() {
  const fetchDebate = useServerFn(getDeliberation);
  const [data, setData] = useState<DeliberationView | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchDebate().then(setData).catch(() => setData(null)).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const specialists = Object.entries(data?.specialists ?? {});
  const decisions = data?.master?.decisions ?? [];
  const approvedSymbols = new Set(data?.picked ?? []);
  const approved = decisions.filter((d) => d.approve).sort((a, b) => b.conviction - a.conviction);
  const rejected = decisions.filter((d) => !d.approve).sort((a, b) => b.conviction - a.conviction);

  return (
    <div className="min-h-screen">
      <SiteNav />
      <div className="mx-auto max-w-7xl space-y-8 px-4 py-8">
        {/* Header */}
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-3xl font-bold tracking-tight">AI Debate Room</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              Every specialist agent argues its case, then the Master Conviction agent makes the final,
              accountable call. Only setups it approves with 75+ conviction become Top Picks.
            </p>
          </div>
          {data?.at && (
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">{fmtIST(data.at)}</span>
              {data.model && <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">Model · {data.model}</span>}
              {data.scanned != null && <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">{data.scanned} stocks scanned</span>}
              {data.shortlist.length > 0 && <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">{data.shortlist.length} candidates debated</span>}
            </div>
          )}
        </header>

        {loading && (
          <div className="flex items-center justify-center gap-2 py-24 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" /> Loading the debate…
          </div>
        )}

        {!loading && !data?.at && (
          <div className="rounded-xl glass p-10 text-center text-sm text-muted-foreground">
            No debate recorded yet. The transcript appears here right after the next scan —
            scheduled weekdays at 9:15 AM and 4:15 PM IST.
          </div>
        )}

        {!loading && data?.error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-4 text-sm text-rose-500">
            The last deliberation failed: {data.error}. The agents will retry on the next scan.
          </div>
        )}

        {/* Master verdict */}
        {!loading && data?.master && (
          <section className="space-y-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                <Scale className="h-5 w-5" />
              </div>
              <div>
                <h2 className="font-display text-xl font-semibold">Master Conviction Agent</h2>
                <p className="text-xs text-muted-foreground">Final verdict after reading every specialist opinion</p>
              </div>
            </div>
            <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
              <p className="text-sm leading-relaxed">{data.master.summary}</p>
            </div>

            {approved.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                  Approved picks ({approved.length})
                </h3>
                {approved.map((d) => (
                  <DecisionCard key={d.symbol} d={d} name={data.names[d.symbol] ?? d.symbol} picked={approvedSymbols.has(d.symbol)} />
                ))}
              </div>
            )}

            {rejected.length > 0 && (
              <div className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Rejected ({rejected.length})
                </h3>
                <div className="grid gap-3 md:grid-cols-2">
                  {rejected.map((d) => (
                    <DecisionCard key={d.symbol} d={d} name={data.names[d.symbol] ?? d.symbol} picked={false} />
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Specialist debate */}
        {specialists.length > 0 && (
          <section className="space-y-4">
            <div>
              <h2 className="font-display text-xl font-semibold">Specialist Opinions</h2>
              <p className="text-xs text-muted-foreground">Each agent scores every candidate from its own discipline — 0 to 100</p>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              {specialists.map(([id, s]) => (
                <SpecialistCard key={id} id={id} s={s} names={data!.names} />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
