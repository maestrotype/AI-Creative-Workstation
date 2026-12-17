"""Answer a question about one recording, using only its transcript.

The text model is the one loaded in LM Studio. Qwen3 8B is preferred.
"""

from __future__ import annotations

import json
import re
from typing import Any

from script_llm import _extract_json

MODES = ("summary", "overview", "points", "prompt")
_THINK = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)


def text_model_rank(name: str) -> tuple[int, int, int, int]:
    """Text chat models only. Qwen3 and a larger size rank higher. Vision and embeddings rank zero."""
    low = name.lower()
    compact = re.sub(r"[^a-z0-9]", "", low)
    vision = any(token in low for token in ("vl", "vision", "llava", "moondream"))
    embed = "embed" in compact or "whisper" in compact
    if vision or embed:
        return (0, 0, 0, 0)
    qwen3 = int("qwen3" in compact)
    qwen = int("qwen" in compact)
    size = 0
    for n in (72, 32, 30, 27, 14, 8, 7, 4, 3):
        if f"{n}b" in compact:
            size = n
            break
    if size == 0 and "qwen38" in compact:
        size = 8
    return (1, qwen3, size, qwen)


def model_label(model_id: str) -> str:
    leaf = model_id.strip().split("/")[-1].replace("_", " ")
    return leaf[:80] or model_id


