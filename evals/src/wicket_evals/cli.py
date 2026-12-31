"""Commands, in the order they are run. Only the first three touch a paid service.

seed      index corpus/ (once, and again when a document changes)
retrieve  one search per case, saved to results/passages.jsonl
run       the reply loop on those saved passages, saved to results/<model>.jsonl
sheet     every output in one shuffled file with the model names hidden, for labelling
report    outcomes and intervals from the labels, written to results/report.md
"""

import argparse
import asyncio
from collections.abc import Coroutine, Iterable
from pathlib import Path

from pydantic import BaseModel

from .labels import write_sheet
from .models import (
    CORPUS,
    RESULTS,
    CaseInput,
    Passages,
    Row,
    Which,
    load_cases,
    read_lines,
)
from .report import write_report
from .worker import Worker, connect

PASSAGES = RESULTS / "passages.jsonl"
REPEATS = 3
ATTEMPTS = 3
LOST = {"unavailable", "rate_limited"}


async def seed() -> None:
    async with connect() as client:
        worker = Worker(client)
        await asyncio.gather(*(worker.index(document) for document in sorted(CORPUS.glob("*.md"))))


async def finish[T: BaseModel](jobs: Iterable[Coroutine[None, None, T]], path: Path) -> None:
    """Appends each result as it lands. A failed job costs only itself: run again to resume."""
    limit = asyncio.Semaphore(6)
    path.parent.mkdir(exist_ok=True)

    async def save(job: Coroutine[None, None, T]) -> None:
        async with limit:
            row = await job
        with path.open("a") as file:
            file.write(row.model_dump_json(by_alias=True) + "\n")

    results = await asyncio.gather(*(save(job) for job in jobs), return_exceptions=True)
    if failed := [error for error in results if error]:
        raise SystemExit(f"{len(failed)} failed, run this again: {failed[0]!r}")


async def retrieve() -> None:
    saved = {row.case for row in read_lines(PASSAGES, Passages)}
    async with connect() as client:
        worker = Worker(client)
        await finish(
            (
                worker.search(case.name or "", case.inputs)
                for case in load_cases().cases
                if case.name not in saved
            ),
            PASSAGES,
        )


async def run(model: Which) -> None:
    path = RESULTS / f"{model}.jsonl"
    saved = {(row.case, row.repeat) for row in read_lines(path, Row)}
    passages = {row.case: row.chunks for row in read_lines(PASSAGES, Passages)}
    async with connect() as client:
        worker = Worker(client)

        async def one(name: str, inputs: CaseInput, repeat: int) -> Row:
            attempts = 0
            while True:
                attempts += 1
                turn = await worker.turn(model, inputs, passages[name])
                # The call never reached the model, or was cut off on the way back.
                # Not an answer to score, but counted, because visitors meet it too.
                lost = turn.generation_error and turn.generation_error.kind in LOST
                if not lost or attempts == ATTEMPTS:
                    break
            return Row(case=name, repeat=repeat, attempts=attempts, turn=turn)

        await finish(
            (
                one(case.name or "", case.inputs, repeat)
                for repeat in range(1, REPEATS + 1)
                for case in load_cases().cases
                if (case.name, repeat) not in saved
            ),
            path,
        )


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("seed", "retrieve", "sheet", "report"):
        commands.add_parser(name)
    commands.add_parser("run").add_argument("model", choices=["shipped", "challenger"])
    args = parser.parse_args()

    match args.command:
        case "seed":
            asyncio.run(seed())
        case "retrieve":
            asyncio.run(retrieve())
        case "run":
            asyncio.run(run(args.model))
        case "sheet":
            write_sheet()
        case "report":
            write_report()
