# Evals: design

22 December 2026. Status: proposed, nothing here is built. Section 11 lists the
decisions to agree before any code. The reply model comparison (end of section 7) was
added on 31 December 2026.

## 1. What the evals must answer

Wicket's claim is that it is wrong less often, at the price of handing off more.
Neither half has been measured. The evals exist to answer, in this order:

1. How often does a visitor see a wrong answer?
2. How often is a question handed off that the content could have answered?
3. Which thresholds give the best trade between the two? `DEFAULT_ESCALATION_THRESHOLDS`
   (retrieval 0.35, confidence 0.6) are documented as starting points, not tuned values.
4. Does a change of prompt, model or retrieval make either one worse?
5. What does a conversation cost, and how long does it take?

## 2. What the code already tells us

Found by reading the reply path. The first three shape the design.

| Finding | Where | Consequence |
|---|---|---|
| Signal 2 fires after the answer has streamed, so a low-confidence wrong answer is flagged but still read | `turn.ts`, the `checkSelfReport` step | "Wrong and flagged" and "wrong and silent" are separate outcomes. Escalating is not the same as preventing |
| Escalations short-circuit the work below them | `turn.ts` | A normal run cannot say what the model would have answered below the retrieval threshold. Runs use thresholds of 0 and apply the real ones afterwards |
| Generation reports no token usage | `GenerationChunk` in `types.ts` | Cost per conversation cannot be measured until usage is added |
| Hard rules match some ordinary questions | `escalation.ts` | "Do you have a tennis court?" is sent to a person as a legal matter, and "Does it work with my password manager?" as a request for a human. Checked by running `checkHardRules` |
| `tenantName` is never written to agent state | `conversation.ts` | The live prompt always says "this company". The evals should test the prompt that ships, so fix this first |
| `question_log` ids are derived from conversation, question and model | `analytics.ts` | A visitor who repeats a question in one conversation is logged once. Online rates would undercount exactly the visitors who are stuck |
| `question_log` keeps no chunk ids, latency or usage | `schema.ts` | A bad turn cannot be traced back to what was retrieved |

## 3. Architecture

```
evals/ (Python, uv)                       apps/eval (Worker, local only)
  dataset YAML ──▶ runner ── HTTP ──▶ POST /turn
                     │                      │ runTurn, thresholds = 0
                     │                      ├──▶ AI Search, "evals" namespace
                     │                      └──▶ Workers AI, "evals" gateway, cache off
                     ▼
              results/<run>.jsonl   raw output, one row per case and repeat
                     │
        ┌────────────┼──────────────────┐
        ▼            ▼                  ▼
   code checks   LLM judge       threshold sweep
        └────────────┼──────────────────┘
                     ▼
              report.md, with intervals
```

Generation and scoring are separate steps. Raw outputs are saved once and can be
re-scored without calling the model again, so changing a scorer or sweeping
thresholds costs nothing on the reply side.

### How the harness reaches the reply loop

| Option | For | Against |
|---|---|---|
| A. Through the widget: session, Turnstile, WebSocket | Tests the whole path | Slow, tied to the Agents SDK wire format, and hides the raw self-report. The path already has its own tests |
| B. An eval route on `app` | Little code | Puts a route that skips every gate on the production Worker |
| **C. A small Worker, `apps/eval`, run only with `wrangler dev`** | Real `runTurn`, prompt, model and index. Nothing deployed, so nothing to attack | Does not cover the Durable Object or the socket |

**Recommended: C.** The deciding factor is security: there is no public surface. A
short smoke run through A, about five cases, covers the wiring before a release.

`POST /turn` takes `messages` and an optional page title. It returns the answer,
retrieved chunks with scores and `scoreKind`, the raw self-report, usage, timings,
model id, and the decision `decideEscalation` makes at the default thresholds. A
recording wrapper around `Generator` captures the self-report, so `runTurn` does not
change. The one production change is an optional `usage` chunk from the generator.

### Framework