def models_for_analysis(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Chat models from an LM Studio catalog. Embeddings are left out.

    Qwen3.5 27B is reported as type vlm even when it is used for text, so the type alone
    does not exclude a model. A loaded model is the default.
    """
    ranked: list[dict[str, Any]] = []
    for row in rows:
        model_id = str(row.get("id") or "").strip()
        kind = str(row.get("type") or "").lower()
        if not model_id or kind in ("embedding", "embeddings"):
            continue
        if text_model_rank(model_id)[0] == 0:
            continue
        ranked.append({
            "id": model_id,
            "label": model_label(model_id),
            "loaded": str(row.get("state") or "") == "loaded",
            "rank": text_model_rank(model_id),
        })
    ranked.sort(key=lambda item: (item["loaded"], item["rank"]), reverse=True)
    return [{"id": item["id"], "label": item["label"], "loaded": item["loaded"]} for item in ranked]


def analysis_models() -> list[dict[str, Any]]:
    from vision_backend import lm_studio_catalog

    return models_for_analysis(lm_studio_catalog())


def prefer_analysis_model(models: list[dict[str, Any]]) -> str:
    return str(models[0]["id"]) if models else ""


def ensure_analysis_model(model: str) -> str:
    from vision_backend import load_lm_studio_model

    models = analysis_models()
    resolved = (model or "").strip()
    if resolved and not any(item["id"] == resolved for item in models):
        resolved = ""
    if not resolved:
        resolved = prefer_analysis_model(models)
    if not resolved:
        raise RuntimeError("LM_STUDIO_UNAVAILABLE")
    known = next((item for item in models if item["id"] == resolved), None)
    if known is None or not known["loaded"]:
        load_lm_studio_model(resolved)
    return resolved


def prefer_qwen3_8(ids: list[str]) -> str | None:
    """Loaded LM Studio id. Qwen3 8B text wins over other Qwen, then anything else."""
    cleaned = [item.strip() for item in ids if item and str(item).strip()]
    if not cleaned:
        return None

    def score(name: str) -> tuple[int, int, int]:
        low = name.lower()
        compact = re.sub(r"[^a-z0-9]", "", low)
        vision = int(any(token in low for token in ("vl", "vision", "llava", "moondream")))
        qwen3_8 = int("qwen38" in compact or ("qwen3" in compact and "8b" in compact))
        qwen = int("qwen" in compact)
        return (qwen3_8 and not vision, qwen and not vision, int(not vision))

    return max(cleaned, key=score)


def clip_lines(segments: list[dict[str, Any]], limit: int = 60000) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    used = 0
    for index, segment in enumerate(segments or []):
        text = str(segment.get("text") or "").strip()
        if not text:
            continue
        if used + len(text) > limit and kept:
            break
        start = float(segment.get("start") or 0)
        end = float(segment.get("end") or start)
        kept.append({"index": index, "start": start, "end": end, "text": text})
        used += len(text)
    return kept


def answer_language_name(language: str) -> str:
    low = str(language or "").lower()
    if low.startswith("uk"):
        return "Ukrainian"
    if low.startswith("en"):
        return "English"
    return "Russian"


def _task(mode: str, question: str) -> str:
    focus = question.strip()
    focus_note = (
        f" Limit the work to this focus: {focus}. Ignore speech that does not bear on it."
        if focus else ""
    )
    if mode == "overview":
        return (
            "Write a full overview of the recording, in the order of the speech. "
            "Several paragraphs. Do not stop after the central claim. "
            "Include the concrete scheme: names, dates, places, numbers, "
            "what each side gives and gets, and how the speaker argues it. "
            "Only what the speakers actually say."
            + focus_note
        )
    if mode == "points":
        return (
            "Extract the key propositions the speakers actually assert. "
            "Write them as a numbered list. Each item is one proposition, with the names, numbers and the reason they give. "
            "Cover the whole recording, not only the opening. Do not retell the scene around a point. "
            "Only what is spoken."
            + focus_note
        )
    if mode == "prompt":
        return (
            "Follow the user's request against the spoken lines. "
            "The first sentence is the direct answer. "
            "Then write a full account of everything the speakers said about this request, in the order they said it. "
            "Keep the names, numbers, examples and the reasoning. Use several paragraphs. "
            "If the speech does not contain the answer, the first sentence must say that it is not in the speech, "
            "then recount the closest thing they did say in the same detail. "
            "Do not replace the question with a general summary of the recording. "
            "Point the hits at the lines the account rests on, spread across the recording."
        )
    return (
        "State only the essence. "
        "At most two short paragraphs, about 80 to 120 words. "
        "The first paragraph is the central claim. "
        "The second says, in one or two clauses, what that claim rests on. "
        "Do not walk through the speech. Do not list steps, dates, places, territories, or side arguments. "
        "A long overview is the wrong form for this task. "
        "Only what the speakers actually say."
        + focus_note
    )


def _prompt(mode: str, question: str, language: str, lines: list[dict[str, Any]]) -> str:
    lang = answer_language_name(language)
    chosen = mode if mode in MODES else "summary"
    task = _task(chosen, question)
    body = "\n".join(
        f"[{row['index']}] {row['start']:.1f}-{row['end']:.1f} {row['text']}" for row in lines
    )
    asked = question.strip() or {
        "overview": "Retell the whole recording.",
        "points": "What key propositions are spoken?",
        "prompt": "What is this recording about?",
    }.get(chosen, "What is the essence of this recording?")
    return f"""You read a transcript of one recording. Use only these lines. Do not add facts that are not spoken.

Task: {task}
Question: {asked}
Answer language: {lang}.
The transcript may be in another language. Write the answer and every hit note only in {lang}. Do not answer in the transcript language.

Return JSON only:
{{"answer": "...", "found": true, "hits": [{{"index": 0, "note": "short reason"}}]}}

hits must use the index numbers from the lines. At most 10 hits, taken from different parts of the recording, not only the opening. If a search has no match, found is false and hits is empty. In the answer, separate paragraphs with a blank line.

Transcript:
{body}
"""


def answer_from_model(parsed: dict[str, Any] | None, lines: list[dict[str, Any]]) -> dict[str, Any]:
    by_index = {row["index"]: row for row in lines}
    hits: list[dict[str, Any]] = []
    raw_hits = parsed.get("hits") if isinstance(parsed, dict) else None
    for raw in raw_hits or []:
        if not isinstance(raw, dict):
            continue
        try:
            index = int(raw.get("index"))
        except (TypeError, ValueError):
            continue
        row = by_index.get(index)
        if row is None:
            continue
        hits.append({
            "index": index,
            "start": row["start"],
            "end": row["end"],
            "text": row["text"],
            "note": str(raw.get("note") or "").strip()[:240],
        })
        if len(hits) >= 10:
            break
    answer = str((parsed or {}).get("answer") or "").strip() if isinstance(parsed, dict) else ""
    if isinstance(parsed, dict) and "found" in parsed:
        found = bool(parsed.get("found"))
    else:
        found = bool(answer or hits)
    return {
        "answer": answer,
        "found": found and bool(answer or hits),
        "hits": hits,
        "ok": parsed is not None and bool(answer),
        "provider": "ollama" if parsed is not None else "none",
    }


def _strip_think(text: str) -> str:
    return _THINK.sub("", text or "").strip()


def ask_transcript(
    question: str,
    mode: str,
    language: str,
    segments: list[dict[str, Any]],
    model: str = "",
) -> dict[str, Any]:
    from vision_backend import lm_studio_complete

    chosen = mode if mode in MODES else "search"
    lines = clip_lines(segments)
    try:
        resolved = ensure_analysis_model(model)
    except RuntimeError:
        resolved = ""
    if not lines or not resolved:
        return {
            "answer": "",
            "found": False,
            "hits": [],
            "ok": False,
            "provider": "lm_studio",
            "model": resolved,
        }
    raw = lm_studio_complete(
        _prompt(chosen, question, language, lines),
        model=resolved,
        max_tokens=4096,
        temperature=0.2,
        timeout=300,
    )
    parsed = _extract_json(_strip_think(raw or ""))
    result = answer_from_model(parsed, lines)
    result["provider"] = "lm_studio" if parsed is not None else "none"
    result["model"] = resolved
    return result


def _translated_lines(expected: list[str], payload: dict[str, Any] | None) -> list[str] | None:
    raw = payload.get("lines") if isinstance(payload, dict) else None
    if not isinstance(raw, list) or len(raw) != len(expected):
        return None
    out: list[str] = []
    for source, item in zip(expected, raw):
        if not str(source or "").strip():
            out.append("")
            continue
        text = re.sub(r"\s+", " ", str(item or "")).strip()
        if not text:
            return None
        out.append(text)
    return out


def _translate_batch(lines: list[str], target_name: str, model: str) -> list[str]:
    from vision_backend import lm_studio_complete

    ask = (
        f"Translate each line into {target_name}.\n"
        "Keep the same meaning, order, and number of lines.\n"
        "An empty source line stays an empty string. Do not add titles or notes.\n"
        f"Return JSON only: {{\"lines\": [\"...\"]}}\n"
        f"The array must contain exactly {len(lines)} strings.\n\n"
        f"Lines:\n{json.dumps(lines, ensure_ascii=False)}"
    )
    parsed = _extract_json(_strip_think(lm_studio_complete(
        ask,
        model=model,
        max_tokens=4096,
        temperature=0.1,
        timeout=180,
    ) or ""))
    translated = _translated_lines(lines, parsed)
    if translated is None:
        raise RuntimeError("TRANSLATION_MISMATCH")
    return translated


def translate_transcript(lines: list[str], target: str, model: str = "") -> list[str]:
    """Translate speech lines with the LM Studio model. The count stays the same."""
    from vision_backend import list_lm_studio_models

    cleaned = [str(line or "") for line in lines]
    if not cleaned:
        return []
    resolved = (model or "").strip() or prefer_qwen3_8(list_lm_studio_models()) or ""
    if not resolved:
        raise RuntimeError("LM_STUDIO_UNAVAILABLE")
    target_name = answer_language_name(target)
    out: list[str] = []
    batch: list[str] = []
    batch_chars = 0
    for line in cleaned:
        if batch and (batch_chars + len(line) > 3500 or len(batch) >= 8):
            out.extend(_translate_batch(batch, target_name, resolved))
            batch = []
            batch_chars = 0
        batch.append(line)
        batch_chars += len(line)
    if batch:
        out.extend(_translate_batch(batch, target_name, resolved))
    return out


def claims_from_model(parsed: dict[str, Any] | None, lines: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_index = {row["index"]: row for row in lines}
    raw_claims = parsed.get("claims") if isinstance(parsed, dict) else None
    claims: list[dict[str, Any]] = []
    for raw in raw_claims or []:
        if not isinstance(raw, dict):
            continue
        try:
            index = int(raw.get("index"))
        except (TypeError, ValueError):
            continue
        row = by_index.get(index)
        claim = re.sub(r"\s+", " ", str(raw.get("claim") or "")).strip()
        if row is None or not claim:
            continue
        claims.append({
            "index": index,
            "start": row["start"],
            "end": row["end"],
            "text": row["text"],
            "claim": claim[:400],
        })
        if len(claims) >= 8:
            break
    return claims


def _claim_prompt(question: str, language: str, name: str, lines: list[dict[str, Any]]) -> str:
    lang = answer_language_name(language)
    body = "\n".join(
        f"[{row['index']}] {row['start']:.1f}-{row['end']:.1f} {row['text']}" for row in lines
    )
    return f"""You read one recording, "{name}". List only claims that bear on the question.
A claim is one sentence of what a speaker actually said. Do not add outside facts.
If the speech does not address the question, return an empty list.
Write every claim in {lang}.
Return JSON only: {{"claims": [{{"index": 0, "claim": "..."}}]}}
At most 8 claims. index is the line number.

Question: {question.strip()}

Transcript:
{body}
"""


def compare_from_model(
    parsed: dict[str, Any] | None,
    packs: list[dict[str, Any]],
) -> dict[str, Any]:
    groups: list[dict[str, Any]] = []
    raw_groups = parsed.get("groups") if isinstance(parsed, dict) else None
    for raw in raw_groups or []:
        if not isinstance(raw, dict):
            continue
        kind = str(raw.get("kind") or "")
        if kind not in ("agree", "conflict", "only"):
            continue
        points: list[dict[str, Any]] = []
        for point in raw.get("points") or []:
            if not isinstance(point, dict):
                continue
            try:
                film_index = int(point.get("film"))
                claim_index = int(point.get("claim"))
            except (TypeError, ValueError):
                continue
            if film_index < 0 or film_index >= len(packs):
                continue
            claims = packs[film_index]["claims"]
            if claim_index < 0 or claim_index >= len(claims):
                continue
            claim = claims[claim_index]
            points.append({
                "path": packs[film_index]["path"],
                "name": packs[film_index]["name"],
                "index": claim["index"],
                "start": claim["start"],
                "text": claim["text"],
                "claim": claim["claim"],
            })
            if len(points) >= 6:
                break
        if not points:
            continue
        groups.append({
            "kind": kind,
            "text": re.sub(r"\s+", " ", str(raw.get("text") or "")).strip()[:500],
            "points": points,
        })
        if len(groups) >= 12:
            break
    answer = str((parsed or {}).get("answer") or "").strip() if isinstance(parsed, dict) else ""
    return {
        "answer": answer,
        "groups": groups,
        "ok": parsed is not None and bool(answer or groups),
    }


def _compare_prompt(question: str, language: str, packs: list[dict[str, Any]]) -> str:
    lang = answer_language_name(language)
    blocks: list[str] = []
    for film_index, pack in enumerate(packs):
        if not pack["claims"]:
            blocks.append(f"Film {film_index} — {pack['name']}\n(no claim on this question)")
            continue
        lines = [
            f"[{claim_index}] {claim['start']:.1f}s {claim['claim']}"
            for claim_index, claim in enumerate(pack["claims"])
        ]
        blocks.append(f"Film {film_index} — {pack['name']}\n" + "\n".join(lines))
    return f"""Compare what these recordings say about one question.
Do not decide who is right and do not add facts that are not in the claims.
Sort the comparison into groups:
- agree: they say the same thing
- conflict: they talk about the same point but the versions differ
- only: a claim appears in one recording and not the others
Write the answer and every group text in {lang}.
Return JSON only:
{{"answer": "short overview", "groups": [{{"kind": "agree", "text": "...", "points": [{{"film": 0, "claim": 0}}]}}]}}
points.film is the film number. points.claim is the claim number in that film. At most 8 groups.

Question: {question.strip()}

{chr(10).join(blocks)}
"""


def compare_transcripts(
    question: str,
    language: str,
    films: list[dict[str, Any]],
    model: str = "",
) -> dict[str, Any]:
    """Pull claims from each recording, then compare those claims with one model."""
    from vision_backend import lm_studio_complete

    chosen = [film for film in films if str(film.get("name") or film.get("path") or "").strip()][:4]
    try:
        resolved = ensure_analysis_model(model)
    except RuntimeError:
        resolved = ""
    if len(chosen) < 2 or not resolved or not question.strip():
        return {"answer": "", "groups": [], "ok": False, "model": resolved}
    packs: list[dict[str, Any]] = []
    for film in chosen:
        lines = clip_lines(film.get("segments") or [], limit=40000)
        name = str(film.get("name") or film.get("path") or "")
        parsed = _extract_json(_strip_think(lm_studio_complete(
            _claim_prompt(question, language, name, lines),
            model=resolved,
            max_tokens=1200,
            temperature=0.1,
            timeout=300,
        ) or ""))
        packs.append({
            "path": str(film.get("path") or ""),
            "name": name,
            "claims": claims_from_model(parsed, lines),
        })
    parsed = _extract_json(_strip_think(lm_studio_complete(
        _compare_prompt(question, language, packs),
        model=resolved,
        max_tokens=1800,
        temperature=0.1,
        timeout=300,
    ) or ""))
    result = compare_from_model(parsed, packs)
    result["model"] = resolved
    return result


def theme_choice_from_model(parsed: dict[str, Any] | None, themes: list[dict[str, Any]]) -> dict[str, Any]:
    """Use an approved title when it fits. Otherwise keep the proposed new title."""
    known = [item for item in themes if str(item.get("id") or "").strip() and str(item.get("name") or "").strip()]
    by_id = {str(item["id"]): str(item["name"]).strip() for item in known}
    by_name = {name.lower(): theme_id for theme_id, name in by_id.items()}
    theme_id = str((parsed or {}).get("themeId") or "").strip() if isinstance(parsed, dict) else ""
    name = re.sub(r"\s+", " ", str((parsed or {}).get("name") or "")).strip()[:80]
    reason = re.sub(r"\s+", " ", str((parsed or {}).get("reason") or "")).strip()[:300]
    if theme_id in by_id or (name and name.lower() in by_name):
        chosen = theme_id if theme_id in by_id else by_name[name.lower()]
        return {
            "action": "existing",
            "themeId": chosen,
            "name": by_id[chosen],
            "reason": reason,
            "ok": True,
        }
    if not name:
        return {"action": "new", "themeId": "", "name": "", "reason": reason, "ok": False}
    return {"action": "new", "themeId": "", "name": name, "reason": reason, "ok": True}


def _theme_prompt(language: str, lines: list[dict[str, Any]], themes: list[dict[str, Any]]) -> str:
    lang = answer_language_name(language)
    catalog = "\n".join(
        f"- {item['id']} | {item['name']}" for item in themes if item.get("id") and item.get("name")
    ) or "(no approved titles yet)"
    body = "\n".join(f"[{row['index']}] {row['text']}" for row in lines[:80])
    return f"""You file one recording under a short title.
Approved titles, each with an id:
{catalog}
If the recording belongs in one approved title, use that id and that exact name. action is existing.
If none fits, propose one new title in {lang}. action is new.
A title is 2 to 5 words, like a folder name, not a sentence and not a question.
Do not propose a title that only rewords an approved one.
Return JSON only: {{"action": "existing", "themeId": "", "name": "...", "reason": "one sentence"}}

Transcript:
{body}
"""


def suggest_theme(
    language: str,
    segments: list[dict[str, Any]],
    themes: list[dict[str, Any]],
    model: str = "",
) -> dict[str, Any]:
    from vision_backend import lm_studio_complete

    lines = clip_lines(segments, limit=20000)
    try:
        resolved = ensure_analysis_model(model)
    except RuntimeError:
        resolved = ""
    if not lines or not resolved:
        return {"action": "new", "themeId": "", "name": "", "reason": "", "ok": False, "model": resolved}
    parsed = _extract_json(_strip_think(lm_studio_complete(
        _theme_prompt(language, lines, themes),
        model=resolved,
        max_tokens=400,
        temperature=0.1,
        timeout=180,
    ) or ""))
    result = theme_choice_from_model(parsed, themes)
    result["model"] = resolved
    return result


def file_theme(
    language: str,
    name: str,
    segments: list[dict[str, Any]],
    prior: list[dict[str, Any]],
    film_name: str,
    model: str = "",
) -> dict[str, Any]:
    """Pull claims for one theme, then set them beside claims already filed there."""
    from vision_backend import lm_studio_complete

    lines = clip_lines(segments, limit=24000)
    try:
        resolved = ensure_analysis_model(model)
    except RuntimeError:
        resolved = ""
    title = re.sub(r"\s+", " ", name).strip()
    if not lines or not resolved or not title:
        return {"claims": [], "groups": [], "ok": False, "model": resolved}
    parsed = _extract_json(_strip_think(lm_studio_complete(
        _claim_prompt(title, language, film_name or title, lines),
        model=resolved,
        max_tokens=1200,
        temperature=0.1,
        timeout=240,
    ) or ""))
    claims = claims_from_model(parsed, lines)
    kept_prior: list[dict[str, Any]] = []
    for index, item in enumerate(prior or []):
        claim = re.sub(r"\s+", " ", str(item.get("claim") or "")).strip()
        if not claim:
            continue
        kept_prior.append({
            "index": index,
            "start": float(item.get("start") or 0),
            "end": float(item.get("end") or 0),
            "text": str(item.get("text") or claim),
            "claim": claim,
        })
        if len(kept_prior) >= 16:
            break
    if not kept_prior or not claims:
        return {"claims": claims, "groups": [], "ok": bool(claims), "model": resolved}
    packs = [
        {"path": "filed", "name": "Already filed", "claims": kept_prior},
        {"path": "incoming", "name": film_name or title, "claims": claims},
    ]
    fitted = _extract_json(_strip_think(lm_studio_complete(
        _compare_prompt(title, language, packs),
        model=resolved,
        max_tokens=1400,
        temperature=0.1,
        timeout=240,
    ) or ""))
    result = compare_from_model(fitted, packs)
    result["claims"] = claims
    result["model"] = resolved
    return result
