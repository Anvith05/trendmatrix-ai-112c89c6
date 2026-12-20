import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

// Cron-friendly endpoint. Triggers a full pipeline run.
// Public path — the Supabase pg_cron job hits this on a schedule and the
// dashboard can call it on demand. Inline import of runAgents to avoid
// loader-time SSR.
//
// Security:
//   - If CRON_SECRET is set in the server environment, requests must carry it
//     in the `x-cron-secret` header (the scheduled jobs do).
//   - Cron-triggered runs are deduped: if any run started within the last
//     20 minutes, a "cron" request is skipped so a retry storm can't burn
//     AI tokens. Manual triggers (source=manual) always run.

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  return request.headers.get("x-cron-secret") === secret;
}

async function recentRunExists(withinMinutes: number): Promise<boolean> {
  const since = new Date(Date.now() - withinMinutes * 60_000).toISOString();
  const { data } = await supabaseAdmin
    .from("agent_runs")
    .select("id")
    .gte("started_at", since)
    .limit(1);
  return (data ?? []).length > 0;
}

export const Route = createFileRoute("/api/public/run-agents")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!authorized(request)) {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        try {
          const url = new URL(request.url);
          const source = url.searchParams.get("source") ?? "cron";
          if (source === "cron" && (await recentRunExists(20))) {
            return Response.json({ ok: true, skipped: "a run already started within the last 20 minutes" });
          }
          const { runAgents } = await import("@/lib/market.functions");
          const result = await (runAgents as any)({ data: { source } });
          return Response.json({ ok: true, ...result });
        } catch (e: any) {
          console.error("[run-agents route]", e);
          return Response.json({ ok: false, error: String(e?.message ?? e) }, { status: 500 });
        }
      },
      GET: async () => {
        const { data } = await supabaseAdmin.from("agent_runs").select("*").order("started_at", { ascending: false }).limit(5);
        return Response.json({ runs: data ?? [] });
      },
    },
  },
});