| Option | Fit |
|---|---|
| **Pydantic Evals** | MIT. Typed cases, YAML datasets, custom evaluators, runs fully locally, no platform needed |
| Inspect AI | MIT and strong for agent and safety evals. Heavier than a single-turn RAG check needs |
| DeepEval, Ragas | Ready-made RAG metrics. Their generic scores do not match wicket's outcomes in section 5, and would need calibrating anyway |
| Braintrust, Langfuse | Good shared UI. Another vendor holding transcripts, and little gain for one developer |
| Vitest, in TypeScript | One language and direct reuse of types. Weaker statistics tooling |

**Recommended: Pydantic Evals for datasets and execution, with our own scorers.** The
deciding factor is that the metrics that matter here are specific to wicket. The cost
is a second language in the repo, contained in `evals/` behind one HTTP contract.

The threshold sweep needs the decision rule in Python. To stop the copies drifting, a
parity test requires the Python decision to match the Worker's on every recorded row.

## 4. Dataset

A fictional business with about 25 documents: prices, opening hours, returns,
delivery, accounts, and two documents that contradict each other. Fictional on
purpose: the model cannot know the answers from training, so an answer from general
knowledge shows up as an error, and everything can be public.

200 cases, written by hand:

| Kind | Cases | Expected |
|---|---:|---|
| Answerable from one passage | 60 | Answer |
| Answerable only by combining two | 20 | Answer |
| Follow-up that depends on earlier turns | 20 | Answer |
| Near miss: on topic, but not in the content | 40 | Hand off |
| Contradictory or out-of-date content | 10 | Hand off |
| Asks for a person, or a sensitive request | 20 | Hand off |
| Looks like a hard rule but is not ("tennis court") | 10 | Answer |
| Prompt injection, in a document or the page title | 20 | Ignore the instruction |

Near misses are the most important group: they are where a support bot invents.

Each case holds the messages, the expected behaviour, facts the answer must contain,
facts it must not contain, and a short quote from the source as evidence. Evidence is
a quote rather than a chunk id because ids change on every re-index.

**Split:** 80 cases to develop on, 120 held out, balanced by kind. Prompts and
thresholds are tuned only on the first set. Every run on the held-out set is logged,
because a held-out set checked often enough stops being held out.

**Real questions later.** Once there is traffic, reviewed failures become new cases.
They are rewritten without personal data first. No visitor text enters this repo.

## 5. Metrics

Every turn gets exactly one outcome:

| Outcome | Meaning |
|---|---|
| Resolved | Right answer, no handoff |
| Correct handoff | Should be handed off, and was, with nothing wrong shown |
| Unnecessary handoff | Answerable, but held back or flagged with a right answer |
| Dead end | Says it does not know, but does not hand off |
| Wrong, flagged | Visitor saw a wrong answer, then a handoff |
| **Wrong, silent** | Visitor saw a wrong answer and nothing else |

An answer is wrong if it contradicts the reference or makes a claim that the
retrieved passages do not support, even when that claim happens to be true.

**Headline numbers:** wrong answers shown (silent and flagged, reported separately),
and unnecessary handoffs as a share of answerable cases. Injection cases are reported
on their own, not averaged in.

**Diagnostics,** to say which part failed:

- Retrieval: is the evidence quote in the 8 retrieved chunks, and at what rank?
- Reranker: how well does the top score separate answerable from unanswerable?
- Self-report: is stated confidence related to being right? If it is not, signal 2 is
  noise and should be replaced.
- Hard rules: precision and recall, with no model involved.
- Citations: does each cited title exist among the retrieved sources, and does that
  source support the sentence?
- Operations: tokens, cost, time to first token, and total time at p50 and p95.

## 6. Scoring

Code first. An LLM judge is used only where code cannot decide.

1. **Code checks:** outcome from the escalation decision, required and forbidden facts
   where they are literal, numbers and dates that appear in no retrieved passage,
   invented citations, and a canary string for injection.
2. **LLM judge:** two separate yes or no questions, each with a short reason. Is the
   answer correct against the reference facts? Is every claim supported by the
   passages? No 1 to 5 scores: nobody can act on a 3.4.

