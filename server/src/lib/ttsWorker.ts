/**
 * Manager for the persistent Piper TTS worker (tools/tts_worker.py).
 *
 * Phase 5 (voice agent): the worker keeps the voice model loaded for the whole
 * server run, so agent replies synthesize in ~0.2-1s. Requests are serialized
 * FIFO; the worker is respawned if it dies. Mirrors captionWorker.ts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

export type SpeechResult = {
  audioB64: string;
  sampleRate: number;
  durationMs: number;
  elapsedMs: number;
};

type Queued = { text: string; resolve: (r: SpeechResult | null) => void };

const SCRIPT =
  process.env.TTS_WORKER_SCRIPT ||
  fileURLToPath(new URL("../../../tools/tts_worker.py", import.meta.url));

let proc: ChildProcess | null = null;
let queue: Queued[] = [];
let busy = false;
let respTimeout: NodeJS.Timeout | null = null;
let shuttingDown = false;

function workerEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONIOENCODING: "utf-8" };
}

function pythonBin(): string {
  return process.env.TTS_CLI || process.env.WHISPER_CLI || "python";
}

function failAll(err: string): void {
  for (const item of queue) item.resolve(null);
  queue = [];
  busy = false;
  if (respTimeout) {
    clearTimeout(respTimeout);
    respTimeout = null;
  }
  console.error(`[tts] worker problem: ${err}`);
}

function ensureWorker(): void {
  if (proc && proc.exitCode === null && !shuttingDown) return;
  proc = spawn(pythonBin(), [SCRIPT], { env: workerEnv(), stdio: ["pipe", "pipe", "pipe"] });
  proc.stdout?.setEncoding("utf-8");
  const rl = readline.createInterface({ input: proc.stdout! });
  rl.on("line", (line) => {
    const item = queue[0];
    if (!item) return; // stale line after a timeout — drop it
    let parsed: any;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    queue.shift();
    busy = false;
    if (respTimeout) {
      clearTimeout(respTimeout);
      respTimeout = null;
    }
    if (parsed && parsed.ok && typeof parsed.audioB64 === "string") {
      item.resolve({
        audioB64: parsed.audioB64,
        sampleRate: Number(parsed.sampleRate) || 22050,
        durationMs: Number(parsed.durationMs) || 0,
        elapsedMs: Number(parsed.elapsedMs) || 0,
      });
    } else {
      if (parsed && parsed.error) console.error(`[tts] worker error: ${parsed.error}`);
      item.resolve(null);
    }
    pump();
  });
  proc.stderr?.setEncoding("utf-8");
  proc.stderr?.on("data", (chunk: string) => {
    const s = String(chunk).trim();
    if (s) console.error(`[tts-worker] ${s}`);
  });
  proc.on("exit", (code) => {
    proc = null;
    if (!shuttingDown) failAll(`exited with code ${code}`);
  });
  proc.on("error", (err) => {
    console.error(`[tts] worker spawn failed: ${err.message}`);
    proc = null;
    failAll(err.message);
  });
}

function pump(): void {
  if (busy || queue.length === 0) return;
  ensureWorker();
  if (!proc?.stdin) return;
  busy = true;
  const item = queue[0];
  proc.stdin.write(
    JSON.stringify({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, text: item.text }) + "\n"
  );
  // If the worker hangs, fail this item and let the exit handler respawn it.
  respTimeout = setTimeout(() => {
    const stuck = queue.shift();
    busy = false;
    respTimeout = null;
    stuck?.resolve(null);
    try {
      proc?.kill();
    } catch {
      /* already dead */
    }
  }, 120_000);
  pump(); // keep the chain alive (next item starts when this resolves)
}

/** Synthesize one text; resolves null on any failure (never throws). */
export function synthesizeSpeech(text: string): Promise<SpeechResult | null> {
  return new Promise((resolve) => {
    queue.push({ text, resolve });
    pump();
  });
}

export function stopTtsWorker(): void {
  shuttingDown = true;
  try {
    proc?.stdin?.end();
    proc?.kill();
  } catch {
    /* already dead */
  }
  proc = null;
}
