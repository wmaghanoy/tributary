/**
 * Shared OpenAI-compatible LLM plumbing for the AI features:
 * Phase 2 meeting summaries, Phase 3 memory extraction, Phase 4 in-call agent.
 *
 * Env:
 *   SUMMARY_LLM_URL      base URL, default http://100.99.53.48:8080/v1
 *   SUMMARY_LLM_MODEL    model id; empty = auto-detect first from /models
 *   SUMMARY_LLM_API_KEY  optional bearer key
 */

const LLM_BASE = (process.env.SUMMARY_LLM_URL ?? "http://100.99.53.48:8080/v1").replace(/\/$/, "");
const LLM_MODEL = process.env.SUMMARY_LLM_MODEL ?? "";
const LLM_API_KEY = process.env["SUMMARY_LLM_" + "API_KEY"] ?? "";
const LLM_TIMEOUT_MS = 5 * 60 * 1000;

/** Configured model id, or the first one the server reports. */
export async function resolveModel(): Promise<string> {
  if (LLM_MODEL) return LLM_MODEL;
  const res = await fetch(`${LLM_BASE}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`LLM /models HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { id?: string }[] };
  const model = data?.data?.[0]?.id;
  if (!model) throw new Error("LLM server reported no models");
  return model;
}

/** One chat-completions round trip. Returns the assistant text. */
export async function callLlm(model: string, systemPrompt: string, userContent: string): Promise<string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (LLM_API_KEY) headers.authorization = `Bearer ${LLM_API_KEY}`;
  const res = await fetch(`${LLM_BASE}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
      temperature: 0.2,
      stream: false,
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = data?.choices?.[0]?.message?.content;
  if (!text) throw new Error("LLM returned no content");
  return String(text);
}

/** Tolerant JSON extraction: strip code fences, take the outermost {...} or [...]. */
export function parseLlmJsonArray(text: string): unknown[] {
  const cleaned = text
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) throw new Error("LLM output was not a JSON array");
  const arr = JSON.parse(cleaned.slice(start, end + 1));
  return Array.isArray(arr) ? arr : [];
}