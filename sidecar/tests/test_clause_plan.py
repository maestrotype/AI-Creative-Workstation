"""Phrase breaks for speech. No model is loaded."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tts_stress import clause_plan, closed_line  # noqa: E402


class ClausePlanTests(unittest.TestCase):
    def test_open_ending_gets_a_stop(self):
        self.assertEqual(closed_line("Овцу у соседа"), "Овцу у соседа.")
        self.assertTrue(closed_line("Коротко и ясно!").endswith("!"))

    def test_short_dialogue_stays_one_utterance(self):
        plans = clause_plan("Шакал я паршивый! Овцу у соседа спиздил")
        self.assertEqual(len(plans), 1)
        self.assertIn("!", plans[0][0])
        self.assertIn("Овцу", plans[0][0])
        self.assertEqual(plans[0][1], 0.0)

    def test_dash_short_line_stays_one_utterance(self):
        plans = clause_plan("Шакал я паршивый - овцу спиздил")
        self.assertEqual(len(plans), 1)
        self.assertIn("—", plans[0][0])

    def test_stress_marks_are_stripped_inside_one_sentence(self):
        plans = clause_plan("Др+ома своб+оден и б+ольше не б+удет служ+ить")
        self.assertEqual(len(plans), 1)
        self.assertNotIn("+", plans[0][0])
        self.assertTrue(plans[0][0].endswith("."))

    def test_long_vo_keeps_exclamation_on_first_clause(self):
        long = (
            "Первая фраза звучит громко и ясно! "
            "Вторая фраза тоже должна остаться разборчивой после паузы. "
            "Третья фраза добавляет длину, чтобы план разбил текст на куски."
        )
        plans = clause_plan(long)
        self.assertGreaterEqual(len(plans), 2)
        self.assertTrue(plans[0][0].endswith("!"))
        self.assertGreater(plans[0][1], 0)


if __name__ == "__main__":
    unittest.main()