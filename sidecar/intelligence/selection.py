"""Pick one installed execution profile for a task.

Measured quality beats a curated prior. Missing measurements stay missing.
An incompatible model is not replaced by a different task.
"""
from __future__ import annotations

from typing import Any

MODES = ("best", "balanced", "fast", "custom")


def _measured_quality(model_id: str, records: list[dict[str, Any]]) -> float | None:
    scores = [
        float(row["score"])
        for row in records
        if row.get("kind") == "quality"
        and row.get("model_id") == model_id
        and isinstance(row.get("score"), (int, float))
    ]
    if not scores:
        return None
    return sum(scores) / len(scores)


def _measured_speed(model_id: str, records: list[dict[str, Any]]) -> float | None:
    times = [
        float(row["seconds_per_output_second"])
        for row in records
        if row.get("kind") == "performance"
        and row.get("model_id") == model_id
        and isinstance(row.get("seconds_per_output_second"), (int, float))
    ]
    if not times:
        return None
    return times[-1]


def select_model(
    task: str,
    rows: list[dict[str, Any]],
    *,
    mode: str = "best",
    records: list[dict[str, Any]] | None = None,
    override_id: str | None = None,
) -> dict[str, Any]:
    mode = mode if mode in MODES else "best"
    records = records or []
    pool = [row for row in rows if row.get("task") == task]
    rejected: list[dict[str, str]] = []
    eligible: list[dict[str, Any]] = []
    for row in pool:
        if row.get("compatibility") in {"supported", "limited"} and row.get("installed"):
            eligible.append(row)
        else:
            rejected.append({
                "id": row["id"],
                "reason": "; ".join(row.get("compatibility_reasons") or ["incompatible"]),
            })
    if override_id:
        chosen = next((row for row in pool if row["id"] == override_id), None)
        if chosen is None:
            return {
                "task": task,
                "mode": "custom",
                "model_id": None,
                "reason": f"{override_id} is not in the registry for {task}",
                "rejected": rejected,
                "quality_basis": "unavailable",
            }
        if chosen.get("compatibility") == "unsupported" or not chosen.get("installed"):
            return {
                "task": task,
                "mode": "custom",
                "model_id": None,
                "reason": f"{override_id} cannot run: {'; '.join(chosen.get('compatibility_reasons') or [])}",
                "rejected": rejected,
                "quality_basis": "unavailable",
            }
        return {
            "task": task,
            "mode": "custom",
            "model_id": chosen["id"],
            "reason": "manual override of a compatible model",
            "rejected": [item for item in rejected if item["id"] != chosen["id"]],
            "quality_basis": "override",
            "limitations": chosen.get("limitations") or [],
        }
    if not eligible:
        return {
            "task": task,
            "mode": mode,
            "model_id": None,
            "reason": f"no compatible installed model for {task}",
            "rejected": rejected,
            "quality_basis": "unavailable",
        }

    def sort_key(row: dict[str, Any]) -> tuple:
        measured = _measured_quality(row["id"], records)
        speed = _measured_speed(row["id"], records)
        prior = int(row.get("quality_prior") or 0)
        if mode == "fast" and speed is not None:
            return (0, speed, -(measured if measured is not None else prior))
        if measured is not None:
            return (0, -measured, speed if speed is not None else 1e9)
        return (1, -prior, speed if speed is not None else 1e9)

    eligible.sort(key=sort_key)
    chosen = eligible[0]
    measured = _measured_quality(chosen["id"], records)
    if measured is not None:
        basis = "measured"
        reason = f"{chosen['name']} has the best stored quality score for {task}"
    elif mode == "fast" and _measured_speed(chosen["id"], records) is not None:
        basis = "measured"
        reason = f"{chosen['name']} has the best stored speed for {task}"
    else:
        basis = "prior"
        reason = (
            f"{chosen['name']} is the compatible local model for {task}. "
            "No quality benchmark is stored, so this is a prior, not a measurement."
        )
    return {
        "task": task,
        "mode": mode,
        "model_id": chosen["id"],
        "reason": reason,
        "rejected": rejected,
        "quality_basis": basis,
        "limitations": chosen.get("limitations") or [],
    }
