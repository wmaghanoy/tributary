import { db } from "./db.js";
import { newId } from "./ids.js";
import { callLlm, resolveModel } from "./llm.js";
import { addMemory, AGENT_MEMORY_DISABLED, memoryContextBlock, searchMemories } from "../jobs/memory.js";
import { broadcast, type Client } from "./rooms.js";
import { getRecentLiveTranscript } from "./captions.js";
import { formatActionItems, listOpenActionItems } from "../jobs/actionItems.js";
import { speakToRoom } from "./tts.js";

/**
 * Phase 4: an AI agent that lives in the live call.
 *
 * The agent is a chat participant: anyone can @mention it, ask it questions,
 * or steer its memory with !remember / !recall. It answers with the studio's
 * long-term memory (Phase 3) plus the recent conversation as context, and its
 * replies are broadcast like normal chat and persisted to the bound channel.
 *
 * Env:
 *   AGENT_NAME      display name, default "Tributary AI"
 *   AGENT_DISABLED=1 turn the agent off entirely
 *   (LLM endpoint: same SUMMARY_LLM_* env as summaries)
 */

export const AGENT_DISABLED = process.env.AGENT_DISABLED === "1";
export const AGENT_NAME = (process.env.AGENT_NAME ?? "Tributary AI").slice(0, 60);

const AGENT_SYSTEM_PROMPT = `You are ${AGENT_NAME}, an AI assistant living inside a Tributary meeting room (a video/audio call with persistent chat). You are a real participant: people @mention you, ask questions, and tell you things to remember.
Style: concise, practical, blunt. No filler, no "Great question". Under 120 words unless asked for detail.
You can:
- answer questions using the recent conversation and the known context below (your long-term memory of previous meetings)
- hear the live spoken conversation when captions are on — a live transcript of what people are saying right now is provided as context; use it for questions about "what was just said"
- be told facts to remember; the room stores them via !remember
If the known context covers the answer, use it. If you don't know, say so plainly. Never invent meeting details that are not in the conversation or the known context.`;

const HELP_TEXT =
  `I'm ${AGENT_NAME}. Commands: ` +
  `!help — this list; ` +
  `!notes — the recent live transcript (what I've heard in this call); ` +
  `!actions — open action items for this session; ` +
  `!remember <fact> — store something I should know in future meetings; ` +
  `!recall <query> — search my memory; ` +
  `@${AGENT_NAME} <question> — ask me anything about this call or our past meetings.`;

// ---- Recent in-call chat (ring buffer per session) — agent context only ----

const chatHistory = new Map<string, { name: string; text: string; at: number }[]>();
const HISTORY_CAP = 50;

export function pushChatHistory(
  sessionId: string,
  entry: { name: string; text: string; at: number }
): void {
  let buf = chatHistory.get(sessionId);
  if (!buf) {
    buf = [];
    chatHistory.set(sessionId, buf);
  }
  buf.push(entry);
  if (buf.length > HISTORY_CAP) buf.splice(0, buf.length - HISTORY_CAP);
}

function recentChatLines(sessionId: string, n = 20): string {
  const buf = chatHistory.get(sessionId) ?? [];
  return buf
    .slice(-n)
    .map((c) => `${c.name}: ${c.text}`)
    .join("\n");
}

// ---- Helpers ----

function studioIdOf(sessionId: string): string | null {
  const row = db
    .prepare("SELECT studio_id FROM sessions WHERE id = ?")
    .get(sessionId) as { studio_id: string } | undefined;
  return row?.studio_id ?? null;
}

/** Broadcast an agent chat message, persist it to the bound channel, and speak it. */
function replyToRoom(sessionId: string, text: string): void {
  const at = Date.now();
  broadcast(sessionId, {
    t: "chat",
    from: "agent",
    name: AGENT_NAME,
    text,
    at,
    agent: true,
  });
  const sess = db
    .prepare("SELECT channel_id FROM sessions WHERE id = ?")
    .get(sessionId) as { channel_id: string | null } | undefined;
  if (sess?.channel_id) {
    db.prepare(
      `INSERT INTO messages (id, channel_id, author_id, author_name, body, session_id, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?)`
    ).run(newId(), sess.channel_id, AGENT_NAME, text.slice(0, 4000), sessionId, at);
  }
  // Phase 5: give the reply a voice (no-op when TTS_DISABLED or on failure).
  speakToRoom(sessionId, text);
}

