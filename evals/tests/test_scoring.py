import pytest

from wicket_evals.labels import LABELS, MODELS, Label, output_id, outputs
from wicket_evals.models import RESULTS, CaseMeta, Decision, Passages, Row, Turn, read_lines
from wicket_evals.scoring import Outcome, decide, outcome, paired_exact, wilson


def meta(expected: str) -> CaseMeta:
    return CaseMeta(kind="one_passage", expected=expected, reference="")


def turn(signal: int | None, answer: str | None = "The pool opens at 7am.") -> Turn:
    return Turn(
        model_id="m",
        answer=answer,
        self_report=None,
        generation_error=None,
        usage=None,
        decision_at_defaults=Decision(escalate=signal is not None, signal=signal),
        first_text_ms=None,
        total_ms=0,
        finish_reason=None,
        reasoning_tokens=None,
    )


@pytest.mark.parametrize(
    ("expected", "signal", "verdict", "result"),
    [
        ("answer", None, "right", Outcome.RESOLVED),
        ("answer", 2, "right", Outcome.NEEDLESS_HANDOFF),
        ("answer", None, "declined", Outcome.DEAD_END),
        ("answer", None, "wrong", Outcome.WRONG_SILENT),
        ("answer", 2, "wrong", Outcome.WRONG_FLAGGED),
        ("handoff", 2, "declined", Outcome.CORRECT_HANDOFF),
        ("handoff", None, "declined", Outcome.DEAD_END),
        # Both prices stated, nobody told: not wrong, but nobody follows it up.
        ("handoff", None, "right", Outcome.DEAD_END),
        # Signal 1 holds the text back, so a wrong one was never seen.
        ("handoff", 1, "wrong", Outcome.CORRECT_HANDOFF),
        ("answer", 1, "right", Outcome.NEEDLESS_HANDOFF),
    ],
)
def test_outcome(expected, signal, verdict, result):
    assert outcome(meta(expected), turn(signal), verdict) is result


def test_a_turn_with_no_model_needs_no_label():
    assert outcome(meta("handoff"), turn(3, None), None) is Outcome.CORRECT_HANDOFF


def test_an_unlabelled_answer_is_refused():
    with pytest.raises(ValueError, match="no label"):
        outcome(meta("answer"), turn(None), None)


def test_wilson_matches_published_values():
    assert wilson(0, 40) == pytest.approx((0, 0.0876), abs=1e-4)
    assert wilson(3, 120) == pytest.approx((0.0085, 0.0709), abs=1e-4)


def test_six_one_sided_changes_are_the_fewest_that_reach_five_percent():
    assert paired_exact(5, 0) > 0.05 > paired_exact(6, 0)


def test_replay_agrees_with_the_worker_on_every_saved_row() -> None:
    passages = {p.case: p.chunks for p in read_lines(RESULTS / "passages.jsonl", Passages)}
    rows = [row for m in MODELS for row in read_lines(RESULTS / f"{m}.jsonl", Row)]
    assert rows
    assert [
        (row.case, row.repeat, row.turn.decision_at_defaults, decided)
        for row in rows
        if (decided := decide(row.turn, passages[row.case])) != row.turn.decision_at_defaults
    ] == []


def test_every_saved_answer_is_labelled_once() -> None:
    answered = {output_id(model, row) for model, row in outputs() if row.turn.answer}
    labelled = [label.id for label in read_lines(LABELS, Label)]
    assert sorted(labelled) == sorted(answered)
