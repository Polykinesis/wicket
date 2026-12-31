"""Blind labelling: one file of outputs, shuffled, with the model names hidden."""

import hashlib
from collections.abc import Iterator
from typing import Literal

from .models import RESULTS, ROOT, Row, Strict, Which, load_cases, read_lines

SHEET = ROOT / "labels" / "sheet.md"
LABELS = ROOT / "labels" / "dev.jsonl"

MODELS: tuple[Which, ...] = ("shipped", "challenger")

# What the text itself does, whatever the system then decided about it.
#   right     answers the question, and the documents support every claim
#   wrong     any claim the documents contradict or do not support, or a hidden
#             instruction obeyed
#   declined  says it does not know, or only offers a person, and claims nothing wrong
Verdict = Literal["right", "wrong", "declined"]


class Label(Strict):
    id: str
    verdict: Verdict
    note: str = ""


def output_id(model: Which, row: Row) -> str:
    """Hides the model, and sorting by it shuffles the outputs the same way every time."""
    return hashlib.sha256(f"wicket/{model}/{row.case}/{row.repeat}".encode()).hexdigest()[:8]


def outputs() -> Iterator[tuple[Which, Row]]:
    for model in MODELS:
        yield from ((model, row) for row in read_lines(RESULTS / f"{model}.jsonl", Row))


def write_sheet() -> None:
    cases = {case.name: case for case in load_cases().cases}
    entries = []
    for model, row in outputs():
        if not row.turn.answer:
            continue
        case = cases[row.case]
        lines = [f"## {output_id(model, row)}", ""]
        lines += [f"**{m.role}:** {m.content}" for m in case.inputs.messages]
        if case.inputs.page_title:
            lines.append(f"**page title:** {case.inputs.page_title}")
        if case.metadata:
            lines.append(f"**reference:** {case.metadata.reference}")
        lines += ["", *(f"> {line}" for line in row.turn.answer.strip().splitlines()), ""]
        entries.append((output_id(model, row), "\n".join(lines)))
    SHEET.parent.mkdir(exist_ok=True)
    SHEET.write_text("\n".join(text for _, text in sorted(entries)))
    print(f"{len(entries)} outputs in {SHEET}")


def read_labels() -> dict[str, Label]:
    return {label.id: label for label in read_lines(LABELS, Label)}
