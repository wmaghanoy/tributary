#!/usr/bin/env python3
"""whisper.cpp-compatible CLI backed by faster-whisper.

Tributary's transcribe job speaks the whisper.cpp CLI contract:
    whisper-cli -m MODEL -f AUDIO -l auto -t 4 -ojf -of PREFIX --no-prints
and reads PREFIX.json in whisper.cpp's full-JSON shape. This wrapper emits
exactly that, so the server job needs no parser changes:

    {
      "result": { "language": "en" },
      "transcription": [
        { "text": "...", "offsets": {"from": ms, "to": ms},
          "tokens": [{"text": " word", "offsets": {"from": ms, "to": ms}}, ...] }
      ]
    }

Configure the server with:
    WHISPER_CLI  = path to python.exe
    WHISPER_SCRIPT = path to this file
"""
import json
import os
import sys


def parse_args(argv):
    model = "base"
    audio = None
    language = "auto"
    threads = 4
    out_prefix = "out"
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "-m" and i + 1 < len(argv):
            model = argv[i + 1]; i += 2
        elif a == "-f" and i + 1 < len(argv):
            audio = argv[i + 1]; i += 2
        elif a == "-l" and i + 1 < len(argv):
            language = argv[i + 1]; i += 2
        elif a == "-t" and i + 1 < len(argv):
            threads = int(argv[i + 1]); i += 2
        elif a == "-of" and i + 1 < len(argv):
            out_prefix = argv[i + 1]; i += 2
        elif a in ("-ojf", "-oj", "--no-prints", "-nt"):
            i += 1
        else:
            i += 1  # ignore unknown flags
    return model, audio, language, threads, out_prefix


def map_model(model_arg):
    """Map a ggml-*.bin path (or name) to a faster-whisper model name."""
    name = os.path.basename(str(model_arg)).lower()
    for size in ("large-v3", "large", "medium", "small", "base", "tiny"):
        if size in name:
            return "deepdml/faster-whisper-large-v3-turbo-ct2" if size == "large-v3" else size
    return "base"


def main():
    model_arg, audio, language, threads, out_prefix = parse_args(sys.argv[1:])
    if not audio or not os.path.exists(audio):
        print(f"whisper_faster: audio not found: {audio}", file=sys.stderr)
        return 2

    from faster_whisper import WhisperModel

    size = map_model(model_arg)
    model = WhisperModel(
        size, device="cpu", compute_type="int8", cpu_threads=max(1, threads)
    )

    lang = language if (language and language != "auto") else None
    try:
        segments, info = model.transcribe(
            audio, language=lang, word_timestamps=True, beam_size=1, vad_filter=True
        )
    except Exception:
        # onnxruntime missing -> VAD unavailable; retry without it.
        segments, info = model.transcribe(
            audio, language=lang, word_timestamps=True, beam_size=1, vad_filter=False
        )

    transcription = []
    for seg in segments:
        text = (seg.text or "").strip()
        if not text:
            continue
        tokens = []
        for w in (seg.words or []):
            word = w.word or ""
            if not word:
                continue
            # tokensToWords() in the server treats a leading space as the
            # start of a new word — faster-whisper words already carry it.
            tokens.append({
                "text": word if word[0].isspace() else " " + word,
                "offsets": {"from": int(round(w.start * 1000)),
                            "to": int(round(w.end * 1000))},
            })
        transcription.append({
            "text": text,
            "offsets": {"from": int(round(seg.start * 1000)),
                        "to": int(round(seg.end * 1000))},
            "tokens": tokens,
        })

    out = {
        "result": {"language": getattr(info, "language", None)},
        "transcription": transcription,
    }
    with open(out_prefix + ".json", "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())