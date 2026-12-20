import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { SiteNav } from "@/components/SiteNav";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import {
  getDeliberation,
  type DeliberationView,
  type DeliberationSpecialist,
  type DeliberationDecision,
  type DeliberationOpinion,
} from "@/lib/market.functions";
import {
  getDebateState,
  postDebateMessage,
  runDebateTurn,
  kickoffDebate,
  resetDebate,
} from "@/lib/debate.functions";
import { PERSONAS, type DebateMessage } from "@/lib/debate.shared";
import {
  Scale, Bot, CheckCircle2, XCircle, TrendingUp, Minus, TrendingDown, Loader2,
  Send, RotateCcw, MessageSquare, ChevronDown,
} from "lucide-react";

export const Route = createFileRoute("/debate")({
  component: DebatePage,
  head: () => ({ meta: [
    { title: "Live AI Debate Room · TrendMatrix AI" },
    { name: "description", content: "A live debate room where the specialist AI agents discuss today's picks — drop in your own opinions and ask them doubts about their choices." },
    { property: "og:title", content: "Live AI Debate Room · TrendMatrix AI" },
    { property: "og:description", content: "Talk back to the AI panel: ask doubts about their picks, challenge their conviction scores, and watch them respond live." },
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

function fmtClock(s: string) {
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

// ------------------------------------------------------------------ chat

function TypingDots() {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:0ms]" />
      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:150ms]" />
      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:300ms]" />
    </span>
  );
}

function ChatMessage({ m }: { m: DebateMessage }) {
  const persona = PERSONAS[m.speaker] ?? PERSONAS.system;
  const isUser = m.speaker === "user";
  const isSystem = m.speaker === "system";

  if (isSystem) {
    return (
      <div className="py-1 text-center text-[11px] italic text-muted-foreground/70">{m.content}</div>
    );
  }

  return (
    <div className={`flex items-start gap-2.5 ${isUser ? "flex-row-reverse" : ""}`}>
      <div
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white shadow-sm"
        style={{ backgroundColor: persona.color }}
        title={persona.name}
      >
        {persona.initial}
      </div>
      <div className={`max-w-[82%] md:max-w-[72%] ${isUser ? "items-end text-right" : ""}`}>
        <div className={`mb-1 flex items-center gap-2 text-[11px] text-muted-foreground ${isUser ? "justify-end" : ""}`}>
          <span className="font-semibold text-foreground/70">{persona.name}</span>
          <span>{fmtClock(m.created_at)}</span>
        </div>
        <div
          className={
            isUser
              ? "rounded-2xl rounded-tr-md bg-primary px-4 py-2.5 text-left text-sm leading-relaxed text-primary-foreground"
              : `rounded-2xl rounded-tl-md border px-4 py-2.5 text-sm leading-relaxed ${
                  m.speaker === "master"
                    ? "border-[#6366f1]/40 bg-[#6366f1]/[0.06] shadow-sm"
                    : "border-border/60 bg-card/60"
                }`
          }
        >
          <p className="whitespace-pre-wrap break-words">{m.content}</p>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------- board components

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

// -------------------------------------------------------------- main page

function DebatePage() {
  // live room state
  const fetchState = useServerFn(getDebateState);
  const postFn = useServerFn(postDebateMessage);
  const turnFn = useServerFn(runDebateTurn);
  const kickoffFn = useServerFn(kickoffDebate);
  const resetFn = useServerFn(resetDebate);

  const [messages, setMessages] = useState<DebateMessage[]>([]);
  const [generating, setGenerating] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [optimistic, setOptimistic] = useState<DebateMessage[]>([]);
  const kickedRef = useRef(false);
  const loopRef = useRef(false);
  const generatingRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // decision board (last scan deliberation)
  const fetchDebate = useServerFn(getDeliberation);
  const [data, setData] = useState<DeliberationView | null>(null);

  const refresh = useCallback(async () => {
    try {
      const st = await fetchState();
      setMessages(st.messages ?? []);
      setGenerating(st.mode !== "idle");
      generatingRef.current = st.mode !== "idle";
      return st;
    } catch {
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drive the debate one turn at a time until the round completes. Each turn
  // is a short server call that generates one panelist message — paced for
  // the AI key's rate limit and live for the room.
  const driveTurns = useCallback(async () => {
    if (loopRef.current) return;
    loopRef.current = true;
    try {
      for (let i = 0; i < 80; i++) {
        const r = await turnFn();
        await refresh();
        if (r?.done) break;
        await new Promise((res) => setTimeout(res, 2000));
      }
    } catch {
      // room state recovers on the next poll / turn
    } finally {
      loopRef.current = false;
      refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // initial load + polling (live updates while the panel speaks)
  useEffect(() => {
    refresh().then((st) => {
      if (!st) return;
      if (st.messages.length === 0 && st.mode === "idle" && !kickedRef.current) {
        kickedRef.current = true;
        kickoffFn().catch(() => {}).then(() => { refresh(); driveTurns(); });
      } else if (st.mode !== "idle") {
        // a round was already queued (e.g. reopened tab) — keep it moving
        driveTurns();
      }
    });
    fetchDebate().then(setData).catch(() => setData(null));
    // Adaptive polling: fast while the panel is speaking (live feel), slow when
    // the room is idle — this used to hammer the server every 3s forever.
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        try {
          const st = await fetchState();
          setMessages(st.messages ?? []);
          setGenerating(st.mode !== "idle");
        } catch { /* retry next tick */ }
      }
      const delay = generatingRef.current ? 4_000 : 12_000;
      setTimeout(tick, delay);
    };
    setTimeout(tick, 2_000);
    return () => { stopped = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // keep the room scrolled to the newest message
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, optimistic.length, generating]);

  const allMessages = [...messages, ...optimistic];

  async function onSend() {
    const text = draft.trim();
    if (!text || sending) return;
    setDraft("");
    setSending(true);
    const tempId = -Date.now();
    setOptimistic((prev) => [...prev, {
      id: tempId, session_id: "local", speaker: "user",
      content: text, reply_to: null, meta: null,
      created_at: new Date().toISOString(),
    }]);
    try {
      await postFn({ data: { text } });
      await refresh();
      setOptimistic((prev) => prev.filter((m) => m.id !== tempId));
      // the panel's replies generate turn-by-turn (visible live in the room)
      driveTurns();
    } catch {
      // leave the optimistic message visible so the user can copy/retry
    } finally {
      setSending(false);
      refresh();
    }
  }

  async function onStart() {
    setSending(true);
    try {
      await kickoffFn();
      await refresh();
      driveTurns();
    } finally {
      setSending(false);
    }
  }

  async function onReset() {
    if (sending) return;
    setSending(true);
    try {
      await resetFn();
      setOptimistic([]);
      kickedRef.current = false;
      await refresh();
    } finally {
      setSending(false);
    }
  }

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
            <h1 className="font-display text-3xl font-bold tracking-tight">Live AI Debate Room</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              The specialist agents debate today's picks in real time — and so can you.
              Drop in your opinion, or ask them directly why they picked what they picked.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {generating ? (
              <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                </span>
                Panel is live
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 rounded-full border border-border/60 px-3 py-1 text-xs text-muted-foreground">
                <MessageSquare className="h-3.5 w-3.5" /> Room idle · {messages.length} messages
              </span>
            )}
            <Button variant="outline" size="sm" onClick={onReset} disabled={sending}>
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> New round
            </Button>
          </div>
        </header>

        {/* Chat + sidebar */}
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          {/* Live debate chat */}
          <section className="flex h-[640px] flex-col overflow-hidden rounded-xl border border-border/60 bg-card/40">
            <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-4 py-5 md:px-6">
              {allMessages.length === 0 && !generating && (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                    <Scale className="h-6 w-6" />
                  </div>
                  <p className="max-w-sm text-sm text-muted-foreground">
                    The room is quiet. Start the live debate and watch the panel argue
                    today's picks — then jump in with your own take.
                  </p>
                  <Button onClick={onStart} disabled={sending}>
                    {sending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <MessageSquare className="mr-2 h-4 w-4" />}
                    Start the live debate
                  </Button>
                </div>
              )}
              {allMessages.map((m) => (
                <ChatMessage key={m.id} m={m} />
              ))}
              {generating && (
                <div className="flex items-start gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <Bot className="h-4 w-4" />
                  </div>
                  <div className="rounded-2xl rounded-tl-md border border-border/60 bg-card/60 px-4 py-3">
                    <TypingDots />
                    <span className="ml-2 text-xs text-muted-foreground">the panel is speaking…</span>
                  </div>
                </div>
              )}
            </div>

            {/* Composer */}
            <div className="border-t border-border/60 bg-background/40 p-3 md:p-4">
              <div className="flex items-end gap-2">
                <Textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      onSend();
                    }
                  }}
                  placeholder="Share your opinion, or ask the panel about their picks…"
                  rows={2}
                  className="min-h-[44px] resize-none text-sm"
                />
                <Button onClick={onSend} disabled={sending || !draft.trim()} className="h-[44px] shrink-0">
                  {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  <span className="ml-1.5 hidden sm:inline">Send</span>
                </Button>
              </div>
              <p className="mt-1.5 text-[11px] text-muted-foreground">
                Enter to send · Shift+Enter for a new line · every panelist will respond
              </p>
            </div>
          </section>

          {/* Sidebar */}
          <aside className="space-y-4">
            <div className="rounded-xl border border-border/60 bg-card/40 p-4">
              <h2 className="font-display text-sm font-semibold">The panel</h2>
              <div className="mt-3 space-y-2.5">
                {Object.values(PERSONAS).filter((p) => p.id !== "system").map((p) => (
                  <div key={p.id} className="flex items-start gap-2.5">
                    <div
                      className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[9px] font-bold text-white"
                      style={{ backgroundColor: p.color }}
                    >
                      {p.initial}
                    </div>
                    <div>
                      <div className="text-xs font-semibold leading-tight">{p.name}</div>
                      <div className="text-[11px] leading-snug text-muted-foreground">{p.blurb}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-border/60 bg-card/40 p-4">
              <h2 className="font-display text-sm font-semibold">Today's picks under debate</h2>
              {approved.length > 0 ? (
                <div className="mt-3 space-y-2">
                  {approved.map((d) => (
                    <div key={d.symbol} className="flex items-center justify-between rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2">
                      <div>
                        <div className="text-sm font-semibold">{d.symbol}</div>
                        <div className="text-[11px] text-muted-foreground">{data!.names[d.symbol] ?? ""}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">{d.conviction}/100</div>
                        <div className="text-[10px] text-muted-foreground">conviction</div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground">
                  No approved picks right now — the panel only approves strong-conviction
                  setups (75+). Ask them about it in the room.
                </p>
              )}
            </div>

            <div className="rounded-xl border border-border/60 bg-card/40 p-4 text-[11px] leading-relaxed text-muted-foreground">
              <span className="font-semibold text-foreground/80">How it works: </span>
              the panel reads the live scan data before every turn. Ask about any pick's
              conviction, stop-loss or thesis — or challenge a call and watch them defend
              or revise it. “New round” starts a fresh transcript (old ones are kept).
            </div>
          </aside>
        </div>

        {/* Decision board — the full last-scan deliberation */}
        <section className="space-y-4">
          <details className="group rounded-xl border border-border/60 bg-card/40">
            <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-4">
              <div>
                <h2 className="font-display text-lg font-semibold">Decision board — last scan</h2>
                <p className="text-xs text-muted-foreground">
                  The recorded deliberation: verdict, decision cards and specialist scores
                </p>
              </div>
              <ChevronDown className="h-5 w-5 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>

            <div className="space-y-8 border-t border-border/60 px-5 py-6">
              {data?.at && (
                <div className="flex flex-wrap gap-2 text-xs">
                  <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">{fmtIST(data.at)}</span>
                  {data.model && <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">Model · {data.model}</span>}
                  {data.scanned != null && <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">{data.scanned} stocks scanned</span>}
                  {data.shortlist.length > 0 && <span className="rounded-full border border-border/60 px-3 py-1 text-muted-foreground">{data.shortlist.length} candidates debated</span>}
                </div>
              )}

              {!data?.at && (
                <div className="rounded-xl glass p-8 text-center text-sm text-muted-foreground">
                  No debate recorded yet. The transcript appears here right after the next scan —
                  scheduled weekdays at 9:15 AM and 4:15 PM IST.
                </div>
              )}

              {data?.error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-4 text-sm text-rose-500">
                  The last deliberation failed: {data.error}. The agents will retry on the next scan.
                </div>
              )}

              {data?.master && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                      <Scale className="h-5 w-5" />
                    </div>
                    <div>
                      <h3 className="font-display text-xl font-semibold">Master Conviction Agent</h3>
                      <p className="text-xs text-muted-foreground">Final verdict after reading every specialist opinion</p>
                    </div>
                  </div>
                  <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
                    <p className="text-sm leading-relaxed">{data.master.summary}</p>
                  </div>

                  {approved.length > 0 && (
                    <div className="space-y-3">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                        Approved picks ({approved.length})
                      </h4>
                      {approved.map((d) => (
                        <DecisionCard key={d.symbol} d={d} name={data.names[d.symbol] ?? d.symbol} picked={approvedSymbols.has(d.symbol)} />
                      ))}
                    </div>
                  )}

                  {rejected.length > 0 && (
                    <div className="space-y-3">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Rejected ({rejected.length})
                      </h4>
                      <div className="grid gap-3 md:grid-cols-2">
                        {rejected.map((d) => (
                          <DecisionCard key={d.symbol} d={d} name={data.names[d.symbol] ?? d.symbol} picked={false} />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {specialists.length > 0 && (
                <div className="space-y-4">
                  <div>
                    <h3 className="font-display text-xl font-semibold">Specialist Opinions</h3>
                    <p className="text-xs text-muted-foreground">Each agent scores every candidate from its own discipline — 0 to 100</p>
                  </div>
                  <div className="grid gap-4 lg:grid-cols-2">
                    {specialists.map(([id, s]) => (
                      <SpecialistCard key={id} id={id} s={s} names={data!.names} />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </details>
        </section>
      </div>
    </div>
  );
}
