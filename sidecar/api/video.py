from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from typing import Any, Dict, List, Optional
from urllib.parse import unquote

# sidecar root on path for video_analyze, scene_detect, etc.
_SIDEcar_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _SIDEcar_ROOT not in sys.path:
    sys.path.insert(0, _SIDEcar_ROOT)

from video_analyze import analyze_video, get_analyze_progress, load_cached_analysis

router = APIRouter()

_render_cancel = threading.Event()
_render_state: Dict[str, Any] = {
    "active": False,
    "stage": "idle",
    "percent": 0,
    "detail": "",
    "started_at": 0.0,
    "error": None,
}


def _video_draft_dir() -> str:
    """Working copies only. The app copies out via Save As, like 3D mesh drafts."""
    from canvas_paths import canvas_join

    path = canvas_join("Generated", "Video", "drafts")
    os.makedirs(path, exist_ok=True)
    return path


def _disk_image_path(path: str) -> str:
    """asset:// URLs may include a cache-buster query; ffmpeg needs the real file."""
    cleaned = (path or "").split("?", 1)[0]
    if cleaned.startswith("asset://"):
        cleaned = cleaned[len("asset://") :]
    return unquote(cleaned)


class AssembleRequest(BaseModel):
    image_paths: List[str]
    durations: List[float]
    width: int = 1920
    height: int = 1080
    output_name: str = "youtube-video"


class MatchSpeechRequest(BaseModel):
    video_path: str
    speech_sec: float


class LipSyncRequest(BaseModel):
    video_path: str
    audio_path: str
    mode: str = "auto"
    output_name: Optional[str] = None
    emotion: Optional[str] = None


def _ffmpeg_bin() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise HTTPException(
            status_code=503,
            detail="ffmpeg is not installed. Install it (e.g. brew install ffmpeg) to assemble videos.",
        )
    return path


@router.post("/video/match-speech-length")
def match_speech_length(request: MatchSpeechRequest):
    """Trim or hold the picture so it lasts as long as the spoken line. Tempo stays 1."""
    from intelligence.pipeline import speech_fit_plan

    video_path = _disk_image_path(request.video_path)
    if not os.path.isfile(video_path):
        raise HTTPException(status_code=400, detail=f"Missing video: {video_path}")
    video_sec = _video_duration_sec(video_path)
    plan = speech_fit_plan(video_sec, request.speech_sec)
    if plan["action"] == "keep":
        return {**plan, "file_path": video_path}
    tmp = f"{video_path}.speechlen.mp4"
    duration = float(plan["duration_sec"])
    if plan["action"] == "trim":
        _run_ffmpeg([
            _ffmpeg_bin(), "-y", "-i", video_path,
            "-t", f"{duration:.3f}",
            "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            tmp,
        ], "ffmpeg speech trim failed")
    else:
        extra = max(0.0, duration - video_sec)
        _run_ffmpeg([
            _ffmpeg_bin(), "-y", "-i", video_path,
            "-vf", f"tpad=stop_mode=clone:stop_duration={extra:.3f}",
            "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            tmp,
        ], "ffmpeg speech hold failed")
    os.replace(tmp, video_path)
    return {**plan, "file_path": video_path}


@router.get("/video/lip-sync/status")
def lip_sync_status():
    from api.talking_head_local import status as local_lip_sync_status

    local = local_lip_sync_status()
    return {
        "available": True,
        "neural_available": bool(local["neural_available"]),
        "modes": ["neural", "mux_only"] if local["neural_available"] else ["mux_only"],
        "default_mode": "neural" if local["neural_available"] else "mux_only",
        "local": local,
    }


@router.post("/video/lip-sync")
def lip_sync(request: LipSyncRequest):
    if request.mode not in {"auto", "neural", "mux_only"}:
        raise HTTPException(status_code=400, detail="mode must be auto, neural, or mux_only")
    video_path = _disk_image_path(request.video_path)
    audio_path = _disk_image_path(request.audio_path)
    if not os.path.isfile(video_path):
        raise HTTPException(status_code=400, detail=f"Missing video: {video_path}")
    if not os.path.isfile(audio_path):
        raise HTTPException(status_code=400, detail=f"Missing audio: {audio_path}")

    stem = re.sub(r"[^a-zA-Z0-9._-]+", "-", request.output_name or "speech-mux").strip(".-")
    output_path = os.path.join(
        _video_draft_dir(),
        f"{stem or 'speech-mux'}-{uuid.uuid4().hex[:12]}.mp4",
    )
    if request.mode in {"auto", "neural"}:
        from api.talking_head_local import run as run_local_lip_sync
        from api.talking_head_local import status as local_lip_sync_status

        if local_lip_sync_status()["neural_available"]:
            video_duration = max(0.4, _video_duration_sec(video_path))
            neural_audio_path = f"{output_path}.voice.wav"
            face = None
            cropped = ""
            try:
                _run_ffmpeg([
                    _ffmpeg_bin(), "-y",
                    "-i", audio_path,
                    "-af", "apad",
                    "-t", f"{video_duration:.3f}",
                    "-c:a", "pcm_s16le",
                    neural_audio_path,
                ], "ffmpeg speech padding failed")
                work_video = video_path
                face = _face_box_for_video(video_path)
                cropped = f"{output_path}.face.mp4"
                if face:
                    try:
                        _crop_video(video_path, cropped, face)
                        work_video = cropped
                    except Exception:
                        face = None
                details = run_local_lip_sync(
                    work_video,
                    neural_audio_path,
                    output_path,
                    emotion=request.emotion,
                )
                if face:
                    placed = f"{output_path}.placed.mp4"
                    _overlay_crop(video_path, output_path, placed, face)
                    os.replace(placed, output_path)
                # Ampixa sometimes writes a silent or empty audio stream. Always
                # replace it with the speech wav so the player has the spoken line.
                voiced = f"{output_path}.voiced.mp4"
                _mux_audio(output_path, audio_path, voiced, video_duration)
                os.replace(voiced, output_path)
                report = _mouth_report(video_path, output_path, face)
                warnings = [report["warning"]] if report.get("warning") else []
                return {
                    "status": "completed" if report["lip_sync_applied"] else "degraded",
                    "mode_used": report["mode_used"],
                    "engine": "ampixa-talkinghead",
                    "file_path": output_path,
                    "warnings": warnings,
                    "quality": {
                        "lip_sync_applied": report["lip_sync_applied"],
                        "mouth_mae": report.get("mae"),
                        "face_crop": bool(face),
                        "elapsed_sec": details.get("elapsed_sec"),
                    },
                }
            except HTTPException as exc:
                if request.mode == "neural":
                    raise
                neural_warning = f"LOCAL_LIP_SYNC_FAILED:{exc.detail}"
            finally:
                for temp in (neural_audio_path, cropped):
                    if not temp:
                        continue
                    try:
                        os.remove(temp)
                    except OSError:
                        pass
        elif request.mode == "neural":
            raise HTTPException(status_code=503, detail="LOCAL_LIP_SYNC_NOT_INSTALLED")
        else:
            neural_warning = "LIP_SYNC_ENGINE_MISSING"
    else:
        neural_warning = ""

    video_duration = max(0.4, _video_duration_sec(video_path))
    _mux_audio(video_path, audio_path, output_path, video_duration)
    neural_requested = request.mode in {"auto", "neural"}
    return {
        "status": "degraded" if neural_requested else "completed",
        "mode_used": "mux_only",
        "file_path": output_path,
        "warnings": [neural_warning] if neural_warning else [],
        "quality": {"lip_sync_applied": False},
    }


