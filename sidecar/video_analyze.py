"""Orchestrate video analysis: duration, scenes, transcript."""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from canvas_paths import access_denied_message, analysis_dir
from media_probe import video_duration_sec
from scene_detect import detect_scenes
from transcribe import transcribe_video, whisper_available
from scene_understand import analyze_visual_scenes
from video_insight import synthesize_video_document
from vision_backend import normalize_llm_provider

CACHE_VERSION = 9

AnalysisProfile = str  # "narration" | "deep"

_analyze_lock = threading.Lock()
_analyze_job: Dict[str, Any] = {
    "active": False,
    "stage": "idle",
    "percent": 0,
    "detail": "",
    "started_at": 0.0,
    "error": None,
}


def _set_job(**patch: Any) -> None:
    _analyze_job.update(patch)


def get_analyze_progress() -> Dict[str, Any]:
    elapsed = 0.0
    if _analyze_job.get("started_at"):
        elapsed = max(0.0, time.time() - float(_analyze_job["started_at"]))
    return {
        "active": bool(_analyze_job.get("active")),
        "stage": _analyze_job.get("stage") or "idle",
        "percent": int(_analyze_job.get("percent") or 0),
        "detail": _analyze_job.get("detail") or "",
        "elapsed_sec": round(elapsed, 1),
        "error": _analyze_job.get("error"),
        "whisper_available": whisper_available(),
    }


def _cache_path(
    video_path: str,
    analysis_profile: str = "narration",
    llm_provider: str = "ollama",
) -> str:
    folder = analysis_dir()
    stat = os.stat(video_path)
    profile = (analysis_profile or "narration").strip().lower()
    if profile not in ("narration", "deep"):
        profile = "narration"
    provider = normalize_llm_provider(llm_provider)
    digest = hashlib.sha1(
        f"{video_path}:{stat.st_mtime_ns}:{stat.st_size}:v{CACHE_VERSION}:{profile}:{provider}".encode()
    ).hexdigest()[:16]
    base = os.path.splitext(os.path.basename(video_path))[0]
    safe = "".join(c if c.isalnum() or c in "-_" else "-" for c in base)[:40] or "video"
    return os.path.join(folder, f"{safe}-{digest}.json")


def load_cached_analysis(
    video_path: str,
    analysis_profile: str = "narration",
    llm_provider: str = "ollama",
) -> Optional[Dict[str, Any]]:
    try:
        path = _cache_path(video_path, analysis_profile, llm_provider)
    except OSError:
        return None
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
        if (
            isinstance(data, dict)
            and data.get("source_path") == video_path
            and int(data.get("cache_version") or 0) == CACHE_VERSION
        ):
            return data
    except (OSError, json.JSONDecodeError, TypeError):
        pass
    return None


def save_cached_analysis(payload: Dict[str, Any]) -> str:
    try:
        profile = str(payload.get("analysis_profile") or "narration")
        provider = str(payload.get("llm_provider") or "ollama")
        path = _cache_path(payload["source_path"], profile, provider)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
    except OSError as err:
        raise RuntimeError(access_denied_message(err)) from err
    payload["cache_path"] = path
    return path


def _progress_cb(stage: str, percent: int, detail: str) -> None:
    _set_job(active=True, stage=stage, percent=percent, detail=detail)


