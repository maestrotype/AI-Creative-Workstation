"""Vision and text chat for video analysis: LM Studio or Ollama."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import List, Optional

from scene_understand import is_vision_model

LM_STUDIO_MODELS = "http://127.0.0.1:1234/v1/models"
LM_STUDIO_CHAT = "http://127.0.0.1:1234/v1/chat/completions"


def normalize_llm_provider(value: str | None) -> str:
    raw = (value or "ollama").strip().lower().replace("-", "_")
    if raw in ("lmstudio", "lm_studio"):
        return "lm_studio"
    return "ollama"


def prefer_loaded_model(ids: List[str]) -> Optional[str]:
    """Pick a loaded LM Studio id. Vision names win, then any Qwen, else the first."""
    cleaned = [item.strip() for item in ids if item and item.strip()]
    if not cleaned:
        return None
    vision = [item for item in cleaned if is_vision_model(item)]
    if vision:
        return vision[0]
    qwen = [item for item in cleaned if "qwen" in item.lower()]
    if qwen:
        return qwen[0]
    return cleaned[0]


def list_lm_studio_models() -> List[str]:
    try:
        with urllib.request.urlopen(LM_STUDIO_MODELS, timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        return []
    rows = data.get("data") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        return []
    return [str(row.get("id") or "") for row in rows if isinstance(row, dict) and row.get("id")]


def lm_studio_catalog() -> List[dict]:
    """Downloaded LM Studio models. `/api/v0/models` includes ones that are not loaded yet."""
    try:
        with urllib.request.urlopen("http://127.0.0.1:1234/api/v0/models", timeout=4) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        return [{"id": model_id, "type": "llm", "state": "loaded"} for model_id in list_lm_studio_models()]
    rows = data.get("data") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        rows = data.get("models") if isinstance(data, dict) else []
    if not isinstance(rows, list):
        return []
    out: List[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        model_id = str(row.get("id") or row.get("key") or row.get("model") or "").strip()
        if not model_id:
            continue
        state = str(row.get("state") or "").lower()
        out.append({
            "id": model_id,
            "type": str(row.get("type") or ""),
            "state": "loaded" if state == "loaded" or row.get("loaded") is True else state,
        })
    return out


def load_lm_studio_model(model: str, timeout: int = 600) -> bool:
    """Ask LM Studio to load a downloaded model. False when the server refuses."""
    payload = json.dumps({"model": model}).encode("utf-8")
    req = urllib.request.Request(
        "http://127.0.0.1:1234/api/v0/models/load",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            resp.read()
        return True
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        return False


def lm_studio_model_id() -> Optional[str]:
    return prefer_loaded_model(list_lm_studio_models())


def lm_studio_complete(
    prompt: str,
    images_b64: Optional[List[str]] = None,
    *,
    model: str | None = None,
    max_tokens: int = 800,
    temperature: float = 0.1,
    timeout: int = 240,
) -> Optional[str]:
    """OpenAI-compatible chat. Images are JPEG data-URLs when provided."""
    resolved = (model or "").strip() or lm_studio_model_id()
    if not resolved:
        return None
    if images_b64:
        content: object = [{"type": "text", "text": prompt}]
        for blob in images_b64:
            content.append({
                "type": "image_url",
                "image_url": {"url": f"data:image/jpeg;base64,{blob}"},
            })
    else:
        content = prompt
    payload = json.dumps({
        "model": resolved,
        "messages": [{"role": "user", "content": content}],
        "temperature": temperature,
        "max_tokens": max_tokens,
    }).encode("utf-8")
    req = urllib.request.Request(
        LM_STUDIO_CHAT,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        return None
    choices = body.get("choices") if isinstance(body, dict) else None
    if not isinstance(choices, list) or not choices:
        return None
    message = (choices[0] or {}).get("message") or {}
    text = message.get("content")
    if not str(text or "").strip():
        text = message.get("reasoning_content") or message.get("reasoning")
    if isinstance(text, list):
        parts = [str(part.get("text") or "") for part in text if isinstance(part, dict)]
        text = "\n".join(part for part in parts if part)
    return str(text or "").strip() or None