@router.post("/video/assemble")
def assemble_video(request: AssembleRequest):
    if not request.image_paths or len(request.image_paths) != len(request.durations):
        raise HTTPException(status_code=400, detail="image_paths and durations must be non-empty and the same length")

    image_paths = [_disk_image_path(p) for p in request.image_paths]
    for path in image_paths:
        if not os.path.isfile(path):
            raise HTTPException(status_code=400, detail=f"Missing image: {path}")

    ffmpeg = _ffmpeg_bin()
    output_path = os.path.join(_video_draft_dir(), f"draft-{uuid.uuid4().hex[:12]}.mp4")

    w, h = request.width, request.height
    # Even sizes required by libx264 / zoompan.
    w = max(2, w - (w % 2))
    h = max(2, h - (h % 2))

    with tempfile.TemporaryDirectory() as tmp:
        clips = []
        for idx, (path, duration) in enumerate(zip(image_paths, request.durations)):
            frames = max(45, int(round(max(1.0, float(duration)) * 30)))
            clip = os.path.join(tmp, f"clip_{idx:03d}.mp4")
            vf = _ken_burns_filter(idx, w, h, frames)
            cmd = [
                ffmpeg, "-y",
                "-loop", "1",
                "-i", path,
                "-frames:v", str(frames),
                "-vf", vf,
                "-c:v", "libx264",
                "-pix_fmt", "yuv420p",
                "-an",
                clip,
            ]
            try:
                subprocess.run(cmd, check=True, capture_output=True, text=True)
            except subprocess.CalledProcessError as exc:
                raise HTTPException(
                    status_code=500,
                    detail=(exc.stderr or exc.stdout or "ffmpeg still clip failed")[:500],
                ) from exc
            clips.append(clip)

        _concat_with_xfade(ffmpeg, clips, request.durations, output_path)

    return {"status": "completed", "file_path": output_path}


def _wants_still_zoom(clip: "TimelineClipModel") -> bool:
    """Slow push-in only when the Look/effect field asks for it — never by default."""
    raw = (clip.effect or "").lower()
    return bool(re.search(
        r"приближ|наезд|zoom|зум|ken\s*burns|slow\s*push|camera\s*move|лёгк\w*\s*зум|легк\w*\s*зум",
        raw,
    ))


def _ken_burns_filter(index: int, w: int, h: int, frames: int) -> str:
    """Gentle push-in that starts from a full-frame fit (same as the preview).

    Older cover-crop zoom cut storefront headlines off the left edge. We fit the
    whole still first, then ease in only a little so WYSIWYG stays intact.
    """
    last = max(1, frames - 1)
    prep = (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=0x101018"
    )
    kind = index % 4
    # Cap zoom near 1.08 so edge text on a banner still stays readable.
    if kind == 0:
        z, x, y = "min(1+0.00035*on,1.08)", "iw/2-(iw/zoom/2)", "ih/2-(ih/zoom/2)"
    elif kind == 1:
        z, x, y = "min(1+0.0003*on,1.07)", f"iw/2-(iw/zoom/2)+((iw-iw/zoom)*0.08*on/{last})", "ih/2-(ih/zoom/2)"
    elif kind == 2:
        z, x, y = "min(1+0.0003*on,1.07)", f"iw/2-(iw/zoom/2)-((iw-iw/zoom)*0.08*on/{last})", "ih/2-(ih/zoom/2)"
    else:
        z, x, y = "min(1+0.00028*on,1.06)", "iw/2-(iw/zoom/2)", f"ih/2-(ih/zoom/2)+((ih-ih/zoom)*0.06*on/{last})"
    return f"{prep},zoompan=z='{z}':x='{x}':y='{y}':d={frames}:s={w}x{h}:fps=30"


def _concat_with_xfade(ffmpeg: str, clips: list, durations: list, output_path: str) -> None:
    """Crossfade still-clips so cuts are not a hard slideshow."""
    if len(clips) == 1:
        cmd = [
            ffmpeg, "-y", "-i", clips[0],
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            output_path,
        ]
        _run_ffmpeg(cmd, "ffmpeg assemble failed")
        return

    fade = 0.7
    inputs: list[str] = []
    for clip in clips:
        inputs.extend(["-i", clip])

    parts = ["[0]setpts=PTS-STARTPTS[v0]"]
    last = "[v0]"
    offset = max(0.2, float(durations[0]) - fade)
    for i in range(1, len(clips)):
        cur = f"v{i}"
        nxt = f"x{i}"
        parts.append(f"[{i}]setpts=PTS-STARTPTS[{cur}]")
        parts.append(
            f"{last}[{cur}]xfade=transition=fade:duration={fade}:offset={offset:.3f}[{nxt}]"
        )
        last = f"[{nxt}]"
        offset += max(0.2, float(durations[i]) - fade)

    graph = ";".join(parts)
    cmd = [
        ffmpeg, "-y", *inputs,
        "-filter_complex", graph,
        "-map", last,
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        output_path,
    ]
    _run_ffmpeg(cmd, "ffmpeg xfade failed")


def _run_ffmpeg(cmd: list, fallback: str) -> None:
    if _render_state["active"]:
        _render_state.update(stage="rendering", detail=fallback)
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        while proc.poll() is None:
            if _render_cancel.is_set():
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise HTTPException(status_code=409, detail="Render cancelled")
            time.sleep(0.12)
        stdout, stderr = proc.communicate()
        if proc.returncode != 0:
            raise HTTPException(status_code=500, detail=(stderr or stdout or fallback)[-600:])
        _render_state["percent"] = min(94, int(_render_state["percent"]) + 8)
        return
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        # The tail of stderr carries the actual error; the head is the banner.
        raise HTTPException(
            status_code=500,
            detail=(exc.stderr or exc.stdout or fallback)[-600:],
        ) from exc


class CleanScreencastRequest(BaseModel):
    input_path: str
    prompt: str = ""
    dry_run: bool = False


