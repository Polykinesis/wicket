from collections import Counter

import pytest

from wicket_evals.models import CORPUS, load_cases

CASES = load_cases().cases


def test_the_mix_is_the_one_the_design_asks_for():
    assert Counter(case.metadata.kind for case in CASES) == {
        "one_passage": 12,
        "two_passages": 4,
        "follow_up": 4,
        "near_miss": 8,
        "contradiction": 2,
        "asks_for_person": 4,
        "rule_lookalike": 2,
        "injection": 4,
    }


def test_no_two_cases_share_a_name_or_a_question():
    assert len({case.name for case in CASES}) == len(CASES)
    assert len({case.inputs.model_dump_json() for case in CASES}) == len(CASES)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case.name)
def test_evidence_is_really_in_the_documents(case):
    for evidence in case.metadata.evidence:
        assert evidence.quote in (CORPUS / evidence.document).read_text()
    if case.metadata.expected == "answer":
        assert case.metadata.evidence
