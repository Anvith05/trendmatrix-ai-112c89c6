// Client-safe debate room definitions — shared by the server engine and the UI.

export type DebateMessage = {
  id: number;
  session_id: string;
  speaker: string;
  content: string;
  reply_to: number | null;
  meta: { kind?: string } | null;
  created_at: string;
};

export type DebatePersona = {
  id: string;
  name: string;
  initial: string;
  color: string;
  blurb: string;
};

export const PERSONAS: Record<string, DebatePersona> = {
  master: {
    id: "master", name: "Master", initial: "M", color: "#6366f1",
    blurb: "Final arbiter — weighted conviction across all agents.",
  },
  sector: {
    id: "sector", name: "Sector Strategist", initial: "S", color: "#0ea5e9",
    blurb: "Is the stock riding a leading sector?",
  },
  monthly: {
    id: "monthly", name: "Monthly Trend Analyst", initial: "Mo", color: "#f59e0b",
    blurb: "6-month trend quality and EMA structure.",
  },
  weekly: {
    id: "weekly", name: "Weekly Structure", initial: "W", color: "#10b981",
    blurb: "Base quality, range position, breakouts.",
  },
  history: {
    id: "history", name: "Pattern Historian", initial: "H", color: "#8b5cf6",
    blurb: "How similar setups resolved in the past.",
  },
  fundamental: {
    id: "fundamental", name: "Fundamentals Analyst", initial: "F", color: "#ef4444",
    blurb: "Earnings quality, debt and liquidity.",
  },
  macro: {
    id: "macro", name: "Macro Sentinel", initial: "Ma", color: "#14b8a6",
    blurb: "Does the global regime support longs?",
  },
  user: {
    id: "user", name: "You", initial: "Y", color: "#22c55e",
    blurb: "The trader in the room.",
  },
  system: {
    id: "system", name: "Room", initial: "•", color: "#94a3b8",
    blurb: "",
  },
};

// Opening-statement order — Master closes the opening round.
export const SPEAKER_ORDER = ["sector", "monthly", "weekly", "history", "fundamental", "macro", "master"];
