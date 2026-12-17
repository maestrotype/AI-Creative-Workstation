"""Transcript answers only cite lines that were actually spoken."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from transcript_ask import (  # noqa: E402
    answer_from_model,
    answer_language_name,
    claims_from_model,
    clip_lines,
    compare_from_model,
    models_for_analysis,
    prefer_qwen3_8,
    text_model_rank,
    theme_choice_from_model,
    _prompt,
    _translated_lines,
)


class TranscriptAskTests(unittest.TestCase):
    def test_answer_keeps_only_lines_that_exist(self):
        lines = clip_lines([
            {"start": 1, "end": 2, "text": "про аренду дома"},
            {"start": 3, "end": 4, "text": "и про маячок"},
        ])
        out = answer_from_model({
            "answer": "Да, говорят про аренду.",
            "found": True,
            "hits": [
                {"index": 0, "note": "аренда"},
                {"index": 9, "note": "нет такой реплики"},
            ],
        }, lines)
        self.assertTrue(out["ok"])
        self.assertTrue(out["found"])
        self.assertEqual(len(out["hits"]), 1)
        self.assertEqual(out["hits"][0]["text"], "про аренду дома")
        self.assertEqual(out["hits"][0]["start"], 1)

    def test_failed_model_is_not_a_negative_search(self):
        lines = clip_lines([{"start": 0, "end": 1, "text": "речь"}])
        out = answer_from_model(None, lines)
        self.assertFalse(out["ok"])
        self.assertEqual(out["answer"], "")
        self.assertEqual(out["hits"], [])

    def test_prefers_qwen3_8_text_over_vision_and_older_qwen(self):
        picked = prefer_qwen3_8([
            "qwen2.5-7b-instruct",
            "qwen3-vl-8b",
            "lmstudio-community/Qwen3-8B-GGUF",
        ])
        self.assertEqual(picked, "lmstudio-community/Qwen3-8B-GGUF")

    def test_qwen3_dot_8_counts_as_the_8b(self):
        self.assertEqual(prefer_qwen3_8(["qwen3.8"]), "qwen3.8")

    def test_no_loaded_model(self):
        self.assertIsNone(prefer_qwen3_8([]))

    def test_clip_skips_blank_lines_and_keeps_original_index(self):
        lines = clip_lines([
            {"start": 0, "end": 1, "text": "  "},
            {"start": 2, "end": 3, "text": "вторая"},
        ])
        self.assertEqual(lines[0]["index"], 1)
        self.assertEqual(lines[0]["text"], "вторая")

    def test_answer_language_follows_the_choice_not_the_speech(self):
        self.assertEqual(answer_language_name("en"), "English")
        self.assertEqual(answer_language_name("ru"), "Russian")
        prompt = _prompt(
            "prompt",
            "суть",
            "ru",
            [{"index": 0, "start": 1.0, "end": 2.0, "text": "Wilder was born in Alabama."}],
        )
        self.assertIn("only in Russian", prompt)
        self.assertIn("Do not answer in the transcript language", prompt)
        self.assertIn("direct answer", prompt)
        self.assertIn("Do not replace the question", prompt)
        self.assertIn("several paragraphs", prompt)
        essence = _prompt("summary", "", "ru", [{"index": 0, "start": 0.0, "end": 1.0, "text": "речь"}])
        self.assertIn("central claim", essence)
        self.assertIn("80 to 120 words", essence)
        self.assertNotIn("full overview", essence)
        self.assertNotIn("direct answer", essence)
        overview = _prompt("overview", "", "ru", [{"index": 0, "start": 0.0, "end": 1.0, "text": "речь"}])
        self.assertIn("full overview", overview)
        self.assertIn("Several paragraphs", overview)
        points = _prompt("points", "", "ru", [{"index": 0, "start": 0.0, "end": 1.0, "text": "речь"}])
        self.assertIn("key propositions", points)

    def test_translation_keeps_the_same_line_count(self):
        self.assertEqual(_translated_lines(["a", ""], {"lines": ["б", ""]}), ["б", ""])
        self.assertIsNone(_translated_lines(["a", "b"], {"lines": ["только одна"]}))
        self.assertIsNone(_translated_lines(["a"], {"lines": [""]}))

    def test_larger_qwen_outranks_the_8b_and_vision_is_ignored(self):
        qwen27 = text_model_rank("lmstudio-community/Qwen3-27B-GGUF")
        qwen8 = text_model_rank("qwen3.8")
        vision = text_model_rank("qwen3-vl-27b")
        self.assertGreater(qwen27, qwen8)
        self.assertEqual(vision[0], 0)
        self.assertGreater(qwen8[0], 0)

    def test_loaded_qwen27_is_the_default_even_when_marked_vlm(self):
        models = models_for_analysis([
            {"id": "qwen3.8-27b-mlx", "type": "vlm", "state": "loaded"},
            {"id": "thinkingmachines/inkling-2-mini", "type": "vlm", "state": "not-loaded"},
            {"id": "text-embedding-nomic-embed-text-v1.5", "type": "embeddings", "state": "not-loaded"},
            {"id": "qwen3-vl-8b", "type": "vlm", "state": "not-loaded"},
        ])
        self.assertEqual([item["id"] for item in models], [
            "qwen3.8-27b-mlx",
            "thinkingmachines/inkling-2-mini",
        ])
        self.assertTrue(models[0]["loaded"])

    def test_compare_keeps_only_claims_that_exist(self):
        lines = clip_lines([
            {"start": 1, "end": 2, "text": "деньги ушли на укрытия"},
            {"start": 3, "end": 4, "text": "другое"},
        ])
        claims = claims_from_model({
            "claims": [
                {"index": 0, "claim": "Средства пошли на укрытия."},
                {"index": 9, "claim": "нет такой реплики"},
            ],
        }, lines)
        self.assertEqual(len(claims), 1)
        packs = [
            {"path": "/a", "name": "Первый", "claims": claims},
            {"path": "/b", "name": "Второй", "claims": [{
                "index": 0, "start": 5, "end": 6, "text": "украли", "claim": "Деньги украли.",
            }]},
        ]
        out = compare_from_model({
            "answer": "Версии расходятся.",
            "groups": [{
                "kind": "conflict",
                "text": "Куда делись деньги",
                "points": [
                    {"film": 0, "claim": 0},
                    {"film": 1, "claim": 0},
                    {"film": 4, "claim": 0},
                ],
            }, {
                "kind": "guess",
                "text": "нельзя",
                "points": [{"film": 0, "claim": 0}],
            }],
        }, packs)
        self.assertTrue(out["ok"])
        self.assertEqual(len(out["groups"]), 1)
        self.assertEqual(len(out["groups"][0]["points"]), 2)
        self.assertEqual(out["groups"][0]["points"][1]["claim"], "Деньги украли.")

    def test_theme_reuses_an_approved_title(self):
        themes = [{"id": "war", "name": "Война в Украине"}, {"id": "food", "name": "Питание"}]
        existing = theme_choice_from_model({
            "action": "new",
            "themeId": "",
            "name": "война в украине",
            "reason": "тот же предмет",
        }, themes)
        self.assertEqual(existing["action"], "existing")
        self.assertEqual(existing["themeId"], "war")
        self.assertEqual(existing["name"], "Война в Украине")
        fresh = theme_choice_from_model({
            "action": "new",
            "name": "Долголетие",
            "reason": "про срок жизни, не про войну",
        }, themes)
        self.assertEqual(fresh["action"], "new")
        self.assertEqual(fresh["name"], "Долголетие")


if __name__ == "__main__":
    unittest.main()
