/**
 * Phase 5: plays the agent's voice in the room.
 *
 * The server synthesizes each agent reply (Piper TTS) and broadcasts it as
 * {t:"agentAudio", audio:<base64 wav>}. Replies are queued so two answers
 * never talk over each other.
 */
let ctx: AudioContext | null = null;
let queue: Promise<void> = Promise.resolve();
let enabled = true;
let activeSource: AudioBufferSourceNode | null = null;

export function setAgentVoiceEnabled(v: boolean): void {
  enabled = v;
  if (!v && activeSource) {
    // Turning the voice off stops whatever is currently speaking.
    try {
      activeSource.onended = null;
      activeSource.stop();
    } catch {
      /* already ended */
    }
    activeSource = null;
  }
}

export function agentVoiceEnabled(): boolean {
  return enabled;
}

function decode(base64: string): ArrayBuffer {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** Queue one agent reply for playback. Sequential; failures are silent. */
export function playAgentAudio(audioB64: string): void {
  if (!enabled || !audioB64) return;
  queue = queue.then(async () => {
    if (!enabled) return;
    try {
      if (!ctx) ctx = new AudioContext();
      if (ctx.state === "suspended") await ctx.resume();
      const buf = await ctx.decodeAudioData(decode(audioB64));
      if (!enabled) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      activeSource = src;
      await new Promise<void>((resolve) => {
        src.onended = () => resolve();
        src.start();
      });
      if (activeSource === src) activeSource = null;
    } catch {
      /* skip this reply; the text is in chat anyway */
    }
  });
}
