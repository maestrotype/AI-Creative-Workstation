#!/usr/bin/env python3
"""CUDA subprocess worker for official Wan 2.2 Animate replacement.

Must run under the Wan2.2 runtime Python, not the sidecar interpreter.
The parent process refuses to launch this worker without CUDA.

Official generate.py builds WanAnimate but does not pass --prompt into
WanAnimate.generate(). This worker keeps the official preprocess CLI and
then calls WanAnimate.generate(..., input_prompt=...) so the replacement
instruction is actually consumed.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path


def _run(cmd: list[str], cwd: str) -> None:
    print("RUN", " ".join(cmd), flush=True)
    proc = subprocess.run(cmd, cwd=cwd, check=False)
    if proc.returncode != 0:
        raise SystemExit(proc.returncode)


def _generate(args: argparse.Namespace) -> None:
    runtime = Path(args.runtime_root)
    if str(runtime) not in sys.path:
        sys.path.insert(0, str(runtime))

    import wan
    from wan.configs import WAN_CONFIGS
    from wan.utils.utils import save_video

    cfg = WAN_CONFIGS["animate-14B"]
    prompt = (args.prompt or "").strip() or str(cfg.prompt)
    print(f"PROMPT consumed={bool((args.prompt or '').strip())}", flush=True)

    model = wan.WanAnimate(
        config=cfg,
        checkpoint_dir=args.ckpt_dir,
        device_id=0,
        rank=0,
        t5_fsdp=False,
        dit_fsdp=False,
        use_sp=False,
        t5_cpu=False,
        convert_model_dtype=True,
        use_relighting_lora=True,
    )
    video = model.generate(
        src_root_path=args.work_dir,
        replace_flag=True,
        refert_num=1,
        clip_len=int(getattr(cfg, "frame_num", 77) or 77),
        shift=float(getattr(cfg, "sample_shift", 5.0) or 5.0),
        sample_solver="unipc",
        sampling_steps=args.steps,
        guide_scale=float(getattr(cfg, "sample_guide_scale", 1.0) or 1.0),
        input_prompt=prompt,
        seed=args.seed,
        offload_model=True,
    )
    save_video(
        tensor=video[None],
        save_file=args.output,
        fps=float(getattr(cfg, "sample_fps", 30) or 30),
        nrow=1,
        normalize=True,
        value_range=(-1, 1),
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--runtime-root", required=True)
    parser.add_argument("--ckpt-dir", required=True)
    parser.add_argument("--video", required=True)
    parser.add_argument("--character", required=True)
    parser.add_argument("--prompt", default="")
    parser.add_argument("--output", required=True)
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--width", type=int, default=832)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--steps", type=int, default=20)
    parser.add_argument("--replace", action="store_true", default=True)
    args = parser.parse_args()

    import torch

    if not torch.cuda.is_available():
        print("WAN_ANIMATE_UNSUPPORTED: CUDA is not available in this worker.", flush=True)
        return 2
    try:
        import flash_attn  # noqa: F401
    except ModuleNotFoundError:
        print("WAN_ANIMATE_UNSUPPORTED: flash_attn is required by official Animate attention.", flush=True)
        return 2

    runtime = Path(args.runtime_root)
    preprocess = runtime / "wan" / "modules" / "animate" / "preprocess" / "preprocess_data.py"
    if not preprocess.is_file():
        print("WAN_ANIMATE_RUNTIME_MISSING: official preprocess_data.py not found.", flush=True)
        return 2

    work = Path(args.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    ckpt = Path(args.ckpt_dir)
    process_ckpt = ckpt / "process_checkpoint"
    py = sys.executable

    print("STAGE preprocess", flush=True)
    _run(
        [
            py, str(preprocess),
            "--ckpt_path", str(process_ckpt),
            "--video_path", args.video,
            "--refer_path", args.character,
            "--save_path", str(work),
            "--resolution_area", str(args.width), str(args.height),
            "--iterations", "3",
            "--k", "7",
            "--w_len", "1",
            "--h_len", "1",
            "--replace_flag",
        ],
        cwd=str(runtime),
    )
    needed = ("src_pose.mp4", "src_face.mp4", "src_bg.mp4", "src_mask.mp4", "src_ref.png")
    missing = [name for name in needed if not (work / name).is_file()]
    if missing:
        print(f"WAN_ANIMATE_FAILED: preprocess did not write {', '.join(missing)}", flush=True)
        return 3

    print("STAGE generate", flush=True)
    _generate(args)

    if not os.path.isfile(args.output) or os.path.getsize(args.output) < 1000:
        print("WAN_ANIMATE_FAILED: worker did not write a video file.", flush=True)
        return 4
    print(f"OK {args.output}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
