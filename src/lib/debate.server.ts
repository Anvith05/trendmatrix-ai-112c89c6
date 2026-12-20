// Live AI Debate Room engine. Server-only.
// The panel (6 specialists + the Master) debates today's picks in a persistent
// chat; the user can drop opinions into the room and ask doubts about the
// picks — every panelist replies, grounded in the real scan data.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { chatText } from "./ai";
import { PERSONAS, SPEAKER_ORDER, type DebateMessage } from "./debate.shared";

const STATE_KEY = "__DEBATE_STATE__";
const GENERATING_STALE_MS = 5 * 60_000;

function clip(s: unknown, n: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

// ---------------------------------------------------------------- state

export type DebateState = {
  session_id: string;
  generating: boolean;
  messages: DebateMessage[];
};

async function loadStateRow(): Promise<{ session_id: string; generating: boolean; started_at: string | null }> {
  const { data } = await supabaseAdmin
    .from("price_cache").select("payload").eq("symbol", STATE_KEY).maybeSingle();
  const p: any = data?.payload;
  if (!p?.session_id) {
    const session_id = crypto.randomUUID();
    await supabaseAdmin.from("price_cache").upsert({
      symbol: STATE_KEY,
      payload: { session_id, generating: false, started_at: null },
      updated_at: new Date().toISOString(),
    }, { onConflict: "symbol" });
    return { session_id, generating: false, started_at: null };
  }
  return {
    session_id: p.session_id,
    generating: !!p.generating,
    started_at: p.started_at ?? null,
  };
}

async function setGenerating(session_id: string, generating: boolean): Promise<void> {
  await supabaseAdmin.from("price_cache").upsert({
    symbol: STATE_KEY,
    payload: {
      session_id,
      generating,
      started_at: generating ? new Date().toISOString() : null,
    },
    updated_at: new Date().toISOString(),
  }, { onConflict: "symbol" });
}

async function insertMessage(m: {
  session_id: string; speaker: string; content: string;
  reply_to?: number | null; kind: string;
}): Promise<DebateMessage> {
  const { data, error } = await supabaseAdmin
    .from("debate_messages")
    .insert({
      session_id: m.session_id,
      speaker: m.speaker,
      content: m.content,
      reply_to: m.reply_to ?? null,
      meta: { kind: m.kind },
    })
    .select("id, session_id, speaker, content, reply_to, meta, created_at")
    .single();
  if (error) throw new Error(`debate insert failed: ${error.message}`);
  return data as DebateMessage;
}

export async function getDebateState(): Promise<DebateState> {
  let st = await loadStateRow();
  // Recover from a crashed generation: clear a stale "generating" flag.
  if (st.generating && st.started_at && Date.now() - new Date(st.started_at).getTime() > GENERATING_STALE_MS) {
    await setGenerating(st.session_id, false);
    st = { ...st, generating: false };
  }
  const { data } = await supabaseAdmin
    .from("debate_messages")
    .select("id, session_id, speaker, content, reply_to, meta, created_at")
    .eq("session_id", st.session_id)
    .order("id", { ascending: true })
    .limit(500);
  return { session_id: st.session_id, generating: st.generating, messages: (data ?? []) as DebateMessage[] };
}

export async function resetDebate(): Promise<DebateState> {
  const session_id = crypto.randomUUID();
  // Old transcripts stay in debate_messages (nothing is deleted) — the room
  // simply moves to a fresh session.
  await supabaseAdmin.from("price_cache").upsert({
    symbol: STATE_KEY,
    payload: { session_id, generating: false, started_at: null },
    updated_at: new Date().toISOString(),
  }, { onConflict: "symbol" });
  return { session_id, generating: false, messages: [] };
}

// --------------------------------------------------------------- context

async function buildDebateContext(): Promise<string> {
  const parts: string[] = [];

  const { data: recRows } = await supabaseAdmin
    .from("recommendations")
    .select("*").eq("status", "active")
    .order("swing_score", { ascending: false }).limit(3);
  // The generated Row type is stale vs the live table (conviction/thesis/etc).
  const recs = (recRows ?? []) as any[];

  const symbols = (recs ?? []).map((r) => r.symbol as string);
  const names: Record<string, string> = {};
  if (symbols.length) {
    const { data: rows } = await supabaseAdmin
      .from("stock_universe").select("symbol, name").in("symbol", symbols);
    for (const r of rows ?? []) names[r.symbol] = r.name ?? r.symbol;
  }

  parts.push("## Today's approved picks (live)");
  if (!(recs ?? []).length) {
    parts.push("(none — the panel approved zero picks this scan)");
  }
  for (const r of recs ?? []) {
    parts.push(
      `- ${r.symbol} (${names[r.symbol] ?? r.symbol}): conviction ${r.conviction}/100, ` +
      `swing score ${r.swing_score}, entry ${r.entry}, stop-loss ${r.stop_loss}, ` +
      `target ${r.target} (+${r.aim_target_pct ?? "?"}%), sector ${r.sector}. ` +
      `Thesis: ${clip(r.thesis, 300)} Key risk: ${clip(r.key_risk, 180)}`,
    );
  }

  const { data: delibRow } = await supabaseAdmin
    .from("price_cache").select("payload").eq("symbol", "__DELIBERATION__").maybeSingle();
  const d: any = delibRow?.payload;
  if (d) {
    if (d.master?.summary) parts.push(`\n## Master's verdict summary (last scan)\n${clip(d.master.summary, 700)}`);
    const specSummaries = Object.entries<any>(d.specialists ?? {})
      .filter(([, s]) => s?.summary)
      .map(([id, s]) => `${PERSONAS[id]?.name ?? id}: ${clip(s.summary, 260)}`);
    if (specSummaries.length) parts.push(`\n## What each specialist said (last scan)\n${specSummaries.join("\n")}`);
  }

  const { data: macroRow } = await supabaseAdmin
    .from("price_cache").select("payload").eq("symbol", "__MACRO_REGIME__").maybeSingle();
  if (macroRow?.payload) {
    parts.push(`\n## Macro regime\n${clip(JSON.stringify(macroRow.payload), 700)}`);
  }

  parts.push(
    "\n## House rules\nMax 3 picks per scan; only conviction >= 75 is approved; " +
    "never pick randomly or fill slots — zero picks is acceptable.",
  );
  return parts.join("\n");
}

function transcriptTail(messages: DebateMessage[], n = 14): string {
  return messages
    .slice(-n)
    .map((m) => `${PERSONAS[m.speaker]?.name ?? m.speaker}: ${clip(m.content, 400)}`)
    .join("\n");
}

// ---------------------------------------------------------------- prompts

const PANEL_INTRO = `You are {NAME} — {BLURB} — on TrendMatrix's LIVE AI debate panel for Indian equities swing trading.
Panel members: Master (final arbiter), Sector Strategist, Monthly Trend Analyst, Weekly Structure, Pattern Historian, Fundamentals Analyst, Macro Sentinel, and the USER — a real trader sitting in the room.
This is a live debate, not a report. Speak in first person, plain conversational sentences.
Ground every claim in the DATA block — never invent prices, news or numbers.
Feel free to disagree with other panelists and with the user; defend your view with the real numbers.
No markdown, no bullet lists, no emojis, no disclaimers.`;

function personaSystem(id: string): string {
  const p = PERSONAS[id];
  return PANEL_INTRO.replace("{NAME}", p.name).replace("{BLURB}", p.blurb);
}

// ------------------------------------------------------------- generation

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Gemini's key is rate-limited (~10 req/min). chatCompletions already retries
// twice quickly; on a 429 that surfaces, wait out the window and try again.
async function chatWithRateRetry(system: string, user: string, temperature: number): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await chatText({ system, user, kind: "chat", temperature });
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      const isRate = /429|rate limit/i.test(msg);
      if (!isRate || attempt >= 2) throw e;
      await sleep(12_000 * (attempt + 1)); // 12s, then 24s
    }
  }
}

