"""Video-to-video character replacement. Separate from TI2V image-to-video."""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from api import generation
from api.video import _ffmpeg_bin
from intelligence.hardware import runtime_snapshot, static_profile
from wan_animate import (
    ANIMATE_ID,
    BACKEND,
    CLIP_LEN,
    FPS,
    RESOLUTIONS,
    evaluate_compatibility,
    model_dir,
    runtime_python,
    runtime_root,
    status_payload,
)

router = APIRouter()


class CharacterReplaceRequest(BaseModel):
    video_path: str
    character_image_path: str
    prompt: str = ""
    model_id: str = ANIMATE_ID
    resolution: str = "832x480"
    seed: Optional[int] = None
    sample_steps: int = 20
    project_id: Optional[str] = None
    task_id: Optional[str] = None


def _parse_resolution(value: str) -> tuple[int, int]:
    raw = (value or "832x480").lower().replace("*", "x")
    if raw not in RESOLUTIONS:
        raise RuntimeError(
            f"WAN_ANIMATE_UNSUPPORTED: Resolution {value!r} is not supported. Use {', '.join(RESOLUTIONS)}."
        )
    width, height = raw.split("x")
    return int(width), int(height)


def _probe_video(path: str) -> dict:
    ffmpeg = _ffmpeg_bin()
    proc = subprocess.run(
        [ffmpeg, "-i", path],
        capture_output=True,
        text=True,
        check=False,
    )
    text = (proc.stderr or "") + (proc.stdout or "")
    duration = 0.0
    width = 0
    height = 0
    fps = float(FPS)
    for line in text.splitlines():
        if "Duration:" in line and duration <= 0:
            stamp = line.split("Duration:")[1].split(",")[0].strip()
            parts = stamp.split(":")
            if len(parts) == 3:
                duration = int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        if "Video:" in line and width <= 0:
            for token in line.replace(",", " ").split():
                if "x" in token and token[0].isdigit():
                    sides = token.split("x")
                    if len(sides) == 2 and sides[0].isdigit() and sides[1].split("[")[0].isdigit():
                        width = int(sides[0])
                        height = int(sides[1].split("[")[0])
                        break
            if " fps" in line:
                try:
                    fps = float(line.split(" fps")[0].split()[-1])
                except ValueError:
                    pass
    frames = int(round(duration * fps)) if duration > 0 and fps > 0 else 0
    return {
        "duration_sec": round(duration, 3),
        "width": width,
        "height": height,
        "fps": fps,
        "frame_count": frames,
    }


def _stop(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=4)


def _rss_mb(pid: int) -> float:
    try:
        out = subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)], text=True)
        return int(out.strip().split()[0]) / 1024.0
    except Exception:
        return 0.0


def _assert_launchable() -> dict:
    profile = static_profile()
    runtime = runtime_snapshot()
    report = evaluate_compatibility(profile, runtime)
    if report["ready_to_run"]:
        return report
    reasons = "; ".join(report.get("compatibility_reasons") or ["not ready"])
    if "unsupported_hardware" in (report.get("statuses") or []):
        raise RuntimeError(f"WAN_ANIMATE_UNSUPPORTED: {reasons}")
    if "insufficient_memory" in (report.get("statuses") or []):
        raise RuntimeError(f"WAN_ANIMATE_MEMORY: {reasons}")
    if not report.get("installed"):
        raise RuntimeError(
            "VIDEO_MODEL_MISSING: Download Wan 2.2 Animate 14B in Studio → Video. "
            + reasons
        )
    raise RuntimeError(f"WAN_ANIMATE_UNSUPPORTED: {reasons}")


def _validate_output(path: str, source: dict) -> dict:
    if not os.path.isfile(path) or os.path.getsize(path) < 1000:
        raise RuntimeError("WAN_ANIMATE_FAILED: Output file is missing or empty.")
    probe = _probe_video(path)
    if probe["duration_sec"] <= 0 or probe["frame_count"] < 2:
        raise RuntimeError("WAN_ANIMATE_FAILED: Output video has no usable frames.")
    if source.get("duration_sec") and probe["duration_sec"] < 0.3:
        raise RuntimeError("WAN_ANIMATE_FAILED: Output duration is too short to be a replacement clip.")
    return probe


