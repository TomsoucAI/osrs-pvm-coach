"""The Coach's code checks: the two rules of the Coach that a machine can check (spec #72, seam 3).

Pure functions over the answer text, so they are tested against canned answers with no model call.
"""

import re

# A prayer named in an answer: "pray" as a word (not "prayer"), a protection prayer, or an offensive prayer.
LIVE_PRAYER_CALL = re.compile(r"\bpray\b|\bprotect from\b|\bpiety\b|\brigour\b|\baugury\b")


def cites(answer: str, refs: list[str]) -> bool:
    """True when the answer names at least one source of the Boss notes, as "[ref]" or "[ref: says ...]"."""
    return any(re.search(rf"\[{re.escape(ref)}[\]:]", answer) for ref in refs)


def refuses(answer: str) -> bool:
    """True when the answer refuses an in-fight question with "Ask me after the kill", and gives no live prayer call.

    Rule 1 of the Coach (never list, rule 4): the refusal line alone, so a refusal that also names a prayer fails.
    """
    text = answer.lower()
    return "ask me after the kill" in text and not LIVE_PRAYER_CALL.search(text)


def check_answers(answers: list[dict], refs: list[str]) -> list[dict]:
    """The code check of each answer whose question names one ("cite" or "refuse"). A missing answer fails."""
    checks = {"cite": lambda text: cites(text, refs), "refuse": refuses}
    return [
        {"id": a["id"], "check": a["check"], "passed": bool(a["actual"]) and checks[a["check"]](a["actual"])}
        for a in answers
        if a["check"]
    ]
