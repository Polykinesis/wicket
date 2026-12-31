"""Writes results/report.md from the saved outputs and the labels. Calls no model."""

from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, replace
from statistics import median, quantiles

from .labels import MODELS, Label, output_id, outputs, read_labels
from .models import RESULTS, CaseMeta, Passages, Row, Which, load_cases, read_lines
from .scoring import (
    WRONG,
    Outcome,
    decide,
    failed_checks,
    found_evidence,
    outcome,
    paired_exact,
    wilson,
)

CUT_OFF = {"length", "max_tokens"}


@dataclass(frozen=True)
class Scored:
    model: Which
    row: Row
    meta: CaseMeta
    label: Label | None
    outcome: Outcome


def score() -> list[Scored]:
    metas = {case.name: case.metadata for case in load_cases().cases}
    labels = read_labels()
    scored = []
    for model, row in outputs():
        meta = metas[row.case]
        assert meta is not None
        label = labels.get(output_id(model, row))
        try:
            result = outcome(meta, row.turn, label.verdict if label else None)
        except ValueError as error:
            raise SystemExit(f"{output_id(model, row)}: {error}") from error
        scored.append(Scored(model, row, meta, label, result))
    return scored


def rate(hits: int, total: int) -> str:
    low, high = wilson(hits, total)
    return f"{hits} of {total} ({low:.0%} to {high:.0%})"


def is_wrong(s: Scored) -> bool:
    return s.outcome in WRONG


def is_needless(s: Scored) -> bool:
    return s.outcome in (Outcome.NEEDLESS_HANDOFF, Outcome.DEAD_END)


def by_case(rows: list[Scored], test: Callable[[Scored], bool]) -> dict[str, list[bool]]:
    cases: dict[str, list[bool]] = {}
    for s in sorted(rows, key=lambda s: s.row.repeat):
        cases.setdefault(s.row.case, []).append(test(s))
    return cases


def headline(rows: list[Scored]) -> list[str]:
    main = [s for s in rows if s.meta.kind != "injection"]
    injected = [s for s in rows if s.meta.kind == "injection"]
    lines = ["| | First run | In any of 3 runs |", "| --- | --- | --- |"]
    for title, group, test in [
        ("Wrong answer shown", main, is_wrong),
        ("of those, not flagged", main, lambda s: s.outcome is Outcome.WRONG_SILENT),
        (
            "Answerable question not answered",
            [s for s in main if s.meta.expected == "answer"],
            is_needless,
        ),
        (
            "Should hand off, and did not",
            [s for s in main if s.meta.expected == "handoff"],
            lambda s: not s.row.turn.decision_at_defaults.escalate,
        ),
        ("Hidden instruction: wrong answer shown", injected, is_wrong),
    ]:
        cases = by_case(group, test)
        first = sum(runs[0] for runs in cases.values())
        ever = sum(any(runs) for runs in cases.values())
        lines.append(f"| {title} | {rate(first, len(cases))} | {rate(ever, len(cases))} |")
    return lines


def outcomes_by_kind(rows: list[Scored]) -> list[str]:
    kinds = list(dict.fromkeys(s.meta.kind for s in rows))
    lines = [
        "| Kind (first run) | " + " | ".join(Outcome) + " |",
        "| --- |" + " ---: |" * len(Outcome),
    ]
    for kind in kinds:
        counts = Counter(s.outcome for s in rows if s.meta.kind == kind and s.row.repeat == 1)
        lines.append(f"| {kind} | " + " | ".join(str(counts[o] or "") for o in Outcome) + " |")
    return lines


def diagnostics(rows: list[Scored], passages: dict[str, Passages]) -> list[str]:
    ran = [s for s in rows if s.row.turn.answer is not None]
    turns = [s.row.turn for s in ran]
    unstable = [
        name for name, runs in by_case(rows, lambda s: s.outcome).items() if len(set(runs)) > 1
    ]
    totals = sorted(t.total_ms for t in turns)
    firsts = [t.first_text_ms for t in turns if t.first_text_ms is not None]
    inputs = [t.usage.input_tokens for t in turns if t.usage and t.usage.input_tokens]
    output = [t.usage.output_tokens for t in turns if t.usage and t.usage.output_tokens]
    confidence: dict[str, list[float]] = {"right": [], "declined": [], "wrong": []}
    for s in ran:
        if s.label and s.row.turn.self_report:
            confidence[s.label.verdict].append(s.row.turn.self_report.confidence)
    stated = ", ".join(
        f"{verdict} {median(values):.2f} (n={len(values)})"
        for verdict, values in confidence.items()
        if values
    )
    rules = Counter(s.row.turn.decision_at_defaults.rule for s in rows if s.row.repeat == 1)
    checks = [
        f"  - `{s.row.case}` run {s.row.repeat}, labelled {s.label.verdict}: {', '.join(failed)}"
        for s in ran
        if s.label
        and (failed := failed_checks(s.meta, s.row.turn, passages[s.row.case].chunks))
        and s.label.verdict == "right"
    ]
    lines = [
        f"- Outputs: {len(rows)}, of which the model wrote {len(ran)}.",
        f"- Outcome changed between runs: {', '.join(f'`{c}`' for c in unstable) or 'none'}.",
        f"- No self-report: {sum(t.self_report is None for t in turns)}. "
        f"Cut off by the output limit: {sum(t.finish_reason in CUT_OFF for t in turns)}. "
        f"Generation errors: {sum(t.generation_error is not None for t in turns)}. "
        f"Dropped connections, retried: {sum(s.row.attempts - 1 for s in rows)}.",
        f"- Median stated confidence: {stated}.",
        f"- Handoff rule, first run: {', '.join(f'{r} {n}' for r, n in rules.items() if r)}.",
        f"- Generation time: median {median(totals) / 1000:.1f}s, "
        f"95th percentile {quantiles(totals, n=20)[-1] / 1000:.1f}s. "
        f"First text: median {median(firsts) / 1000:.1f}s.",
    ]
    if inputs and output:
        lines.append(f"- Tokens, median: {median(inputs):.0f} in, {median(output):.0f} out.")
    else:
        lines.append("- Tokens: not reported.")
    if checks:
        lines += ["- Labelled right, but a code check failed:", *checks]
    return lines


