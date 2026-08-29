# ReguFlow rules engine

The executable specification of ReguFlow's business logic.

## Why this package exists

ReguFlow ships on the Power Platform: SharePoint lists, a Power Apps canvas app, and
Power Automate flows. That stack has no test harness. A Power Fx formula behind an
`OnSelect`, a condition card inside a scheduled flow, and a `Filter()` on a gallery are
all real business rules, and none of them can be unit tested, code reviewed as a diff, or
run in CI. The failure mode is not that the logic is wrong on day one; it is that six
months later nobody can tell whether the escalation condition in the flow still matches
the colour rule in the app, and the only way to find out is to wait for a document to be
late and watch what happens.

So the rules live here first, in TypeScript, with tests. This package is:

- **The reference implementation.** Every rule the Power Platform artifacts implement is
  implemented here too. Where they disagree, this package is right and the artifact is a
  bug.
- **What CI actually runs.** `npm test` and `npm run typecheck` are the only executable
  checks in the repository that exercise business logic rather than schema shape.
- **A specification a human can read.** The comments explain *why* a rule is the way it
  is, which is the part a Power Fx formula can never carry.

It deliberately does not talk to SharePoint, Graph, or Teams. It is pure functions over
plain data, so a rule can be argued about without a tenant.

## The contract is the source of truth

Everything is derived from [`contracts/reguflow.contract.json`](../contracts/reguflow.contract.json)
at runtime. Thresholds, gauge zones, the transition table, guard names, escalation tiers,
recipient tokens, ID regexes, the timezone, and column limits are all read from the JSON.
No behavioural constant is restated in TypeScript.

The one thing that cannot be derived is the *set of choice names*: TypeScript cannot
build a string-literal union from a JSON file, because JSON imports widen to `string[]`.
Each union (`DocumentStatus`, `ECTDModule`, `ReviewStatus`, `AuditAction`, `RoleKey`, and
the internal guard/label/token names) is therefore anchored to a `const` tuple in
`src/contract.ts`. Those tuples are never used as runtime values, and every one of them is
checked for exact set-equality against the contract **while the module is being imported**.
Rename a status in the JSON and importing the engine throws `ContractError`; the whole
suite goes red before a single rule runs. `engine/tests/contract.test.ts` proves this by
loading deliberately corrupted copies of the contract and asserting the failure.

The loader also enforces cross-references the JSON schema alone cannot: that
`readinessScoring.readyStatuses` agrees with `statusMachine.readyStatuses`, that
`escalation.resetOnStatuses` agrees with `statusMachine.escalationResetStatuses`, that
every transition names a role and a guard that exist and has at least one role, that no
edge is declared twice, that every gauge zone declares exactly one upper bound, that the
escalation tiers have strictly increasing thresholds, that every `auditing.trackedFields`
entry names a real registry column and a distinct `Action`, and that
`auditing.valueMaxLength` agrees with both Audit Log value columns.

## Running it

Requires Node 22.

```bash
npm install
npm run typecheck   # tsc --noEmit, strict
npm test            # vitest run
npm run build       # emits dist/
```

`npm run validate` runs `tools/validate`, which is owned by a different workstream and
checks that the provisioning templates, flow definitions and canvas source agree with the
contract. The two are complementary: `validate` checks the artifacts' *shape*, this
package checks their *behaviour*.

`npm run build` writes to `dist/`, which is a build artifact and should be listed in the
repository's `.gitignore`.

## Modules

| Module | What it owns |
| --- | --- |
| `contract.ts` | Loads and validates the contract; exports typed accessors and the union types |
| `types.ts` | `RegistryDocument`, `ReviewAssignment`, `AuditEntry`, `Person`, and the `Clock` |
| `dates.ts` | Timezone-correct day arithmetic in `America/New_York` |
| `documentId.ts` | `REG-YYYY-NNNN` / `RA-YYYY-NNNN` generation and validation |
| `statusMachine.ts` | The transition table, role authorisation, guards, and field mutations |
| `readiness.ts` | The scorecard: percentages, gauge zones, critical-path alerts, overdue table |
| `dueDates.ts` | Kanban colour banding |
| `escalation.ts` | Escalation tiers, the idempotency rule, and the daily reminder planner |
| `auditDiff.ts` | The Audit Log diff |
| `moduleCompletion.ts` | The celebration predicate |
| `index.ts` | Public barrel |

