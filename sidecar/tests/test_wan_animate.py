"""Wan 2.2 Animate compatibility and routing. No weights are loaded."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from intelligence.hardware import runtime_snapshot, static_profile  # noqa: E402
from intelligence.registry import evaluate  # noqa: E402
from wan_animate import ANIMATE_ID, evaluate_compatibility  # noqa: E402
import video_capability as vc  # noqa: E402

GIB = 1024 ** 3

APPLE = {
    "os": "Darwin",
    "arch": "arm64",
    "cpu_name": "Apple M4 Max",
    "physical_cores": 16,
    "logical_cores": 16,
    "total_bytes": 64 * GIB,
    "gpu_name": "Apple M4 Max",
    "gpu_vendor": "Apple",
    "vram_bytes": None,
    "python": "3.14.0",
}

NVIDIA_16 = {
    **APPLE,
    "os": "Linux",
    "arch": "x86_64",
    "cpu_name": "Test CPU",
    "gpu_name": "RTX 5060 Ti",
    "gpu_vendor": "NVIDIA",
    "vram_bytes": 16 * GIB,
    "total_bytes": 64 * GIB,
}

NVIDIA_32 = {
    **NVIDIA_16,
    "gpu_name": "RTX 5090",
    "vram_bytes": 32 * GIB,
    "total_bytes": 128 * GIB,
}

PROBES_MISSING = {
    "wan_weights": True,
    "animate_weights": False,
    "animate_runtime": {"ready": False, "installed": False, "detail": "missing"},
    "xtts_python": True,
    "speaker_wav": True,
    "ampixa_python": True,
    "ampixa_weights": True,
    "ruaccent": True,
}

PROBES_READY = {
    **PROBES_MISSING,
    "animate_weights": True,
    "animate_runtime": {"ready": True, "installed": True, "detail": "ready"},
}


def _runtime(total: int, available: int, vram_free: int | None = None) -> dict:
    return runtime_snapshot(reader=lambda: {
        "available_bytes": available,
        "total_bytes": total,
        "cpu_percent": 2,
        "vram_free_bytes": vram_free,
        "swap_used_bytes": 0,
        "swap_total_bytes": 0,
    })


class WanAnimateTests(unittest.TestCase):
    def test_normalize_keeps_animate_separate_from_ti2v_and_t2v(self):
        self.assertEqual(vc.normalize_model_id(ANIMATE_ID), ANIMATE_ID)
        self.assertEqual(vc.normalize_model_id("Wan2.2-Animate-14B"), ANIMATE_ID)
        self.assertEqual(vc.capability_of(ANIMATE_ID), vc.CHARACTER_REPLACEMENT)
        self.assertNotEqual(vc.capability_of(ANIMATE_ID), vc.IMAGE_TO_VIDEO)
        vc.assert_mode_allowed("character_replacement", ANIMATE_ID)
        with self.assertRaises(RuntimeError):
            vc.assert_mode_allowed("ai_video", ANIMATE_ID)
        with self.assertRaises(RuntimeError):
            vc.assert_mode_allowed("character_replacement", "Anes1032/Wan2.2-TI2V-5B-mlx-q8")

    def test_apple_silicon_is_unsupported_even_with_unified_memory(self):
        profile = static_profile(probe=APPLE, refresh=True)
        report = evaluate_compatibility(profile, _runtime(64 * GIB, 48 * GIB), probes=PROBES_READY)
        self.assertFalse(report["ready_to_run"])
        self.assertIn("unsupported_hardware", report["statuses"])
        self.assertTrue(any("CUDA" in reason for reason in report["compatibility_reasons"]))
        self.assertIsNone(report["backend"])
        self.assertEqual(report["quality_benchmark"], "unavailable")

    def test_disk_install_is_not_ready_to_run(self):
        profile = static_profile(probe=APPLE, refresh=True)
        report = evaluate_compatibility(profile, _runtime(64 * GIB, 48 * GIB), probes=PROBES_MISSING)
        self.assertIn("not_installed", report["statuses"])
        self.assertFalse(report["installed"])
        self.assertFalse(report["loaded_in_memory"])

    def test_rtx_5060_ti_16gb_cannot_hold_official_bf16(self):
        profile = static_profile(probe=NVIDIA_16, refresh=True)
        report = evaluate_compatibility(
            profile,
            _runtime(64 * GIB, 48 * GIB, vram_free=15 * GIB),
            probes=PROBES_READY,
        )
        self.assertFalse(report["ready_to_run"])
        self.assertIn("insufficient_memory", report["statuses"])
        self.assertTrue(any("VRAM" in reason for reason in report["compatibility_reasons"]))

    def test_rtx_5090_32gb_is_partial_not_a_fake_ready_without_runtime(self):
        profile = static_profile(probe=NVIDIA_32, refresh=True)
        blocked = evaluate_compatibility(
            profile,
            _runtime(128 * GIB, 96 * GIB, vram_free=30 * GIB),
            probes=PROBES_MISSING,
        )
        self.assertFalse(blocked["ready_to_run"])
        ready = evaluate_compatibility(
            profile,
            _runtime(128 * GIB, 96 * GIB, vram_free=30 * GIB),
            probes=PROBES_READY,
        )
        self.assertTrue(ready["ready_to_run"])
        self.assertIn("partially_compatible", ready["statuses"])
        self.assertEqual(ready["backend"], "cuda")

    def test_registry_lists_animate_as_character_replacement(self):
        profile = static_profile(probe=APPLE, refresh=True)
        rows = evaluate(profile, _runtime(64 * GIB, 48 * GIB), probes=PROBES_MISSING)
        animate = next(row for row in rows if row["id"] == ANIMATE_ID)
        self.assertEqual(animate["task"], "character_replacement")
        self.assertIn("video_to_video", animate["capabilities"])
        self.assertIn("character_animation", animate["capabilities"])
        self.assertNotEqual(animate["task"], "image_to_video")
        self.assertFalse(animate["ready_to_run"])
        wan = next(row for row in rows if row["id"].startswith("Anes"))
        self.assertEqual(wan["task"], "image_to_video")


if __name__ == "__main__":
    unittest.main()