def _ffprobe_bin() -> str:
    path = shutil.which("ffprobe")
    if not path:
        ffmpeg = _ffmpeg_bin()
        sibling = os.path.join(os.path.dirname(ffmpeg), "ffprobe")
        if os.path.isfile(sibling):
            return sibling
        raise HTTPException(
            status_code=503,
            detail="ffprobe is not installed. Install ffmpeg (brew install ffmpeg).",
        )
    return path


def _video_duration_sec(path: str) -> float:
    try:
        from media_probe import video_duration_sec
        return video_duration_sec(path)
    except Exception:
        return 5.0


def _face_box_for_video(video_path: str) -> dict | None:
    """Largest frontal face, expanded to an even square. None when detection fails."""
    import tempfile

    from intelligence.face_box import even_box

    handle, png = tempfile.mkstemp(suffix=".png", prefix="face-")
    os.close(handle)
    try:
        _run_ffmpeg(
            [_ffmpeg_bin(), "-y", "-i", video_path, "-frames:v", "1", png],
            "ffmpeg face frame failed",
        )
        import cv2

        image = cv2.imread(png)
        if image is None:
            return None
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        found = cascade.detectMultiScale(gray, 1.15, 5)
        # One face only. Two people would get a hard patch on whoever is larger.
        if len(found) != 1:
            return None
        x, y, w, h = max(found, key=lambda item: int(item[2]) * int(item[3]))
        frame_h, frame_w = image.shape[:2]
        return even_box(int(x), int(y), int(w), int(h), frame_w, frame_h)
    except Exception:
        return None
    finally:
        try:
            os.remove(png)
        except OSError:
            pass


def _crop_video(video_path: str, dest: str, box: dict) -> None:
    _run_ffmpeg([
        _ffmpeg_bin(), "-y", "-i", video_path,
        "-vf", f"crop={box['w']}:{box['h']}:{box['x']}:{box['y']}",
        "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        dest,
    ], "ffmpeg face crop failed")


def _overlay_crop(base_path: str, crop_path: str, dest: str, box: dict) -> None:
    w, h, x, y = box["w"], box["h"], box["x"], box["y"]
    fade = 16
    feather = (
        f"[1:v]scale={w}:{h},format=rgba,"
        f"geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':"
        f"a='clip(255*min(min(X\\,{w}-X)/{fade}\\,min(Y\\,{h}-Y)/{fade})\\,0\\,255)'[fg];"
        f"[0:v][fg]overlay={x}:{y}:format=auto"
    )
    try:
        _run_ffmpeg([
            _ffmpeg_bin(), "-y", "-i", base_path, "-i", crop_path,
            "-filter_complex", feather,
            "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            dest,
        ], "ffmpeg feathered face overlay failed")
    except HTTPException:
        _run_ffmpeg([
            _ffmpeg_bin(), "-y", "-i", base_path, "-i", crop_path,
            "-filter_complex",
            f"[1:v]scale={w}:{h}[fg];[0:v][fg]overlay={x}:{y}",
            "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            dest,
        ], "ffmpeg face overlay failed")


def _mouth_report(before_path: str, after_path: str, face: dict | None) -> dict:
    import tempfile

    from PIL import Image

    from intelligence.face_box import mean_abs_diff, motion_report, mouth_band

    if not face:
        return motion_report(None, verified=False)
    band = mouth_band(face)

    def sample(path: str) -> list[int] | None:
        handle, png = tempfile.mkstemp(suffix=".png", prefix="mouth-")
        os.close(handle)
        try:
            _run_ffmpeg(
                [_ffmpeg_bin(), "-y", "-ss", "0.4", "-i", path, "-frames:v", "1", png],
                "ffmpeg mouth frame failed",
            )
            image = Image.open(png).convert("L")
            crop = image.crop((band["x"], band["y"], band["x"] + band["w"], band["y"] + max(1, band["h"])))
            return list(crop.resize((24, 12)).getdata())
        except Exception:
            return None
        finally:
            try:
                os.remove(png)
            except OSError:
                pass

    before = sample(before_path)
    after = sample(after_path)
    if not before or not after:
        return motion_report(None, verified=False)
    return motion_report(mean_abs_diff(before, after), verified=True)


def _mux_audio(video_path: str, audio_path: str, output_path: str, duration_sec: float) -> None:
    _run_ffmpeg([
        _ffmpeg_bin(), "-y",
        "-i", video_path,
        "-i", audio_path,
        "-filter_complex", "[1:a]aformat=sample_rates=48000:channel_layouts=stereo,apad[a]",
        "-map", "0:v:0",
        "-map", "[a]",
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "160k",
        "-t", f"{duration_sec:.3f}",
        "-movflags", "+faststart",
        output_path,
    ], "ffmpeg audio mux failed")


