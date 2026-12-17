"""Passport, registry, selection, and pipeline planning. No model is loaded."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from intelligence.benchmarks import add_record, compare  # noqa: E402
from intelligence.face_box import even_box, motion_report, mouth_moved  # noqa: E402
from intelligence.hardware import clear_static_cache, memory_fits, runtime_snapshot, static_profile  # noqa: E402
from intelligence.pipeline import advance, plan_pipeline, speech_fit_plan, video_window_for_speech  # noqa: E402
from intelligence.registry import TASKS, evaluate  # noqa: E402
from intelligence.selection import select_model  # noqa: E402

GIB = 1024 ** 3

APPLE = {
    "os": "Darwin",
    "arch": "arm64",
    "cpu_name": "Apple M4 Max",
    "physical_cores": 12,
    "logical_cores": 12,
    "total_bytes": 64 * GIB,
    "gpu_name": "Apple M4 Max",
    "gpu_vendor": "Apple",
    "vram_bytes": None,
    "python": "3.11.0",
}

NVIDIA = {
    **APPLE,
    "os": "Linux",
    "arch": "x86_64",
    "cpu_name": "Test CPU",
    "gpu_name": "Test GPU",
    "gpu_vendor": "NVIDIA",
    "vram_bytes": 32 * GIB,
    "total_bytes": 64 * GIB,
}

PROBES = {
    "wan_weights": True,
    "xtts_python": True,
    "speaker_wav": True,
    "ampixa_python": True,
    "ampixa_weights": True,
    "ruaccent": True,
}


def _rows(profile_probe, available):
    profile = static_profile(probe=profile_probe, refresh=True)
    runtime = runtime_snapshot(reader=lambda: {
        "available_bytes": available,
        "total_bytes": profile_probe["total_bytes"],
        "cpu_percent": 3,
    })
    return evaluate(profile, runtime, probes=PROBES)


class IntelligenceTests(unittest.TestCase):
    def tearDown(self):
        clear_static_cache()

    def test_static_profile_is_cached_until_refresh(self):
        clear_static_cache()
        with patch("intelligence.hardware.live_probe", return_value=APPLE) as probe:
            first = static_profile(refresh=True)
            second = static_profile()
            self.assertEqual(probe.call_count, 1)
        self.assertEqual(first["memory"]["kind"], "unified")
        self.assertIsNone(first["memory"]["vram_bytes"])
        self.assertEqual(first["memory"]["unified_bytes"], 64 * GIB)
        self.assertTrue(first["backends"]["mlx"]["available"])
        self.assertFalse(first["backends"]["cuda"]["available"])
        self.assertEqual(second["identity"]["cpu"], "Apple M4 Max")

    def test_dedicated_vram_is_not_unified_memory(self):
        profile = static_profile(probe=NVIDIA, refresh=True)
        self.assertEqual(profile["memory"]["kind"], "dedicated")
        self.assertEqual(profile["memory"]["vram_bytes"], 32 * GIB)
        self.assertIsNone(profile["memory"]["unified_bytes"])
        self.assertTrue(profile["backends"]["cuda"]["available"])
        self.assertFalse(profile["backends"]["mlx"]["available"])

    def test_runtime_does_not_reuse_static_numbers(self):
        static_profile(probe=APPLE, refresh=True)
        runtime = runtime_snapshot(reader=lambda: {
            "available_bytes": 4 * GIB,
            "total_bytes": 64 * GIB,
            "cpu_percent": 10,
        })
        self.assertEqual(runtime["available_bytes"], 4 * GIB)
        self.assertEqual(runtime["pressure"], "critical")
        self.assertEqual(runtime["mlx"]["kind"], "unavailable")
        self.assertIsNone(runtime["mlx"]["current_bytes"])

    def test_wan_needs_backend_and_free_memory(self):
        ready = _rows(APPLE, 48 * GIB)
        wan = next(row for row in ready if row["task"] == "image_to_video")
        self.assertIn(wan["compatibility"], {"supported", "limited"})
        tight = _rows(APPLE, 4 * GIB)
        wan_tight = next(row for row in tight if row["task"] == "image_to_video")
        self.assertEqual(wan_tight["compatibility"], "unsupported")
        self.assertTrue(any("memory" in reason for reason in wan_tight["compatibility_reasons"]))
        nvidia = _rows(NVIDIA, 48 * GIB)
        wan_cuda = next(row for row in nvidia if row["id"].startswith("Anes"))
        self.assertEqual(wan_cuda["compatibility"], "unsupported")
        self.assertTrue(any("backend" in reason for reason in wan_cuda["compatibility_reasons"]))

    def test_selection_explains_and_does_not_invent_speed(self):
        rows = _rows(APPLE, 48 * GIB)
        decision = select_model("image_to_video", rows, mode="best")
        self.assertEqual(decision["model_id"], "Anes1032/Wan2.2-TI2V-5B-mlx-q8")
        self.assertEqual(decision["quality_basis"], "prior")
        self.assertIn("prior", decision["reason"])
        blocked = select_model("image_to_video", _rows(APPLE, 4 * GIB), mode="best")
        self.assertIsNone(blocked["model_id"])
        self.assertTrue(blocked["rejected"])
        custom = select_model(
            "image_to_video",
            _rows(APPLE, 4 * GIB),
            override_id="Anes1032/Wan2.2-TI2V-5B-mlx-q8",
        )
        self.assertIsNone(custom["model_id"])
        self.assertIn("cannot run", custom["reason"])

    def test_measured_quality_outranks_prior(self):
        rows = _rows(APPLE, 48 * GIB)
        decision = select_model("image_to_video", rows, records=[{
            "kind": "quality",
            "model_id": "Anes1032/Wan2.2-TI2V-5B-mlx-q8",
            "score": 0.4,
        }])
        self.assertEqual(decision["quality_basis"], "measured")

    def test_speech_is_not_stretched_to_the_frame_bucket(self):
        short = speech_fit_plan(41 / 24, 1.0)
        self.assertEqual(short["action"], "trim")
        self.assertEqual(short["tempo"], 1.0)
        self.assertEqual(short["duration_sec"], 1.0)
        four = speech_fit_plan(121 / 24, 4.0)
        self.assertEqual(four["action"], "trim")
        self.assertEqual(four["duration_sec"], 4.0)
        seven = speech_fit_plan(121 / 24, 7.0)
        self.assertEqual(seven["action"], "hold")
        self.assertEqual(seven["duration_sec"], 7.0)
        self.assertEqual(seven["tempo"], 1.0)
        same = speech_fit_plan(5.04, 5.0)
        self.assertEqual(same["action"], "keep")

    def test_talking_head_plans_duration_from_speech(self):
        short = video_window_for_speech(1.2)
        self.assertEqual(short["num_frames"], 41)
        mid = video_window_for_speech(2.2)
        self.assertEqual(mid["num_frames"], 81)
        long = video_window_for_speech(6.0)
        self.assertEqual(long["num_frames"], 121)
        self.assertFalse(long["covers_speech"])
        silent = plan_pipeline("silent_video")
        self.assertFalse(silent["includes_speech"])
        self.assertFalse(silent["includes_lip_sync"])
        self.assertNotIn("lip_sync", [stage["id"] for stage in silent["stages"]])
        talking = plan_pipeline("talking_head", speech_sec=2.2)
        self.assertEqual(talking["num_frames"], 81)
        ids = [stage["id"] for stage in talking["stages"]]
        self.assertLess(ids.index("speech"), ids.index("video"))
        self.assertLess(ids.index("plan_duration"), ids.index("video"))

    def test_stage_status_is_explicit(self):
        trace = plan_pipeline("silent_video")
        advance(trace, "video", "error", detail="TI2V_FAILED")
        video = next(stage for stage in trace["stages"] if stage["id"] == "video")
        self.assertEqual(video["status"], "error")
        self.assertEqual(video["detail"], "TI2V_FAILED")

    def test_compare_never_fills_missing_measurements(self):
        rows = _rows(APPLE, 48 * GIB)
        table = compare(rows, [])
        wan = next(row for row in table if row["task"] == "image_to_video")
        self.assertEqual(wan["generation_speed"]["kind"], "unavailable")
        self.assertIsNone(wan["generation_speed"]["value"])
        self.assertEqual(wan["quality"]["kind"], "unavailable")
        self.assertEqual(wan["resolution"]["kind"], "theoretical")
        self.assertEqual(wan["compatibility"]["kind"], "theoretical")

    def test_benchmark_record_is_stored_not_estimated(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "benchmarks.json")
            stored = add_record({
                "kind": "performance",
                "model_id": "Anes1032/Wan2.2-TI2V-5B-mlx-q8",
                "seconds_per_output_second": 40,
                "peak_bytes": 20 * GIB,
                "success": True,
                "backend": "mlx",
                "quantization": "q8",
            }, path=path)
            self.assertEqual(stored["seconds_per_output_second"], 40)
            table = compare(_rows(APPLE, 48 * GIB), [stored])
            wan = next(row for row in table if row["model_id"] == stored["model_id"])
            self.assertEqual(wan["generation_speed"]["kind"], "measured")
            self.assertEqual(wan["generation_speed"]["value"], 40)

    def test_mouth_motion_is_not_success_without_a_change(self):
        self.assertFalse(mouth_moved(1.0))
        still = motion_report(1.0, verified=True)
        self.assertFalse(still["lip_sync_applied"])
        self.assertEqual(still["mode_used"], "neural_no_motion")
        unknown = motion_report(None, verified=False)
        self.assertFalse(unknown["lip_sync_applied"])
        self.assertEqual(unknown["mode_used"], "neural_unverified")
        moved = motion_report(12.0, verified=True)
        self.assertTrue(moved["lip_sync_applied"])
        self.assertEqual(moved["mode_used"], "neural_local")

    def test_face_box_stays_inside_the_frame(self):
        box = even_box(10, 10, 80, 100, 832, 480)
        self.assertEqual(box["w"] % 2, 0)
        self.assertEqual(box["h"] % 2, 0)
        self.assertGreaterEqual(box["x"], 0)
        self.assertGreaterEqual(box["y"], 0)
        self.assertLessEqual(box["x"] + box["w"], 832)
        self.assertLessEqual(box["y"] + box["h"], 480)

    def test_registry_lists_empty_task_slots(self):
        self.assertIn("face_restoration", TASKS)
        self.assertIn("video_upscale", TASKS)
        rows = _rows(APPLE, 48 * GIB)
        self.assertFalse(any(row["task"] == "face_restoration" for row in rows))

    def test_memory_reserve(self):
        self.assertTrue(memory_fits(24 * GIB, 48 * GIB))
        self.assertFalse(memory_fits(24 * GIB, 25 * GIB))


if __name__ == "__main__":
    unittest.main()
