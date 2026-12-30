"""Luma Ray 3.2 image→video via the Agents API."""
from __future__ import annotations

import base64
import json
import os
import time
import urllib.error
import urllib.request
from io import BytesIO
from typing import Any

from api import generation
from api.runway_cloud import campaign_prompt

LUMA_API = "https://agents.lumalabs.ai/v1"


def _image_payload(path: str) -> dict[str, str]:
    from PIL import Image

    if not path or not os.path.isfile(path):
        raise RuntimeError("IMAGE_REQUIRED: Import a product photo first.")
    image = Image.open(path).convert("RGB")
    w, h = image.size
    longest = max(w, h)
    if longest > 1920:
        scale = 1920 / longest
        image = image.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)
    buf = BytesIO()
    image.save(buf, format="JPEG", quality=92)
    return {
        "data": base64.b64encode(buf.getvalue()).decode("ascii"),
        "media_type": "image/jpeg",
    }


def _request(method: str, path: str, api_key: str, body: dict | None = None, timeout: int = 120) -> Any:
    payload = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{LUMA_API}{path}",
        data=payload,
        method=method,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")[:600]
        if err.code in (401, 403):
            raise RuntimeError("LUMA_AUTH: Check the Luma API key in Settings.") from err
        if err.code == 429:
            raise RuntimeError("LUMA_RATE: Luma rate limit — wait and retry.") from err
        raise RuntimeError(f"LUMA_HTTP_{err.code}: {raw}") from err


def _download(url: str, dest: str) -> None:
    req = urllib.request.Request(url, method="GET", headers={"Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(dest, "wb") as out:
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            out.write(chunk)


def run_luma(*, image_path: str, prompt: str, fmt: str, duration_sec: float, api_key: str, job_id: str) -> str:
    key = (api_key or "").strip()
    if not key:
        raise RuntimeError("LUMA_KEY_REQUIRED: Add a Luma API key in Settings.")

    generation.set_runtime_job(
        model_id="luma/dream-machine-1.6",
        stage="upload",
        prompt=prompt,
        format=fmt,
        job_id=job_id,
    )
    aspect = "9:16" if fmt in ("portrait", "shorts") else ("1:1" if fmt == "square" else "16:9")
    duration = "9s" if (duration_sec or 5) > 6 else "5s"
    body = {
        "model": "ray-3.2",
        "type": "video",
        "prompt": campaign_prompt(prompt),
        "aspect_ratio": aspect,
        "video": {
            "resolution": "720p",
            "duration": duration,
            "start_frame": _image_payload(image_path),
        },
    }
    try:
        created = _request("POST", "/generations", key, body=body)
    except Exception as err:
        generation.clear_runtime_job(error=str(err)[:240])
        raise

    gen_id = created.get("id")
    if not gen_id:
        generation.clear_runtime_job(error="LUMA_SUBMIT_FAILED")
        raise RuntimeError("LUMA_SUBMIT_FAILED: Luma did not return a generation id.")

    deadline = time.time() + 60 * 15
    video_url = None
    while time.time() < deadline:
        time.sleep(4.0)
        try:
            status = _request("GET", f"/generations/{gen_id}", key)
        except Exception:
            continue
        state = str(status.get("state") or "").lower()
        if state == "completed":
            outputs = status.get("output") or []
            if outputs and isinstance(outputs, list):
                first = outputs[0] if isinstance(outputs[0], dict) else {}
                video_url = first.get("url")
            break
        if state == "failed":
            msg = status.get("failure_reason") or status.get("failure_code") or "Task failed on Luma"
            generation.clear_runtime_job(error=str(msg)[:240])
            raise RuntimeError(f"LUMA_FAILED: {msg}")
        generation.set_runtime_job(
            model_id="luma/dream-machine-1.6",
            stage="sampling",
            percent=50,
            prompt=prompt,
            format=fmt,
            job_id=job_id,
        )

    if not video_url:
        generation.clear_runtime_job(error="Luma timed out")
        raise RuntimeError("LUMA_TIMEOUT: Generation did not complete in 15 minutes.")

    from canvas_paths import canvas_join
    dest = canvas_join("Generated", "Video", f"{job_id}.mp4")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    _download(video_url, dest)
    generation.clear_runtime_job()
    return dest
