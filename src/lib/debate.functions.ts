import { createServerFn } from "@tanstack/react-start";
import {
  getDebateState as getStateEngine,
  resetDebate as resetEngine,
  startOpening,
  startReplies,
  runDebateTurn as runTurnEngine,
  insertMessage,
} from "./debate.server";
import type { DebateState } from "./debate.server";

// Snapshot of the live debate room (session, round state, messages).
export const getDebateState = createServerFn({ method: "GET" })
  .handler(async (): Promise<DebateState> => getStateEngine());

// Post an opinion / doubt into the room and queue the panel's replies.
// Fast — generation happens turn-by-turn via runDebateTurn.
export const postDebateMessage = createServerFn({ method: "POST" })
  .inputValidator((d: { text: string }) => d)
  .handler(async ({ data }) => {
    const text = data.text.trim().slice(0, 2000);
    if (!text) throw new Error("empty message");
    const st = await getStateEngine();
    const msg = await insertMessage({
      session_id: st.session_id,
      speaker: "user",
      content: text,
      kind: "user",
    });
    await startReplies(msg);
    return { id: msg.id, session_id: msg.session_id };
  });

// Queue the opening round (the panel speaks in order, Master closes).
export const kickoffDebate = createServerFn({ method: "POST" })
  .handler(async () => {
    await startOpening();
    return { ok: true };
  });

// Generate ONE panelist message and advance the queue. The client drives
// these in a loop while the round is running; each call is short and paced.
export const runDebateTurn = createServerFn({ method: "POST" })
  .handler(async (): Promise<{ done: boolean }> => runTurnEngine());

// Start a fresh room. Old transcripts stay in the database, nothing is lost.
export const resetDebate = createServerFn({ method: "POST" })
  .handler(async (): Promise<DebateState> => resetEngine());
