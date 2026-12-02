"""Russian stress marks must reach TTS as + before the stressed vowel."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from text_ru import (  # noqa: E402
    apply_lexicon_stress_overrides,
    prepare_text,
    to_xtts_text,
)


class TextRuStressTests(unittest.TestCase):
    def test_to_xtts_keeps_plus_marks(self):
        self.assertEqual(to_xtts_text("Др+ома своб+оден"), "Др+ома своб+оден")

    def test_to_xtts_converts_acute_to_plus(self):
        acute = "пе" + "\u0301" + "карь"
        self.assertEqual(to_xtts_text(acute), "п+екарь")

    def test_prepare_text_keeps_automatic_stress_for_tts(self):
        with mock.patch(
            "text_ru.add_stress",
            return_value=("Др+ома своб+оден и б+ольше не б+удет служ+ить Маз+епе", []),
        ), mock.patch("text_ru._tts_venv_python", return_value="/fake/python"):
            out = prepare_text(
                "Дрома свободен и больше не будет служить Мазепе",
                language="ru",
                apply_stress=True,
            )
        self.assertIn("+", out["spoken"])
        self.assertIn("Др+ома", out["spoken"])
        self.assertIn("своб+оден", out["spoken"])
        self.assertIn("Маз+епе", out["spoken"])
        self.assertIn("\u0301", out["marked"])
        self.assertTrue(out["stress_available"])

    def test_lexicon_stress_overrides_automatic_mark(self):
        with mock.patch(
            "text_ru.load_lexicon_entries",
            return_value={
                "мазепе": mock.Mock(
                    spoken="мазепе",
                    stress="маз+епе",
                    note=None,
                )
            },
        ):
            out = apply_lexicon_stress_overrides("служит Маз+епе")
        self.assertEqual(out, "служит Маз+епе")


if __name__ == "__main__":
    unittest.main()
