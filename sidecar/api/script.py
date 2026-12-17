import os
import sys
from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

_SIDEcar_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _SIDEcar_ROOT not in sys.path:
    sys.path.insert(0, _SIDEcar_ROOT)

from script_llm import DEFAULT_OLLAMA_MODEL, expand_spoken, generate_voiceover_script, shorten_spoken, translate_narration

router = APIRouter()


class ScriptSegmentOut(BaseModel):
    start_sec: float
    end_sec: float
    text: str
    role: str = "body"
    purpose: str = ""
    visual_summary: str = ""
    estimated_sec: float = 0.0
    anchor_sec: Optional[float] = None


class ScriptMetaOut(BaseModel):
    tone: str = "draft"
    language: str = "ru"
    words_per_min: int = 130
    provider: str = "fallback"
    model: Optional[str] = None
    planner: Optional[str] = None
    scene_count: Optional[int] = None
    visual_quality: Optional[str] = None
    vision_model: Optional[str] = None
    note: Optional[str] = None


class ScriptGenerateRequest(BaseModel):
    video_context: dict[str, Any]
    prompt: str = ""
    project_context: str = ""
    language: str = "ru"
    target_wpm: int = Field(default=130, ge=80, le=200)
    prefer_ollama: bool = True
    ollama_model: str = DEFAULT_OLLAMA_MODEL


class ScriptGenerateResponse(BaseModel):
    segments: list[ScriptSegmentOut]
    meta: ScriptMetaOut


@router.post("/script/generate", response_model=ScriptGenerateResponse)
def generate_script_route(request: ScriptGenerateRequest):
    ctx = request.video_context or {}
    duration = float(ctx.get("duration_sec") or 0)
    if duration <= 0:
        raise HTTPException(status_code=400, detail="video_context.duration_sec must be positive")

    from api.generation import (
        cancel_idle_release,
        clear_runtime_job,
        release_heavy_for_other_work,
        run_on_gpu_blocking,
        set_runtime_job,
    )
    import time as _time

    cancel_idle_release()
    set_runtime_job(
        active=True,
        kind="script",
        stage="llm",
        percent=8,
        detail="releasing other models",
        model_id=request.ollama_model,
        started_at=_time.time(),
        error=None,
        cancel=False,
    )
    try:
        run_on_gpu_blocking(release_heavy_for_other_work)
    except Exception as exc:  # noqa: BLE001
        print(f"[script] heavy-model release skipped: {exc}", flush=True)

    set_runtime_job(active=True, kind="script", stage="llm", percent=20, detail="ollama")
    try:
        if request.prefer_ollama:
            from script_llm import _list_ollama_models

            if not _list_ollama_models():
                raise HTTPException(status_code=503, detail="OLLAMA_SCRIPT_FAILED")
        result = generate_voiceover_script(
            ctx,
            request.prompt,
            language=request.language,
            target_wpm=request.target_wpm,
            prefer_ollama=request.prefer_ollama,
            ollama_model=request.ollama_model,
            project_context=request.project_context,
        )
        segments = result.get("segments") or []
        meta = result.get("meta") if isinstance(result.get("meta"), dict) else {}
        provider = str(meta.get("provider", "fallback"))
        if request.prefer_ollama and provider != "ollama":
            raise HTTPException(
                status_code=503,
                detail="OLLAMA_SCRIPT_FAILED",
            )
        return ScriptGenerateResponse(
            segments=[ScriptSegmentOut(**seg) for seg in segments],
            meta=ScriptMetaOut(
                tone=str(meta.get("tone", "draft")),
                language=str(meta.get("language", request.language)),
                words_per_min=int(meta.get("words_per_min", request.target_wpm)),
                provider=provider,
                model=meta.get("model"),
                planner=meta.get("planner"),
                scene_count=meta.get("scene_count"),
            ),
        )
    finally:
        clear_runtime_job()


class ScriptShortenRequest(BaseModel):
    text: str
    target_sec: float = Field(ge=0.8, le=240)
    language: str = "ru"
    target_wpm: int = Field(default=130, ge=80, le=200)
    visual_summary: str = ""
    purpose: str = ""


@router.post("/script/shorten")
def shorten_script_route(request: ScriptShortenRequest):
    text = shorten_spoken(
        request.text,
        language=request.language,
        target_sec=request.target_sec,
        wpm=request.target_wpm,
        visual_summary=request.visual_summary,
        purpose=request.purpose,
    )
    if not text.strip():
        raise HTTPException(status_code=500, detail="Shorten produced empty text")
    return {"text": text}


class ScriptExpandRequest(BaseModel):
    text: str
    brief: str = ""
    target_sec: float = Field(ge=0.8, le=240)
    language: str = "ru"
    seen: str = ""
    already: str = ""
    measured_sec: float = 0
    part: int = 1
    parts: int = 1
    target_wpm: int = Field(default=130, ge=80, le=200)


