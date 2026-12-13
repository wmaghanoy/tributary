#!/usr/bin/env python3
"""Persistent Piper TTS worker for Tributary (phase 5: voice agent).

Speaks agent replies so the AI has an actual voice in the room. The voice
model is loaded once for the whole server run; requests are serialized FIFO.

Protocol (JSON lines over stdio):
  stdin  -> {"id": "...", "text": "..."}
  stdout <- {"id": "...", "ok": true, "audioB64": "...", "sampleRate": N, "durationMs": N}
  stdout <- {"id": "...", "ok": false, "error": "..."}

Env:
  TTS_VOICE            path to a piper .onnx voice (default: en_US-ryan-high next to this script)
  TTS_LENGTH_SCALE     seconds-per-phoneme multiplier, >1 slower (default 1.0)
"""
import base64
import io
import json
import os
import sys
import time
import warnings

warnings.filterwarnings("ignore")

try:
    from piper_tts import PiperVoice, SynthesisConfig
except ImportError:  # piper-tts < 2.0 rename fallback
    from piper import PiperVoice, SynthesisConfig  # type: ignore

HERE = os.path.dirname(os.path.abspath(__file__))
VOICE = os.environ.get("TTS_VOICE") or os.path.join(HERE, "voices", "en_US-ryan-high.onnx")
LENGTH_SCALE = float(os.environ.get("TTS_LENGTH_SCALE", "1.0"))
MAX_CHARS = 2000

_voice = None


def get_voice():
    global _voice
    if _voice is None:
        if not os.path.exists(VOICE):
            raise FileNotFoundError(f"voice model not found: {VOICE}")
        print(f"[tts-worker] loading voice: {VOICE}", file=sys.stderr, flush=True)
        t0 = time.time()
        _voice = PiperVoice.load(VOICE)
        print(
            f"[tts-worker] voice loaded in {time.time() - t0:.1f}s",
            file=sys.stderr,
            flush=True,
        )
    return _voice


def synth(text: str) -> dict:
    voice = get_voice()
    cfg = SynthesisConfig(length_scale=LENGTH_SCALE) if LENGTH_SCALE != 1.0 else None
    buf = io.BytesIO()
    import wave

    with wave.open(buf, "wb") as wf:
        voice.synthesize_wav(text, wf, syn_config=cfg)
    data = buf.getvalue()
    # Parse the WAV header we just wrote to report sample rate + duration.
    import struct

    sample_rate = 22050
    if len(data) >= 44 and data[36:40] == b"data":
        try:
            sample_rate = struct.unpack_from("<I", data, 24)[0]
            data_size = struct.unpack_from("<I", data, 40)[0]
        except struct.error:
            data_size = len(data) - 44
    else:
        data_size = max(0, len(data) - 44)
    duration_ms = int(data_size / 2 / sample_rate * 1000) if sample_rate else 0
    return {
        "audioB64": base64.b64encode(data).decode("ascii"),
        "sampleRate": sample_rate,
        "durationMs": duration_ms,
    }


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            print(json.dumps({"id": None, "ok": False, "error": f"bad json: {e}"}), flush=True)
            continue
        rid = req.get("id")
        text = str(req.get("text", ""))[:MAX_CHARS].strip()
        if not text:
            print(json.dumps({"id": rid, "ok": False, "error": "empty text"}), flush=True)
            continue
        t0 = time.time()
        try:
            out = synth(text)
            out["id"] = rid
            out["ok"] = True
            out["elapsedMs"] = int((time.time() - t0) * 1000)
            print(json.dumps(out), flush=True)
        except Exception as e:  # noqa: BLE001 - report, stay alive
            print(
                json.dumps({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"}),
                flush=True,
            )


if __name__ == "__main__":
    main()