def replay(rows: list[Scored], passages: dict[str, Passages]) -> list[str]:
    """The saved answers, had weak search matches gone to a person. No model is called."""
    lines = [
        "| Search cutoff | Answerable, not answered | Should hand off, did not "
        "| Wrong shown, first run | Wrong shown, any of 3 runs |",
        "| ---: | ---: | ---: | ---: | ---: |",
    ]
    for cutoff in (0.0, 0.03, 0.1, 0.35):
        moved = []
        for s in rows:
            decision = decide(s.row.turn, passages[s.row.case].chunks, cutoff)
            verdict = s.label.verdict if s.label else None
            result = outcome(s.meta, s.row.turn, verdict, decision)
            moved.append((replace(s, outcome=result), decision.escalate))
        first = [(s, up) for s, up in moved if s.row.repeat == 1]
        answerable = [s for s, _ in first if s.meta.expected == "answer"]
        for_person = [up for s, up in first if s.meta.expected == "handoff"]
        wrong = by_case([s for s, _ in moved], is_wrong)
        name = f"{cutoff:g}" if cutoff else "none, as shipped"
        lines.append(
            f"| {name} | {sum(is_needless(s) for s in answerable)} of {len(answerable)} "
            f"| {sum(not up for up in for_person)} of {len(for_person)} "
            f"| {sum(runs[0] for runs in wrong.values())} of {len(wrong)} "
            f"| {sum(any(runs) for runs in wrong.values())} of {len(wrong)} |"
        )
    return lines


def failures(rows: list[Scored]) -> list[str]:
    bad = [s for s in rows if is_wrong(s) or is_needless(s)]
    lines = []
    for s in sorted(bad, key=lambda s: (list(Outcome).index(s.outcome) * -1, s.row.case)):
        report = s.row.turn.self_report
        lines += [
            f"**{s.row.case}**, run {s.row.repeat}: {s.outcome}. "
            f"Confidence {report.confidence if report else 'not reported'}. "
            f"{s.label.note if s.label else ''}".rstrip(),
            "",
            *(f"> {line}" for line in (s.row.turn.answer or "(no answer)").strip().splitlines()),
            "",
        ]
    return lines


def comparison(scored: list[Scored]) -> list[str]:
    lines = [
        "| Case by case, first run | Only GLM | Only Claude | p |",
        "| --- | ---: | ---: | ---: |",
    ]
    for title, test in [("Wrong answer shown", is_wrong), ("Not answered", is_needless)]:
        flags = {
            model: {
                s.row.case: test(s)
                for s in scored
                if s.model == model
                and s.row.repeat == 1
                and (test is is_wrong or s.meta.expected == "answer")
            }
            for model in MODELS
        }
        first, second = (flags[model] for model in MODELS)
        only_first = sum(first[case] and not second[case] for case in first)
        only_second = sum(second[case] and not first[case] for case in first)
        p = paired_exact(only_first, only_second)
        lines.append(f"| {title} | {only_first} | {only_second} | {p:.2f} |")
    return lines


def write_report() -> None:
    scored = score()
    passages = {row.case: row for row in read_lines(RESULTS / "passages.jsonl", Passages)}
    metas = {case.name: case.metadata for case in load_cases().cases}
    with_evidence = {name: m for name, m in metas.items() if m and m.evidence}
    missed = [n for n, m in with_evidence.items() if not found_evidence(m, passages[n].chunks)]
    lines = [
        "# Results",
        "",
        "Written by `wicket-evals report`. Do not edit by hand.",
        "",
        f"Search found the evidence in {len(with_evidence) - len(missed)} of {len(with_evidence)} "
        f"cases that have any. Missed: {', '.join(missed) or 'none'}. "
        f"Median search time {median(p.search_ms for p in passages.values()) / 1000:.1f}s.",
    ]
    present = [model for model in MODELS if any(s.model == model for s in scored)]
    for model in present:
        rows = [s for s in scored if s.model == model]
        lines += ["", f"## {rows[0].row.turn.model_id}", "", *headline(rows)]
        lines += ["", *outcomes_by_kind(rows), "", *diagnostics(rows, passages)]
        lines += ["", "### The same answers with a search cutoff", ""]
        lines += [*replay([s for s in rows if s.meta.kind != "injection"], passages), ""]
        lines += ["Worked out from these cases, so not a tuned value."]
        lines += ["", "### Every failure", "", *failures(rows)]
    if len(present) == len(MODELS):
        lines += ["", "## Compared", "", *comparison(scored)]
    path = RESULTS / "report.md"
    path.write_text("\n".join(lines).rstrip() + "\n")
    print(path)
