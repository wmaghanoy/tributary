#!/usr/bin/env python3
"""Persistent faster-whisper worker for LIVE captions.

Unlike tools/whisper_faster.py (one-shot CLI for finished recordings), this
worker stays alive for the whole server run: the model is loaded once and
kept warm, so each utterance transcribes in ~0.5-1.5s instead of paying the
model-load cost every time.

Protocol — JSON lines over stdin/stdout:
    request : {"id": "...", "wav": "C:\\path\\to utterance.wav"}   (16 kHz mono s16le)
    response: {"id": "...", "ok": true, "text": "...", "language": "en",
               "segments": [{"text": "...", "start": 0.0, "end": 1.2}, ...]}
    error   : {"id": "...", "ok": false, "error": "..."}

Env:
    CAPTION_WHISPER_MODEL  faster-whisper model name (default "base")
"""
import json
import os
import sys


def log(msg):
    sys.stderr.write(f"[caption-worker] {msg}\n")
    sys.stderr.flush()


def load_model():
    from faster_whisper import WhisperModel

    name = os.environ.get("CAPTION_WHISPER_MODEL", "base")
    log(f"loading faster-whisper model '{name}' (cpu/int8)...")
    model = WhisperModel(name, device="cpu", compute_type="int8")
    log("model ready")
    return model


def transcribe(model, wav_path):
    """Transcribe one utterance. Returns (text, language, segments)."""
    # initial_prompt biases decoding toward app vocabulary — without it the
    # base model hears "Tributary AI" as "tip your DEAI" and spoken @mentions
    # (phase 5) never match.
    prompt = os.environ.get(
        "CAPTION_WHISPER_PROMPT",
        "Tributary AI. Tributary is a self-hosted studio app. ",
    ).strip()
    kwargs: dict = dict(beam_size=1, word_timestamps=False)
    if prompt:
        kwargs["initial_prompt"] = prompt
    try:
        segments, info = model.transcribe(wav_path, vad_filter=True, **kwargs)
        seg_list = list(segments)
    except Exception:
        # VAD needs onnxruntime; fall back to plain decoding.
        segments, info = model.transcribe(wav_path, vad_filter=False, **kwargs)
        seg_list = list(segments)
    text = " ".join(s.text.strip() for s in seg_list).strip()
    out_segs = [
        {"text": s.text.strip(), "start": round(float(s.start), 2), "end": round(float(s.end), 2)}
        for s in seg_list
        if s.text.strip()
    ]
    return text, info.language, out_segs


def main():
    model = load_model()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            log(f"bad request line: {line[:120]}")
            continue
        rid = req.get("id", "")
        wav = req.get("wav", "")
        try:
            text, language, segs = transcribe(model, wav)
            resp = {"id": rid, "ok": True, "text": text, "language": language, "segments": segs}
        except Exception as exc:  # keep the worker alive on bad audio
            resp = {"id": rid, "ok": False, "error": str(exc)[:300]}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()