import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { SiteNav } from "@/components/SiteNav";
import { Ticker } from "@/components/Ticker";
import { getLatestRankings, getQuote, getRecommendations, markPickRead, removePick, runAgents } from "@/lib/market.functions";
import { supabase } from "@/integrations/supabase/client";
import { getUndervaluedRebounds, getReboundExclusions, type ValuePick, type Exclusion } from "@/lib/macro.functions";
import { PinPrompt } from "@/components/PinGate";
import { Sparkles, TrendingUp, Loader2, RefreshCw, ArrowRight, Trash2, Upload, X, BookOpenCheck } from "lucide-react";


export const Route = createFileRoute("/picks")({
  component: Picks,
  head: () => ({ meta: [
    { title: "Top Picks · TrendMatrix AI" },
    { name: "description", content: "Top 5 AI-recommended swing trades from NSE/BSE with full pattern-match conviction." },
    { property: "og:title", content: "Top Picks · TrendMatrix AI" },
    { property: "og:description", content: "Review active Indian swing setups, entry snapshots, specialist opinions, and undervalued candidates." },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary" },
  ] }),
});

type Rec = {
  id: string; symbol: string; name: string | null; sector: string | null;
  ltp: number | null; entry_price: number | null;
  swing_score: number; monthly_score: number; weekly_score: number;
  history_score: number; volume_score: number; rs_score: number;
  tags: string[] | null; reasoning: any;
  status: string; outcome: string | null;
  recommended_at: string; archived_at: string | null; expires_at: string;
};

function formatSnapshotTime(s: string) {
  const date = new Date(s);
  if (!Number.isFinite(date.getTime())) return "time unavailable";
  return `${date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" })} IST`;
}


function timeLeft(expires: string) {
  const ms = new Date(expires).getTime() - Date.now();
  if (ms <= 0) return "expiring";
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  return d > 0 ? `${d}d ${h}h left` : `${h}h left`;
}

function Picks() {
  const fetchRecs = useServerFn(getRecommendations);
  const fetchRankings = useServerFn(getLatestRankings);
  const runAgentsFn = useServerFn(runAgents);
  const [data, setData] = useState<{ active: Rec[]; history: Rec[] } | null>(null);
  const [, setRankings] = useState<any[]>([]); // kept for future use
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const [recs, rk] = await Promise.all([fetchRecs(), fetchRankings()]);
      setData(recs);
      setRankings((rk as any)?.rankings ?? []);
    } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function refresh() {
    setRefreshing(true);
    try { await runAgentsFn({ data: { source: "picks_manual" } }); await load(); }
    finally { setRefreshing(false); }
  }


  return (
    <div className="min-h-screen">
      <SiteNav /><Ticker />
      <div className="mx-auto max-w-7xl px-4 py-8">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="text-xs font-mono uppercase tracking-wider text-primary">Strong AI Recommendations</div>
            <h1 className="mt-1 font-display text-3xl font-bold">Top Picks</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Up to 5 highest-conviction swing setups matching your training patterns. Auto-archived after 7 days.
              <span className="ml-2 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-mono text-primary">
                threshold: swing &ge; 70 (macro &amp; pattern-history info-only)
              </span>
            </p>
          </div>
          <button onClick={refresh} disabled={refreshing}
            className="flex items-center gap-2 rounded-md bg-[var(--gradient-primary)] px-4 py-2 text-sm font-semibold !text-white glow disabled:opacity-60">
            {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            Re-scan now
          </button>
        </div>


        {/* Overall top picks */}
        <section className="mb-10">
          <div className="mb-3 flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-primary" />
            <h2 className="font-display text-lg font-semibold">Overall top picks</h2>
            <span className="rounded-full border border-border px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
              {data?.active.length ?? 0} / 5
            </span>
            <span className="text-[10px] font-mono text-muted-foreground">highest conviction across all sectors</span>
          </div>

          {loading ? (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="h-56 animate-pulse rounded-xl glass" />
              ))}
            </div>
          ) : data && data.active.length === 0 ? (
            <div className="rounded-xl glass p-10 text-center text-sm text-muted-foreground">
              No high-conviction setups right now. The AI is being selective — re-scan to check again.
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {data?.active.map((r) => <PickCard key={r.id} r={r} onRemoved={load} onRead={refresh} />)}
            </div>
          )}
        </section>

        <ValueSection />
        <ExcludedSection />
      </div>
    </div>
  );
}

