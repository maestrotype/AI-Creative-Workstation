"""Content Packer — FastAPI router.

Endpoints:
  POST /api/packer/probe   — inspect a video file, check capabilities
  POST /api/packer/run     — run the full pipeline (async job + polling)
  GET  /api/packer/status  — poll job progress
  POST /api/packer/cancel  — cancel the running job

The pipeline runs in a background thread (not async) because it calls
blocking subprocess / ffmpeg / Whisper code. Progress is exposed through
a shared dict that the renderer polls via GET /api/packer/status.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

# Make sidecar root importable from api/ subdirectory
_SIDECAR_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _SIDECAR_ROOT not in sys.path:
    sys.path.insert(0, _SIDECAR_ROOT)

router = APIRouter()

# ---------------------------------------------------------------------------
# Job state (single concurrent job — same pattern as generation.py)
# ---------------------------------------------------------------------------

_job_lock = threading.Lock()
_job: dict[str, Any] = {
    "active": False,
    "stage": "idle",        # idle | probe | transcribe | cut | render | captions | covers | done | error
    "percent": 0,
    "msg": "",
    "pack_dir": None,
    "clip_count": 0,
    "llm_provider": None,
    "covers": [],           # list of absolute paths to cover images
    "captions_path": None,  # absolute path to captions.txt
    "error": None,
    "cancel": False,
    "started_at": 0.0,
}


def _update(**kwargs: Any) -> None:
    with _job_lock:
        _job.update(kwargs)


def _should_cancel() -> bool:
    return bool(_job.get("cancel"))


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------

class ProbeRequest(BaseModel):
    video_path: str


class RunRequest(BaseModel):
    video_path: str
    platforms: list[str] = Field(default=["telegram", "instagram"])
    clip_count: int = Field(default=5, ge=1, le=10)
    output_dir: str | None = None   # defaults to ~/Documents/Canvas/Packs/


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@router.post("/packer/probe")
def probe(req: ProbeRequest) -> dict:
    """Quick inspection: duration, capabilities, LLM availability."""
    path = req.video_path.strip()
    if not os.path.isfile(path):
        raise HTTPException(status_code=400, detail="FILE_NOT_FOUND")

    from media_probe import video_duration_sec
    from transcribe import whisper_available
    from packer_captions import detect_llm

    duration = video_duration_sec(path)
    size_mb = round(os.path.getsize(path) / (1024 ** 2), 1)

    return {
        "duration_sec": round(duration, 1),
        "size_mb": size_mb,
        "whisper_available": whisper_available(),
        "llm_provider": detect_llm(),
        "ffmpeg_available": bool(shutil.which("ffmpeg")),
    }


@router.post("/packer/run")
def run_packer(req: RunRequest) -> dict:
    """Start the pipeline in a background thread. Poll /packer/status for progress."""
    with _job_lock:
        if _job["active"]:
            raise HTTPException(status_code=409, detail="A packer job is already running")

    video_path = req.video_path.strip()
    if not os.path.isfile(video_path):
        raise HTTPException(status_code=400, detail="FILE_NOT_FOUND")
    if not shutil.which("ffmpeg"):
        raise HTTPException(status_code=503, detail="FFMPEG_NOT_FOUND")

    _update(
        active=True, stage="starting", percent=1,
        msg="Запуск...", pack_dir=None, clip_count=0,
        llm_provider=None, covers=[], captions_path=None,
        error=None, cancel=False,
        started_at=time.time(),
    )

    t = threading.Thread(
        target=_run_pipeline,
        args=(video_path, req.platforms, req.clip_count, req.output_dir),
        daemon=True,
        name="packer-pipeline",
    )
    t.start()
    return {"ok": True, "msg": "Pipeline started. Poll /api/packer/status for progress."}


@router.get("/packer/status")
def status() -> dict:
    """Return current job state. Frontend polls this every ~800 ms."""
    with _job_lock:
        snap = dict(_job)
    # Compute ETA from percent + elapsed
    elapsed = time.time() - snap.get("started_at", time.time())
    pct = max(1, snap.get("percent", 1))
    eta_sec = int(elapsed / pct * (100 - pct)) if snap.get("active") and pct < 100 else 0
    return {**snap, "eta_sec": eta_sec}


@router.post("/packer/cancel")
def cancel() -> dict:
    _update(cancel=True)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------

def _run_pipeline(
    video_path: str,
    platforms: list[str],
    clip_count: int,
    output_dir: str | None,
) -> None:
    """Blocking pipeline executed in a background thread."""
    try:
        _pipeline(video_path, platforms, clip_count, output_dir)
    except Exception as exc:  # noqa: BLE001
        _update(active=False, stage="error", percent=0,
                msg=str(exc), error=str(exc))
        print(f"[packer] pipeline error: {exc}", flush=True)


def _pipeline(
    video_path: str,
    platforms: list[str],
    clip_count: int,
    output_dir: str | None,
) -> None:
    ffmpeg = shutil.which("ffmpeg")
    assert ffmpeg, "ffmpeg not found"

    # ── 1. Probe ──────────────────────────────────────────────────────────
    _update(stage="probe", percent=3, msg="Анализ файла...")
    from media_probe import video_duration_sec
    duration = video_duration_sec(video_path)
    if duration < 10:
        raise ValueError("Видео слишком короткое (менее 10 секунд)")

    # ── 2. Transcribe ─────────────────────────────────────────────────────
    _update(stage="transcribe", percent=8, msg="Транскрипция речи (Whisper)...")
    from transcribe import transcribe_video, whisper_available

    segments: list[dict] = []
    if whisper_available():
        def _on_progress(stage: str, pct: int, detail: str) -> None:
            mapped = 8 + int(pct * 0.22)   # 8–30%
            _update(percent=mapped, msg=detail)

        result = transcribe_video(
            video_path,
            language="ru",
            model_size="small",
            on_progress=_on_progress,
        )
        segments = result.get("segments") or []
        _update(percent=30, msg=f"Транскрипция готова: {len(segments)} фраз")
    else:
        _update(percent=30, msg="Whisper не установлен — равномерная нарезка")

    if _should_cancel():
        _finish_cancelled()
        return

    # ── 3. Find best clips ────────────────────────────────────────────────
    _update(stage="cut", percent=32, msg="Выбор лучших моментов...")
    from packer_cut import find_best_clips

    clips = find_best_clips(
        segments=segments,
        duration_sec=duration,
        target_count=clip_count,
        min_sec=25.0,
        max_sec=90.0,
    )
    _update(percent=38, msg=f"Выбрано {len(clips)} клипов")

    if _should_cancel():
        _finish_cancelled()
        return

    # ── 4. Create output directory ────────────────────────────────────────
    pack_dir = _make_pack_dir(video_path, output_dir)
    covers_dir = os.path.join(pack_dir, "covers")
    os.makedirs(covers_dir, exist_ok=True)

    # ── 5. Render clips ───────────────────────────────────────────────────
    _update(stage="render", percent=40, msg="Рендер вертикальных роликов...")
    rendered_clips: list[dict] = []

    for idx, clip in enumerate(clips, start=1):
        if _should_cancel():
            _finish_cancelled()
            return

        pct = 40 + int((idx - 1) / len(clips) * 35)
        _update(percent=pct, msg=f"Ролик {idx}/{len(clips)}...")

        out_path = os.path.join(pack_dir, f"clip_{idx:02d}.mp4")
        srt_path = _write_srt(clip, idx, pack_dir)

        ok = _render_clip(
            ffmpeg=ffmpeg,
            video_path=video_path,
            start=clip["start"],
            end=clip["end"],
            srt_path=srt_path,
            out_path=out_path,
        )
        if ok:
            rendered_clips.append({**clip, "path": out_path, "index": idx})
        else:
            print(f"[packer] render failed for clip {idx}", flush=True)

    # ── 6. Covers ─────────────────────────────────────────────────────────
    _update(stage="covers", percent=76, msg="Обложки...")
    for clip_info in rendered_clips:
        if _should_cancel():
            break
        _make_cover(
            ffmpeg=ffmpeg,
            clip_path=clip_info["path"],
            clip_index=clip_info["index"],
            transcript=clip_info.get("transcript", ""),
            covers_dir=covers_dir,
        )

    # Collect cover paths after all covers are written
    covers_list = sorted(
        os.path.join(covers_dir, f)
        for f in os.listdir(covers_dir)
        if f.endswith(".jpg") and not f.endswith("_raw.jpg")
    )
    _update(covers=covers_list)

    # ── 7. Captions ───────────────────────────────────────────────────────
    _update(stage="captions", percent=84, msg="Генерация текстов постов...")
    from packer_captions import generate_captions, detect_llm

    llm_provider = detect_llm()
    _update(
        msg=f"Тексты через {llm_provider}..." if llm_provider else "Тексты по шаблону...",
    )

    captions_text, used_provider = generate_captions(
        clips=rendered_clips,
        platforms=platforms,
        on_progress=lambda msg: _update(msg=msg),
    )

    captions_path = os.path.join(pack_dir, "captions.txt")
    with open(captions_path, "w", encoding="utf-8") as f:
        f.write(captions_text)
    _update(captions_path=captions_path)

    # ── 8. Done ───────────────────────────────────────────────────────────
    _update(
        active=False,
        stage="done",
        percent=100,
        msg=f"Готово! {len(rendered_clips)} роликов",
        pack_dir=pack_dir,
        clip_count=len(rendered_clips),
        llm_provider=used_provider,
        error=None,
        # covers and captions_path were already set above
    )
    print(f"[packer] done → {pack_dir}", flush=True)


# ---------------------------------------------------------------------------
# ffmpeg helpers
# ---------------------------------------------------------------------------

def _render_clip(
    ffmpeg: str,
    video_path: str,
    start: float,
    end: float,
    srt_path: str | None,
    out_path: str,
) -> bool:
    """Cut, crop to 9:16, scale to 1080×1920, embed subtitles."""
    # Build subtitle filter only when srt exists and has content
    vf_parts = [
        # Crop: take centre strip at 9:16 ratio, then scale
        "crop='min(iw,ih*9/16)':'min(ih,iw*16/9)'",
        "scale=1080:1920",
    ]
    if srt_path and os.path.isfile(srt_path):
        escaped = srt_path.replace("\\", "/").replace(":", "\\:")
        vf_parts.append(
            f"subtitles='{escaped}':force_style="
            "'FontSize=22,PrimaryColour=&H00FFFFFF,"
            "OutlineColour=&H00000000,Outline=2,"
            "Alignment=2,MarginV=60'"
        )

    cmd = [
        ffmpeg, "-y",
        "-ss", str(start),
        "-to", str(end),
        "-i", video_path,
        "-vf", ",".join(vf_parts),
        "-c:v", "libx264",
        "-crf", "22",
        "-preset", "fast",
        "-c:a", "aac",
        "-b:a", "128k",
        "-movflags", "+faststart",
        out_path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            print(f"[packer] ffmpeg render stderr: {proc.stderr[-600:]}", flush=True)
            return False
        return os.path.isfile(out_path) and os.path.getsize(out_path) > 1024
    except OSError as exc:
        print(f"[packer] ffmpeg OSError: {exc}", flush=True)
        return False


def _make_cover(
    ffmpeg: str,
    clip_path: str,
    clip_index: int,
    transcript: str,
    covers_dir: str,
) -> None:
    """Extract best frame + overlay title text."""
    raw_cover = os.path.join(covers_dir, f"cover_{clip_index:02d}_raw.jpg")
    final_cover = os.path.join(covers_dir, f"cover_{clip_index:02d}.jpg")

    # 1. Best frame (thumbnail filter samples 300 frames, picks most representative)
    cmd_thumb = [
        ffmpeg, "-y",
        "-i", clip_path,
        "-vf", "thumbnail=300",
        "-frames:v", "1",
        raw_cover,
    ]
    proc = subprocess.run(cmd_thumb, capture_output=True, check=False)
    if proc.returncode != 0 or not os.path.isfile(raw_cover):
        return

    # 2. Build a short title from transcript (first 8 words)
    title = _short_title(transcript)
    if not title:
        shutil.copy(raw_cover, final_cover)
        return

    # Escape for ffmpeg drawtext: backslash special chars
    safe_title = title.replace("'", "\\'").replace(":", "\\:").replace("\\", "\\\\")

    cmd_text = [
        ffmpeg, "-y",
        "-i", raw_cover,
        "-vf",
        (
            f"drawtext=text='{safe_title}':"
            "font='Arial':"
            "fontsize=48:"
            "fontcolor=white:"
            "shadowcolor=black:shadowx=2:shadowy=2:"
            "x=(w-tw)/2:"
            "y=h*0.78"
        ),
        "-q:v", "2",
        final_cover,
    ]
    proc2 = subprocess.run(cmd_text, capture_output=True, check=False)
    if proc2.returncode != 0:
        # Fallback: use raw without text
        shutil.copy(raw_cover, final_cover)

    # Clean up raw
    try:
        os.remove(raw_cover)
    except OSError:
        pass


def _write_srt(clip: dict, clip_index: int, pack_dir: str) -> str | None:
    """Write an .srt file for one clip. Returns path or None if no transcript."""
    transcript = clip.get("transcript", "").strip()
    if not transcript:
        return None

    start_offset = float(clip.get("start", 0.0))
    clip_dur = float(clip.get("end", 0.0)) - start_offset

    # Split transcript into ~5-second subtitle chunks
    words = transcript.split()
    if not words:
        return None

    words_per_chunk = max(8, len(words) // max(1, int(clip_dur / 5)))
    chunks: list[tuple[float, float, str]] = []
    t = 0.0
    chunk_dur = clip_dur / max(1, (len(words) // words_per_chunk + 1))

    for i in range(0, len(words), words_per_chunk):
        chunk_text = " ".join(words[i: i + words_per_chunk])
        chunk_end = min(t + chunk_dur, clip_dur)
        chunks.append((t, chunk_end, chunk_text))
        t = chunk_end

    srt_path = os.path.join(pack_dir, f"clip_{clip_index:02d}.srt")
    with open(srt_path, "w", encoding="utf-8") as f:
        for n, (cs, ce, text) in enumerate(chunks, start=1):
            f.write(f"{n}\n{_srt_ts(cs)} --> {_srt_ts(ce)}\n{text}\n\n")
    return srt_path


def _srt_ts(sec: float) -> str:
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    ms = int((sec - int(sec)) * 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _short_title(transcript: str, max_words: int = 7) -> str:
    """First N meaningful words from transcript."""
    words = [w for w in transcript.split() if len(w) > 2]
    return " ".join(words[:max_words])


# ---------------------------------------------------------------------------
# Output directory
# ---------------------------------------------------------------------------

def _make_pack_dir(video_path: str, output_dir: str | None) -> str:
    base = output_dir
    if not base:
        from canvas_paths import canvas_join
        base = canvas_join("Packs")

    # Human-readable name: ContentPack_2026-11-30_14-32
    date_str = time.strftime("%Y-%m-%d")
    time_str = time.strftime("%H-%M")
    video_name = os.path.splitext(os.path.basename(video_path))[0]
    safe_name = re.sub(r"[^\w\-]", "_", video_name)[:28].strip("_")
    pack_dir = os.path.join(base, f"ContentPack_{date_str}_{time_str}_{safe_name}")

    # Avoid collisions
    if os.path.exists(pack_dir):
        pack_dir = f"{pack_dir}_{int(time.time()) % 1000}"

    os.makedirs(pack_dir, exist_ok=True)
    return pack_dir


def _finish_cancelled() -> None:
    _update(active=False, stage="idle", percent=0,
            msg="Отменено", error=None, cancel=False)
