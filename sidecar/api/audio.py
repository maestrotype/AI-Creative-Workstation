from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
import array
import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional

from media_probe import audio_duration_sec
from text_ru import (
    LEXICON_PATH,
    apply_pronunciation_fix,
    delete_lexicon_entry,
    list_lexicon_entries,
    load_lexicon,
    prepare_text,
    save_lexicon_entry,
    stress_status,
    to_spoken_text,
    to_xtts_text,
)

router = APIRouter()

from canvas_paths import generated_audio_dir, generated_video_dir, voice_dir

AUDIO_DIR = generated_audio_dir()
VOICE_DIR = voice_dir()
VIDEO_DIR = generated_video_dir()
SPEAKER_WAV = os.path.join(VOICE_DIR, "speaker.wav")
SOURCE_META = os.path.join(VOICE_DIR, "source.json")

_tts_lock = threading.Lock()
_text_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="voice-text")
_clone_python_path: Optional[str] = None
_clone_python_checked = False
_tts_job: Dict[str, Any] = {
    "active": False,
    "stage": "idle",
    "percent": 0,
    "detail": "",
    "started_at": 0.0,
    "error": None,
}


def _reset_tts_job() -> None:
    _tts_job.update({
        "active": False,
        "stage": "idle",
        "percent": 0,
        "detail": "",
        "started_at": 0.0,
        "error": None,
    })


def _set_tts_job(**patch: Any) -> None:
    _tts_job.update(patch)


def _read_source_meta() -> Optional[dict]:
    try:
        with open(SOURCE_META, encoding="utf-8") as handle:
            data = json.load(handle)
        if isinstance(data, dict):
            return data
    except OSError:
        pass
    return None


def _write_source_meta(input_path: str, levels: Optional[Dict[str, Any]] = None) -> None:
    os.makedirs(VOICE_DIR, exist_ok=True)
    resolved = os.path.expanduser(input_path)
    payload: Dict[str, Any] = {
        "path": resolved,
        "name": os.path.basename(resolved),
    }
    if levels:
        payload["source_peak_db"] = levels.get("peak_db")
        payload["source_mean_db"] = levels.get("mean_db")
    with open(SOURCE_META, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)


def _ffmpeg_bin() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise HTTPException(
            status_code=503,
            detail="ffmpeg is not installed. Install it (e.g. brew install ffmpeg).",
        )
    return path


def _ffmpeg_user_error(raw: Optional[str], fallback: str) -> str:
    """FFmpeg prints a long banner first; the useful line is at the end."""
    text = (raw or "").strip()
    if not text:
        return fallback
    skip = (
        "ffmpeg version",
        "built with",
        "configuration:",
        "libav",
        "libsw",
        "libpostproc",
    )
    lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip()
        and not any(line.strip().lower().startswith(prefix) for prefix in skip)
        and not line.strip().startswith("--")
    ]
    if lines:
        return " ".join(lines[-8:])[:400]
    return text[-400:]


def _audio_out(name: str, ext: str, *, processing: bool = False) -> str:
    folder = os.path.join(AUDIO_DIR, "_processing") if processing else AUDIO_DIR
    os.makedirs(folder, exist_ok=True)
    safe = re.sub(r"[^a-zA-Z0-9._-]+", "-", name).strip("-") or "audio"
    return os.path.join(folder, f"{safe}.{ext}")


class ConvertAudioRequest(BaseModel):
    input_path: str
    format: str = "wav"
    output_name: str = "capture"

class EnhanceAudioRequest(BaseModel):
    input_path: str
    denoise: bool = True
    normalize: bool = True
    output_name: str = "enhanced"


class SaveVoiceRequest(BaseModel):
    input_path: str


class PrepareTextRequest(BaseModel):
    text: str
    language: str = "auto"
    apply_stress: bool = True


class SpeechProbeRequest(BaseModel):
    text: str
    speaker_path: Optional[str] = None
    language: str = "ru"


class TtsRequest(BaseModel):
    text: str
    language: str = "ru"
    skip_prepare: bool = False
    prepared_text: Optional[str] = None
    speaker_path: Optional[str] = None


class TimelineRequest(BaseModel):
    prompt: str
    video_path: Optional[str] = None
    audio_path: Optional[str] = None
    dry_run: bool = False


class LexiconUpsertRequest(BaseModel):
    word: str
    spoken: str
    stress: Optional[str] = None
    note: Optional[str] = None


class LexiconFixRequest(BaseModel):
    prompt: str
    word: Optional[str] = None
    context_text: Optional[str] = None


class FitSpeechRequest(BaseModel):
    file_path: str
    target_sec: float
    force: bool = False
    fill_window: bool = False
    # Respeak onto an existing cut: tempo into the picture, cut only if still long.
    match_picture: bool = False


class VoiceoverTrackPart(BaseModel):
    file_path: str
    start_sec: float = 0.0
    max_duration_sec: Optional[float] = None


class TtsBatchItem(BaseModel):
    text: str
    index: int = 0
    prepared_text: Optional[str] = None


class TtsBatchRequest(BaseModel):
    items: List[TtsBatchItem]
    language: str = "ru"
    seed: int = 1234
    skip_prepare: bool = False


class VoiceoverTrackRequest(BaseModel):
    parts: List[VoiceoverTrackPart]
    total_sec: Optional[float] = None
    output_name: str = "voiceover"


def _encode_args(fmt: str) -> List[str]:
    key = (fmt or "wav").lower().replace("flack", "flac")
    if key == "mp3":
        return ["-c:a", "libmp3lame", "-q:a", "2"]
    if key == "flac":
        return ["-c:a", "flac"]
    return ["-c:a", "pcm_s16le"]


