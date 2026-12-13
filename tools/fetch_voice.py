#!/usr/bin/env python3
"""Download the Piper voice used by the Tributary voice agent (phase 5).

The ~120 MB .onnx is too big for plain git (GitHub rejects >100 MB files),
so it lives outside version control. Run this once after cloning:

    python tools/fetch_voice.py [voice-name]

Default voice: en_US-ryan-high. Override the voice the server uses with the
TTS_VOICE env var (path to any piper .onnx).
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
VOICES = os.path.join(HERE, "voices")
voice = sys.argv[1] if len(sys.argv) > 1 else "en_US-ryan-high"
onnx = os.path.join(VOICES, voice + ".onnx")

if os.path.exists(onnx):
    print(f"voice already present: {onnx}")
    sys.exit(0)

os.makedirs(VOICES, exist_ok=True)
subprocess.check_call(
    [sys.executable, "-m", "piper.download_voices", voice, "--download-dir", VOICES]
)
print("downloaded:", onnx)
