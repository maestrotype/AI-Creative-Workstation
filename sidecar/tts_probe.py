#!/usr/bin/env python3
"""Two raw XTTS renders of one line. No silence cleanup and no ffmpeg.

The job JSON is argv[1]: speaker, text, language, out_dir.
Stdout is JSON progress lines, then one result object.
"""
from __future__ import annotations

import json
import os
import sys

import coqui_compat  # noqa: F401 — patch torch.load before TTS import

OUTPUT_SR = 24000


def emit(stage: str, percent: int, detail: str = "") -> None:
    print(json.dumps({"progress": percent, "stage": stage, "detail": detail}), flush=True)


def _levels(wav, sr: int) -> dict:
    import numpy as np

    arr = np.asarray(wav, dtype="float32").reshape(-1)
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    rms = float(np.sqrt(np.mean(arr ** 2))) if arr.size else 0.0

    def db(value: float) -> float | None:
        if value <= 1e-9:
            return None
        return round(20.0 * np.log10(value), 2)

    return {
        "sample_rate": sr,
        "channels": 1,
        "duration_sec": round(arr.size / sr, 3) if sr else 0,
        "peak_db": db(peak),
        "rms_db": db(rms),
        "peak_linear": round(peak, 4),
    }


def _write_playback(wav, dest: str) -> str:
    """48 kHz stereo PCM. The in-app player drops 24 kHz mono and extra WAV chunks."""
    import numpy as np
    import soundfile as sf

    arr = np.asarray(wav, dtype="float32").reshape(-1)
    target = 48000
    if arr.size == 0:
        stereo = np.zeros((1, 2), dtype="float32")
    else:
        grid = np.linspace(0, arr.size - 1, int(round(arr.size * target / OUTPUT_SR)))
        up = np.interp(grid, np.arange(arr.size), arr).astype("float32")
        stereo = np.column_stack([up, up])
    sf.write(dest, stereo, target, subtype="PCM_16")
    return dest


def _write_raw(tts, text: str, speaker: str, language: str, dest: str, split: bool) -> dict:
    import numpy as np
    import soundfile as sf

    wav = np.asarray(
        tts.tts(
            text=text,
            speaker_wav=speaker,
            language=language,
            split_sentences=split,
        ),
        dtype="float32",
    ).reshape(-1)
    stats = _levels(wav, OUTPUT_SR)
    folder = os.path.dirname(dest)
    if folder:
        os.makedirs(folder, exist_ok=True)
    sf.write(dest, wav, OUTPUT_SR, subtype="PCM_16")
    play = _write_playback(wav, dest.replace(".wav", "-play.wav"))
    return {
        "file_path": dest,
        "play_path": play,
        "engine": "xtts",
        "split_sentences": split,
        "processed": False,
        "skipped": ["finish_speech", "ffmpeg", "wan", "ampixa"],
        **stats,
    }


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "usage: tts_probe.py job.json"}))
        return 2
    with open(sys.argv[1], encoding="utf-8") as handle:
        job = json.load(handle)
    speaker = str(job.get("speaker") or "")
    text = str(job.get("text") or "").strip()
    language = "ru" if str(job.get("language") or "").startswith("ru") else "en"
    out_dir = str(job.get("out_dir") or "")
    if not speaker or not os.path.isfile(speaker) or not text or not out_dir:
        print(json.dumps({"ok": False, "error": "speaker, text and out_dir are required"}))
        return 2

    try:
        emit("import", 8, "Loading Coqui TTS")
        from TTS.api import TTS as CoquiTTS
    except ImportError:
        print(json.dumps({"ok": False, "error": "missing-tts"}))
        return 3

    emit("loading_model", 25, "Loading XTTS")
    tts = CoquiTTS("tts_models/multilingual/multi-dataset/xtts_v2")
    emit("synthesizing", 55, "Whole phrase")
    whole = _write_raw(
        tts, text, speaker, language, os.path.join(out_dir, "xtts-whole.wav"), False,
    )
    emit("synthesizing", 80, "Split sentences")
    split = _write_raw(
        tts, text, speaker, language, os.path.join(out_dir, "xtts-split.wav"), True,
    )
    emit("done", 100, "Probe ready")
    print(json.dumps({
        "ok": True,
        "text": text,
        "language": language,
        "takes": [whole, split],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(exc)[:500]}))
        raise SystemExit(1)
