/**
 * Live captions: each participant streams their own mic as 16 kHz mono s16le
 * binary frames over the room WebSocket while captions are enabled. The server
 * runs a cheap energy VAD, flushes utterances to the persistent faster-whisper
 * worker, and broadcasts caption segments to everyone in the room.
 *
 * Speaker attribution is free (each WS connection is one person), which is the
 * same philosophy as the local-recording core: no diarization needed.
 *
 * A rolling in-memory live transcript is kept per session so the AI agent can
 * answer questions about what was JUST said, and so the transcript can be
 * posted to the bound channel when the room empties.
 *
 * Env:
 *   CAPTIONS_DISABLED=1       turn the whole subsystem off
 *   CAPTION_RMS_THRESHOLD     speech energy threshold (default 700 on 0..32767)
 */
import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import { newId } from "./ids.js";
import { broadcast, type Client } from "./rooms.js";
import { transcribeUtterance } from "./captionWorker.js";
import { maybeSpokenMention } from "./tts.js";

export const CAPTIONS_DISABLED = process.env.CAPTIONS_DISABLED === "1";
const RMS_THRESHOLD = Number(process.env.CAPTION_RMS_THRESHOLD ?? 700);
const SILENCE_MS = 900; // flush after this much trailing silence
const MIN_SPEECH_MS = 400; // ignore blips shorter than this
const MAX_UTTERANCE_MS = 20_000; // force-flush long monologues
const PREROLL_CHUNKS = 1; // keep this many trailing chunks to avoid clipped first words
const LIVE_CAP = 400; // rolling live-transcript cap per session
const POST_DELAY_MS = 30_000; // wait this long after the room empties before posting (refresh grace)

type UtteranceState = {
  blocks: Int16Array[]; // confirmed speech audio
  frames: number;
  ring: Int16Array[]; // most recent chunks (pre-roll seed)
  speaking: boolean;
  speechStart: number; // wall clock at onset (for caption timestamps)
  // VAD timing is measured in AUDIO SAMPLES, not wall clock: clients may send
  // chunks faster or slower than real time (bursty networks, test harnesses),
  // and Date.now() deltas then misreport silence duration.
  totalSamples: number; // cumulative samples received (monotonic)
  speechStartSamples: number;
  lastSpeechSamples: number;
};

const states = new Map<string, UtteranceState>(); // participantId → VAD state

export type LiveSeg = { atMs: number; name: string; text: string };
const liveTranscript = new Map<string, LiveSeg[]>(); // sessionId → segments
const postTimers = new Map<string, NodeJS.Timeout>();

const captionsDir = path.resolve("data", "captions");

function freshState(): UtteranceState {
  return {
    blocks: [],
    frames: 0,
    ring: [],
    speaking: false,
    speechStart: 0,
    totalSamples: 0,
    speechStartSamples: 0,
    lastSpeechSamples: 0,
  };
}

/** Recent live-transcript lines for agent context ("" when nothing heard). */
export function getRecentLiveTranscript(sessionId: string, withinMs = 120_000, maxChars = 4000): string {
  const segs = liveTranscript.get(sessionId) ?? [];
  const cutoff = Date.now() - withinMs;
  const recent = segs.filter((s) => s.atMs >= cutoff);
  if (!recent.length) return "";
  let out = "";
  for (const s of recent) {
    const line = `${s.name}: ${s.text}\n`;
    if (out.length + line.length > maxChars) break;
    out += line;
  }
  return out.trim();
}

function appendLiveSeg(sessionId: string, seg: LiveSeg): void {
  let segs = liveTranscript.get(sessionId);
  if (!segs) {
    segs = [];
    liveTranscript.set(sessionId, segs);
  }
  segs.push(seg);
  if (segs.length > LIVE_CAP) segs.splice(0, segs.length - LIVE_CAP);
}

