// Provider-agnostic AI client (server-only).
//
// Replaces the hardcoded Lovable AI gateway so the platform can run on any
// OpenAI-compatible provider without a workspace credit balance. Resolution
// order (first one found wins):
//
//   1. AI_API_KEY (+ optional AI_BASE_URL, default OpenRouter) — any provider
//   2. OPENROUTER_API_KEY  -> https://openrouter.ai/api/v1       (model ids kept as-is)
//   3. GEMINI_API_KEY      -> https://generativelanguage.googleapis.com/v1beta/openai
//   4. OPENAI_API_KEY      -> https://api.openai.com/v1
//   5. LOVABLE_API_KEY     -> https://ai.gateway.lovable.dev/v1  (legacy fallback)
//
// Model overrides (all optional):
//   AI_MODEL            default chat/scoring model   (was google/gemini-2.5-flash)
//   AI_REASONING_MODEL  deliberation / master agents (was openai/gpt-6-astra)
//   AI_VISION_MODEL     chart-image analysis         (was google/gemini-3-flash-preview)

export const DEFAULT_CHAT_MODEL = "google/gemini-2.5-flash";
export const DEFAULT_REASONING_MODEL = "openai/gpt-6-astra";
export const DEFAULT_VISION_MODEL = "google/gemini-3-flash-preview";

export class AIError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

type Provider = "openrouter" | "gemini" | "openai" | "lovable" | "custom";

type AiConfig = {
  provider: Provider;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  defaultReasoningModel: string;
  defaultVisionModel: string;
};

function stripProviderPrefix(model: string): string {
  // "google/gemini-2.5-flash" -> "gemini-2.5-flash"; "openai/gpt-6-astra" -> "gpt-6-astra"
  return model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
}

// Provider-appropriate fallbacks when AI_MODEL / AI_REASONING_MODEL /
// AI_VISION_MODEL are not set. OpenRouter-style ids work on OpenRouter and the
// Lovable gateway; Gemini/OpenAI need their native names.
const PROVIDER_DEFAULTS: Record<Provider, { chat: string; reasoning: string; vision: string }> = {
  openrouter: { chat: DEFAULT_CHAT_MODEL, reasoning: DEFAULT_REASONING_MODEL, vision: DEFAULT_VISION_MODEL },
  custom: { chat: DEFAULT_CHAT_MODEL, reasoning: DEFAULT_REASONING_MODEL, vision: DEFAULT_VISION_MODEL },
  lovable: { chat: DEFAULT_CHAT_MODEL, reasoning: DEFAULT_REASONING_MODEL, vision: DEFAULT_VISION_MODEL },
  // Gemini model IDs for Google's OpenAI-compatible endpoint. NOTE: Google
  // blocks the 2.5 generation for newer API keys ("no longer available to new
  // users") — both gemini-2.5-pro and gemini-2.5-flash 404 — so the 3.5
  // generation is the safe default. Override with AI_MODEL / AI_REASONING_MODEL.
  gemini: { chat: "gemini-3.5-flash", reasoning: "gemini-3.5-flash", vision: "gemini-3.5-flash" },
  openai: { chat: "gpt-4o-mini", reasoning: "gpt-4o", vision: "gpt-4o-mini" },
};

