/**
 * Phase 5: the agent's voice.
 *
 * Agent replies are synthesized with Piper (persistent worker, tools/tts_worker.py)
 * and broadcast to the room as {t:"agentAudio", audio:<base64 wav>, sampleRate}.
 * Clients queue-play the audio so replies never talk over each other.
 *
 * Env:
 *   TTS_DISABLED=1        turn the voice off (chat replies still work)
 *   TTS_VOICE             path to a piper .onnx voice
 *   TTS_LENGTH_SCALE      >1 slower speech (default 1.0)
 *   TTS_MAX_CHARS         truncate replies for speech (default 700)
 *   AGENT_VOICE_MENTIONS=0  disable spoken "@Tributary AI ..." triggers (captions path)
 */
import { createHash } from "node:crypto";
import { broadcast } from "./rooms.js";
import { synthesizeSpeech } from "./ttsWorker.js";
// NOTE: agent.ts <-> tts.ts is a deliberate cycle (agent speaks, tts listens).
// AGENT_NAME is a const in agent.ts — in the cycle it is still in its TDZ while
// this module's body runs, so everything that reads it must stay lazy.
import { AGENT_DISABLED, AGENT_NAME, maybeAgentRespond } from "./agent.js";

export const TTS_DISABLED = process.env.TTS_DISABLED === "1";
export const AGENT_VOICE_MENTIONS = process.env.AGENT_VOICE_MENTIONS !== "0";
const TTS_MAX_CHARS = Math.max(80, Number(process.env.TTS_MAX_CHARS ?? 700));

// When the agent last spoke and when its audio is expected to finish —
// spoken-mention detection uses this window so the agent's own voice bleeding
// into a microphone doesn't re-trigger it (half-duplex echo guard).
let lastAgentSpeechAt = 0;
let lastAgentSpeechEndsAt = 0;
export function getLastAgentSpeechAt(): number {
  return lastAgentSpeechAt;
}

// Small LRU: repeated replies (e.g. !help) shouldn't re-synthesize.
const CACHE_CAP = 100;
const cache = new Map<string, { audioB64: string; sampleRate: number; durationMs: number }>();

/** Strip markdown/emoji noise so speech sounds like prose, not source code. */
function speechify(text: string): string {
  let t = text
    .replace(/```[\s\S]*?```/g, ". ") // code blocks
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links -> label
    .replace(/[*_#>|]/g, " ")
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/[•·]/g, ",")
    .replace(/\s+/g, " ")
    .trim();
  // Drop non-ascii except common punctuation (emoji whisper/piper can't say).
  t = t.replace(/[^\x20-\x7E\s.,!?;:'"()\-–—%$]/g, "");
  if (t.length > TTS_MAX_CHARS) {
    const cut = t.slice(0, TTS_MAX_CHARS);
    const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    t = (stop > 120 ? cut.slice(0, stop + 1) : cut).trim();
  }
  return t;
}

/**
 * Speak text into a room (fire-and-forget safe; never throws).
 * Broadcasts {t:"agentAudio"} when synthesis succeeds; silent no-op on failure
 * because the text reply already reached everyone.
 */
export function speakToRoom(sessionId: string, text: string): void {
  if (TTS_DISABLED || AGENT_DISABLED) return;
  const speech = speechify(text);
  if (!speech) return;

  const key = createHash("sha256").update(speech).digest("hex");
  const cached = cache.get(key);
  if (cached) {
    void deliver(sessionId, cached.audioB64, cached.sampleRate, cached.durationMs);
    return;
  }

  void synthesizeSpeech(speech)
    .then((result) => {
      if (!result) return;
      if (cache.size >= CACHE_CAP) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, {
        audioB64: result.audioB64,
        sampleRate: result.sampleRate,
        durationMs: result.durationMs,
      });
      return deliver(sessionId, result.audioB64, result.sampleRate, result.durationMs);
    })
    .catch((err) => {
      console.error(`[tts] speak failed: ${err instanceof Error ? err.message : err}`);
    });
}

function deliver(sessionId: string, audioB64: string, sampleRate: number, durationMs: number): void {
  lastAgentSpeechAt = Date.now();
  lastAgentSpeechEndsAt = lastAgentSpeechAt + durationMs + 2_000;
  broadcast(sessionId, {
    t: "agentAudio",
    audio: audioB64,
    sampleRate,
    durationMs,
    at: lastAgentSpeechAt,
  });
  console.error(
    `[tts] spoke to room ${sessionId}: ${Math.round(durationMs / 100) / 10}s of audio`
  );
}

// ---- Spoken @mention trigger (the "listen" half of the voice agent) ----

const lastMentionAt = new Map<string, number>(); // participantId -> ts (dedupe repeats)
// "Hey Tributary AI." flushes as one caption, the question as the next —
// remember that the agent was just addressed so the follow-up counts.
const pendingAddress = new Map<string, number>(); // participantId -> ts
const ADDRESS_WINDOW_MS = 6_000;
let mentionRe: RegExp | null = null;
function getMentionRe(): RegExp {
  if (!mentionRe) {
    // Built lazily: AGENT_NAME is a const on the other side of the agent<->tts
    // import cycle, so it is not readable at module-eval time.
    // `[\s,.:]+` after the name: whisper punctuates ("Tributary AI, what...").
    mentionRe = new RegExp(
      `(^|\\s)@?\\s*${AGENT_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'?s?[\\s,.:]+(.+)$`,
      "i"
    );
  }
  return mentionRe;
}

/**
 * Called for every captioned utterance: if the speaker addressed the agent by
 * name ("@Tributary AI what can you do"), hand the text to the agent so it
 * answers out loud. The address and the question may land in separate
 * captions (VAD splits) — a recent address arms a short window. Cooldowns
 * prevent self-trigger loops (the agent's own voice bleeding into a mic).
 */
export function maybeSpokenMention(
  client: { participantId: string; sessionId: string; name: string },
  text: string
): void {
  if (!AGENT_VOICE_MENTIONS || AGENT_DISABLED || TTS_DISABLED) return;
  const trimmed = text.trim();
  const m = getMentionRe().exec(trimmed);
  const now = Date.now();
  const echoBlocked = now < lastAgentSpeechEndsAt; // agent is still talking

  if (m) {
    const question = m[2].trim();
    if (question.split(/\s+/).length >= 2 && !echoBlocked) {
      fire(client, trimmed, now);
      return;
    }
    // Addressed but no (or too short) question yet — arm the window.
    if (!echoBlocked) pendingAddress.set(client.participantId, now);
    return;
  }

  // No name in this caption: if they just addressed the agent, this is the question.
  const armedAt = pendingAddress.get(client.participantId);
  if (armedAt !== undefined && now - armedAt <= ADDRESS_WINDOW_MS && !echoBlocked) {
    pendingAddress.delete(client.participantId);
    if (trimmed.split(/\s+/).length >= 2) fire(client, trimmed, now);
  }
}

function fire(client: { participantId: string; sessionId: string; name: string }, text: string, now: number): void {
  const last = lastMentionAt.get(client.participantId) ?? 0;
  if (now - last < 8_000) return; // same person repeating within 8s
  lastMentionAt.set(client.participantId, now);
  pendingAddress.delete(client.participantId);
  console.error(`[tts] spoken mention from ${client.name}: "${text.slice(0, 80)}"`);
  void maybeAgentRespond(client as any, text, true).catch((err) =>
    console.error(`[agent] spoken-mention failed: ${err instanceof Error ? err.message : err}`)
  );
}