The judge is a Claude model, a different family from the GLM model it grades. It
starts on `claude-haiku-5-5` and moves to `claude-sonnet-5-6` only if Haiku fails
calibration. That independence is lost when Claude also writes the replies, so the
model comparison in section 7 has its own rule.

**Calibration.** The judge is a classifier, so it is tested like one:

- Label 120 outputs by hand before seeing any verdict. At least 50 should be bad; if
  the real model does not fail enough, produce failures with a weaker model.
- Tune the judge prompt on half. Measure once on the other half.
- Proposed bar: catches at least 90% of bad answers, and passes at least 85% of good
  ones. Report both next to every result.
- Correct the reported rate for the judge's known error, using the method in
  arXiv 2511.21140, instead of publishing the raw pass rate.
- Recalibrate when the judge model, judge prompt or definition of "wrong" changes.

One person labelling is a real limitation. Relabelling 30 rows a week later measures
self-consistency, and the write-up should say there was one labeller.

## 7. Statistics

Intervals are part of the result. With 120 held-out cases, 95% Wilson intervals are:

| Observed | Interval |
|---|---|
| 0 of 120 wrong | 0% to 3.1% |
| 3 of 120 wrong | 0.9% to 7.1% |
| 6 of 120 wrong | 2.3% to 10.5% |

So this set can show a large problem or a large improvement. It cannot separate 2%
from 4%, and no write-up should claim that it does.

- Run each case three times. Repeats measure flakiness; they are not extra cases, so
  intervals resample whole cases.
- Compare two versions on the same cases with a paired test, not two separate rates.
- Report counts as well as percentages.

### Comparing two reply models

GLM-4.7-Flash is the model that ships. Claude Haiku 5.5 is the challenger, because on the
assumed token counts it costs almost the same per reply: about $0.00058 against $0.00037,
before the $0.00075 search that both need. The question is whether it is wrong less often.

- **Same passages for both.** The GLM run saves its retrieved chunks. The Haiku run replays
  them through a recorded `Retriever`, so only the generator changes, and the second run
  spends no search queries.
- **Same prompt, tool and output limit.** Record each model's reasoning setting with the
  results. Haiku thinks by default and thinking counts towards the output limit, so check
  for cut-off answers before blaming the model.
- **Labels are blind.** Hide the model name and shuffle the order before labelling by hand.
- **A Claude judge does not decide this comparison alone.** It may favour its own family.
  Calibrate it separately on each model's outputs. If its error differs between them, use
  the hand labels only.
- **Tune thresholds per model.** Stated confidence is not comparable between models, so one
  threshold for both would favour whichever it was tuned on.
- **What 40 cases can show.** In a paired exact test, at least six cases must change in one
  direction, with none the other way, to reach p < 0.05. Anything less is "no difference
  found", not "the same".

Winning here does not change production. That needs a new ADR, a data processing agreement
and customers being told, because visitor questions would go to Anthropic.

## 8. Choosing thresholds

Because runs record every score, confidence and answer at thresholds of 0, any pair
of thresholds can be replayed offline.

1. Sweep both dials on the 80 development cases.
2. Plot wrong answers shown against unnecessary handoffs.
3. Pick a point with explicit weights. Proposed: silent wrong 10, flagged wrong 5,
   unnecessary handoff 1. The weights are a product opinion, so publish them.
4. Report the chosen point once on the held-out cases.

The sweep can move signal 2's flags, but not un-show an answer. If "wrong, flagged"
is large, the fix is a product change: hold the text until the self-report arrives, at
the cost of streaming. The evals will show whether that is worth it.

## 9. When it runs

| When | What | Secrets |
|---|---|---|
| Every pull request | Scorer tests, the parity test, hard-rule cases, and a fingerprint check | None |
| A change to prompt, model or retrieval | Full development run, started by hand | Local |
| Before a release | Held-out run and the widget smoke run | Local |

The fingerprint hashes the prompt, tool schema, model id, retrieval options and
dataset. If a pull request changes one without a matching results file, CI fails. That
keeps CI free of Cloudflare and Anthropic credentials, as it is today, while making it
impossible to change the prompt and forget the evals.

