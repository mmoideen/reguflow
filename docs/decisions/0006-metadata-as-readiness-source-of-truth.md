# 0006 — Document metadata as the readiness source of truth

*Source: `REGUFLOW-PRD.md` §2.3, Decision 4.*

## Context

Readiness can be computed two ways: from the physical state of files in the document library
(does the file exist, is it final?), or from metadata in the Document Registry (what does the
`Status` column say?).

Scanning the library couples the readiness number to file mechanics. A document that is approved in
principle but still being formatted, repaginated or re-rendered for publishing would read as not
ready — which is not what a regulatory leader means by "ready".

## Decision

Readiness is computed **only** from `Document Registry.Status`. Nothing scans the `eCTD Documents`
library. `readinessScoring` in the contract defines it: `count(status in readyStatuses) /
count(all documents)`, where `readyStatuses` is `["Approved", "Submitted"]`, rounded half-up to
zero decimal places.

Two things the PRD left open had to be decided here:

1. **An empty module reports `notApplicable`** (DEVIATIONS D-08), not 0% and not 100%. `0/0` has no
   defensible reading. Scoring it 0% puts a permanent red bar on the executive dashboard for a
   module that may legitimately have no documents yet; scoring it 100% claims an empty module is
   submission-ready. On a readiness scorecard the second failure mode is the dangerous one. Empty
   modules are excluded from the overall score and from critical-path evaluation.
2. **The critical-path alert needs a submission target**, which the PRD's schema does not carry.
   The contract adds `SubmissionTargetDate` as a per-document override of a programme target, and a
   module is scored against the **earliest** effective target among its documents — earliest, not
   latest, because a module is at risk as soon as its most urgent document is. A module with no
   target anywhere raises no alert rather than assuming one.

## Consequences

**Good.**
- The scorecard updates the instant a status changes, with no file scan and no library read.
- "Approved in principle, still being formatted" is representable, which is what actually happens
  in the last weeks before a filing.
- Every division is guarded; no registry shape can produce `NaN`, and that is proved by test.
- The same rule appears identically in `ReadinessPercent()` (Power Fx, returns `Blank()`),
  `computeReadiness()` (engine), and `ModuleCompletion.flow.json` (an empty module is asserted never
  to be complete).

**Bad.**
- **The number is only as honest as the metadata.** A document marked `Approved` whose file was
  never uploaded scores as ready. Nothing in the system reconciles the two, and nothing detects the
  divergence. That is the accepted cost of the decoupling, and it makes the segregation-of-duties
  control on `QC Pending → Approved` (directors and IT admins only) load-bearing rather than
  procedural.
- The gauge zone is taken from the **rounded** percentage, so 49.5% displays as 50% and is
  therefore yellow, and raises no critical-path alert. Showing "50% ready" beside an alert saying
  the module is below 50% would read as a bug. This is a deliberate choice with a visible edge case.
- Deciding the programme target without a configuration list required an assumption: the app derives
  it from the registry and the Admin screen writes a chosen target through to every document in
  scope. If a configuration list is later added to the contract, only that one variable moves.

## Status

Accepted.