def analyze_video(
    video_path: str,
    *,
    transcribe: bool = True,
    scene_detect: bool = True,
    visual_captions: bool = True,
    language: str = "auto",
    use_cache: bool = True,
    duration_sec: Optional[float] = None,
    analysis_profile: AnalysisProfile = "narration",
    llm_provider: str = "ollama",
) -> Dict[str, Any]:
    resolved = os.path.expanduser(video_path)
    if not os.path.isfile(resolved):
        raise FileNotFoundError(f"Video not found: {resolved}")

    profile = (analysis_profile or "narration").strip().lower()
    if profile not in ("narration", "deep"):
        profile = "narration"
    provider = normalize_llm_provider(llm_provider)

    if use_cache:
        cached = load_cached_analysis(resolved, profile, provider)
        if cached:
            return {**cached, "from_cache": True}

    with _analyze_lock:
        if _analyze_job.get("active"):
            raise RuntimeError("Another video analysis is already running.")
        _set_job(
            active=True,
            stage="starting",
            percent=3,
            detail="Starting analysis",
            started_at=time.time(),
            error=None,
        )

    try:
        from api.generation import cancel_idle_release, release_heavy_for_other_work, run_on_gpu_blocking

        cancel_idle_release()
        run_on_gpu_blocking(release_heavy_for_other_work)
    except Exception as exc:  # noqa: BLE001
        print(f"[analyze] heavy-model release skipped: {exc}", flush=True)

    warnings: List[str] = []

    try:
        if duration_sec is None:
            _progress_cb("probe", 8, "Reading duration")
            try:
                duration_sec = video_duration_sec(resolved)
            except Exception:
                duration_sec = 5.0
        else:
            try:
                duration_sec = float(duration_sec)
            except (ValueError, TypeError):
                duration_sec = 5.0

        if not duration_sec or duration_sec <= 0:
            duration_sec = 5.0

        caption_lang = language if language not in ("", "auto") else "ru"

        scenes: List[Dict[str, Any]] = []
        if scene_detect:
            _progress_cb("scenes", 20, "Detecting scene boundaries")
            try:
                scenes = detect_scenes(resolved, duration_sec)
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"SCENE_DETECT_FAILED: {exc}")
                scenes = [{"index": 0, "start": 0.0, "end": round(duration_sec, 3)}]

        visual_notes: List[Dict[str, Any]] = []
        scene_analysis: List[Dict[str, Any]] = []
        if visual_captions and scenes:
            try:
                frames_dir = os.path.join(
                    analysis_dir(),
                    "frames",
                    os.path.splitext(os.path.basename(_cache_path(resolved, profile, provider)))[0],
                )
                scene_analysis, visual_notes, visual_warnings = analyze_visual_scenes(
                    resolved,
                    scenes,
                    frames_dir,
                    duration_sec=duration_sec,
                    language=caption_lang,
                    on_progress=_progress_cb,
                    profile=profile,
                    provider=provider,
                )
                warnings.extend(visual_warnings)
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"VISUAL_CAPTION_FAILED: {exc}")

        transcript: Dict[str, Any] = {
            "segments": [],
            "language": "unknown",
            "full_text": "",
            "warnings": [],
        }
        if transcribe:
            transcript = transcribe_video(
                resolved,
                language=None if language == "auto" else language,
                model_size="medium",
                on_progress=_progress_cb,
            )
            warnings.extend(transcript.get("warnings") or [])

        document: Dict[str, Any] = {}
        if profile == "deep":
            try:
                document = synthesize_video_document(
                    duration_sec=float(duration_sec),
                    scene_analysis=scene_analysis,
                    transcript=transcript,
                    language=caption_lang if visual_captions else (language if language != "auto" else "ru"),
                    on_progress=_progress_cb,
                    llm_provider=provider,
                )
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"DOCUMENT_SYNTHESIS_FAILED: {exc}")

        payload: Dict[str, Any] = {
            "source_path": resolved,
            "analysis_profile": profile,
            "llm_provider": provider,
            "duration_sec": round(duration_sec, 3),
            "document": document,
            "transcript": {
                "segments": transcript.get("segments") or [],
                "language": transcript.get("language") or "unknown",
                "full_text": transcript.get("full_text") or "",
            },
            "scenes": scenes,
            "scene_analysis": scene_analysis,
            "visual_notes": visual_notes,
            "warnings": warnings,
            "whisper_available": whisper_available(),
            "from_cache": False,
            "cache_version": CACHE_VERSION,
            "visual_quality": (
                "vlm"
                if any(str(row.get("source") or "") == "vlm" and row.get("visual_summary") for row in scene_analysis)
                else "degraded"
            ),
            "vision_model": next(
                (str(row.get("vision_model") or "") for row in scene_analysis if row.get("vision_model")),
                "",
            ) or None,
        }

        save_cached_analysis(payload)
        _set_job(active=False, stage="done", percent=100, detail="Analysis complete")
        return payload
    except Exception as exc:
        _set_job(active=False, stage="error", error=str(exc)[:500])
        raise