function stripMention(text: string): string {
  const escaped = AGENT_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(`@${escaped}`, "gi"), " ")
    .replace(new RegExp(escaped, "gi"), " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- Entry point (called from the room's chat handler) ----

/**
 * If the message is an agent command or @mention, respond in the room.
 * Fire-and-forget safe; never throws.
 *
 * `spoken` marks messages that came from the live-caption path (phase 5):
 * whisper transcribes a spoken "@Tributary AI" without the "@", so the bare
 * name counts as a mention there. Typed chat still requires the "@".
 */
export async function maybeAgentRespond(client: Client, text: string, spoken = false): Promise<void> {
  if (AGENT_DISABLED) return;
  const isMention =
    text.toLowerCase().includes(`@${AGENT_NAME.toLowerCase()}`) ||
    (spoken &&
      new RegExp(`\\b${AGENT_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
  const isCommand = text.startsWith("!");
  if (!isMention && !isCommand) return;

  const studioId = studioIdOf(client.sessionId);

  if (/^!help\b/i.test(text)) {
    replyToRoom(client.sessionId, HELP_TEXT);
    return;
  }

  if (/^!notes\b/i.test(text)) {
    const live = getRecentLiveTranscript(client.sessionId, 300_000, 3500);
    replyToRoom(
      client.sessionId,
      live
        ? `Here's what I've heard recently:\n${live}`
        : "I haven't heard anything yet. Turn on captions (the CC button) and start talking — or record the call and hit Transcribe afterwards."
    );
    return;
  }

  if (/^!actions\b/i.test(text)) {
    let body: string;
    try {
      body = `Open action items for this session:\n${formatActionItems(listOpenActionItems(client.sessionId))}`;
    } catch (err) {
      body = `Couldn't load action items: ${err instanceof Error ? err.message : err}`;
    }
    replyToRoom(client.sessionId, body);
    return;
  }

  const remember = text.match(/^!remember\s+([\s\S]+)/i);
  if (remember) {
    if (!studioId) {
      replyToRoom(client.sessionId, "This session isn't bound to a studio, so I can't store that yet.");
      return;
    }
    const part = db
      .prepare("SELECT user_id FROM participants WHERE id = ?")
      .get(client.participantId) as { user_id: string | null } | undefined;
    const row = addMemory({
      studioId,
      content: remember[1],
      category: "note",
      sourceSessionId: client.sessionId,
      createdBy: part?.user_id ?? null,
    });
    replyToRoom(
      client.sessionId,
      row ? `📌 Remembered: ${row.content}` : "Nothing to remember — that was empty."
    );
    return;
  }

  const recall = text.match(/^!recall\s+([\s\S]+)/i);
  if (recall) {
    if (!studioId) {
      replyToRoom(client.sessionId, "This session isn't bound to a studio, so my memory is empty here.");
      return;
    }
    const query = recall[1].trim();
    const hits = searchMemories(studioId, query, 5);
    replyToRoom(
      client.sessionId,
      hits.length
        ? `I remember:\n${hits.map((h) => `• [${h.category}] ${h.content}`).join("\n")}`
        : `I have nothing stored matching "${query.slice(0, 100)}".`
    );
    return;
  }

  // Question path: @mention or !ask. Unknown "!" commands get a help hint.
  const ask = text.match(/^!ask\s+([\s\S]*)/i);
  const knownCommand = /^!(help|notes|actions|remember|recall|ask)\b/i.test(text);
  let question: string;
  if (ask) {
    question = ask[1].trim();
  } else if (isMention) {
    question = stripMention(text);
  } else if (isCommand && !knownCommand) {
    replyToRoom(client.sessionId, `Unknown command. Try !help.`);
    return;
  } else {
    question = "";
  }
  if (!question) question = "Introduce yourself and tell us what you can do.";

  const memoryBlock = studioId && !AGENT_MEMORY_DISABLED ? memoryContextBlock(studioId) : "";
  const live = getRecentLiveTranscript(client.sessionId);
  const chat = recentChatLines(client.sessionId);
  const sections: string[] = [];
  if (live) sections.push(`Live spoken conversation (transcribed from the room microphones, most recent last):\n${live}`);
  if (chat) sections.push(`Recent chat messages in this call:\n${chat}`);
  if (!sections.length) sections.push("(Nothing said in this call yet — no live audio and no chat.)");
  sections.push(`${client.name} asks: ${question.slice(0, 1500)}`);
  const user = sections.join("\n\n");

  try {
    const model = await resolveModel();
    const answer = await callLlm(model, AGENT_SYSTEM_PROMPT + memoryBlock, user);
    replyToRoom(client.sessionId, answer.trim().slice(0, 4000) || "…(empty answer)");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    replyToRoom(client.sessionId, `Sorry — my brain (the LLM) is unreachable right now: ${msg.slice(0, 200)}`);
  }
}