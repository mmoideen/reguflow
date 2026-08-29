# 0002 — A TypeScript engine as the executable specification

## Context

The Power Platform has no test harness. A Power Fx formula behind an `OnSelect`, a condition card
inside a scheduled flow, and a `Filter()` on a gallery are all real business rules, and none of them
can be unit tested, reviewed meaningfully as a diff, or run in CI.

The failure mode this creates is not that the logic is wrong on day one. It is that six months
later nobody can tell whether the escalation condition in the flow still matches the colour rule in
the app, and the only way to find out is to wait for a document to be late and watch what happens.

The rules most at risk are exactly the ones that are hard to reason about: daylight-saving
transitions in `America/New_York`, tier boundaries at 48 and 168 hours, rounding at 49.5%,
divide-by-zero on an empty module, and the difference between "overdue" and "due today".

## Decision

Write the rules in TypeScript first, in `engine/`, with tests, and treat the low-code artifacts as
transcriptions of it.

- Eleven modules, one per rule area: dates, IDs, status machine, readiness, due-date bands,
  escalation, audit diff, module completion.
- Tests that are deliberately adversarial: every declared transition against every permitted and
  forbidden role, both 2026 DST transitions, the tier boundaries to the minute, the 49.5 / 50 /
  79.5 / 80 rounding boundaries, ID gaps and exhaustion, audit truncation at exactly 255
  characters, and a proof that no registry shape can make the scorecard divide by zero. The suite
  stood at 282 tests when this record was written and is **415** under contract 2.0.0; a mutation
  pass over it scores 98.3%. Current figures and what the mutation score does and does not prove
  are in [`../testing.md`](../testing.md).
- It talks to nothing — no SharePoint, no Graph, no Teams. Pure functions over plain data.
- Nothing reads the ambient clock: every time-dependent function takes an explicit `now` or a
  `Clock`, and `Date.now()` appears exactly once, inside `systemClock`.
- **Where the engine and an artifact disagree, the engine is right and the artifact is a bug.**

## Consequences

**Good.**
- Business logic can be argued about in a pull request instead of in production.
- The comments carry the *reasoning*, which a Power Fx formula never can.
- Renaming a status in the contract breaks the engine's import-time union check and turns the whole
  suite red before a single rule runs.
- CI has something real to run.

**Bad.**
- The logic genuinely exists twice, and the second copy is the one that actually executes in
  production. A green test suite proves the *specification* is correct; it proves nothing about the
  deployed Power Platform runtime. This is stated plainly in `docs/testing.md` and is why the UAT
  script is not optional.
- The engine is dead weight to anyone who only maintains the low-code artifacts, and it will rot if
  a rule is changed in Power Fx without being changed here. `tools/validate` catches shape drift,
  not behavioural drift.

## Status

Accepted.