function ValueSection() {
  const fn = useServerFn(getUndervaluedRebounds);
  const [items, setItems] = useState<ValuePick[] | null>(null);
  useEffect(() => { fn().then(setItems).catch(() => setItems([])); }, []);
  return (
    <section className="mb-10">
      <h2 className="font-display text-lg font-semibold">Undervalued Rebounds</h2>
      <p className="mb-3 text-xs text-muted-foreground">Liquid stocks 18–55% below their 1-year high that are gaining momentum again. Separate from Top Picks and not added to the Journal. Updates every 30 min.</p>
      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        {!items && <div className="h-24 animate-pulse rounded-xl glass" />}
        {items?.length === 0 && <div className="text-sm text-muted-foreground">No stocks match right now.</div>}
        {items?.map((v) => (
          <div key={v.symbol} className="rounded-xl glass p-4">
            <div className="flex justify-between"><span className="font-mono font-bold">{v.symbol}</span><span className="font-mono text-2xl font-bold text-gradient">{v.score}</span></div>
            <div className="text-xs text-muted-foreground">{v.name} · {v.sector}</div>
            <div className="mt-2 font-mono text-lg">₹{v.ltp.toFixed(2)}</div>
            <div className="mt-1 text-xs">{v.why}</div>
          </div>
        ))}
      </div>
    </section>
  );
}



