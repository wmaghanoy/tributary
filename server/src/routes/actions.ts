import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, type ActionItemRow } from "../lib/db.js";
import { requireUser } from "../lib/auth.js";
import {
  addActionItem,
  deleteActionItem,
  listActionItems,
  updateActionItem,
} from "../jobs/actionItems.js";

/**
 * Expansion: structured action items API.
 * - GET    /api/sessions/:sessionId/action-items   list all (open first)
 * - POST   /api/sessions/:sessionId/action-items   add a manual item {text, owner?}
 * - PATCH  /api/action-items/:id                   {status?, owner?, text?}
 * - DELETE /api/action-items/:id
 * Visibility follows studio membership, same as the memory API.
 */

const addSchema = z.object({
  text: z.string().min(1).max(2000),
  owner: z.string().max(200).optional(),
});

const patchSchema = z.object({
  status: z.enum(["open", "done"]).optional(),
  owner: z.string().max(200).nullable().optional(),
  text: z.string().min(1).max(2000).optional(),
});

/** Session visible to the caller through studio membership, or null. */
function sessionForMember(sessionId: string, userId: string): unknown {
  return db
    .prepare(
      `SELECT s.id FROM sessions s
       JOIN studio_members m ON m.studio_id = s.studio_id AND m.user_id = ?
       WHERE s.id = ?`
    )
    .get(userId, sessionId);
}

/** Action item visible to the caller through studio membership, or null. */
function itemForMember(itemId: string, userId: string): ActionItemRow | null {
  const row = db
    .prepare(
      `SELECT a.* FROM action_items a
       JOIN studio_members m ON m.studio_id = a.studio_id AND m.user_id = ?
       WHERE a.id = ?`
    )
    .get(userId, itemId) as ActionItemRow | undefined;
  return row ?? null;
}

export function registerActionRoutes(app: FastifyInstance): void {
  app.get("/api/sessions/:sessionId/action-items", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { sessionId } = req.params as { sessionId: string };
    if (!sessionForMember(sessionId, user.id)) {
      return reply.code(404).send({ error: "Session not found" });
    }
    return { actionItems: listActionItems(sessionId) };
  });

  app.post("/api/sessions/:sessionId/action-items", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { sessionId } = req.params as { sessionId: string };
    if (!sessionForMember(sessionId, user.id)) {
      return reply.code(404).send({ error: "Session not found" });
    }
    const parsed = addSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Item text is required" });
    try {
      const item = addActionItem(sessionId, parsed.data.text, parsed.data.owner ?? null);
      return { actionItem: item };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Failed" });
    }
  });

  app.patch("/api/action-items/:itemId", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { itemId } = req.params as { itemId: string };
    if (!itemForMember(itemId, user.id)) return reply.code(404).send({ error: "Not found" });
    const parsed = patchSchema.safeParse(req.body);
    if (
      !parsed.success ||
      (parsed.data.status === undefined && parsed.data.owner === undefined && parsed.data.text === undefined)
    ) {
      return reply.code(400).send({ error: "Nothing to update" });
    }
    const item = updateActionItem(itemId, parsed.data);
    return { actionItem: item };
  });

  app.delete("/api/action-items/:itemId", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { itemId } = req.params as { itemId: string };
    if (!itemForMember(itemId, user.id)) return reply.code(404).send({ error: "Not found" });
    deleteActionItem(itemId);
    return { ok: true };
  });
}