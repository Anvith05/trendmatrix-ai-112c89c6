import { createServerFn } from "@tanstack/react-start";
import {
  getDebateState as getStateEngine,
  resetDebate as resetEngine,
  runOpeningDebate,
  runDebateReplies,
  insertMessage,
} from "./debate.server";
import type { DebateState } from "./debate.server";

// Snapshot of the live debate room (session id, generating flag, messages).
export const getDebateState = createServerFn({ method: "GET" })
  .handler(async (): Promise<DebateState> => getStateEngine());

// Post an opinion / doubt into the room. Returns fast (the message is
// persisted immediately); replies are generated separately so the UI can
// poll the room and watch them appear live.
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
    return { id: msg.id, session_id: msg.session_id };
  });

// Generate the panel's responses to the user's last message (slow: several
// AI calls). Safe to fire right after postDebateMessage.
export const generateDebateReplies = createServerFn({ method: "POST" })
  .inputValidator((d: { messageId: number }) => d)
  .handler(async ({ data }) => {
    const st = await getStateEngine();
    const msg = st.messages.find((m) => m.id === data.messageId);
    if (!msg || msg.speaker !== "user") throw new Error("message not found");
    await runDebateReplies(msg);
    return { ok: true };
  });

// Kick off the opening round (slow: the panel speaks one by one).
export const kickoffDebate = createServerFn({ method: "POST" })
  .handler(async () => {
    await runOpeningDebate();
    return { ok: true };
  });

// Start a fresh room. Old transcripts stay in the database, nothing is lost.
export const resetDebate = createServerFn({ method: "POST" })
  .handler(async (): Promise<DebateState> => resetEngine());
