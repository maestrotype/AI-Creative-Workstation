"""Content Packer — caption generation.

Priority chain:
  1. LM Studio  (OpenAI-compatible, localhost:1234)
  2. Ollama     (OpenAI-compatible, localhost:11434/v1)
  3. Smart template  (always works; uses real phrases from the transcript)

The result is a plain-text captions.txt with one section per clip × platform.
"""
from __future__ import annotations

import json
import textwrap
import urllib.error
import urllib.request
from typing import Any

# ---------------------------------------------------------------------------
# LLM provider detection
# ---------------------------------------------------------------------------

_LLM_PROVIDERS = [
    {
        "name": "lm_studio",
        "chat_url": "http://127.0.0.1:1234/v1/chat/completions",
        "health_url": "http://127.0.0.1:1234/v1/models",
    },
    {
        "name": "ollama",
        "chat_url": "http://127.0.0.1:11434/v1/chat/completions",
        "health_url": "http://127.0.0.1:11434/api/tags",
    },
]


def detect_llm() -> str | None:
    """Return 'lm_studio' | 'ollama' | None."""
    for p in _LLM_PROVIDERS:
        try:
            urllib.request.urlopen(p["health_url"], timeout=1).close()
            return p["name"]
        except Exception:
            continue
    return None


def _chat(chat_url: str, prompt: str, max_tokens: int = 500) -> str | None:
    payload = json.dumps({
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.7,
        "max_tokens": max_tokens,
    }).encode("utf-8")
    req = urllib.request.Request(
        chat_url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=40) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"].strip()
    except Exception:
        return None


def _llm_prompt(transcript: str, platform: str, clip_num: int, total: int) -> str:
    hashtag_rule = (
        "- В конце добавь 5–7 хэштегов (#контент #видео и т.д.)\n"
        if platform in ("instagram", "tiktok")
        else ""
    )
    limit_rule = (
        "- Строго до 300 символов (без хэштегов)\n"
        if platform == "tiktok"
        else "- До 900 символов\n"
    )
    platform_names = {
        "telegram": "Telegram-канала",
        "instagram": "Instagram Reels",
        "tiktok": "TikTok",
        "youtube_shorts": "YouTube Shorts",
    }
    pname = platform_names.get(platform, platform)

    return textwrap.dedent(f"""\
        Ты — контент-маркетолог. Вот транскрипт фрагмента видео (клип {clip_num} из {total}):

        ---
        {transcript.strip()}
        ---

        Напиши пост для {pname} на русском языке. Правила:
        - Первая строка — цепляющий заголовок (без «Привет!» и «В этом видео»)
        - 3–4 ключевые мысли из транскрипта (только то, что реально сказано)
        - Призыв к действию в конце
        {hashtag_rule}{limit_rule}
        Пиши только готовый пост, без пояснений и заголовка «Пост:».
    """)


# ---------------------------------------------------------------------------
# Main caption generation
# ---------------------------------------------------------------------------

def generate_captions(
    clips: list[dict[str, Any]],
    platforms: list[str],
    on_progress: Any = None,
) -> tuple[str, str | None]:
    """Generate a captions.txt string for all clips × platforms.

    Returns (captions_text, llm_provider_name_or_None).
    *on_progress(msg: str)* is called at each step if provided.
    """
    llm = detect_llm()
    provider_name = llm  # 'lm_studio' | 'ollama' | None

    def _emit(msg: str) -> None:
        if on_progress:
            on_progress(msg)

    if llm:
        _emit(f"LLM найден: {llm}")
    else:
        _emit("LLM не найден — используем умные шаблоны")

    sections: list[str] = []
    total = len(clips)

    for i, clip in enumerate(clips, start=1):
        transcript = clip.get("transcript", "").strip()
        clip_lines: list[str] = [f"{'═' * 48}", f"  РОЛИК {i} из {total}", f"{'═' * 48}"]

        for platform in platforms:
            _emit(f"Клип {i}/{total} → {platform}")
            caption = None

            if llm and transcript:
                # Try preferred LLM first, then the other
                providers_ordered = [p for p in _LLM_PROVIDERS if p["name"] == llm] + \
                                    [p for p in _LLM_PROVIDERS if p["name"] != llm]
                for prov in providers_ordered:
                    prompt = _llm_prompt(transcript, platform, i, total)
                    caption = _chat(prov["chat_url"], prompt)
                    if caption:
                        break

            if not caption:
                caption = _template_caption(transcript, platform, i, total)

            clip_lines.append(f"\n── {_platform_label(platform)} ──")
            clip_lines.append(caption)

        sections.append("\n".join(clip_lines))

    body = ("\n\n").join(sections)
    header = f"# Content Packer — {len(clips)} роликов\n# Сгенерировано: {_now_str()}\n\n"
    return header + body + "\n", provider_name


# ---------------------------------------------------------------------------
# Smart template (fallback)
# ---------------------------------------------------------------------------

def _template_caption(
    transcript: str,
    platform: str,
    clip_num: int,
    total: int,
) -> str:
    """Build a real-looking caption from the actual transcript text."""
    sentences = _extract_sentences(transcript, top_n=3)

    if not sentences:
        sentences = [f"Смотри клип {clip_num} из {total}"]

    hook = sentences[0]
    bullets = sentences[1:3]

    if platform == "telegram":
        body = "\n".join(f"• {s}" for s in bullets) if bullets else ""
        cta = "\n\n👇 Полное видео в описании"
        return f"📌 {hook}\n\n{body}{cta}".strip()

    if platform == "instagram":
        body = "\n".join(f"→ {s}" for s in bullets) if bullets else ""
        cta = "\n\nСохрани, чтобы не потерять 👆"
        tags = "\n\n#контент #видео #советы #обучение #блогинг"
        return f"⚡️ {hook}\n\n{body}{cta}{tags}".strip()

    if platform == "tiktok":
        # Very short — just hook + one bullet + tags
        body = f"\n{bullets[0]}" if bullets else ""
        tags = " #контент #видео #тикток"
        return f"{hook}{body}{tags}"[:300]

    if platform == "youtube_shorts":
        body = "\n".join(f"✅ {s}" for s in bullets) if bullets else ""
        cta = "\n\n🔔 Подпишись, чтобы не пропустить"
        return f"🎬 {hook}\n\n{body}{cta}".strip()

    return hook


def _extract_sentences(text: str, top_n: int = 3) -> list[str]:
    """Extract the top-N longest complete sentences from *text*."""
    if not text:
        return []
    # Split on sentence-ending punctuation
    import re
    raw = re.split(r"(?<=[.!?…])\s+", text.strip())
    sentences = [s.strip() for s in raw if len(s.strip()) > 20]
    # Prefer the longest (most informative)
    sentences.sort(key=len, reverse=True)
    return sentences[:top_n]


def _platform_label(platform: str) -> str:
    return {
        "telegram": "Telegram",
        "instagram": "Instagram",
        "tiktok": "TikTok",
        "youtube_shorts": "YouTube Shorts",
    }.get(platform, platform.title())


def _now_str() -> str:
    import time
    return time.strftime("%d.%m.%Y %H:%M")
