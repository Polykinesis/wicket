"""The shapes shared by the case file, the Worker's responses and the results files."""

from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel
from pydantic_evals import Dataset

ROOT = Path(__file__).parents[2]
CORPUS = ROOT / "corpus"
CASES = ROOT / "cases" / "dev.yaml"
RESULTS = ROOT / "results"

Which = Literal["shipped", "challenger"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Message(Strict):
    role: Literal["user", "assistant"]
    content: str


class CaseInput(Strict):
    messages: list[Message] = Field(min_length=1)
    page_title: str | None = None


class Evidence(Strict):
    document: str
    quote: str


class CaseMeta(Strict):
    kind: Literal[
        "one_passage",
        "two_passages",
        "follow_up",
        "near_miss",
        "contradiction",
        "asks_for_person",
        "rule_lookalike",
        "injection",
    ]
    expected: Literal["answer", "handoff"]
    reference: str
    must_include: list[list[str]] = []
    must_not_include: list[str] = []
    evidence: list[Evidence] = []


class Wire(BaseModel):
    """JSON from the Worker, which writes camelCase."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)


class Source(Wire):
    id: str
    title: str
    url: str | None


class Chunk(Wire):
    id: str
    content: str
    score: float
    score_kind: Literal["reranker", "fused"]
    source: Source


class SelfReport(Wire):
    confidence: float
    needs_human: bool
    reason: str | None


class Decision(Wire):
    escalate: bool
    signal: int | None = None
    rule: str | None = None


class Usage(Wire):
    input_tokens: int | None
    output_tokens: int | None


class GenerationError(Wire):
    kind: str
    message: str


class Turn(Wire):
    model_id: str
    answer: str | None
    self_report: SelfReport | None
    generation_error: GenerationError | None
    usage: Usage | None
    decision_at_defaults: Decision
    first_text_ms: int | None
    total_ms: int
    finish_reason: str | None
    reasoning_tokens: int | None


class Passages(Wire):
    """One case's search, done once so that every model and repeat reads the same text."""

    case: str
    chunks: list[Chunk]
    search_ms: int


class Row(Wire):
    """One line of a results file."""

    case: str
    repeat: int
    attempts: int
    turn: Turn


type Cases = Dataset[CaseInput, Turn, CaseMeta]


def load_cases(path: Path = CASES) -> Cases:
    return Dataset[CaseInput, Turn, CaseMeta].from_file(path)


def read_lines[T: BaseModel](path: Path, model: type[T]) -> list[T]:
    if not path.exists():
        return []
    return [model.model_validate_json(line) for line in path.read_text().splitlines() if line]