function ExcludedSection() {
  const fn = useServerFn(getReboundExclusions);
  const [items, setItems] = useState<Exclusion[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open && !items) fn().then(setItems).catch(() => setItems([])); }, [open]);
  return (
    <section className="mb-10">
      <button onClick={() => setOpen((v) => !v)} className="font-display text-lg font-semibold hover:text-primary">
        {open ? "▾" : "▸"} Why other fallen stocks were left out
      </button>
      {open && (
        <div className="mt-3 grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {!items && <div className="h-24 animate-pulse rounded-xl glass" />}
          {items?.length === 0 && <div className="text-sm text-muted-foreground">No exclusions.</div>}
          {items?.map((x) => (
            <div key={x.symbol} className="rounded-xl glass p-4">
              <div className="flex justify-between"><span className="font-mono font-bold">{x.symbol}</span><span className="font-mono text-sm">₹{x.ltp.toFixed(2)}</span></div>
              <div className="text-xs text-muted-foreground">{x.name} · {x.sector}</div>
              <ul className="mt-2 list-disc pl-4 text-xs text-destructive">{x.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function PickCard({ r, onRemoved, onRead }: { r: Rec; onRemoved: () => void; onRead: () => void }) {
  const removeFn = useServerFn(removePick);
  const readFn = useServerFn(markPickRead);
  const [reading, setReading] = useState(false);
  const [askPin, setAskPin] = useState<null | "remove" | "read">(null);
  const [showRemove, setShowRemove] = useState(false);
  const [reason, setReason] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const bars: [string, number][] = [
    ["Monthly", r.monthly_score], ["Weekly", r.weekly_score],
    ["Pattern (info)", r.history_score], ["Volume", r.volume_score], ["RS", r.rs_score],
  ];

  function pick(f: File | null) { setFile(f); setPreview(f ? URL.createObjectURL(f) : null); }

  async function submitRemove() {
    if (!reason.trim()) { setErr("Please add a short reason."); return; }
    setBusy(true); setErr(null);
    try {
      let image_path: string | undefined;
      if (file) {
        const ext = file.name.split(".").pop() ?? "png";
        const path = `${crypto.randomUUID()}.${ext}`;
        const up = await supabase.storage.from("training-charts").upload(path, file, { contentType: file.type });
        if (up.error) throw up.error;
        image_path = path;
      }
      await removeFn({ data: { id: r.id, reason: reason.trim(), image_path } });
      setShowRemove(false); setReason(""); setFile(null); setPreview(null);
      if (fileRef.current) fileRef.current.value = "";
      onRemoved();
    } catch (e: any) {
      setErr(e?.message ?? "Failed");
    } finally { setBusy(false); }
  }

  async function doRead() {
    setReading(true);
    try { await readFn({ data: { id: r.id } }); await onRead(); }
    finally { setReading(false); }
  }

  return (
    <div className="rounded-xl glass p-4 transition hover:border-primary/40">
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-base font-bold">{r.symbol}</span>
            <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10px] font-mono uppercase text-success">Active</span>
          </div>
          <div className="text-xs text-muted-foreground">{r.name} · {r.sector}</div>
        </div>
        <div className="text-right">
          <div className="font-mono text-3xl font-bold text-gradient">{r.swing_score}</div>
          <div className="text-[10px] font-mono uppercase text-muted-foreground">conviction</div>
        </div>
      </div>

      <div className="mt-3 flex items-baseline gap-2">
        <span className="font-mono text-xl font-semibold">₹{Number(r.entry_price ?? 0).toFixed(2)}</span>
        <span className="flex items-center gap-1 text-xs text-success"><TrendingUp className="h-3 w-3" /> Entry</span>
        {r.reasoning?.aim_target_pct != null && (
          <span className="rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-[10px] font-mono text-success" title="AI's stretch target — test only, not used in Journal">
            AI aim +{r.reasoning.aim_target_pct}%
          </span>
        )}
        <span className="ml-auto text-[10px] font-mono text-muted-foreground">{timeLeft(r.expires_at)}</span>
      </div>
      <div className="mt-1 text-[10px] font-mono text-muted-foreground">Price snapshot · {formatSnapshotTime(r.recommended_at)}</div>

      <PickChart symbol={r.symbol} entry={Number(r.entry_price ?? 0)} />

      <div className="mt-3 space-y-1.5">
        {bars.map(([k, v]) => (
          <div key={k}>
            <div className="flex items-center justify-between text-[10px] font-mono text-muted-foreground">
              <span>{k}</span><span className="text-foreground">{v}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
              <div className="h-full rounded-full bg-[var(--gradient-primary)]" style={{ width: `${v}%` }} />
            </div>
          </div>
        ))}
      </div>

      {["sector","monthly","weekly","history","fundamental","macro"].some((k) => r.reasoning?.[`ai_${k}`]) && (
        <details className="mt-3 rounded-md border border-border bg-card/40 p-2 text-[11px]">
          <summary className="cursor-pointer font-semibold text-primary">Agent opinions</summary>
          <div className="mt-2 space-y-1.5">
            {["sector","monthly","weekly","history","fundamental","macro"].map((k) => r.reasoning?.[`ai_${k}`] && (
              <div key={k}><span className="font-mono uppercase text-muted-foreground">{k}:</span> {r.reasoning[`ai_${k}`]}</div>
            ))}
            {r.reasoning?.master && <div className="text-foreground"><span className="font-mono uppercase text-primary">master:</span> {r.reasoning.master}</div>}
          </div>
        </details>
      )}

      {(r.tags ?? []).length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1">
          {(r.tags ?? []).slice(0, 4).map((t) => (
            <span key={t} className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-mono text-primary">{t}</span>
          ))}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button onClick={() => setAskPin("remove")}
            className="inline-flex items-center gap-1 rounded-md border border-destructive/40 px-2 py-1 text-[11px] font-semibold text-destructive hover:bg-destructive/10">
            <Trash2 className="h-3 w-3" /> Remove
          </button>
          <button
            onClick={() => setAskPin("read")}
            disabled={reading}
            title="Mark as read — track it from the Journal and scan for new picks"
            className="inline-flex items-center gap-1 rounded-md border border-primary/40 px-2 py-1 text-[11px] font-semibold text-primary hover:bg-primary/10 disabled:opacity-50">
            {reading ? <Loader2 className="h-3 w-3 animate-spin" /> : <BookOpenCheck className="h-3 w-3" />} Read
          </button>
        </div>
        <Link to="/research" className="flex items-center gap-1 text-xs text-primary hover:underline">

          Open in Research <ArrowRight className="h-3 w-3" />
        </Link>
      </div>

      {askPin && (
        <div className="mt-3"><PinPrompt label="Enter the access PIN to change this pick." onUnlock={() => { if (askPin === "remove") setShowRemove(true); else doRead(); setAskPin(null); }} /></div>
      )}

      {showRemove && (
        <div className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
          <div className="mb-2 flex items-center justify-between text-xs font-semibold text-destructive">
            <span>Tell the AI why this pick is wrong</span>
            <button onClick={() => setShowRemove(false)}><X className="h-3 w-3" /></button>
          </div>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
            placeholder="e.g. Base is too loose, breakout is fake, sector is weakening…"
            className="w-full rounded-md border border-border bg-card px-2 py-1.5 text-xs" />
          <label className="mt-2 flex cursor-pointer items-center gap-2 rounded-md border border-dashed border-border bg-card/40 px-2 py-2 text-xs hover:border-primary/40">
            {preview ? (
              <img src={preview} alt="" className="h-12 w-20 rounded object-cover" />
            ) : (
              <><Upload className="h-3 w-3 text-muted-foreground" /><span className="text-muted-foreground">Optional: attach a chart screenshot</span></>
            )}
            <input ref={fileRef} type="file" accept="image/*" className="hidden"
              onChange={(e) => pick(e.target.files?.[0] ?? null)} />
          </label>
          {err && <div className="mt-1 text-[10px] text-destructive">{err}</div>}
          <div className="mt-2 flex justify-end">
            <button onClick={submitRemove} disabled={busy}
              className="inline-flex items-center gap-1 rounded-md bg-destructive px-3 py-1.5 text-[11px] font-semibold !text-white disabled:opacity-50">
              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
              Save & remove
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function PickChart({ symbol, entry }: { symbol: string; entry: number }) {
  const fetchQuote = useServerFn(getQuote);
  const [candles, setCandles] = useState<{ t: number; c: number; h: number; l: number }[] | null>(null);
  const [err, setErr] = useState(false);

  useEffect(() => {
    let alive = true;
    fetchQuote({ data: { symbol } })
      .then((q: any) => { if (alive) setCandles((q?.candles ?? []).slice(-90)); })
      .catch(() => { if (alive) setErr(true); });
    return () => { alive = false; };
  }, [symbol]);

  if (err) return <div className="mt-3 h-24 rounded-md bg-secondary/30 text-[10px] text-muted-foreground flex items-center justify-center">chart unavailable</div>;
  if (!candles) return <div className="mt-3 h-24 animate-pulse rounded-md bg-secondary/40" />;
  if (candles.length < 5) return null;

  const W = 320, H = 96, P = 4;
  const closes = candles.map((c) => c.c);
  const highs = candles.map((c) => c.h);
  const lows = candles.map((c) => c.l);
  const minP = Math.min(...lows, entry);
  const maxP = Math.max(...highs, entry);
  const span = Math.max(0.0001, maxP - minP);
  const x = (i: number) => P + (i / (candles.length - 1)) * (W - 2 * P);
  const y = (p: number) => P + (1 - (p - minP) / span) * (H - 2 * P);

  // Detect consolidation / base on the most recent window: tight range = base
  const winN = Math.min(20, candles.length);
  const winStart = candles.length - winN;
  const winHighs = highs.slice(winStart);
  const winLows = lows.slice(winStart);
  const winHi = Math.max(...winHighs);
  const winLo = Math.min(...winLows);
  const winMid = (winHi + winLo) / 2;
  const rangePct = ((winHi - winLo) / winMid) * 100;
  const isBase = rangePct < 12; // tight range threshold

  const path = closes.map((c, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(c).toFixed(1)}`).join(" ");
  const area = `${path} L${x(closes.length - 1).toFixed(1)},${(H - P).toFixed(1)} L${x(0).toFixed(1)},${(H - P).toFixed(1)} Z`;
  const entryY = y(entry);

  return (
    <div className="mt-3">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-24 w-full overflow-visible rounded-md bg-secondary/20">
        {isBase && (
          <>
            <rect
              x={x(winStart)}
              y={y(winHi)}
              width={x(candles.length - 1) - x(winStart)}
              height={Math.max(2, y(winLo) - y(winHi))}
              fill="hsl(var(--primary) / 0.12)"
              stroke="hsl(var(--primary) / 0.45)"
              strokeDasharray="3 2"
            />
            <text x={x(winStart) + 4} y={y(winHi) - 2} className="fill-primary" fontSize="9" fontFamily="monospace">
              base · {rangePct.toFixed(1)}%
            </text>
          </>
        )}
        <path d={area} fill="hsl(var(--primary) / 0.10)" />
        <path d={path} fill="none" stroke="hsl(var(--primary))" strokeWidth="1.5" />
        {/* Entry line */}
        <line x1={P} x2={W - P} y1={entryY} y2={entryY} stroke="hsl(var(--success))" strokeWidth="1" strokeDasharray="4 3" />
        <text x={W - P - 2} y={entryY - 3} textAnchor="end" className="fill-success" fontSize="9" fontFamily="monospace">
          entry ₹{entry.toFixed(2)}
        </text>
      </svg>
      <div className="mt-1 flex items-center justify-between text-[10px] font-mono text-muted-foreground">
        <span>{isBase ? "Consolidation detected" : "Trend leg"}</span>
        <span>last {candles.length}d</span>
      </div>
    </div>
  );
}
