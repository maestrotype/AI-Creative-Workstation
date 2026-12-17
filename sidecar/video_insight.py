"""Synthesize a full-video description from per-scene VLM rows and transcript."""
from __future__ import annotations

import json
from typing import Any, Callable, Dict, List, Optional

from script_llm import DEFAULT_OLLAMA_MODEL, _try_ollama

ProgressFn = Optional[Callable[[str, int, str], None]]


def _fmt_time(sec: float) -> str:
    m = int(sec // 60)
    s = int(sec % 60)
    return f"{m}:{s:02d}"


def _compact_timeline(
    scene_analysis: List[Dict[str, Any]],
    *,
    max_rows: int = 40,
) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for row in scene_analysis:
        if not isinstance(row, dict):
            continue
        summary = str(row.get("detailed_description") or row.get("visual_summary") or "").strip()
        if not summary:
            continue
        rows.append({
            "t": f"{_fmt_time(float(row.get('start', 0)))}-{_fmt_time(float(row.get('end', 0)))}",
            "summary": summary[:420],
            "actions": (row.get("actions") or [])[:6],
            "ui": (row.get("ui_elements") or [])[:8],
            "text_on_screen": (row.get("on_screen_text") or [])[:8],
            "type": str(row.get("screen_type") or ""),
        })
    if len(rows) > max_rows:
        step = max(1, len(rows) // max_rows)
        rows = rows[::step][:max_rows]
    return rows


def synthesize_video_document(
    *,
    duration_sec: float,
    scene_analysis: List[Dict[str, Any]],
    transcript: Dict[str, Any],
    language: str = "ru",
    on_progress: ProgressFn = None,
    llm_provider: str = "ollama",
) -> Dict[str, Any]:
    """LLM pass: holistic summary, topics, and key moments (deep analysis profile)."""
    ru = (language or "ru").startswith("ru")
    timeline = _compact_timeline(scene_analysis)
    spoken = str(transcript.get("full_text") or "").strip()
    if len(spoken) > 6000:
        spoken = spoken[:6000] + "…"

    if on_progress:
        on_progress("synthesis", 88, "Building full video description")

    if not timeline and not spoken:
        return {
            "available": False,
            "reason": "no_visual_or_audio",
        }

    payload = {
        "duration_sec": round(duration_sec, 1),
        "timeline": timeline,
        "transcript_excerpt": spoken or ("(нет речи)" if ru else "(no speech)"),
    }
    blob = json.dumps(payload, ensure_ascii=False, indent=0)

    if ru:
        ask = f"""Ты аналитик видео. По таймлайну кадров и расшифровке речи составь ПОЛНОЕ описание ролика.
Не выдумывай то, чего нет в данных. Если речи нет — опирайся только на кадры.

Данные:
{blob}

Верни ТОЛЬКО JSON:
{{
  "title_guess": "короткое рабочее название",
  "one_liner": "одно предложение — о чём ролик",
  "content_type": "screencast|tutorial|demo|interview|vlog|other",
  "summary": "развёрнутое описание 2-4 абзаца: цель, структура, что показывают, чем заканчивается",
  "topics": ["тема 1", "тема 2"],
  "audience": "для кого это и что зритель узнает",
  "key_moments": [
    {{"start_sec": 0, "end_sec": 0, "label": "что происходит", "why_it_matters": "зачем это важно в ролике"}}
  ],
  "visual_vs_spoken": "как картинка соотносится с речью (дублирует / дополняет / речи нет)",
  "notable_ui_or_objects": ["видимые продукты, бренды, интерфейсы"],
  "open_questions": ["что осталось неясно из материала"]
}}"""
    else:
        ask = f"""You are a video analyst. Using frame timeline and speech transcript, write a FULL description.
Do not invent facts absent from the data. If there is no speech, use visuals only.

Data:
{blob}

Return ONLY JSON:
{{
  "title_guess": "short working title",
  "one_liner": "one sentence — what the video is about",
  "content_type": "screencast|tutorial|demo|interview|vlog|other",
  "summary": "2-4 paragraphs: goal, structure, what is shown, how it ends",
  "topics": ["topic 1", "topic 2"],
  "audience": "who it is for and what they learn",
  "key_moments": [
    {{"start_sec": 0, "end_sec": 0, "label": "what happens", "why_it_matters": "why it matters in the video"}}
  ],
  "visual_vs_spoken": "how picture relates to speech",
  "notable_ui_or_objects": ["visible products, brands, UI"],
  "open_questions": ["what remains unclear"]
}}"""

    if llm_provider == "lm_studio":
        from scene_understand import _extract_json
        from vision_backend import lm_studio_complete, lm_studio_model_id

        raw = lm_studio_complete(ask, None, max_tokens=4096, temperature=0.2, timeout=360)
        parsed = _extract_json(raw or "")
        if parsed is not None:
            parsed.setdefault("meta", {})
            if isinstance(parsed["meta"], dict):
                parsed["meta"]["model"] = lm_studio_model_id()
                parsed["meta"]["provider"] = "lm_studio"
    else:
        parsed = _try_ollama(ask, DEFAULT_OLLAMA_MODEL, num_predict=4096, temperature=0.2, timeout=360)
    if not parsed:
        if on_progress:
            on_progress("synthesis", 92, "Document synthesis skipped (LLM unavailable)")
        return {"available": False, "reason": "llm_unavailable"}

    doc = {k: v for k, v in parsed.items() if k != "meta"}
    doc["available"] = True
    doc.setdefault("topics", [])
    doc.setdefault("key_moments", [])
    meta = parsed.get("meta")
    if isinstance(meta, dict):
        doc["model"] = meta.get("model")
    if on_progress:
        on_progress("synthesis", 96, "Full description ready")
    return doc