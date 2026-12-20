// Live AI Debate Room engine. Server-only.
// The panel (6 specialists + the Master) debates today's picks in a persistent
// chat; the user can drop opinions into the room and ask doubts about the
// picks — every panelist replies, grounded in the real scan data.
//
// Generation is TURN-BASED: each AI call is one short serverless turn
// (runDebateTurn), driven by the client loop (or the ops API "run" action).
// That keeps every request small, spaces calls out for the Gemini key's
// ~5-10 req/min rate limit, and lets the UI show the debate unfold live.

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { chatText } from "./ai";
import { PERSONAS, SPEAKER_ORDER, type DebateMessage } from "./debate.shared";

const STATE_KEY = "__DEBATE_STATE__";
const TURN_STALE_MS = 4 * 60_000;

function clip(s: unknown, n: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- state

export type DebateMode = "idle" | "opening" | "replies";

export type DebateState = {
  session_id: string;
  mode: DebateMode;
  queue: string[];        // remaining speakers this round
  reply_to: number | null; // user message being answered (replies mode)
  messages: DebateMessage[];
};

type StateRow = {
  session_id: string;
  mode: DebateMode;
  queue: string[];
  reply_to: number | null;
  stalled: number;
  beat_at: string | null;
};

function normalize(p: any): StateRow {
  return {
    session_id: String(p?.session_id ?? ""),
    mode: (p?.mode ?? (p?.generating ? "opening" : "idle")) as DebateMode,
    queue: Array.isArray(p?.queue) ? p.queue : [],
    reply_to: typeof p?.reply_to === "number" ? p.reply_to : null,
    stalled: typeof p?.stalled === "number" ? p.stalled : 0,
    beat_at: p?.beat_at ?? p?.started_at ?? null,
  };
}

async function writeState(st: Omit<StateRow, "beat_at"> & { beat_at?: string | null }): Promise<void> {
  await supabaseAdmin.from("price_cache").upsert({
    symbol: STATE_KEY,
    payload: { ...st, beat_at: st.beat_at ?? new Date().toISOString() },
    updated_at: new Date().toISOString(),
  }, { onConflict: "symbol" });
}

// Compare-and-swap helpers. The heartbeat (beat_at) doubles as a version tag:
// a stale-recovery or turn-advance only applies if nobody else wrote since we
// read. This stops the UI poll (loadStateRow) from wiping a freshly-queued
// round, and stops two concurrent drivers from double-advancing the queue.
async function casBeat(oldBeat: string | null, mutate: (p: any) => any): Promise<boolean> {
  const { data: row } = await supabaseAdmin
    .from("price_cache").select("payload").eq("symbol", STATE_KEY).maybeSingle();
  const p: any = row?.payload;
  if (!p) return false;
  const current = p.beat_at ?? p.started_at ?? null;
  if (current !== (oldBeat ?? null)) return false;
  const next = mutate({ ...p });
  next.beat_at = new Date().toISOString();
  const { data } = await supabaseAdmin
    .from("price_cache")
    .update({ payload: next, updated_at: new Date().toISOString() })
    .eq("symbol", STATE_KEY)
    .filter("payload->>beat_at", "eq", oldBeat ?? "")
    .select("symbol");
  return (data ?? []).length > 0;
}

async function loadStateRow(): Promise<StateRow> {
  const { data } = await supabaseAdmin
    .from("price_cache").select("payload").eq("symbol", STATE_KEY).maybeSingle();
  const p: any = data?.payload;
  if (!p?.session_id) {
    const fresh = { session_id: crypto.randomUUID(), mode: "idle" as const, queue: [], reply_to: null, stalled: 0 };
    await writeState(fresh);
    return { ...fresh, beat_at: new Date().toISOString() };
  }
  const st = normalize(p);
  // Recover from a stalled driver: if nothing has moved for a while, go idle.
  // CAS — only if the heartbeat is still the stale value we just read.
  if (st.mode !== "idle" && st.beat_at && Date.now() - new Date(st.beat_at).getTime() > TURN_STALE_MS) {
    await casBeat(st.beat_at, (p2) => ({ ...p2, mode: "idle", queue: [], reply_to: null, stalled: 0 }));
    return { ...st, mode: "idle", queue: [], reply_to: null, stalled: 0 };
  }
  return st;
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

async function readMessages(session_id: string): Promise<DebateMessage[]> {
  const { data } = await supabaseAdmin
    .from("debate_messages")
    .select("id, session_id, speaker, content, reply_to, meta, created_at")
    .eq("session_id", session_id)
    .order("id", { ascending: true })
    .limit(500);
  return (data ?? []) as DebateMessage[];
}

export async function getDebateState(): Promise<DebateState> {
  const st = await loadStateRow();
  return {
    session_id: st.session_id,
    mode: st.mode,
    queue: st.queue,
    reply_to: st.reply_to,
    messages: await readMessages(st.session_id),
  };
}

export async function resetDebate(): Promise<DebateState> {
  const session_id = crypto.randomUUID();
  // Old transcripts stay in debate_messages (nothing is deleted) — the room
  // simply moves to a fresh session.
  await writeState({ session_id, mode: "idle", queue: [], reply_to: null, stalled: 0 });
  return { session_id, mode: "idle", queue: [], reply_to: null, messages: [] };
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

  const symbols = recs.map((r) => r.symbol as string);
  const names: Record<string, string> = {};
  if (symbols.length) {
    const { data: rows } = await supabaseAdmin
      .from("stock_universe").select("symbol, name").in("symbol", symbols);
    for (const r of rows ?? []) names[r.symbol] = r.name ?? r.symbol;
  }

  parts.push("## Today's approved picks (live)");
  if (!recs.length) {
    parts.push("(none — the panel approved zero picks this scan)");
  }
  for (const r of recs) {
    // Pick details live in the reasoning JSONB (master thesis, key_risk,
    // stop_loss, aim_target_pct); swing_score carries the conviction.
    const rsn = (r.reasoning ?? {}) as any;
    parts.push(
      `- ${r.symbol} (${names[r.symbol] ?? r.symbol}): conviction ${r.swing_score}/100, ` +
      `LTP ₹${r.ltp}, entry ₹${r.entry_price ?? "—"}, stop-loss ${rsn.stop_loss ?? "—"}, ` +
      `target +${rsn.aim_target_pct ?? "?"}%, sector ${r.sector}, decided by ${rsn.decided_by ?? "?"}. ` +
      `Thesis: ${clip(rsn.master ?? "", 300)} Key risk: ${clip(rsn.key_risk, 180)}`,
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

// --------------------------------------------------------------- round control

// Queue the opening round: the panel speaks in order, Master closes. Fast —
// actual generation happens one speaker per runDebateTurn call.
export async function startOpening(): Promise<void> {
  const st = await loadStateRow();
  if (st.mode !== "idle") return;

  const messages = await readMessages(st.session_id);
  const already = new Set(messages.filter((m) => m.meta?.kind === "opening").map((m) => m.speaker));
  const queue = SPEAKER_ORDER.filter((id) => !already.has(id));
  if (!queue.length) return;

  await writeState({ session_id: st.session_id, mode: "opening", queue, reply_to: null, stalled: 0 });
}

// Queue the reply to a user message. To save tokens, EXACTLY ONE panelist
// answers: the most relevant one is picked by keyword match (the Master takes
// final-decision questions). Ties rotate so the whole panel chips in over a
// conversation. One AI call per question — ~85% cheaper than the full panel.
export async function startReplies(userMessage: DebateMessage): Promise<void> {
  const st = await loadStateRow();
  if (st.mode !== "idle") return;

  const text = userMessage.content.toLowerCase();
  const scored: Array<[string, number]> = [
    ["master",        /(master|verdict|final|approve|approved|reject|decision|decide|why.*(pick|choos|select)|should.*(buy|pick|hold|sell)|conviction|overall)/.test(text) ? 3 : 0],
    ["sector",        /(sector|industry|peer|leadership|space|theme)/.test(text) ? 2 : 0],
    ["monthly",       /(monthly|trend|ema|higher|falling|downtrend|uptrend|6.?month|six month)/.test(text) ? 2 : 0],
    ["weekly",        /(weekly|base|breakout|consolidat|range|stop|support|resistance|risk|entry|exit)/.test(text) ? 2 : 0],
    ["history",       /(history|historical|past|pattern|similar|before|last time|repeat)/.test(text) ? 2 : 0],
    ["fundamental",   /(fundamental|earning|profit|roce|debt|valuation|result|quarter|growth|quality)/.test(text) ? 2 : 0],
    ["macro",         /(macro|market|nifty|global|rbi|rate|inflation|vix|dollar|crude|fii|regime|news)/.test(text) ? 2 : 0],
  ];
  // Rotation tiebreak: prefer panelists who haven't answered recently.
  const recent = new Set(
    (await readMessages(st.session_id)).slice(-20)
      .filter((m) => m.meta?.kind === "reply").map((m) => m.speaker),
  );
  scored.sort((a, b) => (b[1] - (recent.has(b[0]) ? 1 : 0)) - (a[1] - (recent.has(a[0]) ? 1 : 0)));
  // Most relevant panelist wins; on no keyword match the rotation pick answers.
  const winner = scored[0][0];
  await writeState({ session_id: st.session_id, mode: "replies", queue: [winner], reply_to: userMessage.id, stalled: 0 });
}

// Generate exactly one panelist's message, then advance the queue. This is
// the only place that calls the AI. Returns true when the round is done.
export async function runDebateTurn(): Promise<{ done: boolean }> {
  const st = await loadStateRow();
  if (st.mode === "idle" || !st.queue.length) {
    if (st.mode !== "idle") await writeState({ session_id: st.session_id, mode: "idle", queue: [], reply_to: null, stalled: 0 });
    return { done: true };
  }

  // Claim this turn: refresh the heartbeat, but only if nobody else did since
  // we read. Two concurrent drivers (e.g. two open tabs) would otherwise both
  // generate for the same speaker. The heartbeat doubles as the claim token:
  // a heartbeat younger than 20s means another driver is mid-generation.
  if (st.beat_at && Date.now() - new Date(st.beat_at).getTime() < 20_000) return { done: false };
  const claimed = await casBeat(st.beat_at, (p) => ({ ...p }));
  if (!claimed) return { done: false };

  const id = st.queue[0];
  const isMaster = id === "master";
  const messages = await readMessages(st.session_id);
  const transcript = transcriptTail(messages);
  const context = await buildDebateContext();

  let user: string;
  if (st.mode === "opening") {
    user = `DATA:\n${context}\n\nDEBATE SO FAR:\n${transcript || "(the room is just opening — you speak first)"}\n\n` +
      (isMaster
        ? "It is your turn to close the opening round. React to the panel where you agree or disagree, then give your verdict-level take on today's picks. 2-4 short sentences."
        : `It is your turn to speak. Give your opening take on today's picks${transcript ? ", reacting to what the panel just said" : ""}. 2-4 short sentences.`);
  } else {
    const userMsg = messages.find((m) => m.id === st.reply_to);
    const said = userMsg ? clip(userMsg.content, 800) : "(the user's message)";
    if (isMaster) {
      user = `DATA:\n${context}\n\nTHE ROOM SO FAR:\n${transcript}\n\n` +
        `THE USER JUST SAID:\n«${said}»\n\n` +
        "You are the panelist this question was routed to — answer it directly and completely, " +
        "with the final-arbiter perspective: defend or revise today's picks in light of what the user raised, " +
        "and end with one clear takeaway. Use the real numbers (conviction, stop-loss, target). 2-4 short sentences.";
    } else {
      user = `DATA:\n${context}\n\nDEBATE SO FAR:\n${transcript}\n\n` +
        `THE USER JUST SAID:\n«${said}»\n\n` +
        "You are the panelist this question was routed to — answer it directly and completely on behalf of the panel. " +
        "Engage with their doubt or opinion, and use the real numbers (conviction, stop-loss, target) when defending a choice. " +
        "If they made a good point, say so and adjust. 2-4 short sentences.";
    }
  }

  // Generate this turn's message. On a rate limit the speaker stays at the
  // head of the queue and is retried on the next turn; only after two stalled
  // turns do we record their silence and move on.
  try {
    const content = await chatText({
      system: personaSystem(id),
      user,
      kind: "chat",
      temperature: 0.85,
    });
    await insertMessage({
      session_id: st.session_id, speaker: id,
      content: clip(content, 1200) || "(no reply)",
      reply_to: st.mode === "replies" ? st.reply_to : null,
      kind: st.mode === "replies" ? "reply" : "opening",
    });
    const queue = st.queue.slice(1);
    await writeState({
      session_id: st.session_id,
      mode: queue.length ? st.mode : "idle",
      queue,
      reply_to: queue.length ? st.reply_to : null,
      stalled: 0,
    });
    return { done: queue.length === 0 };
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    const isRate = /429|rate limit/i.test(msg);
    const stalled = st.stalled + 1;
    if (isRate && stalled < 2) {
      // leave the queue intact — retry this speaker on the next turn
      await writeState({
        session_id: st.session_id, mode: st.mode,
        queue: st.queue, reply_to: st.reply_to, stalled,
      });
      return { done: false };
    }
    await insertMessage({
      session_id: st.session_id, speaker: "system",
      content: `${PERSONAS[id].name} couldn't speak just now (${clip(msg, 120)}).`,
      reply_to: st.mode === "replies" ? st.reply_to : null,
      kind: "system",
    });
    const queue = st.queue.slice(1);
    await writeState({
      session_id: st.session_id,
      mode: queue.length ? st.mode : "idle",
      queue,
      reply_to: queue.length ? st.reply_to : null,
      stalled: 0,
    });
    return { done: queue.length === 0 };
  }
}

// Drive turns in a loop with pacing (used by the ops API "run" action).
export async function driveDebateTurns(budgetMs = 240_000): Promise<{ done: boolean }> {
  const start = Date.now();
  for (;;) {
    const { done } = await runDebateTurn();
    if (done) return { done: true };
    if (Date.now() - start > budgetMs) return { done: false };
    await sleep(8_000); // pace the Gemini key (~5-7 req/min)
  }
}

export { insertMessage, loadStateRow };