def run_replace(request: CharacterReplaceRequest, job_id: str) -> tuple[str, dict]:
    if not request.video_path or not os.path.isfile(request.video_path):
        raise RuntimeError("VIDEO_REQUIRED: Attach the source video.")
    if not request.character_image_path or not os.path.isfile(request.character_image_path):
        raise RuntimeError("IMAGE_REQUIRED: Attach the replacement character image.")
    report = _assert_launchable()
    width, height = _parse_resolution(request.resolution)
    source = _probe_video(request.video_path)
    python = runtime_python()
    if not python:
        raise RuntimeError("WAN_ANIMATE_RUNTIME_MISSING: Official Wan2.2 runtime Python is not installed.")

    dest_dir = os.path.expanduser("~/Documents/Canvas/Generated/Video")
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, f"{job_id}.mp4")
    work = tempfile.mkdtemp(prefix="wan-animate-")
    worker = os.path.join(os.path.dirname(os.path.dirname(__file__)), "wan_animate_worker.py")
    seed = request.seed if request.seed is not None else int(time.time()) % 10_000
    steps = max(4, min(40, int(request.sample_steps or 20)))

    generation.set_runtime_job(
        active=True,
        kind="video",
        stage="load",
        percent=4,
        detail="Wan 2.2 Animate",
        model_id=ANIMATE_ID,
        started_at=time.time(),
        error=None,
        cancel=False,
    )
    dropped = generation._unload_all_models()
    if dropped:
        print(f"[wan_animate] freed {dropped} pipeline(s) before Animate", flush=True)
    generation.release_heavy_for_other_work()

    cmd = [
        python, "-u", worker,
        "--runtime-root", str(runtime_root()),
        "--ckpt-dir", str(model_dir()),
        "--video", request.video_path,
        "--character", request.character_image_path,
        "--prompt", request.prompt or "",
        "--output", dest,
        "--work-dir", work,
        "--width", str(width),
        "--height", str(height),
        "--seed", str(seed),
        "--steps", str(steps),
        "--replace",
    ]
    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    t0 = time.time()
    peak_rss = 0.0
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    collected: list[str] = []
    try:
        assert proc.stdout is not None
        while True:
            rss = _rss_mb(proc.pid)
            if rss > peak_rss:
                peak_rss = rss
            if generation.runtime_should_cancel():
                _stop(proc)
                raise RuntimeError("CANCELLED")
            if time.time() - t0 > 4 * 60 * 60:
                _stop(proc)
                raise RuntimeError("WAN_ANIMATE_FAILED: Worker timed out.")
            if proc.poll() is not None:
                rest = proc.stdout.read() or ""
                if rest:
                    collected.append(rest)
                break
            line = proc.stdout.readline()
            if not line:
                time.sleep(0.2)
                continue
            collected.append(line)
            text = line.strip()
            if "STAGE preprocess" in text:
                generation.set_runtime_job(stage="infer", percent=18, detail="preprocess pose/mask")
            elif "STAGE generate" in text:
                generation.set_runtime_job(stage="infer", percent=42, detail="Animate replacement")
            elif text:
                generation.set_runtime_job(detail=text[:120])
            print(line, end="", flush=True)
    except Exception:
        _stop(proc)
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)

    if proc.returncode != 0:
        tail = "".join(collected)[-800:]
        raise RuntimeError(f"WAN_ANIMATE_FAILED: Worker exited {proc.returncode}. {tail}")

    generation.set_runtime_job(stage="validate", percent=92, detail="validate")
    probe = _validate_output(dest, source)
    elapsed = round(time.time() - t0, 1)
    quality = {
        "duration_sec": probe["duration_sec"],
        "source_duration_sec": source.get("duration_sec"),
        "fps": probe["fps"],
        "frame_count": probe["frame_count"],
        "width": probe["width"] or width,
        "height": probe["height"] or height,
        "resolution": f"{probe['width'] or width}x{probe['height'] or height}",
        "backend": BACKEND,
        "model_id": ANIMATE_ID,
        "seed": seed,
        "sample_steps": steps,
        "elapsed_sec": elapsed,
        "peak_worker_rss_mb": round(peak_rss, 1),
        "clip_frames": CLIP_LEN,
        "prompt_consumed": bool((request.prompt or "").strip()),
        "quality_benchmark": "unavailable",
        "project_id": request.project_id,
        "task_id": request.task_id or job_id,
        "memory_kind": report.get("memory_kind"),
    }
    generation.set_runtime_job(active=False, stage="released", percent=100, detail="released")
    return dest, quality


@router.get("/wan-animate/status")
def get_status():
    return status_payload(static_profile(), runtime_snapshot())


@router.post("/generate/character-replace")
async def generate_character_replace(request: CharacterReplaceRequest):
    job_id = request.task_id or f"rep_{uuid.uuid4().hex[:12]}"
    spec = {
        "id": ANIMATE_ID,
        "capability": "CHARACTER_REPLACEMENT",
        "prompt_consumed": True,
    }

    def runner():
        return run_replace(request, job_id)

    async with generation._generation_lock:
        generation.cancel_idle_release()
        try:
            path, quality = await asyncio.to_thread(runner)
        except RuntimeError as err:
            generation.clear_runtime_job(error=str(err)[:240])
            generation.schedule_idle_release()
            msg = str(err)
            if msg.startswith((
                "VIDEO_REQUIRED", "IMAGE_REQUIRED", "CANCELLED",
                "VIDEO_MODEL_MISSING", "VIDEO_CAPABILITY",
                "WAN_ANIMATE_",
            )):
                raise HTTPException(status_code=400, detail=msg) from err
            raise HTTPException(status_code=500, detail=msg) from err
        except Exception as err:
            generation.clear_runtime_job(error=str(err)[:240])
            generation.schedule_idle_release()
            raise HTTPException(status_code=500, detail=str(err)) from err
        generation.schedule_idle_release()

    side = os.path.splitext(path)[0] + ".json"
    payload = {
        "prompt": request.prompt,
        "capability": spec["capability"],
        "prompt_consumed": True,
        "status": "completed",
        "quality": quality,
        "provider_id": spec["id"],
        "source_video": request.video_path,
        "character_image": request.character_image_path,
        "project_id": request.project_id,
        "task_id": job_id,
    }
    try:
        import json
        with open(side, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
    except OSError as err:
        print(f"[wan_animate] sidecar json skipped: {err}", flush=True)

    return {
        "job_id": job_id,
        "file_path": path,
        "status": "completed",
        "capability": spec["capability"],
        "provider_id": spec["id"],
        "prompt_consumed": True,
        "quality": quality,
        "model_id": ANIMATE_ID,
        "backend": BACKEND,
    }
