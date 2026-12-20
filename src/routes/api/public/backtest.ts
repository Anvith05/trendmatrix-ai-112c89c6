import { createFileRoute } from "@tanstack/react-router";
import { executeBacktest, StrategySpec } from "@/lib/backtest.functions";

// Headless strategy backtester (ops/automation + verification):
//   POST { description?: string, spec?: object }
//   Either describe a strategy in plain English (AI parses it first) or pass a
//   spec object directly. Guarded by x-cron-secret when CRON_SECRET is set.

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  return request.headers.get("x-cron-secret") === secret;
}

export const Route = createFileRoute("/api/public/backtest")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!authorized(request)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        try {
          const body = await request.json().catch(() => ({}));
          let spec: any = body.spec ?? null;
          const description = body.description ? String(body.description).slice(0, 2000) : null;
          if (!spec && description) {
            // Lazy import keeps the AI layer out of the cold path for spec runs.
            const { parseStrategyDescription } = await import("@/lib/backtest.functions");
            const parsed = await parseStrategyDescription({ data: { text: description } }) as any;
            spec = parsed.spec;
          }
          if (!spec) return Response.json({ ok: false, error: "spec or description required" }, { status: 400 });
          const result = await executeBacktest(StrategySpec.parse(spec), description ?? undefined);
          return Response.json({ ok: true, ...result });
        } catch (e) {
          return Response.json({ ok: false, error: String((e as Error)?.message ?? e) }, { status: 500 });
        }
      },
    },
  },
});