@router.post("/script/expand")
def expand_script_route(request: ScriptExpandRequest):
    text = expand_spoken(
        request.text,
        brief=request.brief,
        target_sec=request.target_sec,
        language=request.language,
        seen=request.seen,
        already=request.already,
        measured_sec=request.measured_sec,
        part=request.part,
        parts=request.parts,
        wpm=request.target_wpm,
    )
    if not text.strip():
        raise HTTPException(status_code=500, detail="Expand produced empty text")
    return {"text": text}


class ScriptTranslateRequest(BaseModel):
    lines: list[str]
    source: str = "ru"
    target: str = "en"
    ollama_model: str = DEFAULT_OLLAMA_MODEL


class FitBeatIn(BaseModel):
    start: float
    end: float
    target_words: int = Field(default=12, ge=4, le=80)
    brief: str = ""
    seen: str = ""
    job: str = "say"


class FitChapterIn(BaseModel):
    title: str = ""
    script: str = ""
    place: str = "mid"
    media_kind: str = "video"
    beats: list[FitBeatIn]


class FitChaptersRequest(BaseModel):
    chapters: list[FitChapterIn]
    language: str = "ru"
    ollama_model: str = DEFAULT_OLLAMA_MODEL


@router.post("/script/fit-chapters", response_model=ScriptGenerateResponse)
def fit_chapters_route(request: FitChaptersRequest):
    if not request.chapters:
        raise HTTPException(status_code=400, detail="chapters are required")
    from api.generation import (
        cancel_idle_release,
        clear_runtime_job,
        release_heavy_for_other_work,
        run_on_gpu_blocking,
        set_runtime_job,
    )
    import time as _time

    from chapter_fit import fit_chapters
    from script_llm import _list_ollama_models

    cancel_idle_release()
    set_runtime_job(
        active=True,
        kind="script",
        stage="llm",
        percent=20,
        detail="fitting chapter length",
        model_id=request.ollama_model,
        started_at=_time.time(),
        error=None,
        cancel=False,
    )
    try:
        run_on_gpu_blocking(release_heavy_for_other_work)
    except Exception as exc:  # noqa: BLE001
        print(f"[script] heavy-model release skipped: {exc}", flush=True)
    try:
        if not _list_ollama_models():
            raise HTTPException(status_code=503, detail="OLLAMA_SCRIPT_FAILED")
        segments = fit_chapters(
            [chapter.model_dump() for chapter in request.chapters],
            request.ollama_model,
        )
        if not segments:
            raise HTTPException(status_code=502, detail="CHAPTER_FIT_EMPTY")
        short = any(bool(seg.pop("short", False)) for seg in segments)
        return ScriptGenerateResponse(
            segments=[ScriptSegmentOut(**seg) for seg in segments],
            meta=ScriptMetaOut(
                tone="directed",
                language=request.language,
                words_per_min=130,
                provider="ollama",
                model=request.ollama_model,
                planner="chapter-length",
                scene_count=len(request.chapters),
                note="SHORT" if short else None,
            ),
        )
    except HTTPException:
        raise
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    finally:
        clear_runtime_job()


class ReviewSegmentIn(BaseModel):
    start_sec: float
    end_sec: float
    text: str = ""
    brief: str = ""
    purpose: str = ""
    visual_summary: str = ""


class ScriptReviewRequest(BaseModel):
    segments: list[ReviewSegmentIn]
    language: str = "ru"
    ollama_model: str = DEFAULT_OLLAMA_MODEL
    critic: bool = True


@router.post("/script/review")
def review_script_route(request: ScriptReviewRequest):
    if not request.segments:
        return {"segments": [], "report": {"rewritten": [], "critic_flagged": [], "remaining": []}}
    from narration_review import review_script
    from script_llm import _list_ollama_models

    if not _list_ollama_models():
        raise HTTPException(status_code=503, detail="OLLAMA_SCRIPT_FAILED")
    return review_script(
        [segment.model_dump() for segment in request.segments],
        language=request.language,
        model=request.ollama_model,
        critic=request.critic,
    )


@router.post("/script/translate")
def translate_script_route(request: ScriptTranslateRequest):
    if not request.lines:
        return {"lines": []}
    from script_llm import _list_ollama_models

    if not _list_ollama_models():
        raise HTTPException(status_code=503, detail="OLLAMA_SCRIPT_FAILED")
    try:
        lines = translate_narration(
            request.lines,
            request.ollama_model,
            source=request.source,
            target=request.target,
        )
    except ValueError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"lines": lines}


class TranscriptLineIn(BaseModel):
    start: float = 0
    end: float = 0
    text: str = ""


