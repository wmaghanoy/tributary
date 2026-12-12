import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db, type MemoryRow } from "../lib/db.js";
import { requireUser } from "../lib/auth.js";
import { studioRole } from "../lib/access.js";
import { addMemory, searchMemories } from "../jobs/memory.js";

/**
 * Phase 3: long-term agent memory API.
 * - GET  /api/studios/:studioId/memory        list (newest first, optional q search)
 * - POST /api/studios/:studioId/memory        pin a memory manually
 * - GET  /api/memory/:memoryId                one memory
 * - PATCH /api/memory/:memoryId               edit content/category
 * - DELETE /api/memory/:memoryId              forget a memory
 * Studio members may read/write; only the creator or a studio owner may delete.
 */

const CATEGORIES = ["fact", "decision", "action", "note"] as const;

const addSchema = z.object({
  content: z.string().min(1).max(2000),
  category: z.enum(CATEGORIES).optional().default("note"),
});

const patchSchema = z.object({
  content: z.string().min(1).max(2000).optional(),
  category: z.enum(CATEGORIES).optional(),
});

/** Memory visible to the caller through studio membership, or null. */
function memoryForMember(memoryId: string, userId: string): MemoryRow | null {
  const row = db
    .prepare(
      `SELECT m.* FROM agent_memory m
       JOIN studio_members s ON s.studio_id = m.studio_id AND s.user_id = ?
       WHERE m.id = ?`
    )
    .get(userId, memoryId) as MemoryRow | undefined;
  return row ?? null;
}

export function registerMemoryRoutes(app: FastifyInstance): void {
  app.get("/api/studios/:studioId/memory", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { studioId } = req.params as { studioId: string };
    if (!studioRole(studioId, user.id)) return reply.code(404).send({ error: "Studio not found" });
    const q = req.query as { q?: string; limit?: string };
    const limit = Math.min(Math.max(Number(q.limit ?? 100) || 100, 1), 500);
    const memories = q.q
      ? searchMemories(studioId, q.q, limit)
      : (db
          .prepare("SELECT * FROM agent_memory WHERE studio_id = ? ORDER BY created_at DESC LIMIT ?")
          .all(studioId, limit) as MemoryRow[]);
    return { memories };
  });

  app.post("/api/studios/:studioId/memory", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { studioId } = req.params as { studioId: string };
    if (!studioRole(studioId, user.id)) return reply.code(404).send({ error: "Studio not found" });
    const parsed = addSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "Memory content is required" });
    const memory = addMemory({
      studioId,
      content: parsed.data.content,
      category: parsed.data.category,
      createdBy: user.id,
    });
    if (!memory) return reply.code(400).send({ error: "Memory content is required" });
    return { memory };
  });

  app.get("/api/memory/:memoryId", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { memoryId } = req.params as { memoryId: string };
    const memory = memoryForMember(memoryId, user.id);
    if (!memory) return reply.code(404).send({ error: "Memory not found" });
    return { memory };
  });

  app.patch("/api/memory/:memoryId", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { memoryId } = req.params as { memoryId: string };
    const memory = memoryForMember(memoryId, user.id);
    if (!memory) return reply.code(404).send({ error: "Memory not found" });
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success || (parsed.data.content === undefined && parsed.data.category === undefined)) {
      return reply.code(400).send({ error: "Nothing to update" });
    }
    const sets: string[] = [];
    const values: unknown[] = [];
    if (parsed.data.content !== undefined) {
      sets.push("content = ?");
      values.push(parsed.data.content.trim());
    }
    if (parsed.data.category !== undefined) {
      sets.push("category = ?");
      values.push(parsed.data.category);
    }
    sets.push("updated_at = ?");
    values.push(Date.now(), memoryId);
    db.prepare(`UPDATE agent_memory SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    return { ok: true };
  });

  app.delete("/api/memory/:memoryId", async (req, reply) => {
    const user = requireUser(req, reply);
    if (!user) return;
    const { memoryId } = req.params as { memoryId: string };
    const memory = memoryForMember(memoryId, user.id);
    if (!memory) return reply.code(404).send({ error: "Memory not found" });
    const membership = db
      .prepare("SELECT role FROM studio_members WHERE studio_id = ? AND user_id = ?")
      .get(memory.studio_id, user.id) as { role: string } | undefined;
    // Creator or studio owner may delete.
    if (memory.created_by !== user.id && membership?.role !== "owner") {
      return reply.code(403).send({ error: "Only the creator or a studio owner can delete this memory" });
    }
    db.prepare("DELETE FROM agent_memory WHERE id = ?").run(memoryId);
    return { ok: true };
  });
}