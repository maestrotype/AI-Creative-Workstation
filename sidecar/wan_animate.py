"""Wan 2.2 Animate 14B: paths, probes, and hardware compatibility.

Official inference is CUDA + flash_attention. mlx-video does not implement
Animate. This module never loads weights and never starts a benchmark.
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

ANIMATE_ID = "Wan-AI/Wan2.2-Animate-14B"
ANIMATE_NAME = "Wan 2.2 Animate 14B"
BACKEND = "cuda"
# Official BF16 DiT is ~34.5 GB. The full repo with T5, CLIP, VAE, LoRA and
# process_checkpoint is larger; catalog size is the download, not peak VRAM.
APPROX_WEIGHT_BYTES = 72 * 1024 ** 3
DIT_BF16_BYTES = int(34.55 * 1024 ** 3)
# Official single-GPU path keeps the DiT on CUDA with optional CPU offload.
# 16 GB cards cannot hold the BF16 checkpoint. 24 GB is the conservative floor
# for attempting the official runtime; peak inference is unmeasured here.
MIN_VRAM_BYTES = 24 * 1024 ** 3
RECOMMENDED_VRAM_BYTES = 48 * 1024 ** 3
# Host RAM is used for T5 / offload. It is not a substitute for dedicated VRAM.
MIN_SYSTEM_RAM_BYTES = 32 * 1024 ** 3
CLIP_LEN = 77
FPS = 30
RESOLUTIONS = ("832x480", "1280x720")
# One diffusion window. Official WanAnimate.generate walks a longer driving
# video in overlapping windows, so this is not a maximum output duration.

REQUIRED_WEIGHTS = (
    "config.json",
)
PROCESS_MARKERS = (
    "process_checkpoint/det/yolov10m.onnx",
    "process_checkpoint/pose2d/vitpose_h_wholebody.onnx",
    "process_checkpoint/sam2/sam2_hiera_large.pt",
)


def model_dir(model_id: str | None = None) -> Path:
    key = (model_id or ANIMATE_ID).replace("/", "__")
    return Path.home() / "Documents/Canvas/Models" / key


def runtime_root() -> Path:
    env = (os.environ.get("WAN22_ROOT") or "").strip()
    if env:
        return Path(env).expanduser()
    return Path.home() / "Documents/Canvas/Runtimes/Wan2.2"


def runtime_python() -> str | None:
    env = (os.environ.get("WAN_ANIMATE_PYTHON") or "").strip()
    candidates = []
    if env:
        candidates.append(Path(env).expanduser())
    root = runtime_root()
    candidates.extend([
        root / ".venv" / "bin" / "python",
        root / ".venv" / "bin" / "python3",
        root / "venv" / "bin" / "python",
    ])
    for path in candidates:
        if path.is_file():
            return str(path)
    return None


def _has_dit(root: Path) -> bool:
    if not root.is_dir():
        return False
    names = (
        "diffusion_pytorch_model.safetensors",
        "model.safetensors",
        "wan2.2_animate_14B_bf16.safetensors",
    )
    if any((root / name).is_file() for name in names):
        return True
    try:
        return any(root.glob("diffusion_pytorch_model*.safetensors")) or any(
            root.glob("*animate*14B*.safetensors")
        )
    except OSError:
        return False


def weights_ready(model_id: str | None = None) -> bool:
    root = model_dir(model_id)
    if not _has_dit(root):
        return False
    return all((root / marker).is_file() for marker in PROCESS_MARKERS)


def runtime_ready() -> dict[str, Any]:
    root = runtime_root()
    python = runtime_python()
    generate = root / "generate.py"
    preprocess = root / "wan" / "modules" / "animate" / "preprocess" / "preprocess_data.py"
    present = generate.is_file() and preprocess.is_file() and bool(python)
    flash = False
    cuda_torch = False
    detail = "official Wan2.2 runtime is not installed"
    cuda_present = shutil.which("nvidia-smi") is not None
    if present and python and not cuda_present:
        detail = "CUDA is not available on this machine; runtime import was skipped"
    elif present and python:
        try:
            proc = subprocess.run(
                [
                    python,
                    "-c",
                    "import torch, flash_attn; "
                    "print('cuda', torch.cuda.is_available()); "
                    "print('flash', True)",
                ],
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
            out = (proc.stdout or "") + (proc.stderr or "")
            cuda_torch = "cuda True" in out
            flash = proc.returncode == 0 and "flash True" in out
            if proc.returncode != 0:
                detail = (out.strip() or "runtime import failed")[:240]
            elif not cuda_torch:
                detail = "runtime PyTorch has no CUDA device"
            elif not flash:
                detail = "runtime is missing flash_attn"
            else:
                detail = "official CUDA runtime ready"
        except (OSError, subprocess.TimeoutExpired) as err:
            detail = str(err)[:240]
    return {
        "installed": present,
        "python": python,
        "root": str(root),
        "cuda_torch": cuda_torch,
        "flash_attn": flash,
        "detail": detail,
        "ready": present and cuda_torch and flash,
    }


def _vram_free_bytes() -> int | None:
    smi = shutil.which("nvidia-smi")
    if not smi:
        return None
    try:
        proc = subprocess.run(
            [smi, "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    first = (proc.stdout or "").strip().splitlines()
    if not first:
        return None
    token = first[0].strip().split()[0]
    if not token.replace(".", "", 1).isdigit():
        return None
    return int(float(token) * 1024 * 1024)


def evaluate_compatibility(
    profile: dict[str, Any],
    runtime: dict[str, Any],
    *,
    probes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Honest compatibility. Disk presence is not RAM/VRAM load."""
    probes = probes or {}
    backends = profile.get("backends") or {}
    memory = profile.get("memory") or {}
    cuda = bool((backends.get("cuda") or {}).get("available"))
    mlx = bool((backends.get("mlx") or {}).get("available"))
    kind = memory.get("kind")
    vram_total = memory.get("vram_bytes")
    unified = memory.get("unified_bytes")
    available = int(runtime.get("available_bytes") or 0)
    vram_free = runtime.get("vram_free_bytes")
    if vram_free is None and cuda:
        vram_free = _vram_free_bytes()

    installed = bool(probes.get("animate_weights")) if "animate_weights" in probes else weights_ready()
    runtime_info = probes.get("animate_runtime") if "animate_runtime" in probes else runtime_ready()
    if not isinstance(runtime_info, dict):
        runtime_info = {"ready": bool(runtime_info), "installed": bool(runtime_info)}

    reasons: list[str] = []
    statuses: list[str] = []

    if not installed:
        statuses.append("not_installed")
        reasons.append("weights or process_checkpoint files are not installed")
    else:
        statuses.append("installed")

    if not cuda:
        statuses.append("unsupported_hardware")
        reasons.append(
            "Official Wan 2.2 Animate attention requires CUDA: flash_attention asserts "
            "q.device.type == 'cuda'. Apple MLX, Metal, and PyTorch MPS are not a supported backend."
        )
        if mlx:
            reasons.append(
                "mlx-video in this studio runs Wan 2.2 TI2V-5B only. It does not implement Animate, "
                "pose fusion, face adapter, or replacement masks."
            )
        reasons.append(
            "ComfyUI FP8 Animate weights fail on MPS (Float8_e4m3fn). Community MLX ports are not "
            "wired here and are not treated as a supported backend."
        )
    else:
        if not isinstance(vram_total, int) or vram_total <= 0:
            statuses.append("unsupported_hardware")
            reasons.append("CUDA was reported without a dedicated VRAM size")
        elif vram_total < MIN_VRAM_BYTES:
            statuses.append("insufficient_memory")
            reasons.append(
                f"Dedicated VRAM is {round(vram_total / 1024 ** 3, 1)} GB. Official BF16 Animate "
                f"weights are ~34.5 GB. System RAM is not VRAM."
            )
        elif vram_total < RECOMMENDED_VRAM_BYTES:
            statuses.append("partially_compatible")
            reasons.append(
                "Dedicated VRAM is below 48 GB. Official inference uses CPU offload; peak VRAM "
                "for this card is unmeasured (quality benchmark unavailable)."
            )
        else:
            statuses.append("compatible")

        sys_total = int(memory.get("total_bytes") or 0)
        if sys_total and sys_total < MIN_SYSTEM_RAM_BYTES:
            statuses.append("insufficient_memory")
            reasons.append("System RAM is below 32 GB needed for T5 / offload beside the GPU job")

        budget = vram_free if isinstance(vram_free, int) and vram_free > 0 else vram_total
        if isinstance(budget, int) and budget > 0 and budget < MIN_VRAM_BYTES:
            statuses.append("insufficient_memory")
            reasons.append("Free dedicated VRAM is below the 24 GB launch floor")

        if available and available < 8 * 1024 ** 3:
            statuses.append("insufficient_memory")
            reasons.append("Available system memory is below the reserve for preprocess and offload")

        if not runtime_info.get("ready"):
            reasons.append(str(runtime_info.get("detail") or "CUDA runtime with flash_attn is not ready"))

    if kind == "unified" and unified:
        reasons.append(
            f"This machine has {round(int(unified) / 1024 ** 3)} GB unified memory. "
            "Unified memory is not dedicated NVIDIA VRAM."
        )

    ready = (
        installed
        and cuda
        and "unsupported_hardware" not in statuses
        and "insufficient_memory" not in statuses
        and bool(runtime_info.get("ready"))
    )
    if ready:
        statuses.append("ready_to_run")
        klass = "limited" if "partially_compatible" in statuses else "supported"
    elif "unsupported_hardware" in statuses or "insufficient_memory" in statuses:
        klass = "unsupported"
    elif installed:
        klass = "limited"
        statuses.append("partially_compatible")
    else:
        klass = "unsupported"

    # Unique, stable order for UI badges.
    ordered = []
    for item in (
        "not_installed",
        "installed",
        "compatible",
        "partially_compatible",
        "unsupported_hardware",
        "insufficient_memory",
        "ready_to_run",
    ):
        if item in statuses and item not in ordered:
            ordered.append(item)

    return {
        "id": ANIMATE_ID,
        "installed": installed,
        "loaded_in_memory": False,
        "compatibility": klass,
        "compatibility_reasons": reasons,
        "statuses": ordered,
        "ready_to_run": ready,
        "backend": BACKEND if cuda else None,
        "required_backend": BACKEND,
        "runtime": runtime_info,
        "vram_total_bytes": vram_total if kind == "dedicated" else None,
        "vram_free_bytes": vram_free if kind == "dedicated" else None,
        "unified_bytes": unified if kind == "unified" else None,
        "system_available_bytes": available,
        "memory_kind": kind,
        "path": str(model_dir()) if installed else None,
        "quality_benchmark": "unavailable",
    }


