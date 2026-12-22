"""Static hardware passport and live resource snapshot.

Discovery is cached. Runtime figures are read again before a heavy job.
Neither path starts a model benchmark.
"""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import time
from typing import Any, Callable

_CACHE: dict[str, Any] | None = None
_SAFETY_RATIO = 0.15


def _run(cmd: list[str], timeout: float = 2.0) -> str | None:
    if shutil.which(cmd[0]) is None and not os.path.isfile(cmd[0]):
        return None
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    text = (proc.stdout or "").strip()
    return text or None


def live_probe() -> dict[str, Any]:
    """Cheap identification. GPU name is optional and may be missing."""
    import psutil

    system = platform.system()
    machine = platform.machine()
    cpu_name = platform.processor() or ""
    physical = os.cpu_count() or 0
    logical = physical
    if system == "Darwin":
        brand = _run(["sysctl", "-n", "machdep.cpu.brand_string"])
        if brand:
            cpu_name = brand
        phys = _run(["sysctl", "-n", "hw.physicalcpu"])
        if phys and phys.isdigit():
            physical = int(phys)
        log = _run(["sysctl", "-n", "hw.logicalcpu"])
        if log and log.isdigit():
            logical = int(log)
    vm = psutil.virtual_memory()
    gpu_name = None
    gpu_vendor = None
    if system == "Darwin":
        # One-shot display probe. Callers cache the passport so this is not per job.
        raw = _run(["system_profiler", "SPDisplaysDataType", "-json"], timeout=8)
        if raw and "Apple" in raw:
            gpu_vendor = "Apple"
            gpu_name = "Apple GPU"
            for line in raw.splitlines():
                if "sppci_model" in line or "spdisplays_vendor" in line:
                    continue
            # JSON is bulky; the chip string is the reliable Apple id we already have.
            gpu_name = cpu_name or "Apple GPU"
    vram_bytes = None
    smi = _run(["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"], timeout=3)
    if smi:
        first = smi.splitlines()[0].strip().split()[0]
        if first.isdigit():
            vram_bytes = int(first) * 1024 * 1024
            gpu_vendor = gpu_vendor or "NVIDIA"
            named = _run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], timeout=3)
            if named:
                gpu_name = named.splitlines()[0].strip()
    return {
        "os": system,
        "arch": machine,
        "cpu_name": cpu_name,
        "physical_cores": physical,
        "logical_cores": logical,
        "total_bytes": int(vm.total),
        "gpu_name": gpu_name,
        "gpu_vendor": gpu_vendor,
        "vram_bytes": vram_bytes,
        "python": platform.python_version(),
    }


def _memory_architecture(probe: dict[str, Any]) -> dict[str, Any]:
    total = int(probe.get("total_bytes") or 0)
    vram = probe.get("vram_bytes")
    apple = probe.get("os") == "Darwin" and str(probe.get("arch", "")).lower() in {"arm64", "aarch64"}
    if isinstance(vram, int) and vram > 0:
        kind = "dedicated"
    elif apple:
        kind = "unified"
    else:
        kind = "unknown"
    return {
        "kind": kind,
        "total_bytes": total,
        "total_gb": round(total / (1024 ** 3), 2) if total else 0,
        "unified_bytes": total if kind == "unified" else None,
        "vram_bytes": vram if kind == "dedicated" else None,
    }