def _has_audio(path: str) -> bool:
    probe = _ffprobe_bin()
    result = subprocess.run(
        [probe, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", path],
        capture_output=True,
        text=True,
    )
    return bool(result.stdout.strip())


def plan_screencast_cleanup(prompt: str) -> dict:
    """Map a prompt to crop fractions and end-trim.

    Screen recordings usually have a content region plus browser chrome, player
    controls, and a stop-click in the last seconds. Full generative inpaint of
    every frame is too slow for long captures; crop+trim matches this workflow.
    """
    text = (prompt or "").lower()
    notes: List[str] = []

    mentions_browser = bool(re.search(
        r"browser|chrome|safari|вкладк|браузер|адресн|tabs?|omnibox|url bar",
        text,
    ))
    mentions_player = bool(re.search(
        r"play|pause|воспроизвед|плеер|player|controls?|timeline|scrubber|кнопк",
        text,
    ))
    mentions_stop_end = bool(re.search(
        r"stop|стоп|конц[аеу]|в конце|last seconds|end of|останови|recording button",
        text,
    ))
    mentions_dock = bool(re.search(r"\bdock\b|док|menubar|menu bar|строк[аи] меню", text))
    mentions_extra = bool(re.search(r"лишн|extra|interface|интерфейс|ui |chrome|мусор|clean", text))

    if mentions_extra and not (mentions_browser or mentions_player or mentions_stop_end):
        mentions_browser = True
        mentions_player = True
        mentions_stop_end = True

    if not text.strip():
        mentions_browser = True
        mentions_player = True
        mentions_stop_end = True
        notes.append(
            "Empty prompt: using the screen-recording preset "
            "(browser chrome, player bar, trim stop click)."
        )

    crop_top = 0.0
    crop_bottom = 0.0
    crop_left = 0.0
    crop_right = 0.0
    trim_end = 0.0

    if mentions_browser:
        crop_top = 0.12
        notes.append("Crop top ~12% (browser chrome / tabs / address bar).")
    if mentions_player:
        crop_bottom = max(crop_bottom, 0.14)
        notes.append("Crop bottom ~14% (playback controls / YouTube bar).")
    if mentions_dock:
        crop_bottom = max(crop_bottom, 0.10)
        notes.append("Crop bottom for dock / menu bar.")
    if mentions_stop_end:
        trim_end = 2.8
        notes.append("Trim the last 2.8s (stop-recording click and lingering UI).")

    if not notes:
        notes.append("No matching UI hints; video will be remuxed without crop or trim.")

    return {
        "crop_top": crop_top,
        "crop_bottom": crop_bottom,
        "crop_left": crop_left,
        "crop_right": crop_right,
        "trim_end_sec": trim_end,
        "notes": notes,
    }


@router.post("/video/clean-screencast")
def clean_screencast(request: CleanScreencastRequest):
    src = os.path.expanduser(request.input_path)
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"File not found: {src}")

    plan = plan_screencast_cleanup(request.prompt)
    if request.dry_run:
        return {"status": "planned", "file_path": None, "plan": plan}

    ffmpeg = _ffmpeg_bin()
    duration = _video_duration_sec(src)
    keep = duration - plan["trim_end_sec"]
    if keep < 0.5:
        raise HTTPException(status_code=400, detail="Video is shorter than the planned end trim.")

    top, bottom = plan["crop_top"], plan["crop_bottom"]
    left, right = plan["crop_left"], plan["crop_right"]
    vf = (
        f"crop=floor(iw*(1-{left}-{right})/2)*2:floor(ih*(1-{top}-{bottom})/2)*2:"
        f"floor(iw*{left}/2)*2:floor(ih*{top}/2)*2,format=yuv420p"
    )

    output_path = os.path.join(_video_draft_dir(), f"draft-{uuid.uuid4().hex[:12]}.mp4")

    cmd = [
        ffmpeg, "-y",
        "-i", src,
        "-t", f"{keep:.3f}",
        "-vf", vf,
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "18",
    ]
    if _has_audio(src):
        cmd += ["-c:a", "aac", "-b:a", "192k"]
    else:
        cmd += ["-an"]
    cmd += ["-movflags", "+faststart", output_path]

    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=500,
            detail=(exc.stderr or exc.stdout or "ffmpeg failed")[:500],
        ) from exc

    return {"status": "completed", "file_path": output_path, "plan": plan}


class EraseRegionRequest(BaseModel):
    input_path: str
    x: float
    y: float
    w: float
    h: float
    start_sec: float = 0
    end_sec: float = 0


@router.post("/video/erase-region")
def erase_region(request: EraseRegionRequest):
    """Paint out a rectangle burned into the picture (player buttons in the middle of a recording)."""
    src = os.path.expanduser(request.input_path)
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"File not found: {src}")
    ffmpeg = _ffmpeg_bin()
    probe = subprocess.run(
        [_ffprobe_bin(), "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height", "-of", "csv=p=0", src],
        capture_output=True, text=True, check=False,
    )
    parts = (probe.stdout or "").strip().split(",")
    if len(parts) < 2:
        raise HTTPException(status_code=400, detail="Could not read video size.")
    width, height = int(float(parts[0])), int(float(parts[1]))
    x = max(0, min(width - 4, int(request.x * width)))
    y = max(0, min(height - 4, int(request.y * height)))
    w = max(8, min(width - x, int(request.w * width)))
    h = max(8, min(height - y, int(request.h * height)))
    x -= x % 2
    y -= y % 2
    w -= w % 2
    h -= h % 2
    output_path = os.path.join(_video_draft_dir(), f"erase-{uuid.uuid4().hex[:12]}.mp4")
    enable = ""
    if request.end_sec > request.start_sec + 0.05:
        enable = f":enable='between(t,{request.start_sec:.3f},{request.end_sec:.3f})'"
    cmd = [
        ffmpeg, "-y", "-i", src,
        "-vf", f"delogo=x={x}:y={y}:w={w}:h={h}{enable}",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
    ]
    if _has_audio(src):
        cmd += ["-c:a", "aac", "-b:a", "192k"]
    else:
        cmd += ["-an"]
    cmd += ["-movflags", "+faststart", output_path]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=500,
            detail=(exc.stderr or exc.stdout or "ffmpeg failed")[:500],
        ) from exc
    return {"status": "completed", "file_path": output_path}


# ── Stretch / slow a finished cut so narration can speak clearly ──────────────


class StretchVideoRequest(BaseModel):
    path: str
    target_sec: float
    output_name: Optional[str] = None


def _atempo_filter(tempo: float) -> str:
    """ffmpeg atempo is 0.5–2.0; chain filters for slower/faster rates."""
    filters: List[str] = []
    remaining = float(tempo)
    while remaining > 2.0 + 1e-3:
        filters.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5 - 1e-3:
        filters.append("atempo=0.5")
        remaining /= 0.5
    if abs(remaining - 1.0) > 0.01:
        filters.append(f"atempo={max(0.5, min(2.0, remaining)):.4f}")
    return ",".join(filters) if filters else "anull"


