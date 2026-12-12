import { db, type MemoryRow } from "../lib/db.js";
import { newId } from "../lib/ids.js";
import { callLlm, parseLlmJsonArray, resolveModel } from "../lib/llm.js";

/**
 * Phase 3: long-term agent memory.
 *
 * After every meeting summary, the LLM extracts durable facts, decisions and
 * commitments into `agent_memory`, scoped to the studio. Future summaries and
 * the in-call agent (Phase 4) receive those memories as context, so the AI
 * carries meeting context forward instead of starting cold every time.
 *
 * Env: AGENT_MEMORY_DISABLED=1 skips extraction entirely (manual memories and
 * reading still work).
 */

export const AGENT_MEMORY_DISABLED = process.env.AGENT_MEMORY_DISABLED === "1";

export type MemoryCategory = "fact" | "decision" | "action" | "note";
const CATEGORIES: MemoryCategory[] = ["fact", "decision", "action", "note"];

/** A studio's most recent memories, newest first. */
export function studioMemories(studioId: string, limit = 25): MemoryRow[] {
  return db
    .prepare("SELECT * FROM agent_memory WHERE studio_id = ? ORDER BY created_at DESC LIMIT ?")
    .all(studioId, limit) as MemoryRow[];
}

/** Case-insensitive substring search over a studio's memories. */
export function searchMemories(studioId: string, query: string, limit = 10): MemoryRow[] {
  const q = `%${query.trim().toLowerCase()}%`;
  return db
    .prepare(
      `SELECT * FROM agent_memory WHERE studio_id = ? AND lower(content) LIKE ?
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(studioId, q, limit) as MemoryRow[];
}

/** Insert (or dedupe-refresh) one memory. Returns the stored row, or null if empty. */
export function addMemory(opts: {
  studioId: string;
  content: string;
  category?: MemoryCategory;
  sourceSessionId?: string | null;
  sourceRecordingId?: string | null;
  createdBy?: string | null;
}): MemoryRow | null {
  const content = opts.content.trim().slice(0, 2000);
  if (!content) return null;
  const dupe = db
    .prepare("SELECT * FROM agent_memory WHERE studio_id = ? AND content = ?")
    .get(opts.studioId, content) as MemoryRow | undefined;
  const now = Date.now();
  if (dupe) {
    db.prepare("UPDATE agent_memory SET updated_at = ? WHERE id = ?").run(now, dupe.id);
    return { ...dupe, updated_at: now };
  }
  const row: MemoryRow = {
    id: newId(),
    studio_id: opts.studioId,
    category: opts.category ?? "note",
    content,
    source_session_id: opts.sourceSessionId ?? null,
    source_recording_id: opts.sourceRecordingId ?? null,
    created_by: opts.createdBy ?? null,
    created_at: now,
    updated_at: now,
  };
  db.prepare(
    `INSERT INTO agent_memory
       (id, studio_id, category, content, source_session_id, source_recording_id, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.studio_id,
    row.category,
    row.content,
    row.source_session_id,
    row.source_recording_id,
    row.created_by,
    row.created_at,
    row.updated_at
  );
  return row;
}

/** Prompt block with the studio's recent memories (chronological); "" when none. */
export function memoryContextBlock(studioId: string, limit = 25): string {
  const rows = studioMemories(studioId, limit);
  if (!rows.length) return "";
  const lines = rows
    .slice()
    .reverse()
    .map((m) => `- [${m.category}] ${m.content}`)
    .join("\n");
  return `\n\nKnown context from previous meetings in this studio (oldest first):\n${lines}`;
}

const EXTRACTION_PROMPT = `You are the long-term memory extractor for Tributary, a meeting app.
You receive one meeting's summary and its action items. Extract ONLY durable information worth remembering in FUTURE meetings:
- stable facts about the team, project, infrastructure, tooling, preferences, recurring constraints
- decisions that were made, with enough context to understand them later
- standing or recurring commitments (one-off tasks already covered by the action items are fine to include only if they recur)
Do NOT extract: small talk, one-off questions, or anything vague that a colleague could not act on later.
Respond with ONLY a JSON array, no code fences, no preamble: [{"category": "fact"|"decision"|"action"|"note", "content": string}]
- category: "fact" = stable fact, "decision" = something decided, "action" = recurring/standing commitment, "note" = anything else worth keeping
- content: ONE self-contained sentence, naming the subject explicitly (no bare pronouns like "they"/"it"), readable cold by someone who missed the meeting. Max 200 characters each. Max 8 items total.
Return [] if nothing durable was said. Write content in the same language as the summary.`;

/**
 * Extract durable memories from a finished summary. Fire-and-forget safe:
 * returns the number of new/refreshed memories, throws only on hard failure.
 */
export async function extractMemories(params: {
  studioId: string;
  sessionId: string;
  recordingId: string;
  summaryMd: string;
  actionItems: { text: string; owner: string | null }[];
}): Promise<number> {
  const model = await resolveModel();
  const user = [
    "MEETING SUMMARY:",
    params.summaryMd.slice(0, 8000),
    "",
    "ACTION ITEMS:",
    params.actionItems.length
      ? params.actionItems.map((a) => `- ${a.text}${a.owner ? ` (owner: ${a.owner})` : ""}`).join("\n")
      : "(none)",
  ].join("\n");
  const raw = await callLlm(model, EXTRACTION_PROMPT, user);
  const items = parseLlmJsonArray(raw);
  let added = 0;
  for (const item of items.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const content = String((item as any).content ?? "").trim();
    if (!content) continue;
    const rawCategory = String((item as any).category ?? "note");
    const category = (CATEGORIES as string[]).includes(rawCategory)
      ? (rawCategory as MemoryCategory)
      : "note";
    const row = addMemory({
      studioId: params.studioId,
      content,
      category,
      sourceSessionId: params.sessionId,
      sourceRecordingId: params.recordingId,
    });
    if (row) added++;
  }
  return added;
}