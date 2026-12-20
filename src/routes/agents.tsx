import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { SiteNav } from "@/components/SiteNav";
import { PinPrompt, useChatPinUnlocked } from "@/components/PinGate";
import { getAgentChat, sendAgentChat, backtestWeekly, getLatestDeliberation } from "@/lib/market.functions";
import { ChevronRight, Cpu, CheckCircle2, XCircle, MessageSquare, Send, Loader2, Sparkles } from "lucide-react";

export const Route = createFileRoute("/agents")({ component: AgentsPage,
  head: () => ({ meta: [
    { title: "AI Agent Flow · TrendMatrix AI" },
    { name: "description", content: "Review the latest NSE/BSE stock debate from TrendMatrix AI’s specialist and Master agents." },
    { property: "og:title", content: "AI Agent Flow · TrendMatrix AI" },
    { property: "og:description", content: "See specialist opinions and Master decisions from the latest Indian stock scan." },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary" },
  ] }),
});

// The real pipeline stages. Status and opinions below come from the live
// deliberation record — no synthetic counters.
const AGENTS = [
  { id: "data", name: "Live Market Data AI" },
  { id: "sector", name: "Sector Sync AI" },
  { id: "monthly", name: "Monthly Trend AI" },
  { id: "weekly", name: "Weekly Consolidation AI" },
  { id: "history", name: "Historical Pattern AI" },
  { id: "fundamental", name: "Fundamental Validation AI" },
  { id: "macro", name: "Macro / News AI" },
  { id: "master", name: "Master Conviction AI" },
] as const;

const ROLE: Record<string, string> = {
  data: "Pulls live daily OHLCV for every NSE/BSE stock and sector ETF from Yahoo Finance, then builds a breakout shortlist.",
  sector: "AI agent: judges whether the stock's sector is genuinely leading.",
  monthly: "AI agent: judges strength and maturity of the monthly uptrend.",
  weekly: "AI agent: judges base quality and whether the breakout is clean.",
  history: "AI agent: compares the setup with your training charts and journal lessons.",
  fundamental: "AI agent: checks price-quality, liquidity and momentum health.",
  macro: "AI agent: checks whether the market regime supports new long entries.",
  master: "AI agent: reads every specialist opinion and makes the final, accountable call — max 3 picks, conviction 75+, never a filler pick.",
};

function isCreditExhaustion(value: unknown) {
  return /\b402\b|payment[_ ]required|not enough credits|insufficient credits|top_up/i.test(String(value ?? ""));
}

function readableAgentError(value: unknown) {
  if (isCreditExhaustion(value)) {
    return "AI analysis is paused because workspace AI credits are exhausted. No AI opinion was generated for this scan.";
  }
  return String(value ?? "The AI request failed.");
}

function AgentsPage() {
  return (
    <div className="min-h-screen">
      <SiteNav />
      <Agents />
    </div>
  );
}


