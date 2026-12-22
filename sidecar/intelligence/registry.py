"""Task-oriented model registry. The sidecar is the source of truth.

Categories without an installed execution profile stay empty. Nothing here
downloads or loads weights.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

TASKS = (
    "llm",
    "vlm",
    "image_generation",
    "image_to_video",
    "text_to_video",
    "image_animation",
    "video_to_video",
    "character_replacement",
    "character_animation",
    "speech_to_text",
    "text_to_speech",
    "voice_cloning",
    "lip_sync",
    "face_restoration",
    "image_upscale",
    "video_upscale",
    "video_enhancement",
)

# Curated prior. Not a measured quality score.
_WAN = "Anes1032/Wan2.2-TI2V-5B-mlx-q8"
_ANIMATE = "Wan-AI/Wan2.2-Animate-14B"


def _sidecar_root() -> Path:
    return Path(__file__).resolve().parents[1]


def _animate_weights_ready() -> bool:
    try:
        from wan_animate import weights_ready
        return weights_ready()
    except Exception:
        return False


def _animate_runtime_probe() -> dict[str, Any]:
    try:
        from wan_animate import runtime_ready
        return runtime_ready()
    except Exception as err:  # noqa: BLE001
        return {"ready": False, "installed": False, "detail": str(err)[:200]}


def default_probes() -> dict[str, Any]:
    from canvas_paths import voice_dir

    root = _sidecar_root()
    wan_dir = Path.home() / "Documents/Canvas/Models" / _WAN.replace("/", "__")
    speaker = Path(voice_dir()) / "speaker.wav"
    hub = Path.home() / "Documents/Canvas/Models/TalkingHead/hub/models--ampixa--talkinghead/snapshots"
    weights = False
    try:
        weights = hub.is_dir() and any(item.is_dir() for item in hub.iterdir())
    except OSError:
        weights = False
    return {
        "wan_weights": all((wan_dir / name).is_file() for name in (
            "model.safetensors", "t5_encoder.safetensors", "vae.safetensors", "config.json",
        )),
        "animate_weights": _animate_weights_ready(),
        "animate_runtime": _animate_runtime_probe(),
        "xtts_python": (root / ".venv-tts" / "bin" / "python").is_file() or (root / ".venv-tts" / "bin" / "python3").is_file(),
        "speaker_wav": speaker.is_file() and speaker.stat().st_size > 44,
        "ampixa_python": (root / ".venv-lipsync" / "bin" / "python3").is_file(),
        "ampixa_weights": weights,
        "ruaccent": (root / ".venv-tts").is_dir(),
    }


def _entry(**fields: Any) -> dict[str, Any]:
    base = {
        "version": "1",
        "parameter_count": None,
        "quantization": None,
        "required_bytes": None,
        "recommended_bytes": None,
        "backends": [],
        "resolution": None,
        "frame_counts": [],
        "max_duration_sec": None,
        "license": None,
        "local": True,
        "quality_prior": None,
        "limitations": [],
    }
    base.update(fields)
    return base


def catalog() -> list[dict[str, Any]]:
    """Static descriptors. Availability is applied in evaluate()."""
    gib = 1024 ** 3
    return [
        _entry(
            id=_WAN,
            name="Wan 2.2 TI2V-5B",
            task="image_to_video",
            architecture="wan2.2-ti2v",
            parameter_count="5B",
            quantization="q8",
            required_bytes=24 * gib,
            recommended_bytes=36 * gib,
            backends=["mlx"],
            resolution="832x480",
            frame_counts=[41, 81, 121],
            max_duration_sec=121 / 24,
            license="see model card",
            quality_prior=3,
            limitations=[
                "Native frame is 832x480.",
                "Does not articulate speech. Mouth motion belongs to lip-sync.",
                "A single still cannot invent a large pose change.",
            ],
        ),
        _entry(
            id=_ANIMATE,
            name="Wan 2.2 Animate 14B",
            version="2.2",
            task="character_replacement",
            architecture="wan2.2-animate",
            parameter_count="14B",
            quantization="bf16",
            required_bytes=24 * gib,
            recommended_bytes=48 * gib,
            backends=["cuda"],
            resolution="832x480",
            frame_counts=[77],
            max_duration_sec=None,
            license="Apache-2.0",
            quality_prior=4,
            capabilities=["video_to_video", "character_replacement", "character_animation"],
            weight_format="safetensors",
            weight_variant="official-bf16",
            source="https://huggingface.co/Wan-AI/Wan2.2-Animate-14B",
            dependencies=[
                "CUDA",
                "PyTorch CUDA",
                "flash_attn",
                "official Wan-Video/Wan2.2 runtime",
                "YOLOv10 + ViTPose + SAM2 process_checkpoint",
            ],
            limitations=[
                "Official attention asserts CUDA. Apple MLX/Metal/MPS is not a supported backend.",
                "Replacement preprocessing is single-person only.",
                "77 frames is one generation window. Longer driving videos are processed in overlapping windows.",
                "Quality benchmark unavailable until a measured run is stored.",
            ],
        ),
        _entry(
            id="xtts-v2",
            name="XTTS voice clone",
            task="voice_cloning",
            architecture="xtts",
            backends=["pytorch"],
            license="Coqui CPML non-commercial",
            required_bytes=2 * gib,
            recommended_bytes=4 * gib,
            quality_prior=2,
            limitations=["Clones timbre. Russian stress is applied before synthesis."],
        ),
        _entry(
            id="ruaccent",
            name="RUAccent",
            task="text_to_speech",
            architecture="ruaccent",
            backends=[],
            required_bytes=1 * gib,
            recommended_bytes=2 * gib,
            quality_prior=2,
            limitations=["Marks stress. It does not synthesize audio by itself."],
        ),
        _entry(
            id="ampixa-talkinghead",
            name="Ampixa Talking Head",
            task="lip_sync",
            architecture="talkinghead",
            backends=["coreml"],
            required_bytes=2 * gib,
            recommended_bytes=4 * gib,
            license="see model card",
            quality_prior=1,
            limitations=[
                "Runs on a face crop when a face is found.",
                "A silent or still mouth is not a successful lip-sync.",
            ],
        ),
    ]


def _installed(entry: dict[str, Any], probes: dict[str, Any]) -> bool:
    model_id = entry["id"]
    if model_id == _WAN:
        return bool(probes.get("wan_weights"))
    if model_id == _ANIMATE:
        return bool(probes.get("animate_weights"))
    if model_id == "xtts-v2":
        return bool(probes.get("xtts_python") and probes.get("speaker_wav"))
    if model_id == "ruaccent":
        return bool(probes.get("ruaccent"))
    if model_id == "ampixa-talkinghead":
        return bool(probes.get("ampixa_python") and probes.get("ampixa_weights"))
    return False


def evaluate(
    profile: dict[str, Any],
    runtime: dict[str, Any],
    *,
    probes: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    probes = probes if probes is not None else default_probes()
    backends = (profile.get("backends") or {})
    available = int(runtime.get("available_bytes") or 0)
    from intelligence.hardware import memory_fits

    rows = []
    for entry in catalog():
        if entry["id"] == _ANIMATE:
            from wan_animate import evaluate_compatibility

            report = evaluate_compatibility(profile, runtime, probes=probes)
            rows.append({
                **entry,
                "installed": report["installed"],
                "loaded_in_memory": False,
                "compatibility": report["compatibility"],
                "compatibility_reasons": report["compatibility_reasons"],
                "statuses": report["statuses"],
                "ready_to_run": report["ready_to_run"],
                "path": report.get("path"),
                "quality_benchmark": "unavailable",
            })
            continue
        reasons: list[str] = []
        need = entry.get("backends") or []
        backend_ok = all(bool((backends.get(name) or {}).get("available")) for name in need)
        if not backend_ok:
            reasons.append(f"backend missing: {', '.join(need) or 'none'}")
        installed = _installed(entry, probes)
        if not installed:
            reasons.append("weights or runtime files are not installed")
        required = int(entry.get("required_bytes") or 0)
        fits = memory_fits(required, available) if required else available > 0
        if not fits:
            reasons.append("available memory is below the required budget plus reserve")
        if installed and backend_ok and fits:
            klass = "limited" if entry.get("limitations") else "supported"
        elif installed and backend_ok and not fits:
            klass = "unsupported"
        elif not backend_ok:
            klass = "unsupported"
        else:
            klass = "unsupported"
        rows.append({
            **entry,
            "installed": installed,
            "compatibility": klass,
            "compatibility_reasons": reasons,
            "path": None,
        })
    return rows


def tasks_payload(rows: list[dict[str, Any]]) -> dict[str, Any]:
    by_task: dict[str, list[dict[str, Any]]] = {task: [] for task in TASKS}
    for row in rows:
        by_task.setdefault(row["task"], []).append(row)
    return {"tasks": list(TASKS), "models": rows, "by_task": by_task}
