/**
 * Manager for the persistent faster-whisper caption worker (tools/caption_worker.py).
 *
 * The worker keeps the whisper model loaded for the whole server run, so live
 * caption utterances transcribe in ~0.5-1.5s. Requests are serialized FIFO;
 * the worker is respawned if it dies.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

export type CaptionResult = {
  text: string;
  language: string | null;
  segments: { text: string; start: number; end: number }[];
};

type Queued = { wav: string; resolve: (r: CaptionResult | null) => void };

const SCRIPT =
  process.env.CAPTION_WORKER_SCRIPT ||
  fileURLToPath(new URL("../../../tools/caption_worker.py", import.meta.url));

let proc: ChildProcess | null = null;
let queue: Queued[] = [];
let busy = false;
let respTimeout: NodeJS.Timeout | null = null;
let shuttingDown = false;

function workerEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONIOENCODING: "utf-8" };
}

function pythonBin(): string {
  return process.env.WHISPER_CLI || "python";
}

function failAll(err: string): void {
  for (const item of queue) item.resolve(null);
  queue = [];
  busy = false;
  if (respTimeout) {
    clearTimeout(respTimeout);
    respTimeout = null;
  }
  console.error(`[captions] worker problem: ${err}`);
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
    if (parsed && parsed.ok && typeof parsed.text === "string") {
      item.resolve({
        text: parsed.text,
        language: parsed.language ?? null,
        segments: Array.isArray(parsed.segments) ? parsed.segments : [],
      });
    } else {
      if (parsed && parsed.error) console.error(`[captions] worker error: ${parsed.error}`);
      item.resolve(null);
    }
    pump();
  });
  proc.stderr?.setEncoding("utf-8");
  proc.stderr?.on("data", (chunk: string) => {
    // Surface worker diagnostics (model loading, etc.) in the server log.
    const s = String(chunk).trim();
    if (s) console.error(`[caption-worker] ${s}`);
  });
  proc.on("exit", (code) => {
    proc = null;
    if (!shuttingDown && queue.length > 0) failAll(`exited with code ${code}`);
    else if (!shuttingDown) failAll(`exited with code ${code}`);
  });
  proc.on("error", (err) => {
    console.error(`[captions] worker spawn failed: ${err.message}`);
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
  proc.stdin.write(JSON.stringify({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, wav: item.wav }) + "\n");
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
  }, 90_000);
  pump(); // keep the chain alive (next item starts when this resolves)
}

/** Transcribe one WAV utterance; resolves null on any failure (never throws). */
export function transcribeUtterance(wavPath: string): Promise<CaptionResult | null> {
  return new Promise((resolve) => {
    queue.push({ wav: wavPath, resolve });
    pump();
  });
}

export function stopCaptionWorker(): void {
  shuttingDown = true;
  try {
    proc?.stdin?.end();
    proc?.kill();
  } catch {
    /* already dead */
  }
  proc = null;
}