def status_payload(profile: dict[str, Any], runtime: dict[str, Any]) -> dict[str, Any]:
    report = evaluate_compatibility(profile, runtime)
    root = model_dir()
    disk = 0
    if root.is_dir():
        for dirpath, _dirs, files in os.walk(root):
            for name in files:
                try:
                    disk += os.path.getsize(os.path.join(dirpath, name))
                except OSError:
                    pass
    report.update({
        "name": ANIMATE_NAME,
        "version": "2.2",
        "task": "video_to_video",
        "capabilities": ["video_to_video", "character_replacement", "character_animation"],
        "modes": ["replacement", "animation"],
        "weight_format": "bf16",
        "weight_variant": "official",
        "approx_bytes": APPROX_WEIGHT_BYTES,
        "disk_bytes": disk,
        "required_vram_bytes": MIN_VRAM_BYTES,
        "recommended_vram_bytes": RECOMMENDED_VRAM_BYTES,
        "required_system_ram_bytes": MIN_SYSTEM_RAM_BYTES,
        "resolutions": list(RESOLUTIONS),
        "clip_frames": CLIP_LEN,
        "fps": FPS,
        "window_duration_sec": CLIP_LEN / FPS,
        "source": "https://huggingface.co/Wan-AI/Wan2.2-Animate-14B",
        "dependencies": [
            "CUDA",
            "PyTorch CUDA",
            "flash_attn",
            "official Wan-Video/Wan2.2 runtime",
            "process_checkpoint: YOLOv10, ViTPose, SAM2",
        ],
        "quality_benchmark": "unavailable",
    })
    return report
