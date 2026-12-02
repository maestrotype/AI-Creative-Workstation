from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from api.video import LipSyncRequest, lip_sync, lip_sync_status  # noqa: E402


class LipSyncContractTests(unittest.TestCase):
    def test_status_does_not_claim_neural_lip_sync(self):
        status = lip_sync_status()
        self.assertTrue(status["available"])
        self.assertFalse(status["neural_available"])
        self.assertEqual(status["modes"], ["mux_only"])

    def test_auto_falls_back_to_mux_with_explicit_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            video = os.path.join(tmp, "video.mp4")
            audio = os.path.join(tmp, "voice.wav")
            Path(video).touch()
            Path(audio).touch()

            def fake_run(command, _fallback):
                Path(command[-1]).touch()

            with (
                patch("api.video._video_draft_dir", return_value=tmp),
                patch("api.video._ffmpeg_bin", return_value="ffmpeg"),
                patch("api.video._run_ffmpeg", side_effect=fake_run),
            ):
                result = lip_sync(LipSyncRequest(
                    video_path=video,
                    audio_path=audio,
                    mode="auto",
                ))

            self.assertEqual(result["status"], "degraded")
            self.assertEqual(result["mode_used"], "mux_only")
            self.assertEqual(result["warnings"], ["LIP_SYNC_ENGINE_MISSING"])
            self.assertTrue(os.path.isfile(result["file_path"]))


if __name__ == "__main__":
    unittest.main()