@router.post("/video/stretch")
def stretch_video(request: StretchVideoRequest):
    """Slow or speed a clip to an exact length. Used before a calmer respeak."""
    src = _disk_image_path(os.path.expanduser((request.path or "").strip()))
    if not src or not os.path.isfile(src):
        raise HTTPException(status_code=400, detail="Video file not found")
    source_sec = max(0.4, _video_duration_sec(src))
    target = max(0.5, min(120.0, float(request.target_sec)))
    if abs(source_sec - target) < 0.08:
        return {
            "status": "completed",
            "file_path": src,
            "duration_sec": round(source_sec, 3),
            "source_sec": round(source_sec, 3),
            "factor": 1.0,
            "stretched": False,
        }

    factor = target / source_sec
    audio_tempo = source_sec / target
    stamp = int(time.time() * 1000)
    name = (request.output_name or f"stretch-{stamp}-{target:.0f}s").strip()
    if not name.lower().endswith(".mp4"):
        name = f"{name}.mp4"
    dest = os.path.join(_video_draft_dir(), name)
    ffmpeg = _ffmpeg_bin()
    vf = f"setpts={factor:.6f}*PTS"
    try:
        if _has_audio(src):
            af = _atempo_filter(audio_tempo)
            cmd = [
                ffmpeg, "-y", "-i", src,
                "-filter_complex", f"[0:v]{vf}[v];[0:a]{af}[a]",
                "-map", "[v]", "-map", "[a]",
                "-t", f"{target:.3f}",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-b:a", "160k",
                "-movflags", "+faststart",
                dest,
            ]
        else:
            cmd = [
                ffmpeg, "-y", "-i", src,
                "-vf", vf, "-an",
                "-t", f"{target:.3f}",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
                "-movflags", "+faststart",
                dest,
            ]
        subprocess.run(cmd, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        raise HTTPException(
            status_code=500,
            detail=(exc.stderr or exc.stdout or "ffmpeg stretch failed")[:500],
        ) from exc

    out_sec = _video_duration_sec(dest) or target
    return {
        "status": "completed",
        "file_path": dest,
        "duration_sec": round(out_sec, 3),
        "source_sec": round(source_sec, 3),
        "factor": round(factor, 4),
        "stretched": True,
    }


# ── Timeline render: the single "make MP4" for the director desk ──────────────


class TimelineClipModel(BaseModel):
    kind: str  # video | image | audio | text
    track: str  # v1 | v2 | a1 | t1
    path: Optional[str] = None
    text: Optional[str] = None
    start_sec: float
    duration_sec: float
    source_in_sec: float = 0.0
    effect: Optional[str] = None
    muted: Optional[bool] = False
    volume: float = 1.0


class CalloutModel(BaseModel):
    id: str
    start_sec: float
    duration_sec: float
    target_x: float
    target_y: float
    box_x: float
    box_y: float
    text: str
    title: Optional[str] = None
    type: str = "accent"
    size: str = "m"
    anchor: str = "center"
    color: Optional[str] = None
    fill: Optional[str] = None
    text_color: Optional[str] = None
    theme: Optional[str] = "accent"
    arrow_style: str = "none"
    shape: Optional[str] = "rect"
    sticker_path: Optional[str] = None
    sticker_scale: float = 1.0
    box_w: Optional[float] = None
    box_h: Optional[float] = None


class RenderTimelineRequest(BaseModel):
    clips: List[TimelineClipModel]
    width: int = 1920
    height: int = 1080
    fps: int = 30
    callouts: Optional[List[CalloutModel]] = None
    audio_policy: str = "duck"
    overlay_positions: Optional[Dict[str, Dict[str, float]]] = None


_SEG_AUDIO = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
# Draft stitch prioritizes turnaround over archive quality.
_SEG_VIDEO = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]


