# 0014 — The escalation reset is enforced server-side, in the Audit Logger

*Source: `contract.statusMachine.escalationResetStatuses` and its `escalationResetNote`. Extends
ADR [0007](0007-stateful-escalation-levels.md) and `contracts/DEVIATIONS.md` D-07.*

## Context

ADR 0007 made escalation idempotent by storing the highest tier already notified in
`EscalationLevel` on the registry row, and acting only when the computed tier **strictly exceeds**
it. That is what stops the director receiving the same email every morning for nine days.

The rule has a second half: the level must **reset to 0 when the document reaches a ready status**,
or the stored tier outlives the overdue episode it belongs to. And the contract is specific about
which statuses count — `escalationResetStatuses` is `["Approved", "Submitted"]`, both ready
statuses, not only the terminal one.

Review found two problems.

**The app implemented the wrong predicate.** The canvas screens reset on `IsTerminalStatus(target)`,
and `IsTerminalStatus` is `"Submitted"` alone. `Approved` did not reset. So:

- Any document that was ever overdue kept `EscalationLevel: 1` through approval. Its *next* overdue
  episode — after a reopen for a late CMC change, say — skipped the tier 1 owner nudge entirely and
  opened directly at the Regulatory Director at 48 hours.
- A document that reached tier 3 and was later reopened (`Approved → Draft` is a legal transition)
  **could never notify again at all**, because the computed tier can never exceed 3. Silently. With
  nothing in run history, because no run ever decided to act.

**Even the correct predicate would only have covered the app.** A Regulatory Associate holds
Contribute on the Document Registry and can set `Status` from the SharePoint list UI or the REST
API, bypassing every Power Fx formula in the product. The reset would hold for the well-behaved path
and fail for the one that bypasses the application layer — which is the path that matters, because
it is also the path the audit trail exists to catch.

`DailyReminder` cannot be the enforcer either: its query filters ready statuses **out**, so it never
sees the transition that should reset the level.

## Decision

Fix the predicate in the app — `ResetsEscalationLevel()`, named separately from `IsReadyStatus()` so
the rule is greppable and so `tools/validate` can compare it against
`statusMachine.escalationResetStatuses` — **and** enforce it server-side in `AuditLogger`.

`AuditLogger` triggers on every registry write, whoever made it, because it is the flow that must
see everything. It already walks each version transition to produce audit rows, so it has exactly
the old-versus-new pair the reset rule needs:

- `Condition_transition_into_ready` sets a run flag when a transition moved the document **into** a
  status in `escalationResetStatuses` **from** one that was not. Evaluated on the same version pair
  the audit rows were written from.
- `Condition_reset_escalation_level` then patches `EscalationLevel` to 0 if the row still carries a
  non-zero value.

Three properties make this safe rather than merely convenient:

1. **It converges.** The patch creates a new version, which re-triggers the flow once. That
   follow-up run finds no tracked-field change and no transition into a ready status, writes
   nothing, and stops. The watermark records the version read at the *start* of each run, so the
   bookkeeping version is walked exactly once.
2. **It emits no audit row.** `EscalationLevel` is not one of the eight `auditing.trackedFields`,
   and system bookkeeping does not belong in a seven-year FDA submission record — the same
   reasoning that moved the module-completion marker out of the Audit Log (ADR
   [0011](0011-system-state-as-a-separate-list.md)).
3. **It cannot cost an audit row.** The patch sits in its own `Try` / `Catch`. A failure lands in
   the `FailureLog` and is reported; the audit rows already written stand.

## Consequences

**Good.**
- The rule the whole escalation ladder depends on now holds regardless of which client made the
  write. That is the difference between a business rule and a UI convention.
- The failure it prevents was **silent in both directions** — an escalation that skipped a tier, and
  a document that could never escalate again — and neither would have produced an error anybody
  could have investigated.
- CI compares the app's reset predicate against the contract's reset set, so the two cannot drift
  apart again without failing the build.

**Bad.**
- **`AuditLogger` now writes to the list it is triggered by.** That is a real coupling, and it is
  the second such write (the email shadows in ADR [0013](0013-delegable-shadow-columns-for-person-fields.md)
  are the first). Both are self-limiting and both settle in one extra run, but the flow is no longer
  a pure reader and every future change to it has to keep that property.
- Extra registry writes and extra versions on the item, for a column nobody reads directly.
- The reset is now enforced by a flow, so **turning `AuditLogger` off turns the enforcement off**,
  along with the audit trail and the shadow-column maintenance. One flow being down costs more than
  it used to.
- The rule exists in three places — the contract, the engine, the app — and is *enforced* in a
  fourth. Anyone reading the Power Fx alone will conclude the app is the enforcer, which it is not.
- A hand-edit of `EscalationLevel` in SharePoint still suppresses or replays escalations with no
  audit trail of why, because the column remains untracked. That is unchanged from ADR 0007 and
  remains an accepted limitation.

## Status

Accepted.