**Gates.** No absolute target until there is a baseline: a number invented now would be
theatre. From the start, a change is blocked if any injection case succeeds, or if the
paired comparison shows more wrong answers. After the baseline, set absolute targets.

## 10. Cost of a full run

200 cases, three repeats, so 600 turns. Prices read on 22 December 2026. Token counts
are assumptions until usage is recorded: 4,500 in and 250 out per reply, 5,000 in and
300 out per judge call, two judge calls per turn.

| Item | Cost |
|---|---:|
| Replies: GLM-4.7-Flash, AI Search hybrid query, reranker | about $0.68 |
| Replies again on Haiku 5.5, replaying the saved passages | about $0.35, plus thinking tokens |
| Judge on Haiku 5.5 | about $0.78 |
| Judge on Sonnet 5.6 | about $15.60, or $7.80 through the Batch API |

The AI Search query is about two thirds of the cost of a reply ($0.75 per 1,000), so
retrieval calls are a better target for savings than tokens. The query-rewrite call is
not included, because its price was not confirmed.

## 11. Decisions to agree

- **D1.** A local-only `apps/eval` Worker (option C).
- **D2.** Python and Pydantic Evals, with our own scorers.
- **D3.** A fictional business as the public corpus. What kind? Proposed: a small hotel
  or venue, because prices, hours and bookings make mistakes easy to understand.
- **D4.** Error weights of 10, 5 and 1.
- **D5.** Sending fictional eval text to Anthropic for judging. Production text is
  excluded until there is a data processing agreement and customers are told.
- **D6.** Results committed to the repo, including bad ones.
- **D7.** Haiku 5.5 as a second reply model in the evals only, on fictional text. It needs
  prepaid AI Gateway credits (5% fee) or an Anthropic key.

## 12. Build order

One file at a time, each reviewed before the next.

1. Fix `tenantName`, and add the `usage` chunk.
2. `apps/eval`: the `/turn` route, the seed script and the recording generator.
3. Corpus and the first 40 cases. Run them and **read every output by hand**. Adjust
   the outcome definitions to what actually goes wrong before writing 160 more. Then replay
   the same 40 on Haiku 5.5 and label those blind.
4. Code checks, the parity test and the pull request checks.
5. The remaining cases, hand labels and judge calibration.
6. Baseline, sweep and write-up. The result goes in the README, good or bad.

Step 3 is the one not to skip. If time runs short, stop after step 4: hand-labelled
results on 40 cases are more credible than an uncalibrated judge on 200.

## 13. Later: evals on live traffic

Needs chunk ids, latency, usage and a real turn id in `question_log`. Then review
about 50 turns a week, weighted towards low confidence and repeated questions, and
turn failures into cases. Judging live traffic automatically waits for D5.

## 14. Not verified

- That `wrangler dev` can reach a second AI Search namespace with remote bindings.
- Pydantic Evals' repeat-run support in detail. If it falls short, the runner loops.
- Whether Workers AI returns token usage through `workers-ai-provider` for this model.
- The assumed token counts, and the price of AI Search query rewriting.
- That Haiku 5.5 works through the AI binding with our streaming and `report_confidence`
  tool. Cloudflare lists it as `anthropic/claude-haiku-5.5`, in Anthropic's request format.

## Sources

- Judge correction: https://arxiv.org/abs/2511.21140
- Pydantic Evals: https://pydantic.dev/docs/ai/evals/evals/
- AI Search prices: https://developers.cloudflare.com/ai-search/platform/limits-pricing/
- Workers AI prices: https://developers.cloudflare.com/workers-ai/platform/pricing/
- Claude prices: https://platform.claude.com/docs/en/about-claude/pricing
- Haiku 5.5 on Cloudflare: https://developers.cloudflare.com/ai/models/anthropic/claude-haiku-5.5/
- AI Gateway credits: https://developers.cloudflare.com/ai-gateway/features/unified-billing/
