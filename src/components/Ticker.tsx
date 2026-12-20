// Live ticker strip — real movers from the latest scan, not hardcoded prices.
import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { getTickerMovers } from "@/lib/market.functions";

function fmtClock(s: string | null) {
  if (!s) return "";
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

export function Ticker() {
  const fetchMovers = useServerFn(getTickerMovers);
  const [items, setItems] = useState<any[] | null>(null);
  const [asOf, setAsOf] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchMovers()
        .then((r: any) => {
          if (!alive) return;
          setItems(r.items ?? []);
          setAsOf(r.asOf ?? null);
        })
        .catch(() => {});
    load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 120_000);
    return () => { alive = false; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // No fake prices, ever: while loading or with no scan yet, the strip stays hidden.
  if (!items || items.length === 0) return null;

  const row = (
    <div className="flex shrink-0 items-center gap-8 pr-8">
      {items.map((it) => {
        const chg = Number(it.change_pct ?? 0);
        const up = chg >= 0;
        return (
          <div key={it.symbol} className="flex items-center gap-2 font-mono text-xs">
            <span className="text-muted-foreground">{it.symbol}</span>
            <span className="text-foreground">₹{Number(it.ltp ?? 0).toFixed(2)}</span>
            <span className={up ? "text-success" : "text-destructive"}>
              {up ? "+" : ""}{chg.toFixed(2)}%
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="overflow-hidden border-y border-border bg-card/40">
      <div className="flex w-max items-center animate-ticker py-2">
        <div className="flex shrink-0 items-center gap-2 pr-8 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          Live scan · day %{asOf ? ` · ${fmtClock(asOf)} IST` : ""}
        </div>
        {row}
        {row}
      </div>
    </div>
  );
}
