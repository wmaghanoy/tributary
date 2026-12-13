/**
 * Expansion: structured action items.
 *
 * Summaries already ask the LLM for follow-ups; this stores them as rows so
 * they can be checked off in the UI, listed via REST, and surfaced by the
 * in-call agent (!actions). Manual items (added from the UI) live in the same
 * table with source='manual'.
 *
 * Re-running a summary replaces that recording's extracted items (matching by
 * text so items a human already checked off survive re-summarization).
 */
import { db, type ActionItemRow } from "../lib/db.js";
import { newId } from "../lib/ids.js";

export type ExtractedItem = { text: string; owner: string | null };

/** Replace the summary-extracted items for one recording; keep manual + done state. */
export function syncActionItemsFromSummary(
  sessionId: string,
  recordingId: string,
  items: ExtractedItem[]
): void {
  const sess = db
    .prepare("SELECT studio_id FROM sessions WHERE id = ?")
    .get(sessionId) as { studio_id: string } | undefined;
  if (!sess) return;
  const now = Date.now();

  // What did this recording previously contribute?
  const existing = db
    .prepare("SELECT * FROM action_items WHERE recording_id = ?")
    .all(recordingId) as ActionItemRow[];
  const existingByText = new Map(existing.map((e) => [e.text.trim().toLowerCase(), e]));

  const insert = db.prepare(
    `INSERT INTO action_items
       (id, session_id, studio_id, recording_id, text, owner, status, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', 'summary', ?, ?)`
  );
  const deleteItem = db.prepare("DELETE FROM action_items WHERE id = ?");
  const updateOwner = db.prepare(
    "UPDATE action_items SET owner = ?, updated_at = ? WHERE id = ?"
  );

  const seen = new Set<string>();
  for (const item of items) {
    const key = item.text.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const prev = existingByText.get(key);
    if (prev) {
      // Keep the item (preserving done status); refresh the owner if it changed.
      if ((prev.owner ?? null) !== (item.owner ?? null)) updateOwner.run(item.owner, now, prev.id);
      continue;
    }
    insert.run(newId(), sessionId, sess.studio_id, recordingId, item.text.trim(), item.owner, now, now);
  }

  // Drop previously-extracted items that the new summary no longer mentions
  // (manual items and other recordings are untouched).
  for (const prev of existing) {
    if (!seen.has(prev.text.trim().toLowerCase())) deleteItem.run(prev.id);
  }
}

export function listActionItems(sessionId: string): ActionItemRow[] {
  return db
    .prepare(
      `SELECT * FROM action_items WHERE session_id = ? ORDER BY status ASC, created_at ASC`
    )
    .all(sessionId) as ActionItemRow[];
}

export function listOpenActionItems(sessionId: string): ActionItemRow[] {
  return db
    .prepare(
      `SELECT * FROM action_items WHERE session_id = ? AND status = 'open' ORDER BY created_at ASC`
    )
    .all(sessionId) as ActionItemRow[];
}

export function addActionItem(
  sessionId: string,
  text: string,
  owner: string | null
): ActionItemRow {
  const sess = db
    .prepare("SELECT studio_id FROM sessions WHERE id = ?")
    .get(sessionId) as { studio_id: string } | undefined;
  if (!sess) throw new Error("Unknown session");
  const now = Date.now();
  const row: ActionItemRow = {
    id: newId(),
    session_id: sessionId,
    studio_id: sess.studio_id,
    recording_id: null,
    text: text.trim(),
    owner: owner?.trim() || null,
    status: "open",
    source: "manual",
    created_at: now,
    updated_at: now,
  };
  db.prepare(
    `INSERT INTO action_items
       (id, session_id, studio_id, recording_id, text, owner, status, source, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?, 'open', 'manual', ?, ?)`
  ).run(row.id, row.session_id, row.studio_id, row.text, row.owner, row.created_at, row.updated_at);
  return row;
}

export function updateActionItem(
  id: string,
  patch: { status?: "open" | "done"; owner?: string | null; text?: string }
): ActionItemRow | null {
  const existing = db
    .prepare("SELECT * FROM action_items WHERE id = ?")
    .get(id) as ActionItemRow | undefined;
  if (!existing) return null;
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  if (patch.status === "open" || patch.status === "done") {
    sets.push("status = ?");
    vals.push(patch.status);
  }
  if (patch.owner !== undefined) {
    sets.push("owner = ?");
    vals.push(patch.owner?.trim() || null);
  }
  if (patch.text !== undefined && patch.text.trim()) {
    sets.push("text = ?");
    vals.push(patch.text.trim());
  }
  if (!sets.length) return existing;
  sets.push("updated_at = ?");
  vals.push(Date.now(), id);
  db.prepare(`UPDATE action_items SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  return db.prepare("SELECT * FROM action_items WHERE id = ?").get(id) as ActionItemRow;
}

export function deleteActionItem(id: string): boolean {
  const res = db.prepare("DELETE FROM action_items WHERE id = ?").run(id);
  return res.changes > 0;
}

/** Render open items for chat display (used by the agent's !actions). */
export function formatActionItems(items: ActionItemRow[]): string {
  if (!items.length) return "No open action items.";
  return items
    .map((i, n) => `${n + 1}. ${i.text}${i.owner ? ` — owner: ${i.owner}` : " — unassigned"}`)
    .join("\n");
}