async function speak(
  session_id: string,
  id: string,
  user: string,
  replyTo: number | null,
  kind: "opening" | "reply",
  temperature: number,
): Promise<void> {
  try {
    const content = await chatWithRateRetry(personaSystem(id), user, temperature);
    const text = clip(content, 1200);
    await insertMessage({
      session_id, speaker: id, content: text || "(no reply)",
      reply_to: replyTo, kind,
    });
  } catch (e) {
    await insertMessage({
      session_id, speaker: "system",
      content: `${PERSONAS[id].name} couldn't speak just now (${clip((e as Error).message, 120)}).`,
      reply_to: replyTo, kind: "system",
    });
  }
}

// Opening round: each panelist speaks in order and reacts to what was already
// said; the Master closes. Messages are inserted one by one so the UI shows
// the debate unfolding live.
export async function runOpeningDebate(): Promise<void> {
  const st = await loadStateRow();
  if (st.generating) return;

  const { data: existing } = await supabaseAdmin
    .from("debate_messages").select("speaker")
    .eq("session_id", st.session_id)
    .eq("meta->>kind", "opening");
  const already = new Set((existing ?? []).map((m) => m.speaker));
  const todo = SPEAKER_ORDER.filter((id) => !already.has(id));
  if (!todo.length) return;

  await setGenerating(st.session_id, true);
  try {
    const context = await buildDebateContext();
    for (const id of todo) {
      const { data: soFar } = await supabaseAdmin
        .from("debate_messages")
        .select("id, session_id, speaker, content, reply_to, meta, created_at")
        .eq("session_id", st.session_id)
        .order("id", { ascending: true }).limit(200);
      const transcript = transcriptTail((soFar ?? []) as DebateMessage[]);
      const isMaster = id === "master";
      const user = `DATA:\n${context}\n\nDEBATE SO FAR:\n${transcript || "(the room is just opening — you speak first)"}\n\n` +
        (isMaster
          ? "It is your turn to close the opening round. React to the panel where you agree or disagree, then give your verdict-level take on today's picks."
          : `It is your turn to speak. Give your opening take on today's picks${transcript ? ", reacting to what the panel just said" : ""}. 2-4 short sentences.`);
      await speak(st.session_id, id, user, null, "opening", 0.85);
      // Space out speakers — the Gemini key allows ~10 requests/minute.
      await sleep(8000);
    }
  } finally {
    await setGenerating(st.session_id, false);
  }
}