function wavBuffer(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28); // byte rate = 16000 samples * 2 bytes
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function rmsOf(samples: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

/** Handle one binary audio frame (16 kHz mono s16le) from a room client. */
export function handleCaptionAudio(client: Client, pcm: Buffer): void {
  if (CAPTIONS_DISABLED || client.waiting) return;
  if (pcm.length < 2048 || pcm.length % 2 !== 0) return; // sanity; ~64ms minimum
  // ws can hand us a pooled Buffer whose byteOffset is odd (Int16Array would
  // throw) and whose backing memory may be reused later — .slice() copies into
  // an independent, aligned buffer we can safely retain for the utterance.
  const aligned = pcm.byteOffset % 2 === 0 ? pcm : Buffer.from(pcm);
  const samples = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.length >> 1).slice();

  let st = states.get(client.participantId);
  if (!st) {
    st = freshState();
    states.set(client.participantId, st);
  }
  const now = Date.now();
  const loud = rmsOf(samples) > RMS_THRESHOLD;
  st.totalSamples += samples.length;

  if (loud) {
    if (!st.speaking) {
      // Speech onset: seed the utterance with the pre-roll so the first
      // word isn't clipped.
      st.speaking = true;
      st.blocks = [...st.ring.slice(-PREROLL_CHUNKS)];
      st.frames = st.blocks.reduce((n, b) => n + b.length, 0);
      st.speechStart = now;
      st.speechStartSamples = Math.max(0, st.totalSamples - st.frames - samples.length);
      st.lastSpeechSamples = st.totalSamples;
    } else {
      st.lastSpeechSamples = st.totalSamples;
    }
    st.blocks.push(samples);
    st.frames += samples.length;
  } else {
    // Keep the newest quiet chunk as pre-roll material.
    st.ring.push(samples);
    if (st.ring.length > PREROLL_CHUNKS + 1) st.ring.splice(0, st.ring.length - (PREROLL_CHUNKS + 1));

    if (st.speaking) {
      const speechMs = (st.totalSamples - st.speechStartSamples) / 16;
      const silenceMs = (st.totalSamples - st.lastSpeechSamples) / 16;
      const done =
        (silenceMs >= SILENCE_MS && speechMs >= MIN_SPEECH_MS) || speechMs >= MAX_UTTERANCE_MS;
      if (done) flushUtterance(client, st);
    }
  }
}

function flushUtterance(client: Client, st: UtteranceState): void {
  const blocks = st.blocks;
  const frames = st.frames;
  const atMs = st.speechStart;
  // Reset before the async transcribe so the next utterance starts clean.
  st.blocks = [];
  st.frames = 0;
  st.ring = [];
  st.speaking = false;
  st.speechStart = 0;
  st.lastSpeechSamples = st.totalSamples;

  if (frames < 16000 * 0.3) return; // too short to be worth a whisper run
  console.error(`[captions] flush: ${frames} samples (${Math.round(frames / 16)}ms) from ${client.name}`);

  const pcm = Buffer.concat(blocks.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength)));
  fs.mkdirSync(captionsDir, { recursive: true });
  const id = newId();
  const wavPath = path.join(captionsDir, `${id}.wav`);
  fs.writeFileSync(wavPath, wavBuffer(pcm));

  void transcribeUtterance(wavPath)
    .then((result) => {
      try {
        fs.unlinkSync(wavPath);
      } catch {
        /* already gone */
      }
      const text = result?.text?.trim();
      console.error(`[captions] transcribe result: ${result ? "ok" : "null"} text="${(text ?? "").slice(0, 80)}"`);
      if (!text) return;
      broadcast(client.sessionId, {
        t: "caption",
        participantId: client.participantId,
        name: client.name,
        text,
        atMs,
      });
      appendLiveSeg(client.sessionId, { atMs, name: client.name, text });
      // Phase 5: a spoken "@Tributary AI ..." is a question for the agent —
      // it answers out loud like any other mention.
      maybeSpokenMention(client, text);
    })
    .catch((err) => {
      console.error(`[captions] transcription failed: ${err instanceof Error ? err.message : err}`);
      try {
        fs.unlinkSync(wavPath);
      } catch {
        /* ignore */
      }
    });
}

// ---- Live transcript → bound channel when the room empties ----

export function scheduleLiveTranscriptPost(sessionId: string): void {
  if (postTimers.has(sessionId)) return;
  postTimers.set(
    sessionId,
    setTimeout(() => {
      postTimers.delete(sessionId);
      postLiveTranscript(sessionId);
    }, POST_DELAY_MS)
  );
}

export function cancelLiveTranscriptPost(sessionId: string): void {
  const timer = postTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  postTimers.delete(sessionId);
}

function postLiveTranscript(sessionId: string): void {
  const segs = liveTranscript.get(sessionId);
  if (!segs?.length) return;
  liveTranscript.delete(sessionId);
  const sess = db
    .prepare("SELECT channel_id FROM sessions WHERE id = ?")
    .get(sessionId) as { channel_id: string | null } | undefined;
  if (!sess?.channel_id) return;

  const lines = segs.map((s) => {
    const time = new Date(s.atMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return `[${time}] ${s.name}: ${s.text}`;
  });
  let body = `📝 Live transcript of the call (${segs.length} segments):\n${lines.join("\n")}`;
  if (body.length > 3900) body = `${body.slice(0, 3900)}\n…(truncated)`;
  db.prepare(
    `INSERT INTO messages (id, channel_id, author_id, author_name, body, session_id, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?)`
  ).run(newId(), sess.channel_id, "Tributary Live Notes", body, sessionId, Date.now());
}

/** Drop VAD state for a client that left (frees a few KB). */
export function forgetCaptionState(participantId: string): void {
  states.delete(participantId);
}