def _backends(probe: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Presence of a runtime, not a claim that a model fits."""
    system = probe.get("os")
    arch = str(probe.get("arch", "")).lower()
    apple = system == "Darwin" and arch in {"arm64", "aarch64"}
    cuda = isinstance(probe.get("vram_bytes"), int)
    return {
        "mlx": {"available": apple, "kind": "detected" if apple else "unavailable"},
        "metal": {"available": apple, "kind": "detected" if apple else "unavailable"},
        "coreml": {"available": apple, "kind": "detected" if apple else "unavailable"},
        "cuda": {
            "available": cuda,
            "kind": "detected" if cuda else "unavailable",
        },
        "pytorch": {"available": True, "kind": "assumed_with_sidecar"},
    }


def static_profile(*, refresh: bool = False, probe: dict[str, Any] | None = None) -> dict[str, Any]:
    global _CACHE
    if _CACHE is not None and not refresh and probe is None:
        return _CACHE
    data = probe if probe is not None else live_probe()
    profile = {
        "identity": {
            "os": data.get("os"),
            "arch": data.get("arch"),
            "cpu": data.get("cpu_name") or None,
            "gpu": data.get("gpu_name"),
            "gpu_vendor": data.get("gpu_vendor"),
        },
        "cpu": {
            "physical_cores": data.get("physical_cores"),
            "logical_cores": data.get("logical_cores"),
        },
        "memory": _memory_architecture(data),
        "backends": _backends(data),
        "runtime": {"python": data.get("python")},
        "confidence": "detected",
        "cached": probe is None,
    }
    if probe is None:
        _CACHE = profile
    return profile


def clear_static_cache() -> None:
    global _CACHE
    _CACHE = None


def runtime_snapshot(*, reader: Callable[[], dict[str, Any]] | None = None) -> dict[str, Any]:
    """Live memory. Does not reuse the static passport and does not load MLX."""
    if reader is not None:
        raw = reader()
    else:
        import psutil

        vm = psutil.virtual_memory()
        swap = psutil.swap_memory()
        raw = {
            "available_bytes": int(vm.available),
            "total_bytes": int(vm.total),
            "cpu_percent": psutil.cpu_percent(interval=None),
            "swap_used_bytes": int(swap.used),
            "swap_total_bytes": int(swap.total),
        }
    total = int(raw.get("total_bytes") or 0)
    available = int(raw.get("available_bytes") or 0)
    ratio = (available / total) if total else 0
    if ratio < 0.12:
        pressure = "critical"
    elif ratio < 0.25:
        pressure = "warn"
    else:
        pressure = "normal"
    swap_used = raw.get("swap_used_bytes")
    swap_total = raw.get("swap_total_bytes")
    vram_free = raw.get("vram_free_bytes")
    if vram_free is None:
        vram_free = _vram_free_bytes()
    return {
        "read_at": time.time(),
        "available_bytes": available,
        "total_bytes": total,
        "pressure": pressure,
        "cpu_percent": raw.get("cpu_percent"),
        "swap": {
            "used_bytes": int(swap_used) if isinstance(swap_used, int) else None,
            "total_bytes": int(swap_total) if isinstance(swap_total, int) else None,
            "kind": "measured" if isinstance(swap_used, int) else "unavailable",
        },
        "vram_free_bytes": vram_free,
        "mlx": {
            "current_bytes": None,
            "peak_bytes": None,
            "kind": "unavailable",
            "reason": "MLX allocation lives in the video worker, not this process",
        },
        "gpu_memory": {"kind": "unavailable", "reason": "no sampler in this process"},
        "thermal": {"kind": "unavailable", "reason": "no thermal sampler"},
    }


def _vram_free_bytes() -> int | None:
    """Cheap nvidia-smi read. Missing on Apple Silicon."""
    smi = shutil.which("nvidia-smi")
    if not smi:
        return None
    text = _run([smi, "--query-gpu=memory.free", "--format=csv,noheader,nounits"], timeout=3)
    if not text:
        return None
    token = text.splitlines()[0].strip().split()[0]
    try:
        return int(float(token) * 1024 * 1024)
    except ValueError:
        return None


def memory_fits(required_bytes: int, available_bytes: int, *, margin: float = _SAFETY_RATIO) -> bool:
    if required_bytes <= 0 or available_bytes <= 0:
        return False
    reserve = int(available_bytes * margin)
    return available_bytes - required_bytes >= reserve
