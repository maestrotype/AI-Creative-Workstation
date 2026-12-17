"""Turn a user Create prompt into a Wan TI2V camera prompt.

Wan T5/CLIP ignore Cyrillic. A sentence like «создай вращение» is an instruction,
not a camera move. Map intents onto shots that this local model can actually do.

I2V cannot reframe a close still into a wide shot. "From far away" / "further back"
froze the clip (mae ~1.5). Use push-in + orbit language that actually moved frames.
"""
from __future__ import annotations

import re

LOCK = (
    "This is the exact product shown in the reference image. "
    "Preserve its shape, colors, materials, proportions and visible details. "
    "Do not add another product or replace it."
)

_TEMPLATE = re.compile(r"exact (?:same )?product", re.I)

_ORBIT = re.compile(
    r"вращ|оборот|поворот|orbit|spin|rotat|круж|круч",
    re.I,
)
_WIDE = re.compile(
    r"издалека|из\s+далек|далеко|wide|far\s|отдален|полный\s+рост|издали",
    re.I,
)
_DETAIL = re.compile(
    r"детал|макро|close[-\s]?up|текстур|материал|шв[ыа]|строчк",
    re.I,
)
_PUSH = re.compile(
    r"прибли|наезд|push[-\s]?in|dolly\s+in|hero",
    re.I,
)
_HUMAN = re.compile(
    r"персонаж|человек|лицо|мужчин|женщин|говор|произнос|улыб|губ|зуб|"
    r"person|character|face|man\b|woman\b|speak|talk|smil|lip|teeth|"
    r"вста[еёя]|подним|stand|ris(?:e|es|ing)|get(?:s)?\s+up",
    re.I,
)
_SMILE = re.compile(r"улыб|радост|счастлив|smil|happy|joy", re.I)
_STAND = re.compile(
    r"вста[еёя]\w*|встань|встал|поднял(?:ся|ась)?|подним\w*|"
    r"stand(?:s|ing)?\s*up|stands?\s+up|ris(?:e|es|ing)\b|get(?:s)?\s+up|"
    r"from\s+(?:a\s+)?(?:crouch|kneel|sit|seated)",
    re.I,
)
_SPEAK = re.compile(
    r"говор|произнос|реплик|сказ|артикул|мимик|"
    r"speak|talk|say|utter|line|articulat|mouth|lip",
    re.I,
)


def camera_intent(text: str) -> str:
    raw = text or ""
    if _ORBIT.search(raw):
        return "orbit"
    if _DETAIL.search(raw):
        return "detail"
    if _PUSH.search(raw) or _WIDE.search(raw):
        return "hero"
    return "hero"


def _shot_line(intent: str) -> str:
    if intent == "orbit":
        return (
            "Slowly push the camera toward the product with a clear cinematic orbit. "
            "Visible camera motion around the product. Not a still photo."
        )
    if intent == "detail":
        return (
            "Slow cinematic push-in on material texture of the product. "
            "Visible camera motion. Not a still photo."
        )
    return (
        "Slowly push the camera toward the product with a subtle cinematic orbit. "
        "Visible camera motion. Not a still photo."
    )


def prepare_wan_prompt(user: str, *, translate: bool = True) -> dict:
    raw = (user or "").strip()
    intent = camera_intent(raw)
    english = raw
    source = "en"
    if translate:
        from prompt_en import has_cyrillic, to_english

        if has_cyrillic(raw):
            prepared = to_english(raw, allow_ollama=True)
            english = (prepared.english or "").strip()
            source = prepared.source
    # Human prompts need body action, expression phases, and speech timing.
    # The old rewrite forced a close-up with "subtle head motion", which dropped
    # stand-up / smile-then-speak sequences from the user prompt.
    if _HUMAN.search(raw) or _HUMAN.search(english):
        want_stand = bool(_STAND.search(raw) or _STAND.search(english))
        want_smile = bool(_SMILE.search(raw) or _SMILE.search(english))
        want_speak = bool(_SPEAK.search(raw) or _SPEAK.search(english))
        phases: list[str] = []
        if want_stand:
            # A locked frame plus "head lifts" sends the skull out of the top.
            phases.append(
                "The person only shifts weight in place. The entire head stays inside "
                "the frame for every moment: forehead, hair, ears and the same space "
                "above the head as in the reference. Do not lift the head out of frame, "
                "do not crop the top of the head, do not zoom in."
            )
        if want_speak:
            # Neural lip-sync owns the mouth. A baked grin leaves the lips open
            # on consonants, so the heard line no longer matches the face.
            phases.append(
                "The mouth stays relaxed and nearly closed, with no toothy grin "
                "and no speech-like mouth shapes. A later step animates the lips."
            )
        elif want_smile:
            phases.append(
                "The person forms a clear natural smile with visible, stable teeth."
            )
        mouth_negative = ""
        if want_speak:
            mouth_negative = (
                "open mouth, teeth, grin, smile, talking, speaking, lip movement, "
                "deformed lips, extra teeth, asymmetric mouth"
            )
        if not phases:
            phases.append(
                "The person keeps the requested natural expression with subtle head "
                "motion and blinking."
            )
        framing = (
            "Keep the exact framing of the reference image, including the full body "
            "that is already visible. Do not zoom in. The top of the head must stay "
            "fully visible. "
        )
        wan = (
            f"{framing}"
            + " ".join(phases)
            + " Preserve identity, skin texture, facial proportions and background. "
            "No face warping, no extra teeth, no duplicated lips. Not a still photo."
        )
        return {
            "wan": wan.strip(),
            "intent": "portrait_action" if want_stand else "portrait",
            "english": english,
            "source": source,
            "user": raw,
            "negative": mouth_negative,
        }

    # Shot templates already name the reference product and a reliable camera move.
    # Rewriting them collapses Hero and Feature into the same generic line.
    if _TEMPLATE.search(raw) and source == "en":
        wan = raw
    else:
        wan = f"{_shot_line(intent)} {LOCK}"
    lowered = wan.lower()
    if "pull the camera back" in lowered or "pull back" in lowered:
        wan = _shot_line("hero") + " " + LOCK
        intent = "hero"
    return {
        "wan": wan,
        "intent": intent,
        "english": english,
        "source": source,
        "user": raw,
    }
