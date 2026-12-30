"""Kling AI (kling-4.0) image→video cloud provider."""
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

KLING_API = "https://api.klingai.com/v1"
KLING_V4_API = "https://api.klingai.com"


def _image_base64(path: str) -> str:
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
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _request(method: str, path: str, api_key: str, body: dict | None = None, timeout: int = 120, base: str = KLING_API) -> Any:
    payload = json.dumps(body).encode("utf-8") if body is not None else None
    url = f"{base}{path}"
    req = urllib.request.Request(
        url,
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
            raise RuntimeError("KLING_AUTH: Check the Kling API key in Settings.") from err
        if err.code == 429:
            raise RuntimeError("KLING_RATE: Kling rate limit — wait and retry.") from err
        raise RuntimeError(f"KLING_HTTP_{err.code}: {raw}") from err


def _task_id(res: dict) -> str:
    data = res.get("data")
    if isinstance(data, list) and data and isinstance(data[0], dict):
        data = data[0]
    if not isinstance(data, dict):
        data = {}
    return str(data.get("id") or data.get("task_id") or res.get("task_id") or res.get("id") or "")


def _poll_result(status_res: dict, use_v4: bool) -> tuple[str, str | None, str]:
    data = status_res.get("data")
    row: dict = {}
    if isinstance(data, list) and data and isinstance(data[0], dict):
        row = data[0]
    elif isinstance(data, dict):
        row = data
    if use_v4 or row.get("outputs") is not None or row.get("status"):
        status = str(row.get("status") or "").lower()
        video_url = None
        for item in row.get("outputs") or []:
            if isinstance(item, dict) and (item.get("type") in (None, "video")) and item.get("url"):
                video_url = item.get("url")
                break
        return status, video_url, str(row.get("message") or "")
    status = str(row.get("task_status") or "").lower()
    videos = (row.get("task_result") or {}).get("videos") or []
    video_url = videos[0].get("url") if videos and isinstance(videos, list) else None
    return status, video_url, str(row.get("task_status_msg") or "")


def _download(url: str, dest: str) -> None:
    req = urllib.request.Request(url, method="GET", headers={"Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(dest, "wb") as out:
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            out.write(chunk)


def run_kling(*, image_path: str, prompt: str, fmt: str, duration_sec: float, api_key: str, job_id: str) -> str:
    key = (api_key or "").strip()
    if not key:
        raise RuntimeError("KLING_KEY_REQUIRED: Add a Kling API key in Settings.")

    generation.set_runtime_job(
        model_id="kling-ai/kling-4.0",
        stage="upload",
        prompt=prompt,
        format=fmt,
        job_id=job_id,
    )
    image_b64 = _image_base64(image_path)
    seconds = max(3, min(10, int(round(duration_sec or 5))))
    dur = "10" if seconds > 6 else "5"
    v4_body = {
        "contents": [
            {"type": "prompt", "text": campaign_prompt(prompt)},
            {"type": "first_frame", "url": f"data:image/jpeg;base64,{image_b64}", "id": "frame_1"},
        ],
        "settings": {"resolution": "1080p", "duration": seconds},
    }
    legacy_body = {
        "model_name": "kling-v1-6",
        "image": image_b64,
        "prompt": campaign_prompt(prompt),
        "duration": dur,
        "mode": "std",
        "cfg_scale": 0.5,
    }

    use_v4 = True
    try:
        res = _request("POST", "/image-to-video/kling-4.0", key, body=v4_body, base=KLING_V4_API)
    except Exception:
        use_v4 = False
        try:
            res = _request("POST", "/videos/image2video", key, body=legacy_body)
        except Exception as err:
            generation.clear_runtime_job(error=str(err)[:240])
            raise

    task_id = _task_id(res)
    if not task_id:
        msg = res.get("message") or "KLING_SUBMIT_FAILED"
        generation.clear_runtime_job(error=str(msg)[:240])
        raise RuntimeError(f"KLING_SUBMIT_FAILED: {msg}")

    deadline = time.time() + 60 * 20
    poll_sec = 4.0
    video_url = None
    status_path = f"/tasks?task_ids={task_id}" if use_v4 else f"/videos/image2video/{task_id}"
    status_base = KLING_V4_API if use_v4 else KLING_API

    while time.time() < deadline:
        time.sleep(poll_sec)
        try:
            status_res = _request("GET", status_path, key, base=status_base)
        except Exception:
            continue

        st, video_url, fail_msg = _poll_result(status_res, use_v4)
        if st in ("succeed", "succeeded") and video_url:
            break
        if st in ("failed", "error"):
            msg = fail_msg or "Task failed on Kling"
            generation.clear_runtime_job(error=str(msg)[:240])
            raise RuntimeError(f"KLING_FAILED: {msg}")

        generation.set_runtime_job(
            model_id="kling-ai/kling-4.0",
            stage="sampling",
            percent=45,
            prompt=prompt,
            format=fmt,
            job_id=job_id,
        )

    if not video_url:
        generation.clear_runtime_job(error="Kling timed out")
        raise RuntimeError("KLING_TIMEOUT: Generation did not complete in 20 minutes.")

    from canvas_paths import canvas_join
    dest = canvas_join("Generated", "Video", f"{job_id}.mp4")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    _download(video_url, dest)
    generation.clear_runtime_job()
    return dest