## The parts that are easy to get wrong

These are the decisions worth reading before changing anything.

**Time is calendar days in a named zone, never 24-hour blocks.** `America/New_York` is 23
hours long on the second Sunday in March and 25 hours long on the first Sunday in
November. Any implementation that divides elapsed milliseconds by 86,400,000 reports the
wrong number of days on those two days, so a document silently changes colour or
escalation tier for one day, twice a year, and nobody can reproduce it. `dates.ts`
measures the offset with `Intl.DateTimeFormat` rather than assuming one, and
`wholeDaysBetween` collapses both instants to local midnight before comparing. A wall time
inside the spring-forward gap resolves *forward* out of the gap, never backward, so a
deadline can never move earlier.

**Nothing reads the ambient clock.** Every time-dependent function takes an explicit
`now: Date`, or a `Clock`. `Date.now()` appears exactly once, inside `systemClock`.

**An empty module is `notApplicable`, not 0% and not 100%.** An unpopulated Module 4 must
neither drag the programme score down nor flatter it, and it must never raise a
critical-path alert for being "0% ready". Every division in `readiness.ts` is guarded; no
input produces `NaN`.

**The gauge zone comes from the rounded percentage.** 49.5% displays as 50% and is
therefore yellow, and raises no critical-path alert. Showing "50% ready" beside an alert
that says the module is below 50% would read as a bug. Percentages are computed as
`ready * 100 / total`, not `ready / total * 100`, so exact halves stay exact.

**A document due today is not overdue.** Bands compare whole days from the start of the
current local day, so a card due today at 23:00 is yellow all day rather than red from
midnight. Documents in a ready status get the `complete` band and are never flagged
overdue, however old their due date.

**Escalation is idempotent or it is spam.** The flow runs daily; a document four days late
would email the owner's manager four times. The contract's rule is that the flow acts only
when the computed tier *exceeds* the stored `EscalationLevel`, so each tier fires once per
overdue episode. The write-back is part of the plan (`planDailyReminders` returns
`writeBacks`, and `applyReminderWriteBacks` applies them), because a plan that is sent but
never persisted is the bug this rule exists to prevent. Reaching any status in
`statusMachine.escalationResetStatuses` resets the level, so a reopened document starts a
fresh episode; resetting only on the terminal status would let a document carry its tier
through approval and reopen straight at the director.

**A UPN is case-insensitive, because Entra says so.** `Alice@contoso.com` and
`alice@contoso.com` are one account. Every comparison, dedupe and grouping in the engine
goes through `personKey` in `types.ts`, which trims and case-folds. Without it one person
becomes two owners with two independent escalation episodes, appears twice in a completion
shout-out, and can pass the self-review check by capitalising a letter. Rendering keeps the
original case: that is what SharePoint stored and what the audit log must show.

**Tier thresholds are measured from the start of the due day.** That is why level 1
(`overdueHoursAtLeast: 0`) also catches documents due *today*, exactly as the contract's
note on that tier says. Hours are real elapsed hours, so a span crossing spring-forward is
one hour shorter than the calendar-day count suggests: an SLA measured in hours should
track the clock people actually lived through.

**Denial reasons are distinguishable.** "You may not do this" (`ROLE_NOT_ALLOWED`) and
"this is not ready yet" (`GUARD_FAILED`, with the guard named) are different problems with
different fixes. Authorisation is checked before data preconditions, so the reason
returned is the one the user cannot resolve by editing the record.

**IDs never backfill a gap and never overflow.** The next ID is always `max + 1` for that
year, because reusing a freed number makes the audit trail ambiguous and `DocumentID` is a
unique-indexed lookup target for two other lists. Generating against a set that already
contains a malformed ID throws rather than risking a collision, and exhausting the 9,999
sequence throws rather than emitting `REG-2026-10000`.