function resolveConfig(): AiConfig | null {
  const env = process.env as Record<string, string | undefined>;

  const customKey = env.AI_API_KEY;
  const openrouterKey = env.OPENROUTER_API_KEY;
  const geminiKey = env.GEMINI_API_KEY;
  const openaiKey = env.OPENAI_API_KEY;
  const lovableKey = env.LOVABLE_API_KEY;

  let provider: Provider;
  let baseUrl: string;
  let apiKey: string;
  let normalize: (m: string) => string;

  if (customKey) {
    provider = "custom";
    baseUrl = (env.AI_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
    apiKey = customKey;
    normalize = baseUrl.includes("generativelanguage") ? stripProviderPrefix : (m) => m;
  } else if (openrouterKey) {
    provider = "openrouter";
    baseUrl = "https://openrouter.ai/api/v1";
    apiKey = openrouterKey;
    normalize = (m) => m;
  } else if (geminiKey) {
    provider = "gemini";
    baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
    apiKey = geminiKey;
    normalize = stripProviderPrefix;
  } else if (openaiKey) {
    provider = "openai";
    baseUrl = "https://api.openai.com/v1";
    apiKey = openaiKey;
    normalize = stripProviderPrefix;
  } else if (lovableKey) {
    provider = "lovable";
    baseUrl = "https://ai-gateway.lovable.dev";
    apiKey = lovableKey;
    normalize = (m) => m;
  } else {
    return null;
  }

  const isGeminiApi = baseUrl.includes("generativelanguage");
  const defaults =
    provider === "custom" && isGeminiApi
      ? PROVIDER_DEFAULTS.gemini
      : provider === "custom" && baseUrl.includes("api.openai.com")
        ? PROVIDER_DEFAULTS.openai
        : PROVIDER_DEFAULTS[provider];

  return {
    provider,
    baseUrl,
    apiKey,
    defaultModel: normalize(env.AI_MODEL ?? defaults.chat),
    defaultReasoningModel: normalize(env.AI_REASONING_MODEL ?? defaults.reasoning),
    defaultVisionModel: normalize(env.AI_VISION_MODEL ?? defaults.vision),
  };
}

let cached: AiConfig | null | undefined;

/** Human-readable id of the reasoning model actually in use. */
export function reasoningModelName(): string {
  return resolveModel("reasoning");
}

/** Resolved config, memoised. Throws a helpful error when no key is set. */
export function aiConfig(): AiConfig {
  if (cached === undefined) cached = resolveConfig();
  if (!cached) {
    throw new AIError(
      401,
      "No AI provider configured. Set GEMINI_API_KEY (recommended) or OPENAI_API_KEY / OPENROUTER_API_KEY / AI_API_KEY in your server environment.",
    );
  }
  return cached;
}

export type AiModelKind = "chat" | "reasoning" | "vision";

export function resolveModel(kind: AiModelKind = "chat", override?: string): string {
  const cfg = aiConfig();
  const norm = (m: string) =>
    cfg.provider === "gemini" || (cfg.provider === "custom" && cfg.baseUrl.includes("generativelanguage"))
      ? stripProviderPrefix(m)
      : m;
  if (override) return norm(override);
  return kind === "reasoning"
    ? cfg.defaultReasoningModel
    : kind === "vision"
      ? cfg.defaultVisionModel
      : cfg.defaultModel;
}

export type ChatBody = {
  model?: string;
  messages: unknown[];
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
  temperature?: number;
  [k: string]: unknown;
};

function mapHttpError(status: number, body: string): AIError {
  if (status === 429) return new AIError(429, "Rate limit reached, please retry in a moment.");
  if (status === 402) return new AIError(402, "AI credits exhausted. Add credits to continue.");
  return new AIError(status, `AI gateway ${status}: ${body.slice(0, 300)}`);
}

/**
 * POST to `${baseUrl}/chat/completions` with the resolved provider auth.
 * `body.model` is optional — when omitted the configured chat model is used —
 * and is normalised for the provider. Returns the parsed JSON.
 */
export async function chatCompletions(body: ChatBody): Promise<any> {
  const cfg = aiConfig();
  const payload = { ...body, model: resolveModel("chat", body.model) };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.apiKey}`,
    "Content-Type": "application/json",
  };
  if (cfg.provider === "lovable") {
    headers["Lovable-API-Key"] = cfg.apiKey;
    headers["x-lovable-key"] = cfg.apiKey;
  }

  // The Lovable gateway exposes /chat/completions/v1 (suffix, not prefix).
  const url =
    cfg.provider === "lovable"
      ? `${cfg.baseUrl}/chat/completions/v1`
      : `${cfg.baseUrl}/chat/completions`;

  let res: Response | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        // Keep the worst case (2 attempts) short enough that a full
        // deliberation (specialists + master) fits a 300s serverless budget.
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      lastErr = e; // network hiccup — retry
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (res.status === 429 || res.status === 502 || res.status === 503) {
      await res.text().catch(() => "");
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      continue;
    }
    break;
  }
  if (!res) throw new AIError(500, `AI gateway unreachable: ${String((lastErr as Error)?.message ?? lastErr)}`);
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw mapHttpError(res.status, t);
  }
  return res.json();
}

/** Gemini can return `content` as a string or as an array of typed parts. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === "string" ? p : (p?.text ?? p?.content ?? ""))).join("");
  }
  return content == null ? "" : String(content);
}

/** Plain-text completion helper. */
export async function chatText(opts: {
  system: string;
  user?: string;
  messages?: Array<{ role: string; content: unknown }>;
  model?: string;
  kind?: AiModelKind;
  temperature?: number;
}): Promise<string> {
  const messages = [
    { role: "system", content: opts.system },
    ...(opts.messages ?? (opts.user ? [{ role: "user", content: opts.user }] : [])),
  ];
  const json = await chatCompletions({
    model: resolveModel(opts.kind ?? "chat", opts.model),
    messages,
    ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
  });
  return contentText(json?.choices?.[0]?.message?.content);
}

function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new AIError(500, "AI returned no JSON object");
  return JSON.parse(text.slice(start, end + 1));
}

/**
 * Structured-JSON completion. Tries strict json_schema response format first,
 * then json_object, then plain text with JSON extraction — so it works across
 * OpenAI, Gemini, OpenRouter and tool-calling-only models.
 */
export async function chatJSON<T>(opts: {
  system: string;
  user: string;
  schema: Record<string, unknown>;
  schemaName: string;
  model?: string;
  kind?: AiModelKind;
}): Promise<T> {
  const model = resolveModel(opts.kind ?? "reasoning", opts.model);
  const messages = [
    { role: "system", content: opts.system },
    { role: "user", content: opts.user },
  ];
  const failures: string[] = [];

  // 1) Strict json_schema
  try {
    const json = await chatCompletions({
      model,
      messages,
      response_format: {
        type: "json_schema",
        json_schema: { name: opts.schemaName, strict: true, schema: opts.schema },
      },
    });
    const content = contentText(json?.choices?.[0]?.message?.content);
    if (content) return JSON.parse(content) as T;
    throw new AIError(500, `${opts.schemaName}: empty response`);
  } catch (e) {
    if (e instanceof AIError && e.status >= 500 && e.status !== 500) throw e;
    failures.push(`json_schema: ${String((e as Error)?.message ?? e)}`);
    // fall through to json_object
  }

  // 2) json_object with schema in the prompt
  try {
    const json = await chatCompletions({
      model,
      messages: [
        { role: "system", content: `${opts.system}\n\nRespond ONLY with a JSON object matching this JSON schema:\n${JSON.stringify(opts.schema)}` },
        { role: "user", content: opts.user },
      ],
      response_format: { type: "json_object" },
    });
    const content = contentText(json?.choices?.[0]?.message?.content);
    if (content) return JSON.parse(content) as T;
  } catch (e) {
    if (e instanceof AIError && e.status >= 500 && e.status !== 500) throw e;
    failures.push(`json_object: ${String((e as Error)?.message ?? e)}`);
  }

  // 3) Plain text + JSON extraction
  try {
    const text = await chatText({
      system: `${opts.system}\n\nRespond ONLY with a JSON object matching this JSON schema (no markdown, no commentary):\n${JSON.stringify(opts.schema)}`,
      user: opts.user,
      model,
      kind: opts.kind ?? "reasoning",
    });
    return extractJsonObject(text) as T;
  } catch (e) {
    failures.push(`text: ${String((e as Error)?.message ?? e)}`);
    throw new AIError(500, `${opts.schemaName} failed — ${failures.join(" | ").slice(0, 500)}`);
  }
}
