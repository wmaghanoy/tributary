/**
 * Live-caption mic streamer.
 *
 * Taps the room's microphone stream, resamples to 16 kHz mono s16le in an
 * AudioWorklet, and hands ~0.5s binary chunks to a sender (the room
 * WebSocket). The server runs the energy VAD + faster-whisper and broadcasts
 * caption segments back. No second getUserMedia — the existing mic stream is
 * shared, and in-call mic switches are handled via replaceAudioSource().
 */

const WORKLET_SOURCE = `
class CapTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.blocks = [];
    this.frames = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (input && input.length > 0 && input[0] && input[0].length > 0) {
      const ch = input[0];
      const out = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const v = Math.max(-1, Math.min(1, ch[i]));
        out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      this.blocks.push(out);
      this.frames += out.length;
      // Flush ~0.5s worth (at the context's rate) per message.
      if (this.frames >= Math.floor(sampleRate * 0.5)) {
        let merged = this.blocks[0];
        if (this.blocks.length > 1) {
          merged = new Int16Array(this.frames);
          let off = 0;
          for (const b of this.blocks) {
            merged.set(b, off);
            off += b.length;
          }
        }
        this.blocks = [];
        this.frames = 0;
        // Resample to 16 kHz if the browser pinned the context elsewhere.
        const rate = sampleRate;
        let data = merged;
        if (rate !== 16000) {
          const ratio = rate / 16000;
          const n = Math.floor(merged.length / ratio);
          const resampled = new Int16Array(n);
          for (let i = 0; i < n; i++) {
            const pos = i * ratio;
            const i0 = Math.floor(pos);
            const i1 = Math.min(i0 + 1, merged.length - 1);
            const frac = pos - i0;
            resampled[i] = merged[i0] * (1 - frac) + merged[i1] * frac;
          }
          data = resampled;
        }
        this.port.postMessage(data.buffer, [data.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("cap-tap", CapTap);
`;

export type CaptionSeg = {
  participantId: string;
  name: string;
  text: string;
  atMs: number;
};

export class CaptionStream {
  private stream: MediaStream;
  private send: (buf: ArrayBuffer) => void;
  private ctx: AudioContext;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private stopped = false;
  private started = false;

  constructor(stream: MediaStream, send: (buf: ArrayBuffer) => void) {
    this.stream = stream;
    this.send = send;
    this.ctx = new AudioContext({ sampleRate: 16000 });
  }

  async start(): Promise<void> {
    const workletUrl = URL.createObjectURL(
      new Blob([WORKLET_SOURCE], { type: "application/javascript" })
    );
    try {
      await this.ctx.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }
    if (this.stopped) return;

    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, "cap-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
    });
    this.node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (this.stopped || !event.data) return;
      this.send(event.data);
    };
    this.source.connect(this.node);
    if (this.ctx.state === "suspended") await this.ctx.resume();
    this.started = true;
  }

  /** Rebind after an in-call microphone switch (same pattern as PcmRecorder). */
  replaceAudioSource(stream: MediaStream): void {
    if (!this.started || this.stopped || !this.node) return;
    this.stream = stream;
    this.source?.disconnect();
    this.source = this.ctx.createMediaStreamSource(stream);
    this.source.connect(this.node);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.source?.disconnect();
    this.node?.port.close();
    void this.ctx.close();
  }
}