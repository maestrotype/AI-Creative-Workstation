from __future__ import annotations

import argparse
import json
import os
import sys
import time


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False, default=str), flush=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--video")
    parser.add_argument("--audio")
    parser.add_argument("--output")
    parser.add_argument("--emotion", default="")
    args = parser.parse_args()

    try:
        from ampixa_talkinghead import Avatar, device_report
    except Exception as exc:
        emit({"ok": False, "error": f"Talking-head package is unavailable: {exc}"})
        return 2

    if args.check:
        try:
            report = device_report(renderer="auto")
        except Exception as exc:
            report = {"warning": str(exc)}
        emit({"ok": True, "device": report})
        return 0

    for label, path in (("video", args.video), ("audio", args.audio)):
        if not path or not os.path.isfile(path):
            emit({"ok": False, "error": f"Missing {label}: {path or ''}"})
            return 2
    if not args.output:
        emit({"ok": False, "error": "Missing output path"})
        return 2

    started = time.monotonic()
    try:
        avatar = Avatar(args.video, renderer="auto", network_backend="auto")
        avatar.speak(
            args.audio,
            args.output,
            emotion=args.emotion or None,
            head_motion=0,
            gestures=None,
            seed=1,
        )
        if not os.path.isfile(args.output):
            raise RuntimeError("Engine returned without an output file")
        emit({
            "ok": True,
            "file_path": args.output,
            "elapsed_sec": round(time.monotonic() - started, 3),
            "stats": getattr(avatar, "last_stats", None),
        })
        return 0
    except Exception as exc:
        emit({"ok": False, "error": str(exc)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