class AskTranscriptRequest(BaseModel):
    question: str = ""
    mode: str = "search"
    language: str = "ru"
    model: str = ""
    segments: list[TranscriptLineIn] = Field(default_factory=list)
    ollama_model: str = DEFAULT_OLLAMA_MODEL


@router.post("/script/ask-transcript")
def ask_transcript_route(request: AskTranscriptRequest):
    """What the recording is about, or whether a word or concept is spoken."""
    from api.generation import (
        cancel_idle_release,
        clear_runtime_job,
        release_heavy_for_other_work,
        run_on_gpu_blocking,
        set_runtime_job,
    )
    import time as _time

    from transcript_ask import ask_transcript

    cancel_idle_release()
    set_runtime_job(
        active=True,
        kind="script",
        stage="llm",
        percent=30,
        detail="reading the transcript",
        model_id="lm-studio",
        started_at=_time.time(),
        error=None,
        cancel=False,
    )
    try:
        try:
            run_on_gpu_blocking(release_heavy_for_other_work)
        except Exception as exc:  # noqa: BLE001
            print(f"[script] heavy-model release skipped: {exc}", flush=True)
        return ask_transcript(
            request.question,
            request.mode,
            request.language,
            [segment.model_dump() for segment in request.segments],
            request.model,
        )
    finally:
        clear_runtime_job()


class TranslateTranscriptRequest(BaseModel):
    lines: list[str] = Field(default_factory=list)
    target: str = "ru"


@router.post("/script/translate-transcript")
def translate_transcript_route(request: TranslateTranscriptRequest):
    """Translate the pulled speech. Same number of lines, in the chosen language."""
    from transcript_ask import translate_transcript

    target = request.target if request.target in ("ru", "en", "uk") else "ru"
    try:
        lines = translate_transcript(request.lines, target)
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"lines": lines}


class CompareFilmIn(BaseModel):
    path: str = ""
    name: str = ""
    segments: list[TranscriptLineIn] = Field(default_factory=list)


class CompareTranscriptsRequest(BaseModel):
    question: str = ""
    language: str = "ru"
    model: str = ""
    films: list[CompareFilmIn] = Field(default_factory=list)


@router.post("/script/transcript-models")
def transcript_models_route():
    """Text models downloaded in LM Studio, larger Qwen first."""
    from transcript_ask import analysis_models

    return {"models": analysis_models()}


@router.post("/script/compare-transcripts")
def compare_transcripts_route(request: CompareTranscriptsRequest):
    """Claims from each recording, then agreements, conflicts, and one-sided points."""
    from api.generation import (
        cancel_idle_release,
        clear_runtime_job,
        release_heavy_for_other_work,
        run_on_gpu_blocking,
        set_runtime_job,
    )
    import time as _time

    from transcript_ask import compare_transcripts

    cancel_idle_release()
    set_runtime_job(
        active=True,
        kind="script",
        stage="llm",
        percent=20,
        detail="comparing recordings",
        model_id="lm-studio",
        started_at=_time.time(),
        error=None,
        cancel=False,
    )
    try:
        try:
            run_on_gpu_blocking(release_heavy_for_other_work)
        except Exception as exc:  # noqa: BLE001
            print(f"[script] heavy-model release skipped: {exc}", flush=True)
        return compare_transcripts(
            request.question,
            request.language,
            [film.model_dump() for film in request.films],
            request.model,
        )
    finally:
        clear_runtime_job()


class ThemeRef(BaseModel):
    id: str = ""
    name: str = ""


class SuggestThemeRequest(BaseModel):
    language: str = "ru"
    model: str = ""
    themes: list[ThemeRef] = Field(default_factory=list)
    segments: list[TranscriptLineIn] = Field(default_factory=list)


class FiledClaimIn(BaseModel):
    path: str = ""
    film: str = ""
    start: float = 0
    index: int = 0
    claim: str = ""
    text: str = ""


class FileThemeRequest(BaseModel):
    language: str = "ru"
    model: str = ""
    name: str = ""
    film_name: str = ""
    prior: list[FiledClaimIn] = Field(default_factory=list)
    segments: list[TranscriptLineIn] = Field(default_factory=list)


@router.post("/script/suggest-theme")
def suggest_theme_route(request: SuggestThemeRequest):
    """Pick an approved theme title, or propose a new one, from this recording."""
    from transcript_ask import suggest_theme

    return suggest_theme(
        request.language,
        [segment.model_dump() for segment in request.segments],
        [theme.model_dump() for theme in request.themes],
        request.model,
    )


@router.post("/script/file-theme")
def file_theme_route(request: FileThemeRequest):
    """Claims from this recording for one theme, set beside claims already filed."""
    from transcript_ask import file_theme

    return file_theme(
        request.language,
        request.name,
        [segment.model_dump() for segment in request.segments],
        [item.model_dump() for item in request.prior],
        request.film_name,
        request.model,
    )
