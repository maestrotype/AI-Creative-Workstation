"""Stored measurements. Empty cells stay empty."""
from __future__ import annotations

import json
import os
import time
import uuid
from typing import Any

from canvas_paths import canvas_join


def default_path() -> str:
    folder = canvas_join("Diagnostics")
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, "benchmarks.json")


def load(path: str | None = None) -> list[dict[str, Any]]:
    file_path = path or default_path()
    if not os.path.isfile(file_path):
        return []
    try:
        data = json.loads(open(file_path, encoding="utf-8").read())
    except (OSError, json.JSONDecodeError):
        return []
    return data if isinstance(data, list) else []


def _save(path: str, rows: list[dict[str, Any]]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(rows, handle, ensure_ascii=False, indent=2)


def add_record(record: dict[str, Any], *, path: str | None = None) -> dict[str, Any]:
    kind = record.get("kind")
    if kind not in {"performance", "quality"}:
        raise ValueError("kind must be performance or quality")
    if not record.get("model_id"):
        raise ValueError("model_id is required")
    stored = {
        "id": uuid.uuid4().hex[:12],
        "recorded_at": time.time(),
        "kind": kind,
        "model_id": record["model_id"],
        "backend": record.get("backend"),
        "quantization": record.get("quantization"),
        "resolution": record.get("resolution"),
        "settings": record.get("settings") or {},
        "hardware_id": record.get("hardware_id"),
        "source": record.get("source") or "manual",
    }
    if kind == "performance":
        stored["seconds_per_output_second"] = record.get("seconds_per_output_second")
        stored["peak_bytes"] = record.get("peak_bytes")
        stored["success"] = bool(record.get("success"))
    else:
        stored["metric"] = record.get("metric")
        stored["score"] = record.get("score")
        stored["human"] = bool(record.get("human"))
    file_path = path or default_path()
    rows = load(file_path)
    rows.append(stored)
    _save(file_path, rows)
    return stored


def _cell(kind: str, value: Any) -> dict[str, Any]:
    if value is None:
        return {"kind": "unavailable", "value": None}
    return {"kind": kind, "value": value}


def compare(rows: list[dict[str, Any]], records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per registry model. Speed and quality are measured or unavailable."""
    out = []
    for row in rows:
        model_id = row["id"]
        perf = [item for item in records if item.get("kind") == "performance" and item.get("model_id") == model_id]
        quality = [item for item in records if item.get("kind") == "quality" and item.get("model_id") == model_id]
        latest_perf = perf[-1] if perf else None
        latest_quality = quality[-1] if quality else None
        out.append({
            "model_id": model_id,
            "task": row.get("task"),
            "backend": row.get("backends"),
            "quantization": row.get("quantization"),
            "compatibility": _cell("theoretical", row.get("compatibility")),
            "generation_speed": _cell(
                "measured",
                None if latest_perf is None else latest_perf.get("seconds_per_output_second"),
            ),
            "memory_bytes": _cell(
                "measured",
                None if latest_perf is None else latest_perf.get("peak_bytes"),
            ),
            "duration_sec": _cell("theoretical", row.get("max_duration_sec")),
            "resolution": _cell("theoretical", row.get("resolution")),
            "quality": _cell(
                "measured",
                None if latest_quality is None else latest_quality.get("score"),
            ),
        })
    return out
