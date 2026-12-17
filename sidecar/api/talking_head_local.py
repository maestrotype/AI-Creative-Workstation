from __future__ import annotations

import json
import os
import platform
import subprocess
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from canvas_paths import canvas_join

_ROOT = Path(__file__).resolve().parents[1]
_VENV_PYTHON = _ROOT / ".venv-lipsync" / "bin" / "python3"
_WORKER = _ROOT / "talking_head_worker.py"


def model_home() -> str:
    path = canvas_join("Models", "TalkingHead")
    os.makedirs(path, exist_ok=True)
    return path


def _weights_ready() -> bool:
    hub = Path(model_home()) / "hub" / "models--ampixa--talkinghead" / "snapshots"
    if not hub.is_dir():
        return False
    try:
        return any(item.is_dir() for item in hub.iterdir())
    except OSError:
        return False


def status() -> dict[str, Any]:
    supported = platform.system() == "Darwin" and platform.machine() == "arm64"
    return {
        "supported": supported,
        "engine": "ampixa-talkinghead",
        "backend": "coreml" if supported else "unavailable",
        "packages_ready": _VENV_PYTHON.is_file(),
        "weights_ready": _weights_ready(),
        "neural_available": supported and _VENV_PYTHON.is_file() and _weights_ready(),
        "model_home": model_home(),
    }


def run(
    video_path: str,
    audio_path: str,
    output_path: str,
    emotion: str | None = None,
    timeout_sec: int = 30 * 60,
) -> dict[str, Any]:
    snapshot = status()
    if not snapshot["supported"]:
        raise HTTPException(status_code=503, detail="LOCAL_LIP_SYNC_REQUIRES_APPLE_SILICON")
    if not snapshot["neural_available"]:
        raise HTTPException(status_code=503, detail="LOCAL_LIP_SYNC_NOT_INSTALLED")

    env = {
        **os.environ,
        "HF_HOME": model_home(),
        "TOKENIZERS_PARALLELISM": "false",
    }
    command = [
        str(_VENV_PYTHON),
        str(_WORKER),
        "--video",
        video_path,
        "--audio",
        audio_path,
        "--output",
        output_path,
    ]
    if emotion:
        command.extend(["--emotion", emotion])
    try:
        completed = subprocess.run(
            command,
            cwd=str(_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=504, detail="LOCAL_LIP_SYNC_TIMEOUT") from exc

    payload: dict[str, Any] | None = None
    for line in reversed((completed.stdout or "").splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            payload = json.loads(line)
            break
        except json.JSONDecodeError:
            continue
    if completed.returncode != 0 or not payload or not payload.get("ok"):
        detail = (payload or {}).get("error") or completed.stderr or "Local lip-sync failed"
        raise HTTPException(status_code=500, detail=str(detail)[-800:])
    if not os.path.isfile(output_path):
        raise HTTPException(status_code=500, detail="LOCAL_LIP_SYNC_OUTPUT_MISSING")
    return payload