**Empty is a value in the audit log.** Clearing a reviewer is a change and is logged with
an empty `NewValue`. Person fields render as UPN, not display name, because a display name
is not stable enough to be evidence seven years later. `EventTimestamp` is an explicit
ISO-8601 UTC instant because SharePoint's `Created` records when the *flow* ran and cannot
be back-dated. Values are truncated to `auditing.valueMaxLength` rather than being rejected
by SharePoint and lost.

**The audit log tracks the eight fields the contract names, and deletions.** `auditing.trackedFields`
declares each column with its own `Action`; `auditDiff.ts` implements exactly that list and
the `Record<TrackedColumn, ...>` renderer map makes a column with no renderer a compile
error. Every entry also carries `DocumentIDText`, because a SharePoint lookup renders blank
once its target row is gone - which would leave the `DocumentDeleted` entry, the one an
auditor most needs, unable to name its document. A deleted row leaves the readiness
denominator, which raises the score; without that entry nothing records why.

**A rejection carries the comments given with *that* rejection.** `reviewerCommentsPresent`
reads only the comments supplied with the action. It deliberately does not fall back to the
stored assignment: the previous cycle is usually the one that *approved* the document, so
the fallback would file an approving comment as the stated reason for a rejection.

**"The most recent review assignment" never means "the latest due date".** Completed
assignments outrank open ones, then sort by `CompletedDate`; open ones sort by
`AssignedDate`. `DueDate` is a future date, so ranking by it lets a newly created pending
assignment outrank a review that completed this morning and blocks a legitimate sign-off.

**An empty module is never celebrated.** PRD 3.3.3 counts documents that are not ready and
posts when the count is zero, which is trivially true for a module nobody has populated.
Congratulating the team on finishing Module 4 before a single document exists would end the
feature's credibility on day one.

## Interpretations and deviations

Places where the source documents were silent or ambiguous, resolved here and recorded
so a reviewer can disagree on purpose rather than by accident:

1. **"Overdue by more than 48 hours" is measured from the start of the due day.** The
   alternative (measuring from the *end* of the due day) is a defensible reading of PRD
   3.2.4, but it contradicts the contract's own note that tier 1 "also fires for documents
   due today". The contract wins.
2. **A module's submission target is the earliest effective target among its documents**,
   where each document uses its `SubmissionTargetDate` override or falls back to the
   programme target passed in `ReadinessOptions`. Earliest, not latest, because a module is
   at risk as soon as its most urgent document is. A module with no target anywhere raises
   no critical-path alert rather than assuming one. A module with no *documents* still
   counts down to the programme target: the date arrives whether or not anyone has created
   the documents.
3. **`criticalPathAlert.excludesEmptyModules` decides what an empty module means for the
   alert.** True (the shipped value): an unpopulated module raises nothing, because "0 of 0
   done" is not a schedule risk. False: it is scored as 0% ready and can raise an alert on
   its deadline alone. The flag was previously dead - the line that read it was followed by
   one that skipped empty modules regardless - so it now governs the behaviour and
   `readiness.test.ts` loads the contract both ways to prove the answers differ.

## Test coverage

415 tests across eleven files, one per module. The suite is deliberately adversarial:
every declared transition against every permitted and forbidden role, every undeclared
status pair, every guard in both states *and* a case per transition where each declared
guard is the one that fails, both DST transitions of four years, the 48-hour and
168-hour tier boundaries to the minute, the 49.5 / 50 / 79.5 / 80 rounding boundaries,
escalation idempotency with and without the write-back, ID gaps and exhaustion, audit
truncation at the contract's limit, and a proof that no registry shape can make the
scorecard divide by zero.

Two rules make the suite hard to fool:

- **The transition table is asserted as literals in `contract.test.ts`.** Iterating the
  contract to assert the contract proves only that `JSON.parse` is deterministic: it passes
  with zero transitions, and it passes with `reviewApproved` deleted from the final
  sign-off. All nine edges, their roles and their guards are written out, so changing the
  authorisation model means changing it in two places on purpose.
- **Contract-dependent behaviour is tested by loading a mutated contract.** Where a rule
  reads a contract value that happens to coincide with something else - precision 0 and
  `Math.round`, the reset set and the ready set, a value limit that is also 255 - the test
  writes a copy of the contract with that value changed and re-imports the module. Without
  it, "derived from the contract" is a claim no test can distinguish from a constant.
