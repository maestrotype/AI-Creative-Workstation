"""Four local pipelines. Planning does not run a model."""
from __future__ import annotations

from typing import Any

PIPELINES = ("image_to_video", "talking_head", "product_video", "silent_video")

_WAN_WINDOWS = (
    (41, 41 / 24),
    (81, 81 / 24),
    (121, 121 / 24),
)


def video_window_for_speech(speech_sec: float) -> dict[str, Any]:
    """Smallest Wan window that covers the spoken line. Never longer than 121 frames."""
    speech = max(0.0, float(speech_sec))
    for frames, seconds in _WAN_WINDOWS:
        if seconds + 0.05 >= speech:
            return {
                "num_frames": frames,
                "duration_sec": round(seconds, 3),
                "speech_sec": round(speech, 3),
                "covers_speech": True,
            }
    frames, seconds = _WAN_WINDOWS[-1]
    return {
        "num_frames": frames,
        "duration_sec": round(seconds, 3),
        "speech_sec": round(speech, 3),
        "covers_speech": False,
    }


def speech_fit_plan(video_sec: float, speech_sec: float) -> dict[str, Any]:
    """Match the picture to the spoken line without changing the voice tempo.

    A shorter line trims the tail. A line past the Wan maximum holds the last
    frame. Speech is never sped up or cut to fit 41/81/121 frames.
    """
    video = max(0.0, float(video_sec))
    speech = max(0.0, float(speech_sec))
    if speech <= 0 or video <= 0 or abs(speech - video) <= 0.12:
        return {"action": "keep", "duration_sec": round(video, 3), "tempo": 1.0}
    if speech < video:
        return {"action": "trim", "duration_sec": round(speech, 3), "tempo": 1.0}
    return {"action": "hold", "duration_sec": round(speech, 3), "tempo": 1.0}


def _stage(stage_id: str) -> dict[str, str]:
    return {"id": stage_id, "status": "pending"}


def plan_pipeline(name: str, *, speech_sec: float | None = None) -> dict[str, Any]:
    if name not in PIPELINES:
        raise ValueError(f"unknown pipeline {name}")
    window = None
    if name == "silent_video":
        stages = ["prepare_image", "video", "validate"]
    elif name == "image_to_video":
        stages = ["prepare_image", "video", "validate"]
    elif name == "product_video":
        stages = ["analyze", "plan", "video", "assemble", "validate"]
    else:
        window = video_window_for_speech(speech_sec or 0)
        stages = [
            "prepare_image",
            "speech",
            "plan_duration",
            "video",
            "face_crop",
            "lip_sync",
            "mux_audio",
            "validate",
        ]
    return {
        "pipeline": name,
        "stages": [_stage(item) for item in stages],
        "speech_sec": None if speech_sec is None else round(float(speech_sec), 3),
        "video_duration_sec": None if window is None else window["duration_sec"],
        "num_frames": None if window is None else window["num_frames"],
        "covers_speech": None if window is None else window["covers_speech"],
        "includes_speech": name == "talking_head",
        "includes_lip_sync": name == "talking_head",
    }


def advance(trace: dict[str, Any], stage_id: str, status: str, *, detail: str = "") -> dict[str, Any]:
    if status not in {"pending", "running", "done", "error", "cancelled"}:
        raise ValueError(f"unknown status {status}")
    found = False
    for stage in trace.get("stages") or []:
        if stage.get("id") == stage_id:
            stage["status"] = status
            if detail:
                stage["detail"] = detail
            found = True
            break
    if not found:
        raise KeyError(stage_id)
    return trace
