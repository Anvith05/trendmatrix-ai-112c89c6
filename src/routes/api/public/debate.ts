import { createFileRoute } from "@tanstack/react-router";
import {
  getDebateState,
  resetDebate,
  startOpening,
  startReplies,
  runDebateTurn,
  driveDebateTurns,
  insertMessage,
} from "@/lib/debate.server";

// Operational endpoint for the AI Debate Room (used by cron/ops tooling):
//   GET  -> room state
//   POST { action: "state" | "kickoff" | "say" (with text) | "turn" | "run" | "reset" }
// "turn" advances one panelist message; "run" drives turns in a paced loop
// (budget-limited, resumes on the next call). Guarded by x-cron-secret when
// CRON_SECRET is set.

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true;
  return request.headers.get("x-cron-secret") === secret;
}

export const Route = createFileRoute("/api/public/debate")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!authorized(request)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        return Response.json({ ok: true, ...(await getDebateState()) });
      },
      POST: async ({ request }) => {
        if (!authorized(request)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        try {
          const body = await request.json().catch(() => ({}));
          const action = String(body.action ?? "state");
          if (action === "kickoff") {
            await startOpening();
            return Response.json({ ok: true, ...(await getDebateState()) });
          }
          if (action === "say") {
            const text = String(body.text ?? "").trim().slice(0, 2000);
            if (!text) return Response.json({ ok: false, error: "text required" }, { status: 400 });
            const st = await getDebateState();
            const msg = await insertMessage({ session_id: st.session_id, speaker: "user", content: text, kind: "user" });
            await startReplies(msg);
            return Response.json({ ok: true, messageId: msg.id, ...(await getDebateState()) });
          }
          if (action === "turn") {
            const r = await runDebateTurn();
            return Response.json({ ok: true, ...r, ...(await getDebateState()) });
          }
          if (action === "run") {
            const r = await driveDebateTurns();
            return Response.json({ ok: true, ...r, ...(await getDebateState()) });
          }
          if (action === "reset") {
            return Response.json({ ok: true, ...(await resetDebate()) });
          }
          return Response.json({ ok: true, ...(await getDebateState()) });
        } catch (e) {
          return Response.json({ ok: false, error: String((e as Error).message ?? e) }, { status: 500 });
        }
      },
    },
  },
});
