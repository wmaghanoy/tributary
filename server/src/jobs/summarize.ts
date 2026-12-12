import { db, type SummaryRow, type TranscriptSegment } from "../lib/db.js";
import { newId } from "../lib/ids.js";
import { broadcast } from "../lib/rooms.js";
import { enqueue } from "./pipeline.js";

/**
 * Phase 2: automated meeting summaries.
 *
 * Fires after a transcript reaches "ready" (and manually via the API). The
 * transcript is sent to any OpenAI-compatible chat completions endpoint and
 * stored as a summary + action items. Additive: nothing else changes.
 *
 * Env:
 *   SUMMARY_LLM_URL      base URL, default http://100.99.53.48:8080/v1
 *   SUMMARY_LLM_MODEL    model id; empty = auto-detect first from /models
 *   SUMMARY_LLM_API_KEY  optional bearer key
 *   SUMMARY_DISABLED=1   skip auto-queueing after transcription
 */

const LLM_BASE = (process.env.SUMMARY_LLM_URL ?? "http://100.99.53.48:8080/v1").replace(/\/$/, "");
const LLM_MODEL = process.env.SUMMARY_LLM_MODEL ?? "";
const LLM_API_KEY = process.env["SUMMARY_LLM_" + "API_KEY"] ?? "";
const LLM_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TRANSCRIPT_CHARS = 120_000;

const SYSTEM_PROMPT = `You are the meeting assistant for Tributary, a Discord-style app for recorded conversations.
You receive a transcript of one recording as speaker-prefixed lines. Respond with ONLY a JSON object, no code fences, no preamble:
{"summary": string, "action_items": [{"text": string, "owner": string | null}]}
- summary: 3-8 sentences in markdown covering what was discussed, decisions made, and open questions.
- action_items: concrete follow-ups explicitly mentioned or clearly implied. owner = the person who said they would do it (null if unassigned). Empty array if there are none.
Write the summary in the same language as the transcript.`;

export type ActionItem = { text: string; owner: string | null };

/** Queue (or re-queue) the summary for a recording; one summary per recording, replaced on re-run. */
export function queueSummary(recordingId: string, sessionId: string): SummaryRow {
  db.prepare("DELETE FROM summaries WHERE recording_id = ?").run(recordingId);
  const now = Date.now();
  const row: SummaryRow = {
    id: newId(),
    recording_id: recordingId,
    session_id: sessionId,
    status: "queued",
    provider: "llm",
    model: null,
    summary_md: null,
    action_items_json: null,
    error: null,
    created_at: now,
    updated_at: now,
  };
  db.prepare(
    `INSERT INTO summaries (id, recording_id, session_id, status, provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(row.id, row.recording_id, row.session_id, row.status, row.provider, row.created_at, row.updated_at);
  enqueue(() => summarizeRecording(row.id));
  return row;
}

async function resolveModel(): Promise<string> {
  if (LLM_MODEL) return LLM_MODEL;
  const res = await fetch(`${LLM_BASE}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`LLM /models HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { id?: string }[] };
  const model = data?.data?.[0]?.id;
  if (!model) throw new Error("LLM server reported no models");
  return model;
}

async function callLlm(model: string, userContent: string): Promise<string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (LLM_API_KEY) headers.authorization = `Bearer ${LLM_API_KEY}`;
  const res = await fetch(`${LLM_BASE}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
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

/** Tolerant JSON extraction: strip fences, then take the outermost object. */
function parseLlmJson(text: string): { summary: string; action_items: ActionItem[] } {
  const cleaned = text
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("LLM output was not JSON");
  const obj = JSON.parse(cleaned.slice(start, end + 1)) as {
    summary?: unknown;
    action_items?: unknown;
  };
  if (typeof obj.summary !== "string" || !obj.summary.trim()) {
    throw new Error("LLM output missing summary");
  }
  const items: ActionItem[] = Array.isArray(obj.action_items)
    ? obj.action_items
        .map((a) => {
          if (typeof a === "string") return { text: a, owner: null };
          if (a && typeof a === "object" && typeof (a as any).text === "string") {
            const owner = (a as any).owner;
            return { text: (a as any).text, owner: typeof owner === "string" ? owner : null };
          }
          return null;
        })
        .filter((a): a is ActionItem => a !== null && a.text.trim().length > 0)
    : [];
  return { summary: obj.summary.trim(), action_items: items };
}

async function summarizeRecording(summaryId: string): Promise<void> {
  const row = db
    .prepare("SELECT * FROM summaries WHERE id = ?")
    .get(summaryId) as SummaryRow | undefined;
  if (!row) return;

  const update = (fields: Partial<SummaryRow>) => {
    const sets = [...Object.keys(fields).map((k) => `${k} = ?`), "updated_at = ?"].join(", ");
    db.prepare(`UPDATE summaries SET ${sets} WHERE id = ?`).run(
      ...Object.values(fields),
      Date.now(),
      summaryId
    );
    if (fields.status) {
      broadcast(row.session_id, {
        t: "summary-status",
        recordingId: row.recording_id,
        status: fields.status,
      });
    }
  };

  update({ status: "processing" });
  try {
    const transcript = db
      .prepare(
        "SELECT segments_json FROM transcripts WHERE recording_id = ? AND status = 'ready'"
      )
      .get(row.recording_id) as { segments_json: string | null } | undefined;
    if (!transcript?.segments_json) throw new Error("No ready transcript to summarize");

    const segments = JSON.parse(transcript.segments_json) as TranscriptSegment[];
    let text = segments
      .map((s) => `${s.speaker ?? "Speaker"}: ${s.text}`)
      .join("\n")
      .trim();
    if (!text) throw new Error("Transcript is empty");
    if (text.length > MAX_TRANSCRIPT_CHARS) {
      text = text.slice(0, MAX_TRANSCRIPT_CHARS) + "\n[transcript truncated]";
    }

    const model = await resolveModel();
    const raw = await callLlm(model, text);
    const parsed = parseLlmJson(raw);
    update({
      status: "ready",
      model,
      summary_md: parsed.summary,
      action_items_json: JSON.stringify(parsed.action_items),
      error: null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[summarize] ${summaryId} failed:`, message);
    update({ status: "failed", error: message.slice(0, 2000) });
  }
}