function Agents() {
  const fetchDelib = useServerFn(getLatestDeliberation);
  const [d, setD] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    fetchDelib()
      .then(setD)
      .catch((e) => setLoadError(String(e?.message ?? e)))
      .finally(() => setLoading(false));
  }, []);
  const statusFor = (id: string) => {
    if (loading) return { label: "loading", tone: "border-border text-muted-foreground" };
    if (loadError) return { label: "load error", tone: "border-destructive/40 bg-destructive/10 text-destructive" };
    if (!d) return { label: "no scan yet", tone: "border-border text-muted-foreground" };
    if (d.error) return { label: isCreditExhaustion(d.error) ? "credits needed" : "failed", tone: "border-destructive/40 bg-destructive/10 text-destructive" };
    if (id === "data") return { label: "live data", tone: "border-success/40 bg-success/10 text-success" };
    if (id === "master") {
      return d.master
        ? { label: "completed", tone: "border-success/40 bg-success/10 text-success" }
        : { label: "not run", tone: "border-border text-muted-foreground" };
    }
    const specialist = d.specialists?.[id];
    if (specialist?.error) return { label: isCreditExhaustion(specialist.error) ? "credits needed" : "failed", tone: "border-destructive/40 bg-destructive/10 text-destructive" };
    if (specialist) return { label: "completed", tone: "border-success/40 bg-success/10 text-success" };
    return { label: d.skipped ? "not run" : "no result", tone: "border-border text-muted-foreground" };
  };
  const view = (id: string) => {
    if (!d) return { summary: loadError ? `Could not load the latest scan: ${readableAgentError(loadError)}` : "", accepted: [] as string[], rejected: [] as string[] };
    if (id === "data") return {
      summary: `Scanned ${d.scanned ?? "?"} instruments; ${d.shortlist?.length ?? 0} in the breakout entry window.`,
      accepted: d.shortlist ?? [], rejected: [] as string[] };
    if (id === "master") {
      const ds = d.master?.decisions ?? [];
      return { summary: d.master?.summary ?? (d.error ? readableAgentError(d.error) : d.skipped ?? ""),
        accepted: ds.filter((x: any) => x.approve).map((x: any) => `${x.symbol} ${x.conviction}: ${x.thesis}`),
        rejected: ds.filter((x: any) => !x.approve).map((x: any) => `${x.symbol}: ${x.key_risk}`) };
    }
    const sp = d.specialists?.[id];
    if (!sp) return { summary: d.error ? `Unavailable: ${readableAgentError(d.error)}` : d.skipped ?? "", accepted: [], rejected: [] };
    return { summary: sp.error ? `Unavailable: ${readableAgentError(sp.error)}` : sp.summary,
      accepted: sp.opinions.filter((o: any) => o.verdict === "bullish").map((o: any) => `${o.symbol} ${Math.round(o.score)}: ${o.reasoning}`),
      rejected: sp.opinions.filter((o: any) => o.verdict !== "bullish").map((o: any) => `${o.symbol} (${o.verdict}): ${o.reasoning}`) };
  };
  return (
    <div className="min-h-screen">
      <div className="mx-auto max-w-7xl px-4 py-8">
        
        <div className="mb-6">
          <div className="text-xs font-mono uppercase tracking-wider text-primary">Multi-Agent Workflow</div>
          <h1 className="mt-1 font-display text-3xl font-bold">8 specialized AI agents · sequential conviction pipeline</h1>
          <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
            Live data builds a shortlist; six specialist AI agents debate it independently, and the Master AI makes the final call. Below is what each agent actually said on the latest scan.
          </p>
        </div>

        <div className="space-y-3">
          {AGENTS.map((a, i) => {
            const r = view(a.id);
            const status = statusFor(a.id);
            return (
              <div key={a.id} className="relative rounded-xl glass p-5">
                <div className="flex flex-wrap items-start gap-4">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--gradient-primary)] glow">
                    <Cpu className="h-5 w-5 text-primary-foreground" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="text-xs font-mono uppercase tracking-wider text-muted-foreground">Agent {i + 1}</div>
                      <h3 className="text-lg font-semibold">{a.name}</h3>
                      <span className={`rounded-full border px-2 py-0.5 text-[10px] font-mono uppercase ${status.tone}`}>{status.label}</span>
                    </div>
                    <p className="mt-2 text-sm text-muted-foreground">{ROLE[a.id]}</p>
                    {r.summary && <p className="mt-1 text-sm">{r.summary}</p>}
                    {d?.at && <div className="mt-1 text-[10px] font-mono text-muted-foreground">Last debate {new Date(d.at).toLocaleString()}</div>}
                    <div className="mt-3 grid gap-3 md:grid-cols-2">
                      <div>
                        <div className="mb-1 flex items-center gap-1 text-[11px] font-mono uppercase text-success">
                          <CheckCircle2 className="h-3 w-3" /> Accepted
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {r.accepted.length === 0 && <span className="text-xs text-muted-foreground">—</span>}
                          {r.accepted.map((x: string) => (
                            <span key={x} className="rounded-md border border-success/30 bg-success/5 px-2 py-0.5 text-xs">{x}</span>
                          ))}
                        </div>
                      </div>
                      <div>
                        <div className="mb-1 flex items-center gap-1 text-[11px] font-mono uppercase text-destructive">
                          <XCircle className="h-3 w-3" /> Rejected
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {r.rejected.length === 0 && <span className="text-xs text-muted-foreground">—</span>}
                          {r.rejected.map((x: string) => (
                            <span key={x} className="rounded-md border border-destructive/30 bg-destructive/5 px-2 py-0.5 text-xs">{x}</span>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                {i < AGENTS.length - 1 && (
                  <div className="absolute -bottom-3 left-9 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-card border border-border">
                    <ChevronRight className="h-3 w-3 rotate-90 text-primary" />
                  </div>
                )}
                {a.id === "weekly" && <WeeklyBacktest />}
                <AgentChat agent={a.id === "weekly" ? "weekly_consolidation" : a.id} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function AgentChat({ agent }: { agent: string }) {
  const fetchChat = useServerFn(getAgentChat);
  const send = useServerFn(sendAgentChat);
  const { ok, ready, setOk } = useChatPinUnlocked();
  const [open, setOpen] = useState(false);

  const [msgs, setMsgs] = useState<{ role: string; message: string; created_at: string }[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  async function load() {
    try {
      const rows = await fetchChat({ data: { agent } });
      setMsgs((rows as any[]).filter((r) => r.role === "user" || r.role === "assistant" || r.role === "rule"));
      setError(null);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }
  useEffect(() => { if (open && ok) load(); }, [open, ok]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs]);

  async function submit() {
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await send({ data: { agent, message: text.trim() } });
      setText("");
      await load();
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally { setBusy(false); }
  }

  return (
    <div className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <button onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between text-left text-xs font-semibold text-primary">
        <span className="inline-flex items-center gap-2"><MessageSquare className="h-3.5 w-3.5" /> Coach this agent (chat)</span>
        <span className="text-[10px] font-mono text-muted-foreground">{open ? "hide" : "open"}</span>
      </button>
      {open && ready && !ok && (
        <div className="mt-3">
          <PinPrompt label="Enter the access PIN to chat with and coach this agent." onUnlock={() => setOk(true)} />
        </div>
      )}
      {open && ok && (
        <div className="mt-3">

          <div className="max-h-64 space-y-2 overflow-y-auto rounded-md bg-card/40 p-2">
            {msgs.length === 0 && (
              <div className="p-3 text-center text-[11px] text-muted-foreground">
                Tell the agent what it got wrong. Example: "You missed ADANIPORTS — long flat base 1500–1600 with breakout at 1600. Increase weight on long bases."
              </div>
            )}
            {msgs.map((m, idx) => (
              <div key={idx}
                className={`rounded-md px-2 py-1.5 text-xs ${
                  m.role === "user" ? "ml-6 bg-primary/15 text-foreground"
                  : m.role === "rule" ? "border border-success/40 bg-success/10 text-success"
                  : "mr-6 bg-secondary text-foreground"}`}>
                <div className="text-[9px] font-mono uppercase opacity-60">{m.role === "rule" ? "saved rule" : m.role}</div>
                <div className="mt-0.5 whitespace-pre-wrap">{m.message}</div>
              </div>
            ))}
            <div ref={endRef} />
          </div>
          {error && <p role="alert" className="mt-2 text-xs text-destructive">Agent reply failed: {readableAgentError(error)}</p>}
          <div className="mt-2 flex gap-2">
            <input value={text} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !busy) submit(); }}
              placeholder="Tell the agent a mistake or new rule…"
              className="flex-1 rounded-md border border-border bg-card px-3 py-1.5 text-xs" />
            <button onClick={submit} disabled={busy || !text.trim()}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--gradient-primary)] px-3 py-1.5 text-xs font-semibold !text-white disabled:opacity-50">
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
              Send
            </button>
          </div>
          <div className="mt-1 flex items-center gap-1 text-[10px] text-muted-foreground">
            <Sparkles className="h-3 w-3 text-primary" /> Each AI reply that ends with <code className="font-mono">RULE: ...</code> is auto-saved and applied on the next scan.
          </div>
        </div>
      )}
    </div>
  );
}

function WeeklyBacktest() {
  const run = useServerFn(backtestWeekly);
  const [open, setOpen] = useState(false);
  const [threshold, setThreshold] = useState(70);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>(null);

  async function go() {
    setBusy(true);
    try { setResult(await run({ data: { threshold } })); }
    finally { setBusy(false); }
  }

  return (
    <div className="mt-4 rounded-lg border border-violet-400/30 bg-violet-400/5 p-3">
      <button onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between text-left text-xs font-semibold text-violet-300">
        <span className="inline-flex items-center gap-2"><Sparkles className="h-3.5 w-3.5" /> Backtest weekly detector on training library</span>
        <span className="text-[10px] font-mono text-muted-foreground">{open ? "hide" : "open"}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-3">
          <div className="flex items-center gap-2 text-xs">
            <label className="text-muted-foreground">Threshold</label>
            <input type="number" min={40} max={95} value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value) || 70)}
              className="w-20 rounded-md border border-border bg-card px-2 py-1 text-xs" />
            <button onClick={go} disabled={busy}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--gradient-primary)] px-3 py-1.5 text-xs font-semibold !text-white disabled:opacity-50">
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
              Run backtest
            </button>
            <span className="text-[10px] text-muted-foreground">Includes successful + failed (removed) picks.</span>
          </div>

          {result && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2 text-xs md:grid-cols-4">
                <Metric label="Examples" value={result.total} />
                <Metric label="Precision" value={`${(result.precision * 100).toFixed(0)}%`} />
                <Metric label="Recall" value={`${(result.recall * 100).toFixed(0)}%`} />
                <Metric label="Accuracy" value={`${(result.accuracy * 100).toFixed(0)}%`} />
              </div>
              <div className="grid grid-cols-4 gap-2 text-[10px] font-mono text-muted-foreground">
                <span>TP {result.tp}</span><span>FP {result.fp}</span>
                <span>FN {result.fn}</span><span>TN {result.tn}</span>
              </div>
              <div className="rounded-md border border-success/30 bg-success/5 p-2">
                <div className="text-[10px] font-mono uppercase text-success">Recommendations</div>
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs">
                  {result.recommendations.map((r: string, i: number) => <li key={i}>{r}</li>)}
                </ul>
              </div>
              <div className="max-h-48 overflow-y-auto rounded-md border border-border">
                <table className="w-full text-left text-[11px]">
                  <thead className="bg-secondary/40 text-[10px] font-mono uppercase text-muted-foreground">
                    <tr><th className="p-1.5">Symbol</th><th className="p-1.5">Label</th><th className="p-1.5">Score</th><th className="p-1.5">Pred</th><th className="p-1.5"></th></tr>
                  </thead>
                  <tbody>
                    {result.rows.map((r: any, i: number) => (
                      <tr key={i} className="border-t border-border/50">
                        <td className="p-1.5 font-semibold">{r.symbol}</td>
                        <td className="p-1.5 text-muted-foreground">{r.label}</td>
                        <td className="p-1.5 font-mono">{r.weekly_score}</td>
                        <td className="p-1.5">{r.predicted_breakout ? "✓" : "—"}</td>
                        <td className={`p-1.5 ${r.correct ? "text-success" : "text-destructive"}`}>{r.correct ? "ok" : "miss"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-md border border-border bg-card/40 p-2">
      <div className="text-[10px] font-mono uppercase text-muted-foreground">{label}</div>
      <div className="text-base font-bold">{value}</div>
    </div>
  );
}