def _has_audio_stream(path: str) -> bool:
    probe = shutil.which("ffprobe")
    if not probe:
        ffmpeg = shutil.which("ffmpeg")
        sibling = os.path.join(os.path.dirname(ffmpeg), "ffprobe") if ffmpeg else ""
        probe = sibling if sibling and os.path.isfile(sibling) else None
    if not probe:
        return True
    result = subprocess.run(
        [
            probe,
            "-v",
            "error",
            "-select_streams",
            "a",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "csv=p=0",
            path,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    return bool((result.stdout or "").strip())


def _convert(src: str, dest: str, fmt: str) -> None:
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"File not found: {src}")
    if not _has_audio_stream(src):
        raise HTTPException(status_code=400, detail="NO_AUDIO_STREAM")
    cmd = [
        _ffmpeg_bin(),
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-y",
        "-i",
        src,
        "-map",
        "0:a:0",
        "-vn",
        "-ar",
        "48000",
        "-ac",
        "2",
        *_encode_args(fmt),
        dest,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        detail = _ffmpeg_user_error(exc.stderr or exc.stdout, "ffmpeg failed")
        if re.search(r"does not contain any stream|Invalid argument", detail, re.I):
            raise HTTPException(status_code=400, detail="NO_AUDIO_STREAM") from exc
        raise HTTPException(status_code=500, detail=detail) from exc


@router.post("/audio/convert")
def convert_audio(request: ConvertAudioRequest):
    fmt = request.format.lower().replace("flack", "flac")
    if fmt not in {"wav", "mp3", "flac"}:
        raise HTTPException(status_code=400, detail="format must be wav, mp3, or flac")
    dest = _audio_out(request.output_name, fmt)
    _convert(os.path.expanduser(request.input_path), dest, fmt)
    return {"status": "completed", "file_path": dest, "format": fmt}

@router.post("/audio/enhance")
def enhance_audio(request: EnhanceAudioRequest):
    src = os.path.expanduser(request.input_path)
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"File not found: {request.input_path}")
    dest = _audio_out(f"{request.output_name}-{int(time.time())}", "wav")
    filters = ["highpass=f=70", "lowpass=f=14500"]
    if request.denoise:
        filters.append("afftdn=nf=-25:tn=1")
    if request.normalize:
        filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
    cmd = [
        _ffmpeg_bin(), "-y", "-i", src,
        "-vn", "-af", ",".join(filters),
        "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", dest,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=500,
            detail=_ffmpeg_user_error(exc.stderr or exc.stdout, "ffmpeg audio enhancement failed"),
        ) from exc
    return {"status": "completed", "file_path": dest, "duration_sec": audio_duration_sec(dest)}


def _clone_python(*, refresh: bool = False) -> Optional[str]:
    global _clone_python_path, _clone_python_checked
    if _clone_python_checked and not refresh:
        return _clone_python_path

    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    verify = os.path.join(here, "verify_xtts.py")
    candidates = [
        os.path.join(here, ".venv-tts", "bin", "python"),
        os.path.join(here, ".venv-tts", "bin", "python3"),
    ]
    env = {**os.environ, "COQUI_TOS_AGREED": "1"}
    found: Optional[str] = None
    for py in candidates:
        if not py or not os.path.isfile(py):
            continue
        if not os.path.isfile(verify):
            continue
        try:
            proc = subprocess.run(
                [py, verify],
                check=False,
                capture_output=True,
                text=True,
                timeout=60,
                env=env,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if proc.returncode == 0:
            found = py
            break
    _clone_python_path = found
    _clone_python_checked = True
    return found


def _xtts_venv_present() -> bool:
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.isfile(os.path.join(here, ".venv-tts", "bin", "python3")) or os.path.isfile(
        os.path.join(here, ".venv-tts", "bin", "python")
    )


def _coqui_available(*, refresh: bool = False) -> bool:
    return _clone_python(refresh=refresh) is not None


def _speaker_file(path: Optional[str]) -> str:
    speaker = os.path.expanduser((path or "").strip() or SPEAKER_WAV)
    if not os.path.isfile(speaker) or os.path.getsize(speaker) <= 44:
        raise HTTPException(
            status_code=400,
            detail="Образец голоса пуст или отсутствует. Выберите запись на экране ролика.",
        )
    return speaker


def _run_xtts_clone(text: str, dest: str, language: str, speaker: Optional[str] = None) -> None:
    py = _clone_python()
    if not py:
        raise HTTPException(
            status_code=503,
            detail="Voice clone is not installed. The Mac system voice is no longer used as a stand-in.",
        )
    worker = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tts_clone.py")
    speaker_file = _speaker_file(speaker)
    with _tts_lock:
        if _tts_job.get("active"):
            raise HTTPException(status_code=409, detail="Another voiceover is already running.")
        _set_tts_job(
            active=True,
            stage="starting",
            percent=3,
            detail="Starting voice clone",
            started_at=time.time(),
            error=None,
        )
    try:
        proc = subprocess.Popen(
            [py, worker, speaker_file, dest, language, text],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        stderr = ""
        last_line = ""
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            if line.startswith("{") and '"progress"' in line:
                last_line = line
                try:
                    payload = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if "progress" in payload:
                    _set_tts_job(
                        active=True,
                        stage=str(payload.get("stage") or "working"),
                        percent=int(payload.get("percent") or 0),
                        detail=str(payload.get("detail") or ""),
                        started_at=_tts_job.get("started_at") or time.time(),
                    )
                continue
            if line.startswith("{") and '"ok"' in line:
                last_line = line
        proc.wait()
        if proc.returncode != 0 or not os.path.isfile(dest):
            raw = last_line or stderr
            try:
                payload = json.loads(last_line)
                raw = str(payload.get("error") or raw)
            except json.JSONDecodeError:
                pass
            _set_tts_job(active=False, stage="error", error=str(raw)[:500])
            raise HTTPException(status_code=500, detail=str(raw)[:500])
        _set_tts_job(active=False, stage="done", percent=100, detail="Voiceover ready")
    except subprocess.TimeoutExpired as exc:
        _set_tts_job(active=False, stage="error", error="Voice clone timed out.")
        raise HTTPException(status_code=504, detail="Voice clone timed out.") from exc
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        _set_tts_job(active=False, stage="error", error=str(exc)[:500])
        raise


MIN_REFERENCE_SEC = 6.0


def _reference_info() -> Dict[str, Any]:
    """Duration + quality warnings for the cloning reference.

    XTTS clones from this sample, so a near-silent or very short recording is the
    single biggest cause of drifting timbre and noise in the output.
    """
    empty = {"sample_sec": None, "sample_warning": None, "sample_peak_db": None}
    if not os.path.isfile(SPEAKER_WAV) or os.path.getsize(SPEAKER_WAV) <= 44:
        return empty
    try:
        seconds = audio_duration_sec(SPEAKER_WAV)
    except Exception:  # noqa: BLE001 — probe failure must not break status
        return empty

    meta = _read_source_meta() or {}
    peak = meta.get("source_peak_db")
    if not isinstance(peak, (int, float)):
        # Sample saved before level checks existed: measure it as-is (those files
        # were stored without gain, so the stored peak reflects the recording).
        peak = _measure_levels(SPEAKER_WAV).get("peak_db")

    warning = None
    if seconds < 0.5:
        warning = "SAMPLE_EMPTY"
    elif isinstance(peak, (int, float)) and peak < MIN_REFERENCE_PEAK_DB:
        warning = "SAMPLE_TOO_QUIET"
    elif seconds < MIN_REFERENCE_SEC:
        warning = "SAMPLE_TOO_SHORT"

    return {
        "sample_sec": round(seconds, 2),
        "sample_warning": warning,
        "sample_peak_db": round(peak, 1) if isinstance(peak, (int, float)) else None,
    }


@router.get("/audio/voice")
def voice_status(refresh: bool = False):
    # Status must stay cheap: verify_xtts.py imports torch and can stall the
    # whole sidecar. Real synthesis still runs the verify via _clone_python().
    if refresh:
        engine = "xtts" if _coqui_available(refresh=True) else "none"
    else:
        engine = "xtts" if _xtts_venv_present() else "none"
    meta = _read_source_meta()
    ref = _reference_info()
    has_valid_sample = bool(
        os.path.isfile(SPEAKER_WAV)
        and os.path.getsize(SPEAKER_WAV) > 44
        and (ref.get("sample_sec") or 0) >= 0.5
    )
    return {
        "has_sample": has_valid_sample,
        "file_path": SPEAKER_WAV if has_valid_sample else None,
        "source_path": meta.get("path") if meta else None,
        "source_name": meta.get("name") if meta else None,
        "tts_ready": engine == "xtts" and has_valid_sample,
        "engine": engine,
        **ref,
    }


@router.get("/audio/tts/progress")
def tts_progress():
    elapsed = 0.0
    if _tts_job.get("started_at"):
        elapsed = max(0.0, time.time() - float(_tts_job["started_at"]))
    return {
        "active": bool(_tts_job.get("active")),
        "stage": _tts_job.get("stage") or "idle",
        "percent": int(_tts_job.get("percent") or 0),
        "detail": _tts_job.get("detail") or "",
        "elapsed_sec": round(elapsed, 1),
        "error": _tts_job.get("error"),
    }


_PEAK_RE = re.compile(r"max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB")
_MEAN_RE = re.compile(r"mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB")

# A usable recording peaks near 0 dBFS. Below this the microphone captured
# essentially nothing, and XTTS then clones noise instead of a voice.
MIN_REFERENCE_PEAK_DB = -30.0
TARGET_REFERENCE_PEAK_DB = -3.0


def _measure_levels(path: str) -> Dict[str, Optional[float]]:
    """Peak and mean level in dBFS via ffmpeg volumedetect."""
    cmd = [_ffmpeg_bin(), "-hide_banner", "-i", path, "-af", "volumedetect", "-f", "null", "-"]
    try:
        proc = subprocess.run(cmd, check=False, capture_output=True, text=True)
    except OSError:
        return {"peak_db": None, "mean_db": None}
    blob = f"{proc.stderr}\n{proc.stdout}"
    peak = _PEAK_RE.search(blob)
    mean = _MEAN_RE.search(blob)
    return {
        "peak_db": float(peak.group(1)) if peak else None,
        "mean_db": float(mean.group(1)) if mean else None,
    }


def _convert_reference(src: str, dest: str) -> Dict[str, Optional[float]]:
    """Write the cloning reference as mono 22.05 kHz, trimmed and level-matched.

    XTTS loads references at 22.05 kHz mono anyway; converting here (instead of
    handing it a 48 kHz stereo file) keeps the conditioning input identical every
    run. Silence is trimmed so the short reference budget holds actual speech,
    and gain is applied so quiet recordings still reach a usable level.

    Returns the levels measured on the *source*, so the caller can warn when the
    recording was too quiet to be worth cloning.
    """
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"File not found: {src}")

    levels = _measure_levels(src)
    peak = levels.get("peak_db")
    gain_db = 0.0
    if peak is not None and peak < TARGET_REFERENCE_PEAK_DB:
        gain_db = TARGET_REFERENCE_PEAK_DB - peak

    filters = [
        "silenceremove=start_periods=1:start_duration=0:start_threshold=-45dB",
        "areverse",
        "silenceremove=start_periods=1:start_duration=0:start_threshold=-45dB",
        "areverse",
    ]
    if gain_db > 0.1:
        filters.append(f"volume={gain_db:.1f}dB")

    cmd = [
        _ffmpeg_bin(), "-y", "-i", src, "-vn",
        "-af", ",".join(filters),
        "-ac", "1", "-ar", "22050", "-c:a", "pcm_s16le", dest,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError:
        # Trimming can fail on odd inputs; a plain mono conversion still works.
        _convert(src, dest, "wav")

    dest_ok = False
    if os.path.isfile(dest) and os.path.getsize(dest) > 44:
        try:
            dur = audio_duration_sec(dest)
            if dur >= 0.5:
                dest_ok = True
        except Exception:
            pass

    if not dest_ok:
        # silenceremove stripped all audio; fallback to direct conversion with gain
        fallback_filters: List[str] = []
        if gain_db > 0.1:
            fallback_filters.extend(["-af", f"volume={gain_db:.1f}dB"])
        fallback_cmd = [
            _ffmpeg_bin(), "-y", "-i", src, "-vn",
            *fallback_filters,
            "-ac", "1", "-ar", "22050", "-c:a", "pcm_s16le", dest,
        ]
        try:
            subprocess.run(fallback_cmd, check=True, capture_output=True, text=True)
        except subprocess.CalledProcessError:
            _convert(src, dest, "wav")

    return levels


@router.post("/audio/voice")
def save_voice(request: SaveVoiceRequest):
    os.makedirs(VOICE_DIR, exist_ok=True)
    src = os.path.expanduser(request.input_path)
    levels = _convert_reference(src, SPEAKER_WAV)
    _write_source_meta(src, levels)
    meta = _read_source_meta()
    ref = _reference_info()
    has_valid_sample = bool(
        os.path.isfile(SPEAKER_WAV)
        and os.path.getsize(SPEAKER_WAV) > 44
        and (ref.get("sample_sec") or 0) >= 0.5
    )
    return {
        "status": "saved",
        "file_path": SPEAKER_WAV if has_valid_sample else None,
        "has_sample": has_valid_sample,
        "source_path": meta.get("path") if meta else src,
        "source_name": meta.get("name") if meta else os.path.basename(src),
        **ref,
    }


def _tts_language(text: str, hint: str) -> str:
    if re.search(r"[а-яА-ЯёЁ]", text):
        return "ru"
    return hint or "en"


def _resolve_tts_text(request: TtsRequest) -> tuple[str, dict]:
    raw = (request.text or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="text is required")

    if request.prepared_text and request.prepared_text.strip():
        spoken = to_xtts_text(request.prepared_text.strip())
        return spoken, {"skipped": True, "source": "prepared_text", "spoken": spoken}

    if request.skip_prepare:
        return raw, {"skipped": True, "source": "raw"}

    prepared = prepare_text(raw, language=request.language or "auto", apply_stress=True)
    return prepared["spoken"], {"skipped": False, "preparation": prepared}


@router.post("/audio/prepare-text")
async def prepare_voice_text(request: PrepareTextRequest):
    text = (request.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(
        _text_pool,
        lambda: prepare_text(text, language=request.language, apply_stress=request.apply_stress),
    )
    return {"status": "ok", **result}


@router.get("/audio/stress-status")
def get_stress_status():
    status = stress_status()
    lexicon = load_lexicon()
    return {
        "stress_available": bool(status.get("available")),
        "error": status.get("error"),
        "lexicon_path": LEXICON_PATH,
        "lexicon_count": len(lexicon),
    }


@router.get("/audio/lexicon")
def get_lexicon():
    return {
        "path": LEXICON_PATH,
        "entries": list_lexicon_entries(),
    }


@router.put("/audio/lexicon")
def upsert_lexicon(request: LexiconUpsertRequest):
    word = (request.word or "").strip()
    spoken = (request.spoken or "").strip()
    if not word or not spoken:
        raise HTTPException(status_code=400, detail="word and spoken are required")
    try:
        entry = save_lexicon_entry(word, spoken, stress=request.stress, note=request.note)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "status": "saved",
        "word": word.lower(),
        "entry": entry.to_dict(),
    }


@router.delete("/audio/lexicon")
def remove_lexicon(word: str):
    key = (word or "").strip().lower()
    if not key:
        raise HTTPException(status_code=400, detail="word is required")
    removed = delete_lexicon_entry(key)
    if not removed:
        raise HTTPException(status_code=404, detail="lexicon entry not found")
    return {"status": "deleted", "word": key}


@router.post("/audio/lexicon/fix")
async def fix_pronunciation(request: LexiconFixRequest):
    prompt = (request.prompt or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="prompt is required")
    loop = asyncio.get_running_loop()

    def _fix() -> Dict[str, Any]:
        result = apply_pronunciation_fix(prompt, default_word=request.word)
        payload: Dict[str, Any] = {"status": "saved", **result}
        context = (request.context_text or "").strip()
        if context:
            payload["prepared"] = prepare_text(context, language="auto", apply_stress=True)
        return payload

    try:
        return await loop.run_in_executor(_text_pool, _fix)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _assert_valid_speaker() -> None:
    if not os.path.isfile(SPEAKER_WAV) or os.path.getsize(SPEAKER_WAV) <= 44:
        raise HTTPException(
            status_code=400,
            detail="Образец голоса пуст или отсутствует. Запишите образец голоса (от 5-10 сек).",
        )
    try:
        dur = audio_duration_sec(SPEAKER_WAV)
        if dur < 0.5:
            raise HTTPException(
                status_code=400,
                detail=f"Образец голоса слишком короткий ({dur:.1f} сек) или пустой. Запишите образец голоса заново (5-15 сек).",
            )
    except Exception as exc:
        if isinstance(exc, HTTPException):
            raise
        raise HTTPException(
            status_code=400,
            detail=f"Не удалось прочитать образец голоса: {exc}",
        ) from exc


@router.post("/audio/tts")
def synthesize_voice(request: TtsRequest):
    raw = (request.text or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail="text is required")
    speaker = _speaker_file(request.speaker_path)
    if not _coqui_available():
        raise HTTPException(status_code=503, detail="CLONE_ENGINE_MISSING")

    tts_text, prep_meta = _resolve_tts_text(request)
    os.makedirs(AUDIO_DIR, exist_ok=True)
    # New path every time: the timeline caches audio by file path, so rewriting
    # the same wav left the old pronunciation on A1.
    dest = _audio_out(f"tts-{int(time.time() * 1000)}", "wav", processing=True)
    lang = _tts_language(tts_text, request.language or "en")
    _run_xtts_clone(tts_text, dest, lang, speaker)
    return {
        "status": "completed",
        "file_path": dest,
        "engine": "xtts",
        "spoken_text": tts_text,
        "duration_sec": round(audio_duration_sec(dest), 3),
        "preparation": prep_meta,
    }


def _wav_levels(path: str) -> Dict[str, Any]:
    with wave.open(path, "rb") as handle:
        frames = handle.getnframes()
        rate = handle.getframerate() or 1
        channels = handle.getnchannels()
        width = handle.getsampwidth()
        raw = handle.readframes(frames)
    duration = round(frames / rate, 3)
    if width != 2 or not raw:
        return {
            "sample_rate": rate,
            "channels": channels,
            "duration_sec": duration,
            "peak_db": None,
            "rms_db": None,
        }
    samples = array.array("h")
    samples.frombytes(raw[: len(raw) - (len(raw) % 2)])
    if not samples:
        return {
            "sample_rate": rate,
            "channels": channels,
            "duration_sec": duration,
            "peak_db": None,
            "rms_db": None,
        }
    peak = max(abs(sample) for sample in samples) / 32768.0
    mean_sq = sum(sample * sample for sample in samples) / len(samples)
    rms = (mean_sq ** 0.5) / 32768.0

    def db(value: float) -> Optional[float]:
        if value <= 1e-9:
            return None
        import math
        return round(20.0 * math.log10(value), 2)

    return {
        "sample_rate": rate,
        "channels": channels,
        "duration_sec": duration,
        "peak_db": db(peak),
        "rms_db": db(rms),
    }


def _russian_say_voice() -> Optional[str]:
    try:
        proc = subprocess.run(
            ["say", "-v", "?"],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    for line in (proc.stdout or "").splitlines():
        if "ru_RU" not in line:
            continue
        name = line.split()[0] if line.split() else ""
        if name:
            return name
    return None


def _rewrite_clean_wav(src: str, dest: str) -> None:
    """Drop afconvert's FLLR chunk and play back at 48 kHz stereo."""
    blob = open(src, "rb").read()
    if blob[0:4] != b"RIFF":
        raise RuntimeError("system voice is not a wav")
    pos = 12
    rate = 22050
    channels = 1
    pcm = b""
    while pos + 8 <= len(blob):
        kind = blob[pos:pos + 4]
        size = int.from_bytes(blob[pos + 4:pos + 8], "little")
        body = blob[pos + 8:pos + 8 + size]
        if kind == b"fmt " and len(body) >= 16:
            channels = int.from_bytes(body[2:4], "little") or 1
            rate = int.from_bytes(body[4:8], "little") or 22050
        elif kind == b"data":
            pcm = body
            break
        pos += 8 + size + (size % 2)
    if not pcm or len(pcm) < 2:
        raise RuntimeError("system voice has no samples")
    samples = array.array("h")
    samples.frombytes(pcm[: len(pcm) - (len(pcm) % 2)])
    if channels > 1:
        samples = array.array("h", samples[::channels])
    target = 48000
    if rate != target and samples:
        span = len(samples)
        out_n = max(1, int(round(span * target / rate)))
        mixed = array.array("h")
        for index in range(out_n):
            pos_f = index * (span - 1) / max(1, out_n - 1)
            left = int(pos_f)
            right = min(span - 1, left + 1)
            frac = pos_f - left
            mixed.append(int(samples[left] * (1 - frac) + samples[right] * frac))
        samples = mixed
    stereo = array.array("h")
    for sample in samples:
        stereo.append(sample)
        stereo.append(sample)
    with wave.open(dest, "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(target)
        handle.writeframes(stereo.tobytes())


def _system_russian_wav(text: str, dest: str) -> Dict[str, Any]:
    voice = _russian_say_voice()
    if not voice:
        return {
            "engine": "macos-say",
            "available": False,
            "error": "На этом Mac нет русского системного голоса (ru_RU).",
        }
    aiff = dest + ".aiff"
    try:
        subprocess.run(
            ["say", "-v", voice, "-o", aiff, text],
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )
        subprocess.run(
            ["afconvert", "-f", "WAVE", "-d", "LEI16@22050", aiff, dest],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        return {
            "engine": "macos-say",
            "voice": voice,
            "available": False,
            "error": str(exc)[:300],
        }
    finally:
        if os.path.isfile(aiff):
            os.remove(aiff)
    if not os.path.isfile(dest):
        return {"engine": "macos-say", "voice": voice, "available": False, "error": "system wav missing"}
    play = dest.replace(".wav", "-play.wav")
    try:
        _rewrite_clean_wav(dest, play)
    except Exception as exc:  # noqa: BLE001
        return {
            "engine": "macos-say",
            "voice": voice,
            "available": False,
            "error": str(exc)[:300],
        }
    return {
        "engine": "macos-say",
        "voice": voice,
        "available": True,
        "file_path": dest,
        "play_path": play,
        "split_sentences": False,
        "processed": False,
        "note": "Системный голос macOS, не клон образца.",
        **_wav_levels(play),
    }


def _run_xtts_probe(text: str, speaker: str, language: str, out_dir: str) -> Dict[str, Any]:
    py = _clone_python()
    if not py:
        raise HTTPException(status_code=503, detail="CLONE_ENGINE_MISSING")
    worker = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "tts_probe.py")
    fd, job_path = tempfile.mkstemp(prefix="speech-probe-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(
            {"speaker": speaker, "text": text, "language": language, "out_dir": out_dir},
            handle,
            ensure_ascii=False,
        )
    with _tts_lock:
        if _tts_job.get("active"):
            raise HTTPException(status_code=409, detail="Another voiceover is already running.")
        _set_tts_job(
            active=True,
            stage="starting",
            percent=3,
            detail="Starting speech probe",
            started_at=time.time(),
            error=None,
        )
    last_line = ""
    try:
        proc = subprocess.Popen(
            [py, worker, job_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            last_line = line
            if line.startswith("{") and '"progress"' in line:
                try:
                    payload = json.loads(line)
                except json.JSONDecodeError:
                    continue
                _set_tts_job(
                    active=True,
                    stage=str(payload.get("stage") or "working"),
                    percent=int(payload.get("percent") or 0),
                    detail=str(payload.get("detail") or ""),
                    started_at=_tts_job.get("started_at") or time.time(),
                )
        proc.wait()
        try:
            payload = json.loads(last_line) if last_line.startswith("{") else {}
        except json.JSONDecodeError:
            payload = {}
        if proc.returncode != 0 or not payload.get("ok"):
            raw = str(payload.get("error") or last_line or "speech probe failed")[:500]
            _set_tts_job(active=False, stage="error", error=raw)
            raise HTTPException(status_code=500, detail=raw)
        _set_tts_job(active=False, stage="done", percent=100, detail="Probe ready")
        return payload
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        _set_tts_job(active=False, stage="error", error=str(exc)[:500])
        raise HTTPException(status_code=500, detail=str(exc)[:500]) from exc
    finally:
        if os.path.isfile(job_path):
            os.remove(job_path)


@router.post("/audio/speech-probe")
def speech_probe(request: SpeechProbeRequest):
    """Raw speech only. Does not start Wan, lip-sync, or the video mux."""
    text = (request.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    if not _coqui_available():
        raise HTTPException(status_code=503, detail="CLONE_ENGINE_MISSING")
    speaker = os.path.expanduser((request.speaker_path or "").strip() or SPEAKER_WAV)
    if not os.path.isfile(speaker) or os.path.getsize(speaker) <= 44:
        raise HTTPException(status_code=400, detail="Образец голоса пуст или отсутствует.")
    try:
        if audio_duration_sec(speaker) < 0.5:
            raise HTTPException(status_code=400, detail="Образец голоса короче 0.5 сек.")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Не удалось прочитать образец: {exc}") from exc

    from tts_stress import closed_line

    spoken = closed_line(text)
    stamp = str(int(time.time() * 1000))
    out_dir = os.path.join(AUDIO_DIR, "_speech-lab", stamp)
    os.makedirs(out_dir, exist_ok=True)
    lang = _tts_language(spoken, request.language or "ru")
    xtts = _run_xtts_probe(spoken, speaker, lang, out_dir)
    system = _system_russian_wav(spoken, os.path.join(out_dir, "system.wav"))
    takes = list(xtts.get("takes") or [])
    takes.append(system)
    report = {
        "status": "completed",
        "text": text,
        "spoken_text": spoken,
        "language": lang,
        "speaker_path": speaker,
        "folder": out_dir,
        "note": "Исходный WAV — сразу после модели. В плеере копия 48 кГц, её браузер умеет играть. Wan и Ampixa не запускались.",
        "takes": takes,
    }
    with open(os.path.join(out_dir, "probe.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
    return report


def _run_xtts_batch(job: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Synthesize every segment in one worker process (see tts_batch.py)."""
    py = _clone_python()
    if not py:
        raise HTTPException(status_code=503, detail="CLONE_ENGINE_MISSING")
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    worker = os.path.join(root, "tts_batch.py")

    with _tts_lock:
        if _tts_job.get("active"):
            raise HTTPException(status_code=409, detail="Another voiceover is already running.")
        _set_tts_job(
            active=True,
            stage="starting",
            percent=2,
            detail="Starting voice clone",
            started_at=time.time(),
            error=None,
        )

    # Not in AUDIO_DIR: that folder is scanned into the media library.
    fd, job_path = tempfile.mkstemp(prefix="tts-job-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(job, handle, ensure_ascii=False)

    try:
        proc = subprocess.Popen(
            [py, worker, job_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        assert proc.stdout is not None
        final_line = ""
        for line in proc.stdout:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                payload = json.loads(line)
            except json.JSONDecodeError:
                continue
            if "progress" in payload:
                _set_tts_job(
                    active=True,
                    stage=str(payload.get("stage") or "working"),
                    percent=int(payload.get("percent") or 0),
                    detail=str(payload.get("detail") or ""),
                    started_at=_tts_job.get("started_at") or time.time(),
                )
            elif "ok" in payload:
                final_line = line
        proc.wait()

        payload: Dict[str, Any] = {}
        if final_line:
            try:
                payload = json.loads(final_line)
            except json.JSONDecodeError:
                payload = {}

        if proc.returncode != 0 or not payload.get("ok"):
            error = str(payload.get("error") or "Voice clone failed")[:500]
            _set_tts_job(active=False, stage="error", error=error)
            raise HTTPException(status_code=500, detail=error)

        _set_tts_job(active=False, stage="done", percent=100, detail="Voiceover ready")
        return list(payload.get("results") or [])
    finally:
        if _tts_job.get("active"):
            _set_tts_job(active=False)
        try:
            os.remove(job_path)
        except OSError:
            pass


@router.post("/audio/tts/batch")
def synthesize_batch(request: TtsBatchRequest):
    """Synthesize all voiceover segments with one shared speaker conditioning."""
    if not request.items:
        raise HTTPException(status_code=400, detail="items is required")
    _assert_valid_speaker()
    if not _coqui_available():
        raise HTTPException(status_code=503, detail="CLONE_ENGINE_MISSING")

    os.makedirs(AUDIO_DIR, exist_ok=True)
    stamp = int(time.time())
    items: List[Dict[str, Any]] = []
    spoken_texts: Dict[int, str] = {}
    for i, item in enumerate(request.items):
        raw = (item.text or "").strip()
        if not raw:
            continue
        if item.prepared_text and item.prepared_text.strip():
            spoken = to_xtts_text(item.prepared_text.strip())
        elif request.skip_prepare:
            spoken = raw
        else:
            spoken = prepare_text(raw, language=request.language, apply_stress=True)["spoken"]
        spoken_texts[item.index] = spoken
        items.append({
            "index": item.index,
            "text": spoken,
            "file_path": _audio_out(f"vo-{stamp}-{i:03d}", "wav", processing=True),
        })

    if not items:
        raise HTTPException(status_code=400, detail="all items are empty")

    language = "ru" if (request.language or "ru").startswith("ru") else "en"
    results = _run_xtts_batch({
        "speaker_wav": SPEAKER_WAV,
        "language": language,
        "seed": request.seed,
        "items": items,
    })
    for row in results:
        row["spoken_text"] = spoken_texts.get(row.get("index", -1), "")
    return {"status": "completed", "engine": "xtts", "results": results}


_SPEECH_FADE_SEC = 0.015


def _atempo_chain(tempo: float) -> List[str]:
    """ffmpeg atempo accepts only 0.5–2.0, so slower or faster rates are chained."""
    filters: List[str] = []
    remaining = tempo
    while remaining > 2.0 + 1e-3:
        filters.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5 - 1e-3:
        filters.append("atempo=0.5")
        remaining /= 0.5
    if abs(remaining - 1.0) > 0.01:
        filters.append(f"atempo={max(0.5, min(2.0, remaining)):.4f}")
    return filters


def _speech_finish_filters(tempo: float, cut_sec: Optional[float], *, trim: bool) -> List[str]:
    """Drop edge silence and land each join on a zero sample.

    A silent tail inside the file is what makes a 10s block go quiet at 7s.
    The fade is short enough that two flush clips do not open a hole.
    """
    filters: List[str] = []
    filters.extend(_atempo_chain(tempo))
    if trim:
        gate = "silenceremove=start_periods=1:start_duration=0.02:start_threshold=-42dB:detection=peak"
        filters.extend([gate, "areverse", gate, "areverse"])
    fade = f"afade=t=in:st=0:d={_SPEECH_FADE_SEC:.3f}"
    if cut_sec and cut_sec > 0.08:
        filters.append(fade)
        filters.append(f"afade=t=out:st={max(0.0, cut_sec - 0.02):.3f}:d=0.02")
    else:
        filters.extend([fade, "areverse", fade, "areverse"])
    return filters


def _write_finished_speech(src: str, dest: str, *, tempo: float, cut_sec: Optional[float]) -> float:
    def run(trim: bool) -> None:
        cmd = [
            _ffmpeg_bin(), "-y", "-i", src, "-vn",
            "-af", ",".join(_speech_finish_filters(tempo, cut_sec, trim=trim)),
        ]
        if cut_sec and cut_sec > 0.08:
            cmd += ["-t", f"{cut_sec:.3f}"]
        cmd += ["-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", dest]
        subprocess.run(cmd, check=True, capture_output=True, text=True)

    try:
        run(True)
        dur = audio_duration_sec(dest) if os.path.isfile(dest) else 0.0
        if dur < 0.2:
            raise RuntimeError("silence trim removed the voice")
        return dur
    except (subprocess.CalledProcessError, RuntimeError, OSError):
        try:
            run(False)
        except subprocess.CalledProcessError as exc:
            raise HTTPException(
                status_code=500,
                detail=_ffmpeg_user_error(exc.stderr or exc.stdout, "ffmpeg speech lock failed"),
            ) from exc
        return audio_duration_sec(dest)


def lock_speech_to_window(
    src: str,
    dest: str,
    target_sec: float,
    *,
    force: bool = False,
    fill_window: bool = False,
    match_picture: bool = False,
) -> Dict[str, Any]:
    """Finish one spoken line so the next line can sit against it.

    fill_window validates against the slot but never stretches speech to hide
    missing text. Tempo correction is deliberately limited to 0.94–1.08.
    Larger differences must be fixed in the script before synthesis.

    match_picture (respeak): fit speech onto the picture track. Wider tempo
    (0.82–1.35); if still longer after max speedup, cut to the window.
    Short speech is left short — silence at the end of the picture is fine.
    """
    source_sec = audio_duration_sec(src)
    window = max(0.4, float(target_sec))
    ratio = source_sec / window if window else 1.0
    tempo = 1.0
    cut_sec: Optional[float] = None
    needs_shorten = False
    if match_picture:
        trimmed = f"{dest}.speech.wav"
        speech_sec = _write_finished_speech(src, trimmed, tempo=1.0, cut_sec=None)
        ratio = speech_sec / window if window else 1.0
        # Longer picture → slower speech (tempo < 1). Shorter → speed up, cut only if needed.
        if abs(ratio - 1.0) <= 0.02:
            tempo = 1.0
            cut_sec = None
            output_sec = _write_finished_speech(trimmed, dest, tempo=1.0, cut_sec=None)
        elif 0.82 <= ratio <= 1.35:
            tempo = ratio
            output_sec = _write_finished_speech(trimmed, dest, tempo=tempo, cut_sec=None)
            if output_sec > window + 0.04:
                cut_sec = window
                output_sec = _write_finished_speech(trimmed, dest, tempo=tempo, cut_sec=cut_sec)
        elif ratio > 1.35:
            tempo = 1.35
            cut_sec = window
            output_sec = _write_finished_speech(trimmed, dest, tempo=tempo, cut_sec=cut_sec)
        else:
            tempo = 0.82
            cut_sec = None
            output_sec = _write_finished_speech(trimmed, dest, tempo=tempo, cut_sec=None)
        try:
            os.remove(trimmed)
        except OSError:
            pass
        return {
            "file_path": dest,
            "source_sec": round(source_sec, 3),
            "speech_sec": round(speech_sec, 3),
            "output_sec": round(min(output_sec, window), 3),
            "window_sec": round(window, 3),
            "tempo": round(tempo, 4),
            "fitted": True,
            "needs_shorten": False,
            "needs_expand": output_sec < window * 0.90,
            "matched_picture": True,
        }
    if fill_window:
        trimmed = f"{dest}.speech.wav"
        speech_sec = _write_finished_speech(src, trimmed, tempo=1.0, cut_sec=None)
        ratio = speech_sec / window if window else 1.0
        tempo = max(0.94, min(1.08, ratio))
        output_sec = _write_finished_speech(trimmed, dest, tempo=tempo, cut_sec=None)
        try:
            os.remove(trimmed)
        except OSError:
            pass
        return {
            "file_path": dest,
            "source_sec": round(source_sec, 3),
            "speech_sec": round(speech_sec, 3),
            "output_sec": round(output_sec, 3),
            "window_sec": round(window, 3),
            "tempo": round(tempo, 4),
            "fitted": True,
            "needs_shorten": output_sec > window * 1.08,
            "needs_expand": output_sec < window * 0.90,
        }
    if ratio > 1.15 and not force:
        needs_shorten = True
    elif ratio > 1.01:
        tempo = min(1.15, ratio)
        spoken = source_sec / tempo
        if force and spoken > window + 0.05:
            cut_sec = window
    output_sec = _write_finished_speech(src, dest, tempo=tempo, cut_sec=cut_sec)
    return {
        "file_path": dest,
        "source_sec": round(source_sec, 3),
        "speech_sec": round(output_sec, 3),
        "output_sec": round(output_sec, 3),
        "window_sec": round(window, 3),
        "tempo": round(tempo, 4),
        "fitted": True,
        "needs_shorten": needs_shorten,
        "needs_expand": False,
    }


def _fit_speech_duration(
    src: str,
    dest: str,
    target_sec: float,
    *,
    min_tempo: float = 0.94,
    max_tempo: float = 1.08,
) -> Dict[str, Any]:
    """Mild squeeze only when speech slightly overruns the visual window."""
    source_sec = audio_duration_sec(src)
    window_sec = max(0.1, float(target_sec))
    ratio = source_sec / window_sec if window_sec else 1.0
    if ratio <= 1.05:
        shutil.copy2(src, dest)
        return {
            "source_sec": round(source_sec, 3),
            "output_sec": round(source_sec, 3),
            "window_sec": round(window_sec, 3),
            "tempo": 1.0,
            "fitted": False,
            "needs_shorten": False,
        }
    if ratio > 1.12:
        shutil.copy2(src, dest)
        return {
            "source_sec": round(source_sec, 3),
            "output_sec": round(source_sec, 3),
            "window_sec": round(window_sec, 3),
            "tempo": 1.0,
            "fitted": False,
            "needs_shorten": True,
        }

    tempo = min(max_tempo, max(min_tempo, ratio))
    cmd = [
        _ffmpeg_bin(), "-y", "-i", src,
        "-filter:a", f"atempo={tempo:.4f}",
        "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
        dest,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=500,
            detail=_ffmpeg_user_error(exc.stderr or exc.stdout, "ffmpeg atempo failed"),
        ) from exc
    output_sec = audio_duration_sec(dest)
    return {
        "source_sec": round(source_sec, 3),
        "output_sec": round(output_sec, 3),
        "window_sec": round(window_sec, 3),
        "tempo": round(tempo, 4),
        "fitted": True,
    }


@router.post("/audio/fit-speech")
def fit_speech_route(request: FitSpeechRequest):
    path = os.path.expanduser(request.file_path or "")
    if not path or not os.path.isfile(path):
        raise HTTPException(status_code=400, detail="File not found")
    if request.target_sec <= 0:
        raise HTTPException(status_code=400, detail="target_sec must be positive")
    dest = _audio_out(f"lock-{int(time.time() * 1000)}", "wav", processing=True)
    return lock_speech_to_window(
        path,
        dest,
        request.target_sec,
        force=request.force,
        fill_window=request.fill_window,
        match_picture=request.match_picture,
    )


@router.post("/audio/voiceover-track")
def mix_voiceover_track(request: VoiceoverTrackRequest):
    """Merge per-segment TTS clips into one continuous track.

    Each part is delayed to its absolute timeline position (adelay), the parts
    are mixed without loudness normalization (speech segments do not overlap),
    and the result is padded with silence to the full video duration. The
    editor then places a single clip on A1 instead of N fragments.
    """
    parts = [p for p in request.parts if (p.file_path or "").strip()]
    if not parts:
        raise HTTPException(status_code=400, detail="parts is required")
    resolved: List[tuple[str, float]] = []
    fit_stats: List[Dict[str, Any]] = []
    for idx, part in enumerate(parts):
        path = os.path.expanduser(part.file_path)
        if not os.path.isfile(path):
            raise HTTPException(status_code=400, detail=f"File not found: {part.file_path}")
        work_path = path
        if part.max_duration_sec and part.max_duration_sec > 0:
            fitted = _audio_out(f"fit-{idx}-{int(time.time())}", "wav", processing=True)
            stat = _fit_speech_duration(path, fitted, part.max_duration_sec)
            stat["index"] = idx
            fit_stats.append(stat)
            work_path = fitted
        resolved.append((work_path, max(0.0, float(part.start_sec or 0.0))))
    resolved.sort(key=lambda item: item[1])

    dest = _audio_out(f"{request.output_name}-{int(time.time())}", "wav")
    cmd = [_ffmpeg_bin(), "-y"]
    for path, _start in resolved:
        cmd += ["-i", path]

    filters: List[str] = []
    labels: List[str] = []
    for i, (_path, start) in enumerate(resolved):
        delay_ms = int(round(start * 1000))
        # Unify rate/layout first: XTTS output may differ between segments,
        # and amix rejects mismatched inputs.
        filters.append(
            f"[{i}:a]aresample=48000,aformat=channel_layouts=mono,"
            f"adelay={delay_ms}:all=1[a{i}]"
        )
        labels.append(f"[a{i}]")
    filters.append(
        f"{''.join(labels)}amix=inputs={len(resolved)}:duration=longest:"
        f"dropout_transition=0:normalize=0[mix]"
    )
    out_label = "[mix]"
    if request.total_sec and request.total_sec > 0:
        filters.append(f"[mix]apad=whole_dur={request.total_sec}[out]")
        out_label = "[out]"

    cmd += [
        "-filter_complex", ";".join(filters),
        "-map", out_label,
        "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
        dest,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=500,
            detail=_ffmpeg_user_error(exc.stderr or exc.stdout, "ffmpeg voiceover mix failed"),
        ) from exc
    return {
        "status": "completed",
        "file_path": dest,
        "parts": len(resolved),
        "fit": fit_stats,
    }


def _parse_timestamp(raw: str) -> float:
    parts = [int(p) for p in raw.split(":")]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    return float(parts[0])


def plan_video_timeline(prompt: str) -> dict:
    """Parse 'at 1:20 add audio / на 15 секунде озвучка: …' into overlay cues."""
    text = prompt or ""
    cues: List[dict] = []
    notes: List[str] = []

    line_re = re.compile(
        r"(?:^|\n)\s*(?:at|на)\s+"
        r"(?:"
        r"(?P<hms>\d{1,2}:\d{2}(?::\d{2})?)"
        r"|(?P<sec>\d+(?:[.,]\d+)?)\s*(?:s|sec|secs|сек|секунд[аыу]?)"
        r"|(?P<min>\d+(?:[.,]\d+)?)\s*(?:m|min|мин|минут[аыу]?)"
        r")"
        r"\s*[:\-–]?\s*(?P<body>[^\n]+)",
        re.IGNORECASE,
    )

    for match in line_re.finditer(text):
        if match.group("hms"):
            at_sec = _parse_timestamp(match.group("hms"))
        elif match.group("sec"):
            at_sec = float(match.group("sec").replace(",", "."))
        else:
            at_sec = float(match.group("min").replace(",", ".")) * 60
        body = match.group("body").strip()
        kind = "audio"
        tts_text = None
        if re.search(r"озвуч|голос|скажи|voiceover|tts|speak", body, re.IGNORECASE):
            kind = "tts"
            said = re.split(r"(?:озвуч[а-я]*|скажи|voiceover|tts|speak)\s*[:\-–]?\s*", body, maxsplit=1, flags=re.IGNORECASE)
            tts_text = said[-1].strip(" :\"'«»") if said else body
        elif re.search(r"музык|music|bed", body, re.IGNORECASE):
            kind = "music"
        cues.append({"at_sec": round(at_sec, 3), "kind": kind, "body": body, "tts_text": tts_text})
        notes.append(f"{at_sec:.1f}s — {kind}: {body}")

    if not cues:
        notes.append("No timestamps found. Use lines like: at 0:15 add captured audio / на 1:20 озвучка: текст")

    return {"cues": cues, "notes": notes}


@router.post("/video/timeline")
def apply_timeline(request: TimelineRequest):
    plan = plan_video_timeline(request.prompt)
    if request.dry_run:
        return {"status": "planned", "file_path": None, "plan": plan}

    video = os.path.expanduser(request.video_path or "")
    if not video or not os.path.isfile(video):
        raise HTTPException(status_code=400, detail="Choose a video file first.")

    cues = plan["cues"]
    if not cues:
        raise HTTPException(status_code=400, detail="Prompt has no timestamps to apply.")

    audio_clips: List[tuple[float, str]] = []
    for cue in cues:
        if cue["kind"] == "tts":
            tts = synthesize_voice(TtsRequest(text=cue.get("tts_text") or cue["body"]))
            audio_clips.append((cue["at_sec"], tts["file_path"]))
        else:
            src = os.path.expanduser(request.audio_path or "")
            if not src or not os.path.isfile(src):
                raise HTTPException(
                    status_code=400,
                    detail="Audio cue needs a captured/picked track. Record Mac audio first.",
                )
            audio_clips.append((cue["at_sec"], src))

    ffmpeg = _ffmpeg_bin()
    os.makedirs(VIDEO_DIR, exist_ok=True)
    base = os.path.splitext(os.path.basename(video))[0]
    output_path = os.path.join(VIDEO_DIR, f"{base}-mix.mp4")

    def build_cmd(with_base_audio: bool) -> list:
        cmd = [ffmpeg, "-y", "-i", video]
        for _, path in audio_clips:
            cmd += ["-i", path]
        heads = []
        labels = []
        for index, (at_sec, _) in enumerate(audio_clips, start=1):
            delay_ms = max(0, int(at_sec * 1000))
            heads.append(
                f"[{index}:a]aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"adelay={delay_ms}|{delay_ms}[a{index}]"
            )
            labels.append(f"[a{index}]")
        delayed = "".join(labels)
        n = len(audio_clips)
        if with_base_audio:
            graph = f"{';'.join(heads)};[0:a]{delayed}amix=inputs={n + 1}:duration=first:dropout_transition=2[aout]"
        else:
            graph = (
                f"anullsrc=channel_layout=stereo:sample_rate=48000[a0];{';'.join(heads)};"
                f"[a0]{delayed}amix=inputs={n + 1}:duration=longest:dropout_transition=2[aout]"
            )
        cmd += [
            "-filter_complex", graph,
            "-map", "0:v",
            "-map", "[aout]",
            "-c:v", "copy",
            "-c:a", "aac",
            "-b:a", "192k",
            "-shortest",
            "-movflags", "+faststart",
            output_path,
        ]
        return cmd

    try:
        subprocess.run(build_cmd(True), check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError:
        try:
            subprocess.run(build_cmd(False), check=True, capture_output=True, text=True)
        except subprocess.CalledProcessError as exc:
            raise HTTPException(
                status_code=500,
                detail=_ffmpeg_user_error(exc.stderr or exc.stdout, "ffmpeg mix failed"),
            ) from exc

    return {"status": "completed", "file_path": output_path, "plan": plan}


class ExtractAudioRequest(BaseModel):
    video_path: str
    mode: str = "both"  # "audio_only" | "mute_video" | "both"
    output_dir: Optional[str] = None


@router.post("/audio/extract-from-video")
async def extract_audio_from_video(body: ExtractAudioRequest):
    ffmpeg = _ffmpeg_bin()
    video_path = os.path.expanduser(body.video_path.strip())
    if not os.path.isfile(video_path):
        raise HTTPException(status_code=404, detail=f"Video file not found: {video_path}")

    # Check if file has an audio stream
    ffprobe = shutil.which("ffprobe") or "ffprobe"
    probe_cmd = [
        ffprobe, "-v", "error",
        "-select_streams", "a",
        "-show_entries", "stream=codec_name",
        "-of", "csv=p=0",
        video_path,
    ]
    try:
        proc = subprocess.run(probe_cmd, capture_output=True, text=True, check=False)
        if not proc.stdout.strip():
            raise HTTPException(
                status_code=400,
                detail="В видеофайле нет аудиодорожки (no audio stream found)",
            )
    except Exception as exc:
        if isinstance(exc, HTTPException):
            raise
        # ffprobe might not be available, proceed to attempt ffmpeg

    base_dir = body.output_dir if body.output_dir and os.path.isdir(body.output_dir) else os.path.dirname(video_path)
    base_name = os.path.splitext(os.path.basename(video_path))[0]
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", base_name).strip("_") or "video"

    os.makedirs(base_dir, exist_ok=True)
    audio_path = os.path.join(base_dir, f"{safe_name}_audio.wav")
    muted_path = os.path.join(base_dir, f"{safe_name}_muted.mp4")

    # Extract audio if requested
    extracted_audio: Optional[str] = None
    if body.mode in ("audio_only", "both"):
        cmd_audio = [
            ffmpeg, "-y",
            "-i", video_path,
            "-vn",
            "-acodec", "pcm_s16le",
            "-ar", "44100",
            "-ac", "2",
            audio_path,
        ]
        res_audio = subprocess.run(cmd_audio, capture_output=True, text=True)
        if res_audio.returncode != 0:
            raise HTTPException(
                status_code=500,
                detail=_ffmpeg_user_error(res_audio.stderr, "Failed to extract audio track"),
            )
        extracted_audio = audio_path

    # Extract muted video if requested
    extracted_muted: Optional[str] = None
    if body.mode in ("mute_video", "both"):
        cmd_video = [
            ffmpeg, "-y",
            "-i", video_path,
            "-an",
            "-c:v", "copy",
            "-movflags", "+faststart",
            muted_path,
        ]
        res_video = subprocess.run(cmd_video, capture_output=True, text=True)
        if res_video.returncode != 0:
            raise HTTPException(
                status_code=500,
                detail=_ffmpeg_user_error(res_video.stderr, "Failed to create muted video"),
            )
        extracted_muted = muted_path

    duration = audio_duration_sec(extracted_audio) if extracted_audio else 0.0

    return {
        "status": "ok",
        "audio_path": extracted_audio,
        "muted_video_path": extracted_muted,
        "duration_sec": duration,
    }


class TranscribeAudioRequest(BaseModel):
    path: str
    language: str = ""
    model_size: str = "small"
    thorough: bool = False


_WHISPER_SIZES = {"tiny", "base", "small", "medium", "large-v3"}

_transcribe_lock = threading.Lock()
_transcribe_job: Dict[str, Any] = {
    "active": False,
    "stage": "idle",
    "percent": 0,
    "detail": "",
    "started_at": 0.0,
    "error": None,
}


def _set_transcribe_job(**patch: Any) -> None:
    _transcribe_job.update(patch)


def get_transcribe_progress() -> Dict[str, Any]:
    elapsed = 0.0
    started = float(_transcribe_job.get("started_at") or 0)
    if started:
        elapsed = max(0.0, time.time() - started)
    return {
        "active": bool(_transcribe_job.get("active")),
        "stage": _transcribe_job.get("stage") or "idle",
        "percent": int(_transcribe_job.get("percent") or 0),
        "detail": _transcribe_job.get("detail") or "",
        "elapsed_sec": round(elapsed, 1),
        "error": _transcribe_job.get("error"),
    }


@router.get("/audio/transcribe/progress")
def transcribe_progress_route():
    return get_transcribe_progress()


@router.post("/audio/transcribe/cancel")
def transcribe_cancel_route():
    from transcribe import request_transcribe_cancel

    request_transcribe_cancel()
    _set_transcribe_job(stage="cancel", detail="Stopping…", error=None)
    return {"ok": True}


@router.post("/audio/transcribe")
def transcribe_audio_route(body: TranscribeAudioRequest):
    """Turn a voice message or audio file into text. Does not change the TTS voice sample."""
    from transcribe import (
        TranscriptionCancelled,
        clear_transcribe_cancel,
        transcribe_media,
    )

    if not _transcribe_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="Транскрипция уже идёт")

    clear_transcribe_cancel()
    _set_transcribe_job(
        active=True,
        stage="start",
        percent=2,
        detail="Starting…",
        started_at=time.time(),
        error=None,
    )

    def on_progress(stage: str, percent: int, detail: str) -> None:
        _set_transcribe_job(stage=stage, percent=percent, detail=detail)

    try:
        lang = (body.language or "").strip()
        if lang in ("", "auto", "unknown"):
            lang = None
        size = body.model_size if body.model_size in _WHISPER_SIZES else "small"
        result = transcribe_media(
            os.path.expanduser(body.path.strip()),
            language=lang,
            model_size=size,
            thorough=body.thorough,
            on_progress=on_progress,
        )
        warnings = result.get("warnings") or []
        if "FILE_NOT_FOUND" in warnings:
            raise HTTPException(status_code=404, detail="Audio file not found")
        if "WHISPER_NOT_INSTALLED" in warnings:
            raise HTTPException(status_code=503, detail="WHISPER_NOT_INSTALLED")
        if any(str(item).startswith("WHISPER_LOAD_FAILED") for item in warnings):
            raise HTTPException(status_code=503, detail=str(warnings[0]))
        _set_transcribe_job(stage="done", percent=100, detail="Ready")
        return result
    except TranscriptionCancelled:
        _set_transcribe_job(stage="cancelled", percent=0, detail="Cancelled", error="CANCELLED")
        raise HTTPException(status_code=409, detail="CANCELLED")
    except HTTPException as exc:
        _set_transcribe_job(error=str(exc.detail), stage="error")
        raise
    except Exception as exc:  # noqa: BLE001
        _set_transcribe_job(error=str(exc)[:300], stage="error")
        raise
    finally:
        _set_transcribe_job(active=False)
        _transcribe_lock.release()
        clear_transcribe_cancel()

