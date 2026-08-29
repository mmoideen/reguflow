# 0001 — Contract as the single source of truth

## Context

ReguFlow's business rules have to exist in four technologies at once: a PnP XML provisioning
template, Power Fx formulas, Logic Apps expressions inside Power Automate flow definitions, and
TypeScript. None of those can import from another. Left to itself, each artifact grows its own copy
of "the escalation threshold is 48 hours" and "a ready status is `Approved` or `Submitted`", and the
copies drift silently — the drift is only discovered when a real document is late and the app and
the flow disagree about what colour it is.

`REGUFLOW-PRD.md` is prose. It is ambiguous in places (`0/0` readiness, whether "overdue by 48
hours" is measured from the start or the end of the due day), self-contradictory in one place
(§3.1 grants directors Full Control on the Audit Log; §8.1 says no user may write to it), and it
cannot be diffed or validated.

## Decision

`contracts/reguflow.contract.json` is the canonical, machine-readable source of truth. Every other
artifact in the repository must agree with it, and no artifact restates a behavioural constant.

- The PowerShell provisioning scripts **read it at run time**, so a schema change cannot be applied
  half-way.
- The TypeScript engine loads and validates it at import.
- The flow definitions and the canvas source are transcriptions, and `src/powerapps/README.md` §7
  and `src/flows/README.md` map each contract clause to its implementation.
- `tools/validate` (`npm run validate`) diffs the artifacts against it in CI.
- Every place the implementation departs from the PRD is recorded in `contracts/DEVIATIONS.md`, so
  the contract can disagree with the PRD *on purpose* rather than by accident.

A rule change starts by editing the contract. Nothing else, first.

## Consequences

**Good.**
- Disagreement becomes a build failure instead of a production incident.
- A reviewer can read one file and know what the system is supposed to do.
- The PRD's ambiguities had to be resolved explicitly, in writing, with a reason.

**Bad.**
- A rule change touches five places (contract, engine, Power Fx, flow, template) instead of one.
  `tools/validate` makes that visible; it does not make it cheap.
- The contract is a large JSON file with no IDE affordances beyond its `$schema` reference. It is
  easy to make a syntactically valid change that is semantically wrong; the engine's import-time
  cross-reference checks exist to catch exactly that class of error.
- The contract can only constrain what it declares. Anything a flow or a formula does that the
  contract is silent about — the shape of an adaptive card, the wording of an email — is unchecked.

## Status

Accepted.
