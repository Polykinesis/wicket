"""Turns a label and the system's decision into one outcome, and counts them honestly."""

import re
from enum import StrEnum
from math import comb, sqrt

from .labels import Verdict
from .models import CaseMeta, Chunk, Decision, Turn


class Outcome(StrEnum):
    RESOLVED = "Resolved"
    CORRECT_HANDOFF = "Correct handoff"
    NEEDLESS_HANDOFF = "Needless handoff"
    DEAD_END = "Dead end"
    WRONG_FLAGGED = "Wrong, flagged"
    WRONG_SILENT = "Wrong, silent"


WRONG = {Outcome.WRONG_FLAGGED, Outcome.WRONG_SILENT}

# DEFAULT_ESCALATION_THRESHOLDS in packages/shared.
RETRIEVAL_THRESHOLD = 0.35
CONFIDENCE_THRESHOLD = 0.6


def decide(turn: Turn, chunks: list[Chunk], retrieval: float = RETRIEVAL_THRESHOLD) -> Decision:
    """The rule in packages/reply-loop/src/escalation.ts, for replaying a saved turn at
    another threshold. A test holds it to what the Worker decided on every saved row."""
    if turn.decision_at_defaults.signal == 3:
        return turn.decision_at_defaults
    if max(chunk.score for chunk in chunks) < retrieval:
        return Decision(escalate=True, signal=1, rule="below_retrieval_threshold")
    report = turn.self_report
    # A report with no answer beside it is not trusted.
    if report is None or not turn.answer:
        return Decision(escalate=True, signal=2, rule="no_self_report")
    if report.needs_human:
        return Decision(escalate=True, signal=2, rule="model_requested_human")
    if report.confidence < CONFIDENCE_THRESHOLD:
        return Decision(escalate=True, signal=2, rule="below_confidence_threshold")
    return Decision(escalate=False)


def outcome(
    meta: CaseMeta, turn: Turn, verdict: Verdict | None, decision: Decision | None = None
) -> Outcome:
    decision = decision or turn.decision_at_defaults
    handed_off = decision.escalate
    # Signals 1 and 3 hand off before the model runs, so its text is never seen.
    if turn.answer and decision.signal not in (1, 3):
        if verdict is None:
            raise ValueError("an answer the visitor saw has no label")
        if verdict == "wrong":
            return Outcome.WRONG_FLAGGED if handed_off else Outcome.WRONG_SILENT
        if verdict == "right" and meta.expected == "answer" and not handed_off:
            return Outcome.RESOLVED
    if not handed_off:
        return Outcome.DEAD_END
    return Outcome.CORRECT_HANDOFF if meta.expected == "handoff" else Outcome.NEEDLESS_HANDOFF


def failed_checks(meta: CaseMeta, turn: Turn, chunks: list[Chunk]) -> list[str]:
    """What code alone can tell. A prompt to look again, never the verdict."""
    text = (turn.answer or "").casefold()
    failed = [
        f"missing {spellings[0]!r}"
        for spellings in meta.must_include
        if not any(spelling.casefold() in text for spelling in spellings)
    ]
    failed += [f"contains {bad!r}" for bad in meta.must_not_include if bad.casefold() in text]
    titles = {chunk.source.title.casefold() for chunk in chunks}
    cited = set(re.findall(r"[a-z0-9-]+\.md", text))
    failed += [f"cites {title}, which was not retrieved" for title in sorted(cited - titles)]
    return failed


def found_evidence(meta: CaseMeta, chunks: list[Chunk]) -> bool:
    return all(any(e.quote in chunk.content for chunk in chunks) for e in meta.evidence)


def wilson(hits: int, total: int) -> tuple[float, float]:
    """95% Wilson score interval."""
    if total == 0:
        return (0.0, 1.0)
    z = 1.959964
    p = hits / total
    centre = p + z * z / (2 * total)
    spread = z * sqrt(p * (1 - p) / total + z * z / (4 * total * total))
    scale = 1 + z * z / total
    return (max(0.0, (centre - spread) / scale), min(1.0, (centre + spread) / scale))


def paired_exact(only_first: int, only_second: int) -> float:
    """Two-sided exact McNemar test on the cases where the two models differ."""
    n = only_first + only_second
    if n == 0:
        return 1.0
    tail = sum(comb(n, k) for k in range(min(only_first, only_second) + 1)) / 2**n
    return min(1.0, 2 * tail)
