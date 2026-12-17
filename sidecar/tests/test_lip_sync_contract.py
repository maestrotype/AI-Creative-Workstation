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
        with patch("api.talking_head_local.status", return_value={
            "supported": True,
            "engine": "ampixa-talkinghead",
            "backend": "coreml",
            "packages_ready": False,
            "weights_ready": False,
            "neural_available": False,
        }):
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
                patch("api.talking_head_local.status", return_value={"neural_available": False}),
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

    def test_auto_uses_local_neural_engine_when_ready(self):
        with tempfile.TemporaryDirectory() as tmp:
            video = os.path.join(tmp, "video.mp4")
            audio = os.path.join(tmp, "voice.wav")
            Path(video).touch()
            Path(audio).touch()

            def fake_neural(_video, _audio, output, emotion=None):
                Path(output).touch()
                return {"elapsed_sec": 1.2, "emotion": emotion}

            def fake_run(command, _fallback):
                Path(command[-1]).touch()

            with (
                patch("api.video._video_draft_dir", return_value=tmp),
                patch("api.video._video_duration_sec", return_value=5.0),
                patch("api.video._ffmpeg_bin", return_value="ffmpeg"),
                patch("api.video._run_ffmpeg", side_effect=fake_run),
                patch("api.talking_head_local.status", return_value={"neural_available": True}),
                patch("api.talking_head_local.run", side_effect=fake_neural),
            ):
                result = lip_sync(LipSyncRequest(
                    video_path=video,
                    audio_path=audio,
                    mode="auto",
                    emotion="happy",
                ))

            self.assertEqual(result["status"], "degraded")
            self.assertEqual(result["mode_used"], "neural_unverified")
            self.assertEqual(result["warnings"], ["LIP_SYNC_MOTION_UNVERIFIED"])
            self.assertFalse(result["quality"]["lip_sync_applied"])
            self.assertTrue(os.path.isfile(result["file_path"]))

    def test_neural_success_requires_measured_mouth_motion(self):
        with tempfile.TemporaryDirectory() as tmp:
            video = os.path.join(tmp, "video.mp4")
            audio = os.path.join(tmp, "voice.wav")
            Path(video).touch()
            Path(audio).touch()

            def fake_neural(_video, _audio, output, emotion=None):
                Path(output).touch()
                return {"elapsed_sec": 1.2, "emotion": emotion}

            def fake_run(command, _fallback):
                Path(command[-1]).touch()

            with (
                patch("api.video._video_draft_dir", return_value=tmp),
                patch("api.video._video_duration_sec", return_value=5.0),
                patch("api.video._ffmpeg_bin", return_value="ffmpeg"),
                patch("api.video._run_ffmpeg", side_effect=fake_run),
                patch("api.talking_head_local.status", return_value={"neural_available": True}),
                patch("api.talking_head_local.run", side_effect=fake_neural),
                patch("api.video._mouth_report", return_value={
                    "warning": None,
                    "lip_sync_applied": True,
                    "mode_used": "neural_local",
                    "mae": 14.0,
                }),
            ):
                result = lip_sync(LipSyncRequest(
                    video_path=video,
                    audio_path=audio,
                    mode="auto",
                ))

            self.assertEqual(result["status"], "completed")
            self.assertEqual(result["mode_used"], "neural_local")
            self.assertTrue(result["quality"]["lip_sync_applied"])


if __name__ == "__main__":
    unittest.main()
