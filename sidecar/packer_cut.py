"""Content Packer — clip selection from Whisper transcript.

Splits a long video's transcript into logical 'blocks' using voice pauses,
then scores each block by word density. Returns the top-N clips in
chronological order, ready for ffmpeg rendering.

No external dependencies beyond the standard library.
"""
from __future__ import annotations

from typing import Any


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def find_best_clips(
    segments: list[dict[str, Any]],
    duration_sec: float,
    target_count: int = 5,
    min_sec: float = 25.0,
    max_sec: float = 90.0,
    gap_threshold: float = 1.2,
) -> list[dict[str, Any]]:
    """Return *target_count* best clips, each a dict with keys:
    start, end, transcript, word_count, score.

    Falls back to equal-duration slices when the transcript is empty.
    """
    duration_sec = max(duration_sec, 0.0)
    if not segments or duration_sec <= 0:
        return _equal_slices(duration_sec, target_count, min_sec, max_sec)

    # 1. Merge adjacent whisper segments into logical blocks (split on pauses)
    blocks = _merge_to_blocks(segments, gap_threshold=gap_threshold)

    # 2. Grow short blocks by absorbing neighbours until ≥ min_sec
    blocks = _grow_short_blocks(blocks, min_sec=min_sec, max_sec=max_sec)

    # 3. Split blocks that are still > max_sec at the longest internal pause
    blocks = _split_long_blocks(blocks, max_sec=max_sec)

    # 4. Drop blocks that are too short to be useful (< 10 s)
    blocks = [b for b in blocks if (b["end"] - b["start"]) >= 10.0]

    if not blocks:
        return _equal_slices(duration_sec, target_count, min_sec, max_sec)

    # 5. Score: words-per-second (higher = denser, more informative speech)
    scored: list[dict[str, Any]] = []
    for b in blocks:
        dur = b["end"] - b["start"]
        words = len(b["transcript"].split())
        score = words / max(dur, 1.0)
        scored.append({**b, "word_count": words, "score": round(score, 3)})

    # 6. Pick top-N by score, then restore chronological order
    scored.sort(key=lambda x: x["score"], reverse=True)
    top = scored[:target_count]
    top.sort(key=lambda x: x["start"])
    return top


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _merge_to_blocks(
    segments: list[dict[str, Any]],
    gap_threshold: float,
) -> list[dict[str, Any]]:
    """Merge consecutive whisper segments into blocks.

    A new block starts whenever the gap between the end of one segment
    and the start of the next exceeds *gap_threshold* seconds.
    """
    if not segments:
        return []

    blocks: list[dict[str, Any]] = []
    cur_start = float(segments[0].get("start", 0.0))
    cur_end = float(segments[0].get("end", 0.0))
    cur_texts: list[str] = [str(segments[0].get("text", "")).strip()]
    # Keep per-segment gap info for later splitting
    cur_gaps: list[float] = []

    for seg in segments[1:]:
        s = float(seg.get("start", cur_end))
        e = float(seg.get("end", s))
        gap = s - cur_end

        if gap > gap_threshold:
            blocks.append({
                "start": round(cur_start, 3),
                "end": round(cur_end, 3),
                "transcript": " ".join(cur_texts),
                "_gaps": cur_gaps,
            })
            cur_start = s
            cur_end = e
            cur_texts = [str(seg.get("text", "")).strip()]
            cur_gaps = []
        else:
            cur_gaps.append((cur_end, gap))  # (position, gap_size)
            cur_end = e
            cur_texts.append(str(seg.get("text", "")).strip())

    # Last block
    blocks.append({
        "start": round(cur_start, 3),
        "end": round(cur_end, 3),
        "transcript": " ".join(cur_texts),
        "_gaps": cur_gaps,
    })
    return blocks


def _grow_short_blocks(
    blocks: list[dict[str, Any]],
    min_sec: float,
    max_sec: float,
) -> list[dict[str, Any]]:
    """Absorb blocks shorter than *min_sec* into their shortest neighbour."""
    if not blocks:
        return blocks

    changed = True
    while changed:
        changed = False
        merged: list[dict[str, Any]] = []
        i = 0
        while i < len(blocks):
            b = blocks[i]
            dur = b["end"] - b["start"]
            if dur < min_sec and i + 1 < len(blocks):
                nxt = blocks[i + 1]
                combined_dur = nxt["end"] - b["start"]
                if combined_dur <= max_sec:
                    merged.append({
                        "start": b["start"],
                        "end": nxt["end"],
                        "transcript": b["transcript"] + " " + nxt["transcript"],
                        "_gaps": b.get("_gaps", []) + nxt.get("_gaps", []),
                    })
                    i += 2
                    changed = True
                    continue
            merged.append(b)
            i += 1
        blocks = merged
    return blocks


def _split_long_blocks(
    blocks: list[dict[str, Any]],
    max_sec: float,
) -> list[dict[str, Any]]:
    """Split any block longer than *max_sec* at its largest internal gap."""
    result: list[dict[str, Any]] = []
    for b in blocks:
        dur = b["end"] - b["start"]
        gaps = b.get("_gaps") or []
        if dur <= max_sec or not gaps:
            result.append(b)
            continue

        # Find the largest gap inside this block
        best_pos, best_gap = max(gaps, key=lambda g: g[1])
        split_at = round(best_pos, 3)
        if split_at <= b["start"] or split_at >= b["end"]:
            result.append(b)
            continue

        # Split the transcript approximately at the split point
        # (we don't have per-gap text, so split proportionally)
        ratio = (split_at - b["start"]) / max(dur, 1.0)
        words = b["transcript"].split()
        pivot = max(1, int(len(words) * ratio))

        result.append({
            "start": b["start"],
            "end": split_at,
            "transcript": " ".join(words[:pivot]),
            "_gaps": [g for g in gaps if g[0] < split_at],
        })
        result.append({
            "start": split_at,
            "end": b["end"],
            "transcript": " ".join(words[pivot:]),
            "_gaps": [g for g in gaps if g[0] >= split_at],
        })
    return result


def _equal_slices(
    duration_sec: float,
    count: int,
    min_sec: float,
    max_sec: float,
) -> list[dict[str, Any]]:
    """Fallback: evenly spaced clips when no transcript is available."""
    if duration_sec <= 0 or count <= 0:
        return []
    clip_dur = min(max_sec, max(min_sec, duration_sec / count))
    slices = []
    t = 0.0
    while t + clip_dur <= duration_sec and len(slices) < count:
        slices.append({
            "start": round(t, 3),
            "end": round(t + clip_dur, 3),
            "transcript": "",
            "word_count": 0,
            "score": 0.0,
        })
        t += clip_dur
    return slices
