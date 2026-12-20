import { createFileRoute } from "@tanstack/react-router";

// Cron-friendly endpoint that keeps the macro crash radar fresh in the
// background. The Supabase pg_cron job hits this every 30 minutes so the
// dashboard always shows a live regime even when nobody has the site open.
//
// Security: if CRON_SECRET is set in the server environment, requests must
// carry it in the `x-cron-secret` header (the scheduled job does).

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  return request.headers.get("x-cron-secret") === secret;
}

export const Route = createFileRoute("/api/public/run-risk-scan")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!authorized(request)) {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        try {
          const { refreshMacroCaches, refreshUniverseScan } = await import("@/lib/macro.functions");
          const report = await refreshMacroCaches();
          await refreshUniverseScan();
          return Response.json({
            ok: true,
            risk_score: report.risk_score,
            regime: report.regime,
            flags: report.flags,
            updated_at: report.updated_at,
          });
        } catch (e: any) {
          console.error("[run-risk-scan route]", e);
          return Response.json({ ok: false, error: String(e?.message ?? e) }, { status: 500 });
        }
      },
      GET: async () => {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data } = await supabaseAdmin
          .from("price_cache")
          .select("payload, updated_at")
          .eq("symbol", "__MACRO_REGIME__")
          .maybeSingle();
        return Response.json({ regime: data?.payload ?? null, updated_at: data?.updated_at ?? null });
      },
    },
  },
});
