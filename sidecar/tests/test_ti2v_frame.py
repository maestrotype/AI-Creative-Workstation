"""Wan must receive the whole reference, not a center crop."""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from api.mlx_ti2v import content_rect, fit_i2v_frame  # noqa: E402


class Ti2vFrameTests(unittest.TestCase):
    def test_tall_photo_has_side_bars_to_crop(self):
        rect = content_rect(400, 900, 832, 480)
        self.assertIsNotNone(rect)
        assert rect is not None
        self.assertGreater(rect["x"], 0)
        self.assertLess(rect["x"] + rect["w"], 832)
        self.assertEqual(rect["w"] % 2, 0)
        self.assertEqual(rect["h"] % 2, 0)

    def test_native_frame_is_not_cropped(self):
        self.assertIsNone(content_rect(832, 480, 832, 480))

    def test_tall_photo_keeps_head_and_feet(self):
        with tempfile.TemporaryDirectory() as folder:
            src = Path(folder) / "tall.png"
            image = Image.new("RGB", (400, 900), (20, 20, 20))
            for y in range(40):
                for x in range(400):
                    image.putpixel((x, y), (220, 30, 30))
                    image.putpixel((x, 899 - y), (30, 180, 40))
            image.save(src)
            fitted = fit_i2v_frame(str(src), 832, 480)
            try:
                out = Image.open(fitted)
                self.assertEqual(out.size, (832, 480))
                colors = out.getcolors(maxcolors=832 * 480)
                flat = {color for _count, color in colors}
                self.assertIn((220, 30, 30), flat)
                self.assertIn((30, 180, 40), flat)
                side = [out.getpixel((0, y)) for y in range(0, 480, 40)]
                self.assertEqual(len(set(side)), 1)
            finally:
                Path(fitted).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