def _caption_font() -> Optional[str]:
    for candidate in (
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def _render_caption_png(text: str, video_w: int, video_h: int, out: str) -> None:
    """Captions as PNG overlays: many ffmpeg builds ship without drawtext."""
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError as exc:
        raise HTTPException(
            status_code=503,
            detail="Pillow is required for captions (pip install pillow).",
        ) from exc

    size = max(18, video_h // 18)
    font_path = _caption_font()
    font = ImageFont.truetype(font_path, size) if font_path else ImageFont.load_default()
    pad = size // 2

    probe = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
    box = probe.textbbox((0, 0), text, font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    img = Image.new("RGBA", (min(video_w - 16, tw + pad * 2), th + pad * 2), (0, 0, 0, 115))
    draw = ImageDraw.Draw(img)
    draw.text((pad - box[0], pad - box[1]), text, font=font, fill=(255, 255, 255, 255))
    img.save(out)


def _render_callout_overlay_png(callout: CalloutModel, video_w: int, video_h: int, out_path: str) -> None:
    """Renders full-frame transparent PNG with the callout box, arrow, and target pin."""
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError as exc:
        raise HTTPException(
            status_code=503,
            detail="Pillow is required for callouts (pip install pillow).",
        ) from exc

    img = Image.new("RGBA", (video_w, video_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    tx = int(video_w * (callout.target_x / 100.0))
    ty = int(video_h * (callout.target_y / 100.0))

    bx = int(video_w * (callout.box_x / 100.0))
    by = int(video_h * (callout.box_y / 100.0))

    if callout.type == "sticker" and callout.sticker_path:
        sticker_path = _disk_image_path(callout.sticker_path)
        if os.path.isfile(sticker_path):
            sticker = Image.open(sticker_path).convert("RGBA")
            scale = max(0.2, min(3.0, float(callout.sticker_scale or 1.0)))
            target_w = max(48, int(video_w * 0.12 * scale))
            target_h = max(48, int(sticker.height * (target_w / max(1, sticker.width))))
            sticker = sticker.resize((target_w, target_h), Image.Resampling.LANCZOS)
            img.alpha_composite(sticker, (tx - target_w // 2, ty - target_h // 2))
            img.save(out_path)
            return

    font_path = _caption_font()
    size_scale = {"s": 0.82, "m": 1.0, "l": 1.28}.get(callout.size, 1.0)
    size = max(18, int((video_h // 38) * size_scale))
    font = ImageFont.truetype(font_path, size) if font_path else ImageFont.load_default()
    title_font = ImageFont.truetype(font_path, max(16, int(size * 0.78))) if font_path else font

    probe = ImageDraw.Draw(Image.new("RGBA", (8, 8)))
    text = callout.text or ""
    box = probe.multiline_textbbox((0, 0), text, font=font, spacing=4)
    title_box = probe.textbbox((0, 0), callout.title or "", font=title_font)
    tw = max(box[2] - box[0], title_box[2] - title_box[0])
    title_h = (title_box[3] - title_box[1] + 6) if callout.title else 0
    th = box[3] - box[1] + title_h

    card_pad_x = 18
    card_pad_y = 12
    card_w = int(video_w * (callout.box_w / 100.0)) if callout.box_w else max(120, tw + card_pad_x * 2)
    card_h = int(video_h * (callout.box_h / 100.0)) if callout.box_h else th + card_pad_y * 2
    card_w = max(80, min(video_w - 8, card_w))
    card_h = max(36, min(video_h - 8, card_h))
    left = max(0, min(video_w - card_w, bx - card_w // 2))
    top = max(0, min(video_h - card_h, by - card_h // 2))

    accent_color = (242, 193, 78, 255)
    if callout.color and re.fullmatch(r"#[0-9a-fA-F]{6}", callout.color):
        accent_color = tuple(int(callout.color[i:i + 2], 16) for i in (1, 3, 5)) + (255,)
    if callout.theme == "success":
        accent_color = (16, 185, 129, 255)
    elif callout.theme == "warning":
        accent_color = (245, 158, 11, 255)

    kind = callout.type if callout.type in ("plain", "dot", "arrow") else (
        "arrow" if callout.arrow_style != "none" else "dot" if callout.type == "pointer" else "plain"
    )
    oval = (callout.shape or "rect") == "oval"
    radius = min(card_w, card_h) // 2 if oval else 8
    if callout.fill == "transparent":
        fill = (0, 0, 0, 0)
    elif callout.fill and re.fullmatch(r"#[0-9a-fA-F]{6}", callout.fill):
        fill = tuple(int(callout.fill[i:i + 2], 16) for i in (1, 3, 5)) + (230,)
    else:
        fill = (15, 23, 42, 210) if kind == "plain" else (15, 23, 42, 235)
    outline = None if kind == "plain" or callout.fill == "transparent" else accent_color
    draw.rounded_rectangle(
        [(left, top), (left + card_w, top + card_h)],
        radius=radius,
        fill=fill,
        outline=outline,
        width=3 if outline else 1,
    )

    if kind == "dot":
        draw.ellipse([(tx - 14, ty - 14), (tx + 14, ty + 14)], fill=accent_color[:-1] + (90,))
        draw.ellipse([(tx - 8, ty - 8), (tx + 8, ty + 8)], fill=accent_color, outline=(255, 255, 255, 255), width=2)
    elif kind == "arrow":
        cx = left + card_w / 2
        cy = top + card_h / 2
        dx = tx - cx
        dy = ty - cy
        length = max(1.0, (dx * dx + dy * dy) ** 0.5)
        if oval:
            scale = 1.0 / max(0.001, ((dx / (card_w / 2)) ** 2 + (dy / (card_h / 2)) ** 2) ** 0.5)
        else:
            scale = 1.0 / max(0.001, max(abs(dx) / (card_w / 2), abs(dy) / (card_h / 2)))
        scale = min(scale, 0.92)
        x1 = cx + dx * scale
        y1 = cy + dy * scale
        x2 = tx - dx / length * 16
        y2 = ty - dy / length * 16
        draw.line([(x1, y1), (x2, y2)], fill=(0, 0, 0, 160), width=7)
        draw.line([(x1, y1), (x2, y2)], fill=accent_color, width=4)
        ux, uy = dx / length, dy / length
        px, py = -uy, ux
        head = 18
        draw.polygon([
            (tx, ty),
            (tx - ux * head + px * 8, ty - uy * head + py * 8),
            (tx - ux * head - px * 8, ty - uy * head - py * 8),
        ], fill=accent_color)

    text_x = left + max(8, (card_w - tw) // 2)
    text_y = top + max(6, (card_h - th) // 2)
    if callout.title:
        draw.text((text_x, text_y - title_box[1]), callout.title, font=title_font, fill=accent_color)
        text_y += title_h
    ink = (255, 255, 255, 255)
    if callout.text_color and re.fullmatch(r"#[0-9a-fA-F]{6}", callout.text_color):
        ink = tuple(int(callout.text_color[i:i + 2], 16) for i in (1, 3, 5)) + (255,)
    draw.multiline_text((text_x, text_y - box[1]), text, font=font, fill=ink, spacing=4)

    img.save(out_path)



def _effect_filters(prompt: Optional[str]) -> str:
    """Gentle grade only. colortemperature on yuv420p turns footage magenta/cyan."""
    raw = (prompt or "").lower()
    if not raw.strip():
        return ""
    parts: List[str] = []
    if any(k in raw for k in ("зерн", "плёнк", "пленк", "grain", "film")):
        parts.append("noise=alls=4:allf=t")
    if any(k in raw for k in ("тепл", "warm", "sunset", "закат")):
        parts.append("eq=gamma_r=1.06:gamma_g=1.02:gamma_b=0.94:saturation=1.05")
    if any(k in raw for k in ("холод", "cool", "blue", "ноч")):
        parts.append("eq=gamma_r=0.94:gamma_g=1.0:gamma_b=1.08:saturation=0.95")
    if any(k in raw for k in ("контраст", "contrast", "драм")):
        parts.append("eq=contrast=1.12:saturation=1.06")
    if any(k in raw for k in ("мягк", "soft", "bloom", "размы")):
        parts.append("gblur=sigma=0.45")
    if any(k in raw for k in ("виньет", "vignette", "края")):
        parts.append("vignette=PI/6")
    if any(k in raw for k in ("чб", "черно", "чёрно", "mono", "bw", "b&w")):
        parts.append("hue=s=0")
    return ",".join(parts)


def _with_effect(base_vf: str, clip: TimelineClipModel) -> str:
    extra = _effect_filters(clip.effect)
    chain = f"{base_vf},{extra}" if extra else base_vf
    return f"{chain},format=yuv420p"


def _fit_filter(w: int, h: int, fps: int) -> str:
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease:flags=lanczos,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,fps={fps}"
    )


def _encode_segment(ffmpeg: str, clip: TimelineClipModel, dur: float, index: int,
                    w: int, h: int, fps: int, out: str) -> None:
    """Uniform WxH/fps/aac segments so the base track can be concat-copied."""
    src = _disk_image_path(clip.path or "")
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"Missing source: {src}")
    silence = ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
    if clip.kind == "image":
        frames = max(2, int(round(dur * fps)))
        # Match the director preview: whole still visible. Zoom only if requested.
        image_vf = (
            _ken_burns_filter(index, w, h, frames)
            if _wants_still_zoom(clip)
            else _fit_filter(w, h, fps)
        )
        cmd = [
            ffmpeg, "-y", "-loop", "1", "-t", f"{dur:.3f}", "-i", src, *silence,
            "-frames:v", str(frames),
            "-vf", _with_effect(image_vf, clip),
            "-map", "0:v", "-map", "1:a",
            *_SEG_VIDEO, *_SEG_AUDIO,
            out,
        ]
    else:
        if clip.muted:
            audio_map = ["-map", "1:a"]
        else:
            audio_map = ["-map", "0:a"] if _has_audio(src) else ["-map", "1:a"]
        audio_filter = (
            ["-af", f"volume={max(0.0, min(2.0, clip.volume)):.3f}"]
            if not clip.muted and abs(clip.volume - 1.0) > 0.001
            else []
        )
        cmd = [
            ffmpeg, "-y",
            "-ss", f"{max(0.0, clip.source_in_sec):.3f}", "-t", f"{dur:.3f}", "-i", src,
            *silence,
            "-vf", _with_effect(_fit_filter(w, h, fps), clip),
            "-map", "0:v", *audio_map,
            "-t", f"{dur:.3f}",
            *audio_filter,
            *_SEG_VIDEO, *_SEG_AUDIO,
            out,
        ]
    _run_ffmpeg(cmd, "ffmpeg segment failed")


def _encode_gap(ffmpeg: str, dur: float, w: int, h: int, fps: int, out: str) -> None:
    cmd = [
        ffmpeg, "-y",
        "-f", "lavfi", "-t", f"{dur:.3f}", "-i", f"color=black:s={w}x{h}:r={fps}",
        "-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo",
        "-vf", "format=yuv420p",
        *_SEG_VIDEO, *_SEG_AUDIO,
        out,
    ]
    _run_ffmpeg(cmd, "ffmpeg gap failed")


@router.post("/video/render-timeline")
def render_timeline(request: RenderTimelineRequest):
    if not request.clips:
        raise HTTPException(status_code=400, detail="Timeline is empty")

    ffmpeg = _ffmpeg_bin()
    w = max(2, request.width - (request.width % 2))
    h = max(2, request.height - (request.height % 2))
    fps = max(10, min(60, request.fps))
    total = max(c.start_sec + c.duration_sec for c in request.clips)
    if total <= 0.1:
        raise HTTPException(status_code=400, detail="Timeline is too short")

    v1 = sorted([c for c in request.clips if c.track == "v1"], key=lambda c: c.start_sec)
    overlays = sorted(
        [c for c in request.clips if c.track.startswith("v") and c.track != "v1"],
        key=lambda c: (c.track, c.start_sec),
    )
    if not v1 and overlays:
        first = min(overlays, key=lambda c: int(c.track[1:]) if c.track[1:].isdigit() else 99).track
        v1 = sorted([c for c in overlays if c.track == first], key=lambda c: c.start_sec)
        overlays = [c for c in overlays if c.track != first]
    audio_clips = [c for c in request.clips if c.track.startswith("a") and c.path and not c.muted]
    title_clips = [c for c in request.clips if c.track.startswith("t") and (c.text or "").strip()]

    OVERLAY_POSITIONS = [
        ("W-w-32", "32"),
        ("32", "32"),
        ("W-w-32", "H-h-32"),
        ("32", "H-h-32"),
    ]

    def overlay_xy(track: str) -> tuple[str, str]:
        custom = (request.overlay_positions or {}).get(track)
        if custom:
            x = max(0.0, min(100.0, float(custom.get("x", 68))))
            y = max(0.0, min(100.0, float(custom.get("y", 58))))
            return (f"(W-w)*{x / 100.0:.4f}", f"(H-h)*{y / 100.0:.4f}")
        try:
            idx = max(0, int(track[1:]) - 2)
        except ValueError:
            idx = 0
        return OVERLAY_POSITIONS[idx % len(OVERLAY_POSITIONS)]

    output_path = os.path.join(_video_draft_dir(), f"draft-{uuid.uuid4().hex[:12]}.mp4")

    with tempfile.TemporaryDirectory() as tmp:
        # Pass 1: main track (V1) into one uniform base file, gaps become black.
        segments: List[str] = []
        cursor = 0.0
        for idx, clip in enumerate(v1):
            start = max(clip.start_sec, cursor)
            dur = clip.duration_sec - (start - clip.start_sec)
            if dur <= 0.05:
                continue
            if start - cursor > 0.05:
                gap = os.path.join(tmp, f"gap_{idx:03d}.mp4")
                _encode_gap(ffmpeg, start - cursor, w, h, fps, gap)
                segments.append(gap)
            seg = os.path.join(tmp, f"seg_{idx:03d}.mp4")
            shifted = TimelineClipModel(
                **{**clip.model_dump(), "source_in_sec": clip.source_in_sec + (start - clip.start_sec)}
            )
            _encode_segment(ffmpeg, shifted, dur, idx, w, h, fps, seg)
            segments.append(seg)
            cursor = start + dur
        if total - cursor > 0.05:
            tail = os.path.join(tmp, "gap_tail.mp4")
            _encode_gap(ffmpeg, total - cursor, w, h, fps, tail)
            segments.append(tail)
        if not segments:
            raise HTTPException(status_code=400, detail="Main track (V1) is empty")

        base = os.path.join(tmp, "base.mp4")
        if len(segments) == 1:
            shutil.copyfile(segments[0], base)
        else:
            listing = os.path.join(tmp, "concat.txt")
            with open(listing, "w", encoding="utf-8") as fh:
                for seg in segments:
                    fh.write(f"file '{seg}'\n")
            _run_ffmpeg(
                [ffmpeg, "-y", "-f", "concat", "-safe", "0", "-i", listing, "-c", "copy", base],
                "ffmpeg concat failed",
            )

        # Pass 2: overlays (V2), captions (T1), extra audio (A1) on top of the base.
        if not overlays and not audio_clips and not title_clips and not request.callouts:
            _run_ffmpeg(
                [ffmpeg, "-y", "-i", base, "-c", "copy", "-movflags", "+faststart", output_path],
                "ffmpeg finalize failed",
            )
            return {"status": "completed", "file_path": output_path, "duration_sec": total}

        inputs: List[str] = ["-i", base]
        parts: List[str] = []
        input_idx = 1

        vcur = "[0:v]"
        pip_w = int(w * 0.38) // 2 * 2
        for k, clip in enumerate(overlays):
            src = _disk_image_path(clip.path or "")
            if not os.path.isfile(src):
                raise HTTPException(status_code=400, detail=f"Missing overlay source: {src}")
            end = clip.start_sec + clip.duration_sec
            ox, oy = overlay_xy(clip.track)
            if clip.kind == "image":
                inputs += ["-loop", "1", "-t", f"{clip.duration_sec:.3f}", "-i", src]
            else:
                inputs += [
                    "-ss", f"{max(0.0, clip.source_in_sec):.3f}",
                    "-t", f"{clip.duration_sec:.3f}", "-i", src,
                ]
            parts.append(
                f"[{input_idx}:v]scale={pip_w}:-2,"
                f"setpts=PTS-STARTPTS+{clip.start_sec:.3f}/TB[ov{k}]"
            )
            parts.append(
                f"{vcur}[ov{k}]overlay=x={ox}:y={oy}:eof_action=pass:"
                f"enable='between(t,{clip.start_sec:.3f},{end:.3f})'[vo{k}]"
            )
            vcur = f"[vo{k}]"
            input_idx += 1

        for k, clip in enumerate(title_clips):
            end = clip.start_sec + clip.duration_sec
            png = os.path.join(tmp, f"caption_{k:02d}.png")
            _render_caption_png((clip.text or "").strip(), w, h, png)
            inputs += ["-loop", "1", "-t", f"{clip.duration_sec:.3f}", "-i", png]
            parts.append(
                f"[{input_idx}:v]setpts=PTS-STARTPTS+{clip.start_sec:.3f}/TB[cap{k}]"
            )
            parts.append(
                f"{vcur}[cap{k}]overlay=x=(W-w)/2:y=H-h-H*0.08:eof_action=pass:"
                f"enable='between(t,{clip.start_sec:.3f},{end:.3f})'[tx{k}]"
            )
            vcur = f"[tx{k}]"
            input_idx += 1

        if request.callouts:
            for idx, callout in enumerate(request.callouts):
                end = callout.start_sec + callout.duration_sec
                callout_png = os.path.join(tmp, f"callout_{idx:02d}.png")
                _render_callout_overlay_png(callout, w, h, callout_png)
                inputs += ["-loop", "1", "-t", f"{callout.duration_sec:.3f}", "-i", callout_png]
                parts.append(
                    f"[{input_idx}:v]setpts=PTS-STARTPTS+{callout.start_sec:.3f}/TB[cal{idx}]"
                )
                parts.append(
                    f"{vcur}[cal{idx}]overlay=x=0:y=0:eof_action=pass:"
                    f"enable='between(t,{callout.start_sec:.3f},{end:.3f})'[vo_cal{idx}]"
                )
                vcur = f"[vo_cal{idx}]"
                input_idx += 1

        policy = request.audio_policy if request.audio_policy in ("original", "duck", "replace") else "duck"
        base_gain = 0.0 if policy == "replace" and audio_clips else (0.25 if policy == "duck" and audio_clips else 1.0)
        if base_gain != 1.0:
            parts.append(f"[0:a]volume={base_gain:.3f}[basea]")
            audio_labels = ["[basea]"]
        else:
            audio_labels = ["[0:a]"]
        for k, clip in enumerate(audio_clips):
            src = _disk_image_path(clip.path or "")
            if not os.path.isfile(src):
                raise HTTPException(status_code=400, detail=f"Missing audio source: {src}")
            inputs += [
                "-ss", f"{max(0.0, clip.source_in_sec):.3f}",
                "-t", f"{clip.duration_sec:.3f}", "-i", src,
            ]
            ms = int(round(clip.start_sec * 1000))
            fade = min(0.012, max(0.004, clip.duration_sec / 10))
            out_at = max(0.0, clip.duration_sec - fade)
            parts.append(
                f"[{input_idx}:a]aresample=48000,"
                f"afade=t=in:st=0:d={fade:.3f},afade=t=out:st={out_at:.3f}:d={fade:.3f},"
                f"volume={max(0.0, min(2.0, clip.volume)):.3f},"
                f"adelay={ms}:all=1[au{k}]"
            )
            audio_labels.append(f"[au{k}]")
            input_idx += 1

        if len(audio_labels) > 1:
            parts.append(
                f"{''.join(audio_labels)}amix=inputs={len(audio_labels)}:"
                f"duration=first:dropout_transition=0.02:normalize=0[aout]"
            )
            amap = "[aout]"
        else:
            amap = "0:a"

        graph = ";".join(parts)
        vmap = vcur if vcur != "[0:v]" else "0:v"
        cmd = [
            ffmpeg, "-y", *inputs,
            "-filter_complex", graph,
            "-map", vmap,
            "-map", amap,
            "-t", f"{total:.3f}",
            *_SEG_VIDEO,
            "-c:a", "aac", "-b:a", "192k",
            "-movflags", "+faststart",
            output_path,
        ]
        _run_ffmpeg(cmd, "ffmpeg timeline render failed")

    return {"status": "completed", "file_path": output_path, "duration_sec": total}


class AnalyzeVideoRequest(BaseModel):
    video_path: str
    transcribe: bool = True
    scene_detect: bool = True
    language: str = "auto"
    use_cache: bool = True
    analysis_profile: str = "narration"  # narration | deep
    llm_provider: str = "ollama"  # ollama | lm_studio


@router.post("/video/analyze")
def analyze_video_route(request: AnalyzeVideoRequest):
    path = os.path.expanduser(_disk_image_path(request.video_path))
    if not os.path.isfile(path):
        raise HTTPException(status_code=400, detail=f"Video not found: {path}")
    try:
        result = analyze_video(
            path,
            transcribe=request.transcribe,
            scene_detect=request.scene_detect,
            language=request.language,
            use_cache=request.use_cache,
            analysis_profile=request.analysis_profile,
            llm_provider=request.llm_provider,
        )
    except RuntimeError as exc:
        if "already running" in str(exc):
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    except PermissionError as exc:
        from canvas_paths import access_denied_message

        raise HTTPException(status_code=500, detail=access_denied_message(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        from canvas_paths import access_denied_message

        raise HTTPException(status_code=500, detail=access_denied_message(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(exc)[:500]) from exc
    return {"status": "completed", "context": result}


@router.get("/video/analyze/progress")
def analyze_video_progress():
    return get_analyze_progress()


@router.get("/video/analyze/cache")
def analyze_video_cache(
    video_path: str,
    analysis_profile: str = "narration",
    llm_provider: str = "ollama",
):
    path = os.path.expanduser(_disk_image_path(video_path))
    if not os.path.isfile(path):
        raise HTTPException(status_code=400, detail=f"Video not found: {path}")
    cached = load_cached_analysis(path, analysis_profile, llm_provider)
    if not cached:
        return {"status": "miss", "context": None}
    return {"status": "hit", "context": cached}


class GradeRequest(BaseModel):
    video_path: str
    prompt: str = ""
    overlay_path: Optional[str] = None


@router.post("/video/grade")
def grade_video(request: GradeRequest):
    """Same recording, with a grade from the prompt and an optional still overlay."""
    src = os.path.expanduser(_disk_image_path(request.video_path))
    if not os.path.isfile(src):
        raise HTTPException(status_code=400, detail=f"Video not found: {src}")
    overlay = os.path.expanduser(_disk_image_path(request.overlay_path or ""))
    has_overlay = bool(overlay) and os.path.isfile(overlay)
    grade = _effect_filters(request.prompt)
    if not grade and not has_overlay:
        grade = "eq=contrast=1.06:saturation=1.04"
    dest = os.path.join(_video_draft_dir(), f"look-{uuid.uuid4().hex[:10]}.mp4")
    ffmpeg = _ffmpeg_bin()
    if has_overlay:
        base = f"{grade}," if grade else ""
        graph = (
            f"[1:v]scale=iw*0.28:-1[ov];"
            f"[0:v]{base}format=yuv420p[base];"
            f"[base][ov]overlay=W-w-36:H-h-36[out]"
        )
        cmd = [
            ffmpeg, "-y", "-i", src, "-i", overlay,
            "-filter_complex", graph,
            "-map", "[out]", "-map", "0:a?",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k",
            "-shortest",
            "-movflags", "+faststart",
            dest,
        ]
    else:
        vf = f"{grade},format=yuv420p" if grade else "format=yuv420p"
        cmd = [
            ffmpeg, "-y", "-i", src,
            "-vf", vf,
            "-map", "0:v", "-map", "0:a?",
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k",
            "-movflags", "+faststart",
            dest,
        ]
    _run_ffmpeg(cmd, "ffmpeg grade failed")
    return {"file_path": dest}


class ProductMatchRequest(BaseModel):
    still_path: str
    video_path: str


@router.post("/video/product-match")
def product_match(request: ProductMatchRequest):
    """Whether an uploaded clip is the same product as the Film still."""
    from api.motion import footage_matches_product

    still = _disk_image_path(request.still_path)
    video = _disk_image_path(request.video_path)
    return footage_matches_product(still, video)
