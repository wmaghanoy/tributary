import { db, type SummaryRow, type TranscriptSegment } from "../lib/db.js";
import { newId } from "../lib/ids.js";
import { broadcast } from "../lib/rooms.js";
import { callLlm, resolveModel } from "../lib/llm.js";
import { AGENT_MEMORY_DISABLED, extractMemories, memoryContextBlock } from "./memory.js";
import { syncActionItemsFromSummary } from "./actionItems.js";
import { enqueue } from "./pipeline.js";

/**
 * Phase 2: automated meeting summaries.
 *
 * Fires after a transcript reaches "ready" (and manually via the API). The
 * transcript is sent to any OpenAI-compatible chat completions endpoint and
 * stored as a summary + action items. Additive: nothing else changes.
 *
 * Phase 3 wiring: the studio's long-term memories are injected into the
 * prompt, and a finished summary is mined for durable memories afterward.
 *
 * Env:
 *   SUMMARY_LLM_URL      base URL, default http://100.99.53.48:8080/v1
 *   SUMMARY_LLM_MODEL    model id; empty = auto-detect first from /models
 *   SUMMARY_LLM_API_KEY  optional bearer key
 *   SUMMARY_DISABLED=1   skip auto-queueing after transcription
 */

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

    // Phase 3: give the model the studio's long-term memory as context.
    const sess = db
      .prepare("SELECT studio_id FROM sessions WHERE id = ?")
      .get(row.session_id) as { studio_id: string } | undefined;
    const memoryBlock =
      sess && !AGENT_MEMORY_DISABLED ? memoryContextBlock(sess.studio_id) : "";

    const model = await resolveModel();
    const raw = await callLlm(model, SYSTEM_PROMPT + memoryBlock, text);
    const parsed = parseLlmJson(raw);
    update({
      status: "ready",
      model,
      summary_md: parsed.summary,
      action_items_json: JSON.stringify(parsed.action_items),
      error: null,
    });

    // Expansion: promote follow-ups into the structured action-items table.
    try {
      syncActionItemsFromSummary(row.session_id, row.recording_id, parsed.action_items);
    } catch (err) {
      console.error(
        "[actions] sync failed:",
        err instanceof Error ? err.message : err
      );
    }

    // Phase 3: mine durable memories from this meeting (fire-and-forget).
    if (sess && !AGENT_MEMORY_DISABLED) {
      void extractMemories({
        studioId: sess.studio_id,
        sessionId: row.session_id,
        recordingId: row.recording_id,
        summaryMd: parsed.summary,
        actionItems: parsed.action_items,
      })
        .then((n) => console.log(`[memory] +${n} memories from recording ${row.recording_id}`))
        .catch((err) =>
          console.error("[memory] extraction failed:", err instanceof Error ? err.message : err)
        );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[summarize] ${summaryId} failed:`, message);
    update({ status: "failed", error: message.slice(0, 2000) });
  }
}