"""Remote compute helpers: GPU passport and generated-file download."""
from __future__ import annotations

import os
import platform
import subprocess
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse

router = APIRouter()

_ALLOWED_EXT = {".png", ".jpg", ".jpeg", ".webp", ".mp4", ".mov", ".webm", ".mkv", ".glb", ".obj", ".wav", ".json"}


def _run(cmd: list[str], timeout: float = 3.0) -> Optional[str]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    text = (proc.stdout or "").strip()
    return text or None


def _nvidia() -> tuple[Optional[str], Optional[float], Optional[str]]:
    line = _run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
    if not line:
        return None, None, None
    parts = [part.strip() for part in line.splitlines()[0].split(",")]
    name = parts[0] if parts else None
    vram = None
    if len(parts) > 1:
        try:
            vram = round(float(parts[1]) / 1024.0, 1)
        except ValueError:
            vram = None
    cuda_version = None
    smi = _run(["nvidia-smi"])
    if smi and "CUDA Version:" in smi:
        cuda_version = smi.split("CUDA Version:", 1)[1].strip().split()[0]
    return name, vram, cuda_version


def _ram_gb() -> Optional[float]:
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page = os.sysconf("SC_PAGE_SIZE")
        return round((pages * page) / (1024 ** 3), 1)
    except (ValueError, OSError, AttributeError):
        return None


def _allowed_file(path: str) -> bool:
    resolved = os.path.realpath(path)
    if not os.path.isfile(resolved):
        return False
    ext = os.path.splitext(resolved)[1].lower()
    if ext not in _ALLOWED_EXT:
        return False
    home = os.path.realpath(os.path.expanduser("~"))
    generated = os.path.realpath(os.path.expanduser("~/Documents/Canvas/Generated"))
    workspace = os.path.realpath("/workspace")
    return (
        resolved.startswith(generated + os.sep)
        or resolved.startswith(home + os.sep)
        or resolved.startswith(workspace + os.sep)
        or resolved.startswith("/tmp/")
    )


@router.get("/compute/status")
def compute_status():
    gpu_name, vram_gb, cuda_version = _nvidia()
    system = platform.system()
    machine = platform.machine()
    ram_gb = _ram_gb()
    apple = system == "Darwin" and machine in {"arm64", "aarch64"}
    if apple:
        brand = _run(["sysctl", "-n", "machdep.cpu.brand_string"]) or "Apple Silicon"
        gpu_name = brand.replace("Apple ", "")
        if ram_gb:
            vram_gb = round(ram_gb * 0.75)
        platform_id = "apple_silicon"
    elif gpu_name:
        platform_id = "nvidia_cuda"
    else:
        platform_id = "cpu"
        gpu_name = platform.processor() or "CPU"
        vram_gb = ram_gb
    return {
        "ok": True,
        "gpu_name": gpu_name,
        "gpuName": gpu_name,
        "vram_gb": vram_gb,
        "vramGb": vram_gb,
        "ram_gb": ram_gb,
        "ramGb": ram_gb,
        "cuda": bool(cuda_version or platform_id == "nvidia_cuda"),
        "cuda_version": cuda_version,
        "cudaVersion": cuda_version,
        "platform": platform_id,
        "os": system,
        "arch": machine,
    }


@router.get("/compute/file")
def compute_file(path: str = Query(..., min_length=1)):
    if not _allowed_file(path):
        raise HTTPException(status_code=404, detail="File is not available")
    return FileResponse(os.path.realpath(path), filename=os.path.basename(path))
