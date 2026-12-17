"""Face-box geometry and a mouth-motion decision. No model is loaded."""
from __future__ import annotations

from typing import Any


def even_box(x: int, y: int, w: int, h: int, frame_w: int, frame_h: int) -> dict[str, int]:
    """Expand a face into a square crop with even edges so ffmpeg yuv420 accepts it."""
    cx = x + w / 2
    cy = y + h / 2
    side = max(w, h) * 1.7
    side = max(64, min(side, frame_w, frame_h))
    side = int(side // 2 * 2)
    left = int(cx - side / 2)
    top = int(cy - side / 2)
    left = max(0, min(left, frame_w - side))
    top = max(0, min(top, frame_h - side))
    left -= left % 2
    top -= top % 2
    return {"x": left, "y": top, "w": side, "h": side}


def mouth_band(box: dict[str, int]) -> dict[str, int]:
    """Lower third of a face crop, where the lips sit."""
    height = box["h"]
    top = box["y"] + int(height * 0.62)
    band_h = max(2, int(height * 0.28) // 2 * 2)
    if top + band_h > box["y"] + height:
        band_h = box["y"] + height - top
    return {"x": box["x"], "y": top, "w": box["w"], "h": band_h}


def mean_abs_diff(left: list[int], right: list[int]) -> float:
    if not left or len(left) != len(right):
        return 0.0
    return sum(abs(a - b) for a, b in zip(left, right)) / len(left)


def mouth_moved(mae: float, *, threshold: float = 6.0) -> bool:
    return mae >= threshold


def motion_report(mae: float | None, *, verified: bool) -> dict[str, Any]:
    if not verified or mae is None:
        return {
            "verified": False,
            "moved": False,
            "mae": None,
            "lip_sync_applied": False,
            "mode_used": "neural_unverified",
            "warning": "LIP_SYNC_MOTION_UNVERIFIED",
        }
    moved = mouth_moved(mae)
    if moved:
        return {
            "verified": True,
            "moved": True,
            "mae": round(mae, 3),
            "lip_sync_applied": True,
            "mode_used": "neural_local",
            "warning": None,
        }
    return {
        "verified": True,
        "moved": False,
        "mae": round(mae, 3),
        "lip_sync_applied": False,
        "mode_used": "neural_no_motion",
        "warning": "LIP_SYNC_NO_MOUTH_MOTION",
    }