// Reply wave: the user spoke. The six specialists answer in paced batches
// (each inserts as it finishes), then the Master reads the room and responds last.
export async function runDebateReplies(userMessage: DebateMessage): Promise<void> {
  const st = await loadStateRow();
  if (st.generating) return;

  await setGenerating(st.session_id, true);
  try {
    const context = await buildDebateContext();

    const { data: before } = await supabaseAdmin
      .from("debate_messages")
      .select("id, session_id, speaker, content, reply_to, meta, created_at")
      .eq("session_id", st.session_id)
      .order("id", { ascending: true }).limit(200);
    const transcript = transcriptTail((before ?? []) as DebateMessage[]);

    // Specialists answer in two paced batches of three (rate-limit friendly),
    // each inserting as it finishes so the UI shows them appear live.
    const specialists = SPEAKER_ORDER.filter((id) => id !== "master");
    const replyUser =
      `DATA:\n${context}\n\nDEBATE SO FAR:\n${transcript}\n\n` +
      `THE USER JUST SAID:\n«${clip(userMessage.content, 800)}»\n\n` +
      "Respond to the user directly — answer their doubt about the picks, or engage with their opinion. " +
      "Use the real numbers (conviction, stop-loss, target) when defending a choice. " +
      "If they made a good point, say so and adjust. 1-3 short sentences.";
    for (let i = 0; i < specialists.length; i += 3) {
      const batch = specialists.slice(i, i + 3);
      await Promise.all(batch.map((id) =>
        speak(st.session_id, id, replyUser, userMessage.id, "reply", 0.85),
      ));
      await sleep(8000);
    }

    // Master closes with the room in view.
    const { data: after } = await supabaseAdmin
      .from("debate_messages")
      .select("id, session_id, speaker, content, reply_to, meta, created_at")
      .eq("session_id", st.session_id)
      .order("id", { ascending: true }).limit(200);
    const room = transcriptTail((after ?? []) as DebateMessage[]);
    await speak(
      st.session_id, "master",
      `DATA:\n${context}\n\nTHE ROOM (the user spoke and the panel answered):\n${room}\n\n` +
      "Add the final-arbiter perspective: defend or revise today's picks in light of what the user raised, " +
      "and end with one clear takeaway for them. 2-4 short sentences.",
      userMessage.id, "reply", 0.8,
    );
  } finally {
    await setGenerating(st.session_id, false);
  }
}

export { insertMessage, setGenerating, loadStateRow };
