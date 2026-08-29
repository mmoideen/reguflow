# Testing and UAT

What is tested automatically, how much that testing is actually worth, what is not and cannot be
tested here, what `tools/validate` enforces, and the manual acceptance script that covers the gap.

---

## 1. The 415 engine tests

```bash
npm test          # vitest run
npm run test:watch
npm run typecheck # tsc --noEmit, strict
```

415 tests across eleven files, one per engine module. Configuration is in `vitest.config.ts`:
`environment: node`, `globals: false`, no setup files, no time mocking. The engine is pure logic —
every test injects its own `Clock` or an explicit `now`.

| Test file | Tests | What it covers |
|---|---|---|
| `engine/tests/statusMachine.test.ts` | 91 | Every declared transition against every permitted **and forbidden** role, **asserted as literals** rather than re-derived from the contract; every undeclared status pair; every guard in both states, including `reviewerIsNotOwner` and the tightened `reviewerCommentsPresent`; the assignment-ranking rule; the ordering of authorisation before data preconditions; the field mutations each transition applies, including the escalation reset on every ready status |
| `engine/tests/contract.test.ts` | 70 | The import-time contract validator, driven against deliberately corrupted copies — renamed statuses, missing roles, duplicate edges, non-increasing escalation thresholds, disagreeing audit value limits, a transition that drops a guard |
| `engine/tests/readiness.test.ts` | 65 | Overall and per-module percentages, including `In Review` documents so the ready-set itself is pinned; the `notApplicable` empty-module rule; gauge zone boundaries at 49.5 / 50 / 79.5 / 80; the `(ready * 100) / total` ordering; the critical-path alert requiring **both** conditions; the top-5 overdue table; a proof that no registry shape can make the scorecard divide by zero |
| `engine/tests/auditDiff.test.ts` | 44 | One row per changed tracked field across all **eight** of them; empty-as-a-value (clearing a reviewer is a change); person rendering as UPN, case-insensitively; truncation at exactly 255 characters; the creation case producing a single `DocumentCreated` row |
| `engine/tests/dates.test.ts` | 41 | Calendar-day arithmetic in `America/New_York`, including both 2026 DST transitions; a wall time inside the spring-forward gap resolving *forward*, never backward; `wholeDaysBetween` collapsing to local midnight |
| `engine/tests/escalation.test.ts` | 41 | Tier boundaries at 48h and 168h **to the minute**; tier 1 firing for documents due today; idempotency with and without the write-back; the level reset on **any** ready status; recipient resolution per tier; UPN grouping |
| `engine/tests/documentId.test.ts` | 19 | `REG-YYYY-NNNN` / `RA-YYYY-NNNN` generation and validation; next-id being `max + 1` and never backfilling a gap; throwing rather than colliding on a malformed existing id; throwing rather than emitting `REG-2026-10000` at exhaustion |
| `engine/tests/moduleCompletion.test.ts` | 17 | The celebration predicate, including that an empty module is never celebrated |
| `engine/tests/dueDates.test.ts` | 14 | Colour bands from the start of the current local day; a document due today is `dueSoon`, never `overdue`; ready statuses returning `complete` however old the due date |
| `engine/tests/types.test.ts` | 10 | `Person` helpers, `Clock`, `fixedClock` / `systemClock` |
| `engine/tests/index.test.ts` | 3 | The public barrel exports what the artifacts depend on |
| **Total** | **415** | |

### The test-count floor

`vitest` exits 0 on a suite that has silently shrunk: delete `statusMachine.test.ts` and everything
that remains still passes. CI therefore compares the run against
`tools/validate/test-baseline.json` (`minimumTestFiles: 11`, `minimumTests: 400`) and fails the
build if either falls. Raise the baseline when the suite grows; **lowering it is a decision to stop
testing something and belongs in a commit that says so.**

### The mutation-testing pass

A test count is not evidence. What makes 415 mean something is a mutation-testing pass run during
the adversarial review, which introduced deliberate faults into the engine and the validator and
measured how many the suites caught.

| Suite | Mutants | Killed | Score |
|---|---|---|---|
| `engine/` | 177 | 174 | **98.3%** |
| `tools/validate/` | 64 | 64 | **100%** |

The three engine survivors were each proved **equivalent** by differential enumeration — exhaustive
evaluation over the reachable input domain showed the mutated code returns the same answer as the
original for every input the system can produce, so no test could distinguish them.

Two things about this number are worth stating precisely.

**It is a measurement, not a build step.** There is no `npm run mutate`. The pass was run once,
against the code as it stands, and the score will drift as the code changes. Treat it as evidence
of the suite's quality at a point in time, the way a penetration test report is evidence about a
system on the day it was tested.

**It is what turned a plausible suite into a real one.** An earlier pass over the same engine
scored 88.3% raw, and the survivors were not equivalent — they were real holes:

- The transition guard and role table was **not pinned**. `statusMachine.test.ts` iterated the
  contract's own table to assert the contract's own table, and the fixture document satisfied every
  guard. Dropping `reviewApproved` from `QC Pending → Approved` — the final regulatory sign-off —
  passed all 282 tests. The table is now asserted as literals.
- The readiness **ready-set was untested**. No test scored an `In Review` document, so mutating the
  ready set to include it passed everything.
- `roles[].listPermissions` were validated against **nothing**. Setting
  `DocumentReviewers.AuditLog = "Contribute"` — write access to the append-only compliance log —
  passed both `npm test` and `npm run validate`. So did `Executives.AuditLog = "Read"`. The two
  most carefully argued compliance decisions in the repository had no automated defence. The
  `permissions` check now compares the role matrix against the provisioning template and the
  permission script, and treats any write-capable Audit Log grant for a role other than `ITAdmins`
  as a hard error.

`engine/src/dates.ts` was additionally fuzzed: 9,557 samples against 17 invariants, zero
violations.

### The contract coupling that catches renames early

TypeScript cannot build a string-literal union from a JSON file — JSON imports widen to `string[]`.
Each union (`DocumentStatus`, `ECTDModule`, `ReviewStatus`, `AuditAction`, `RoleKey`, and the
internal guard, label and recipient-token names) is therefore anchored to a `const` tuple in
`engine/src/contract.ts`, and every tuple is checked for exact set-equality against the contract
**while the module is being imported**. Rename a status in the contract and importing the engine
throws `ContractError` — the whole suite goes red before a single rule runs.

The loader also enforces cross-references no JSON schema can express: that
`readinessScoring.readyStatuses` agrees with `statusMachine.readyStatuses`, that every transition
names a role and a guard that exist, that no edge is declared twice, that escalation tier
thresholds strictly increase, and that the two Audit Log value limits agree.

### What the engine tests deliberately do not cover — read this part

**The engine tests test the specification, not the deployed system.** This is the single most
important limitation in this repository's quality story, and it is structural rather than an
oversight. A 98.3% mutation score does not change it: it says the tests genuinely constrain the
engine, not that the engine is what runs.

`engine/` is pure TypeScript. It does not talk to SharePoint, Graph, Teams or Power Automate. A
green `npm test` proves that *the rules are coherent and correct as specified*. It proves nothing
whatsoever about:

| Not covered | Why it cannot be |
|---|---|
| Whether the Power Fx in `App.fx.yaml` implements the same rules | Power Fx has no unit test harness. There is no way to execute `CanTransition()` outside Power Apps Studio. |
| Whether the Power Automate expressions match | Logic Apps expressions can only be executed by the Power Automate runtime, against a real connection |
| Whether the version walk actually reconciles a coalesced poll | Requires a real SharePoint versions collection and a real 1-minute polling trigger |
| Whether the `SystemState` upserts are genuinely atomic under contention | Requires two concurrent flow runs against a real unique index |
| Whether the PnP template produces the columns the contract declares | Requires a SharePoint site |
| Whether SharePoint's ODATA filters stay index-served past 5000 items | Requires a list with more than 5000 items |
| Whether delegation actually holds, and whether the shadow columns fix it | Requires Power Apps against a real data source |
| Whether the adaptive cards render in Teams, and whether the Markdown escaping holds | Requires Teams |
| Whether the approval timeout parallel branch behaves | Requires a 72-hour wait against the real Approvals connector |
| Whether the trigger conditions prevent flow loops | Requires the flows to be enabled against a real list |
| Whether the `Escalation` trigger is actually authenticated | That is trigger *configuration*, not definition — a flow definition cannot express or verify it |
| Whether permissions are what the contract says | Requires a tenant |
| Any performance target in PRD §6.3 | Requires a deployed app |

**Nothing in this repository has been executed against a live Microsoft 365 tenant.** The only
things that have run are the 415 engine tests, `tsc --noEmit`, the ten validator checks, the
PowerShell parse and PSScriptAnalyzer passes, and the offline schema gates.

Four things narrow the gap without closing it:

1. **`tools/validate`** checks the artifacts' *shape* against the contract, catching the class of
   drift where an artifact references a column or choice that no longer exists — and, since the
   review, several classes where an artifact *contradicts* the contract's behaviour (§2).
2. **The engine is the tiebreaker.** Where an artifact and the engine disagree, the engine is right
   and the artifact is a bug. That is stated in `engine/README.md` and it makes divergence a
   defect with an owner rather than an open question.
3. **The adversarial review** in [`review-findings.md`](review-findings.md) is the only evidence
   that anybody attacked these artifacts rather than merely reading them.
4. **The UAT script in §3** is what actually exercises the deployed runtime. It is not optional
   supplementary testing; it is the only test of the thing users will use.

---

## 2. What `tools/validate` enforces

```bash
npm run validate            # human-readable report
npm run validate -- --json  # machine-readable, for CI artifacts
npm run validate flows      # run one check by id
```

`validate` checks the artifacts' **shape and cross-artifact agreement**; `npm test` checks the
engine's **behaviour**. They are complementary and CI runs both. Ten checks run in a fixed order —
the contract is validated before anything is compared to it — and the run exits non-zero on any
error. A check that throws is caught and reported as `check.crashed`, so a broken check fails the
build rather than passing vacuously.

| # | Check | What it proves |
|---|---|---|
| 1 | `contract` | Self-consistency: every status reachable from `Draft`, transitions naming roles and guards that exist, tier thresholds strictly increasing, the `auditing` block coherent. Reports the shape it found (6 statuses, 9 transitions, 6 guards, 8 tracked fields, `personRendering=upn`) so a change is visible in the build log. |
| 2 | `sharepoint` | The PnP provisioning template declares every contract container, column, type, `Required` / `Indexed` / `EnforceUniqueValues` flag, choice set, lookup target and delete behaviour — 5 containers, 44 fields, 44 distinct field GUIDs |
| 3 | `flows` | All **seven** flows present by name; every SharePoint column reference exists in the contract; the Audit Logger's tracked-field descriptors match `auditing.trackedFields` one for one; the deletion auditor writes a `DocumentDeleted` row; **the approval flow's registry status writes are sequenced after the assignment outcome via `runAfter`, on both the approve and reject paths**; the Escalation trigger gates every outbound action behind an explicit caller-identity check; recurrence time zones are known |
| 4 | `powerapps` | The transcribed transition table matches the contract row for row; ~145 SharePoint column references and ~674 non-contract string literals checked for near-miss spellings; both Person columns have indexed Text shadows and **no non-delegable filter survives**; every conditional `EscalationLevel` write is compared against `statusMachine.escalationResetStatuses`; the six data source descriptors are all present with their column assertions |
| 5 | `seed` | Seed rows use internal column names and declared choices; ids match the naming regexes and are unique; the invariants in `data/seed/README.md` hold — including that `Reviewer` is never `Owner`, that the email shadows mirror the person columns, and that the System State seed carries the contract's heartbeat key |
| 6 | `engine` | The engine, run against the real seed data, reproduces the readiness, band, tier and alert figures the rest of the repository claims, and **prints them**: overall 64% (90/140), the five module percentages, the critical-path alerts, the band counts, and that every document's computed tier is at least its stored `EscalationLevel` |
| 7 | `prototype` | The prototype's embedded copy of the seed matches the seed files value for value, and it makes no network request |
| 8 | `permissions` | `roles[].listPermissions` compared against the provisioning template's site groups and the permission script's level map; **any write-capable Audit Log grant for a role other than `ITAdmins` is a hard error**; all seven deployment scripts present |
| 9 | `teams` | The manifest validates against the vendored 1.17 schema, matches the contract's Teams block, and every navigable host referenced anywhere in the repository is covered by `validDomains` |
| 10 | `hygiene` | No unfinished-work markers or committed secrets in code; **no literal tenant GUID** outside the allowlisted provisioning template and the manifest's three permitted fields; no SharePoint host or email domain other than the documented placeholders; every JSON, YAML and XML file parses; `.gitignore` covers the build outputs |

A clean run ends:

```
contract=0E/0W  sharepoint=0E/0W  flows=0E/0W  powerapps=0E/0W  seed=0E/0W
engine=0E/0W  prototype=0E/0W  permissions=0E/0W  teams=0E/0W  hygiene=0E/0W
PASSED  every artifact agrees with the contract.
```

**Warnings count.** This repository treats `0E/0W` as the passing state, and check 10 scans
documentation as well as code — a literal GUID or a non-placeholder domain in a Markdown file is a
warning, so a documentation change alone can fail the build.

### What the validator used to miss

The review found four ways to make it pass vacuously, all now closed: deleting the whole
`DataSources/` directory produced zero findings (a glob with no floor); renaming a `ContractKey`
inside a descriptor was skipped rather than reported; deleting three of the six flows produced zero
findings, because the check only fired at *zero* flows and had no expected set; and the Teams
manifest was not validated at all. Three checks that were warnings — renamed contract-pinned named
formulas, an unknown recurrence time zone, a missing adaptive card — are now errors.

Its own machine-readable report was also corrupt in CI: `npm run validate -- --json > file`
prepended npm's two-line banner, so every report the pipeline ever produced failed to parse at line
2, and `|| true` plus a lenient upload policy meant nobody found out. CI now invokes `tsx` directly
and parses the result before uploading it.

### Offline checks anyone can run

```bash
# Flow definitions, adaptive cards and the Teams manifest parse
for f in src/flows/*.json src/flows/adaptive-cards/*.json src/teams/manifest.json; do
  node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" || echo "INVALID: $f"
done

# PnP template is well-formed XML
python3 -c "import xml.dom.minidom; xml.dom.minidom.parse('infra/sharepoint/templates/reguflow-provisioning.xml')"

# Full PnP schema validation - needs PnP.PowerShell, no tenant connection
pwsh -NoProfile -Command 'Read-PnPSiteTemplate -Path infra/sharepoint/templates/reguflow-provisioning.xml | Out-Null; "schema OK"'

# Every PowerShell file parses (7 files: 6 scripts and one module)
pwsh -NoProfile -Command '
  $e=$null; Get-ChildItem infra/sharepoint/scripts -Include *.ps1,*.psm1 -Recurse | ForEach-Object {
    [System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$null,[ref]$e) > $null
    if ($e.Count) { throw "$($_.Name): $($e[0].Message)" }
  }; "OK"'
```

CI additionally runs **PSScriptAnalyzer** over all seven PowerShell files; they pass clean. The
scripts themselves are never executed in CI — they talk to a real tenant — so parsing and static
analysis are the only things CI can prove about them.

And a fourth surface that needs no tenant at all: `prototype/index.html` runs **twenty conformance
checks** on every page load, visible on the Admin screen, asserting that the readiness formulas,
rounding, band rules, tier boundaries, empty-module behaviour, seed invariants (`Reviewer` is never
`Owner`; the email shadows mirror the person columns; `ApprovalDate` iff ready) and audit
properties (`DocumentIDText` present on every row, values clipped to the contract maximum, every
derived action a declared choice) it computes in the browser match the contract.

---

## 3. UAT script

Run this against a deployed environment loaded with `data/seed/document-registry.seed.json` and
`review-assignments.seed.json`. Every date in the seed is anchored to a reference date of
**2026-08-28**, so the numbers below only hold if the system date is that date — otherwise
recompute the expected overdue set and re-anchor. Perform each scenario as the named role, signed in
as a real member of that Entra group.

Requirement IDs refer to `REGUFLOW-PRD.md`; D-numbers to `contracts/DEVIATIONS.md`.

### Group A — Document lifecycle

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| A1 | 3.2.1, 4.1 | Regulatory Associate | Registry → New. Enter a document name, pick Module 3, section `3.2.P.1`, an owner, a due date, a document link. Save. | A row is created with a `DocumentID` matching `REG-YYYY-NNNN`, sequential after the highest existing id for the year. `Status` defaults to `Draft`. |
| A2 | 3.3.4, 3.2.6 | Regulatory Associate | Immediately after A1, open the Admin screen (as a Director) and filter the audit log to that `DocumentID`. | Exactly one `DocumentCreated` row — **not** eight change rows. `ActorUser` is the associate as a **UPN**, not a display name, and not the service account. `DocumentIDText` is populated. |
| A3 | 3.2.1, guards | Regulatory Associate | On a `Draft` document with **no** Reviewer, open the move panel and try to move it to `In Review`. | The button is disabled and the reason names the failing guard (`reviewerAssigned`). No write occurs. |
| A4 | D-17 | Regulatory Associate | Set the Reviewer to the document's own Owner and try to move it to `In Review`. | Blocked, naming `reviewerIsNotOwner`. Then do it directly in the SharePoint list, bypassing the app: the approval flow terminates, **the owner and the Regulatory Director are both notified**, and no assignment is created. |
| A5 | 3.2.1 | Regulatory Associate | Set a different Reviewer and a Review Due Date, then move it to `In Review`. | The move succeeds. A `StatusChange` row appears with `OldValue` `Draft`, `NewValue` `In Review`. |
| A6 | 3.3.2 | (automatic) | Within one minute of A5. | A `Review Assignments` row exists with an `RA-YYYY-NNNN` id, `ReviewStatus` `Pending`, `Reviewer` set. The reviewer receives a review-request card and an item in their Approvals hub. |
| A7 | 3.3.2, idempotency | Regulatory Associate | Edit an unrelated field on the same `In Review` document and save. | **No second** assignment and **no second** approval. Verify the open-assignment guard in run history. |
| A8 | 3.3.2, write order | Document Reviewer | Approve from the Teams card, then inspect both lists. | The assignment is `Complete` / `Approved` with `CompletedDate` set, **and** the registry is `QC Pending` — in that order (`approvalFlow.writeOrder`). A `ReviewSubmitted` audit row names the **actual responder**, which may differ from the assigned reviewer if the approval was reassigned. |
| A9 | 3.2.1, segregation of duties | Regulatory Associate | On that `QC Pending` document, open the move panel. | `Approved` is **not offered**. The panel lists only transitions this role may perform. |
| A10 | 3.2.1 | Regulatory Director | Move it to `Approved`, then to `Submitted`. | `ApprovalDate` is set automatically on approval. Both statuses count as ready in the scorecard and are excluded from escalation and banding. |

### Group B — Rejection and rework

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| B1 | 3.3.2 | Document Reviewer | On a fresh `In Review` document, **Reject** from the Teams card with comments. | Registry `Status` becomes `Rejected`. The comments are **appended** to `Comments`, timestamped — earlier text still present. The assignment is `Complete` / `Rejected`. The owner is notified. |
| B2 | guard | Document Reviewer | Reject from the card with the comments field **empty**. | The assignment is closed, the responder is told comments are required, a `ReviewSubmitted` audit row records the blocked attempt, and **the registry status is left untouched**. The flow no longer substitutes placeholder text and rejects anyway. |
| B3 | guard, tightened | Regulatory Director | Take a document whose previous review cycle ended in an **approval with comments**, put it back through review, and try `In Review → Rejected` without entering new comments. | Blocked. The inherited approving comment does not satisfy `reviewerCommentsPresent`. |
| B4 | 3.2.1 | Regulatory Associate | Move a rejected document back to `Draft`, fix it, set it to `In Review` again. | A **second** `Review Assignments` row is created. The first remains, `Complete` / `Rejected`. |
| B5 | `assignmentRanking` | Regulatory Director | After the second reviewer approves, move the document to `Approved`. Then create a third, still-`Pending` assignment with a due date months in the future and try again. | Succeeds both times. The guard ranks completed assignments above open ones and never by `DueDate` — a future-dated pending assignment must not outrank a review that completed today. Eleven seed documents already carry two cycles. |
| B6 | 3.3.2, timeout (D-10) | Document Reviewer | Leave a review request unanswered past 72 hours (or shorten `approvalTimeoutHours` in a test environment). | A timeout card is posted to the Director and the channel. **The approval remains open.** Then answer the approval *during* the timeout wait: the timeout branch re-reads the assignment and posts **nothing**. |

### Group C — Escalation, all three tiers, and the dead man's switch

Anchor: reference date 2026-08-28. The seed contains **13 genuinely overdue documents** and one due
today, distributed across the three tiers.

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| C1 | 3.3.1, 3.2.4 tier 1 | IT Admin | Run `DailyReminder` manually (or wait for 08:00 ET). | **One** adaptive card per owner listing **all** of that owner's due/overdue documents — not one card per document. `elena.vasquez` owns 7 of the 13 overdue and must receive one card listing seven. |
| C2 | 3.2.4 tier 1 boundary | IT Admin | Inspect `REG-2026-0019` (due exactly today, owner `daniel.okonkwo`). | Included in the tier 1 reminder (`overdueHoursAtLeast: 0` fires for documents due today) **and** rendered in the `dueSoon` band on the board — never `overdue`. This is the row that separates the escalation rule from the colour rule. |
| C3 | 3.2.4 tier 2 | Regulatory Director | Check the tier 2 set: `REG-2026-0029` (96h), `0050` (144h), `0070` (72h), `0091` (**exactly 48h**), `0118` (120h). | Each raises a channel post **and** a direct message to the Director, in addition to the owner card. `REG-2026-0091` on the boundary **must** be included — it tests `>=` versus `>`. |
| C4 | 3.2.4 tier 3 | Regulatory Director | Check the tier 3 set: `REG-2026-0021` (384h), `0023` (264h), `0061` (576h), `0121` (**exactly 192h**). | Each sends an email to owner + manager + director, in addition to the tier 1 and 2 channels. |
| C5 | 3.2.4 tier 3, missing manager | IT Admin | Inspect the run for `REG-2026-0023`, owned by `priya.raghunathan` whose `managerUpn` is `null`. | `Manager_V2` returns HTTP 404, the `Catch` scope runs, the email goes to owner + director only, and **the run still succeeds**. |
| C6 | 3.2.4 idempotency (D-07) | IT Admin | Run `DailyReminder` a **second time** on the same day. | It sends nothing — every stored `EscalationLevel` already equals the computed tier — **and the heartbeat is still refreshed**. |
| C7 | escalation is not chained | IT Admin | Make one owner unreachable in Teams (remove them from the team, or use an unlicensed test account) and run the flow. | The owner card fails; **the channel post, the director DM and the tier 3 email still go out**; IT receives a partial-failure email. The escalation exists because the owner is unresponsive, so it must not be gated on reaching the owner. |
| C8 | `dueDateBands.excludedStatuses` | Regulatory Associate | Look at the 90 ready documents, all of which have due dates in the past. | Every one renders as **Complete**, never Overdue, with `EscalationLevel: 0` and no `LastReminderSent`. An implementation that colours by date before checking status paints 90 documents red. |
| C9 | D-07, server-side reset | IT Admin | Set `EscalationLevel` to 2 on an open document, then set its `Status` to `Approved` **directly in the SharePoint list**, bypassing the app. | Within a minute `AuditLogger` resets `EscalationLevel` to 0, and writes **no** audit row for it. Reopen the document (`Approved → Draft`) and let it go overdue: the next escalation episode starts at tier 1, not tier 3. |
| C10 | 5.2 | IT Admin | `POST` a valid payload to the `Escalation` URL as an identity in `allowedCallerUpns`. | `200` with a JSON body naming `tierName`, `managerResolved`, `notificationCount` and every notification sent. |
| C11 | 5.2, authentication | IT Admin | `POST` the same payload with **no** credential, and again as an authenticated identity **not** in the allowlist. | Both `401`, nothing sent. **A `200` on the unauthenticated attempt means the trigger is anonymous — an acceptance blocker.** Then post `documentId: "REG-9999-9999"`: `404`, because the endpoint reads the document from the registry rather than trusting the caller. |
| C12 | 5.2, injection | IT Admin | Set a document's `DocumentName` to `**bold** [x](https://contoso.com) <b>y</b>` and escalate it at tier 3. | The card and the email both show those characters **literally**. Card text is Markdown to Teams and the email body is HTML; the escaping is what stops a document name a Regulatory Associate can set from injecting a link into a message the Director trusts. |
| C13 | §9 dead man's switch (D-12) | IT Admin | In a test environment, turn `DailyReminder` off. Watch `SystemState['Heartbeat\|DailyReminder']` age. | At 26 hours: a quiet early-warning card to IT. At 72: high-importance email to IT admins, cc the Director, plus a Teams card. Re-enable and confirm the alarm self-clears on the next run with no counter to reset. |
| C14 | §9, blindness | IT Admin | Delete the heartbeat row entirely, then separately point `systemStateList` at a non-existent list. | Deleting the row: the hard alert fires (a missing heartbeat reads as a dead flow). Breaking the read: a **different** email saying the monitor is blind, explicitly not a report that the reminder failed, and the run terminates `Failed`. |

### Group D — Module completion

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| D1 | 3.2.5, 3.3.3 | Regulatory Director | Module 1 in the seed is at 18/18. Approve the last open documents in another module. | One celebration card in the Regulatory Affairs channel naming the module, the completion date, and the distinct owners. A `ModuleCompletionPosted\|<module>` row appears in `ReguFlow System State`. |
| D2 | 3.3.3 idempotency (D-11) | Regulatory Associate | Edit any document in that now-complete module. | **No second** celebration. Guard 1 (version diff) sees a previous status that was already ready and exits. |
| D3 | 3.3.3 race | Regulatory Director | Approve the last two documents of a module within a few seconds of each other. | Exactly **one** celebration. Guard 2 (the durable marker, taken **before** the post) closes the window. |
| D4 | D-11, no expiry | IT Admin | Confirm the marker row has no lookback semantics: reopen and re-approve a completed module more than 90 days later. | Still no second celebration. The old Audit Log marker expired after 90 days; the System State marker does not. |
| D5 | 3.3.3 compensation | IT Admin | Break the Teams connection, then approve the last open document in a module. | The marker is taken, the post fails, and **the marker is deleted again** so the module can still be celebrated later. If the delete also fails, IT receives an email naming the exact `StateKey` and item id to remove by hand. |
| D6 | `emptyModuleBehaviour` | Regulatory Director | Ensure one module has zero documents. | **No** celebration is ever posted for it, and its progress bar reads `N/A`. |
| D7 | 3.3.3 fail-closed | IT Admin | Break the versions REST call (revoke `UseRemoteAPIs` in a test environment) and approve a final document. | `Catch_read_previous_version` **fails closed** — no celebration. Without a trustworthy previous status the flow cannot distinguish a completion from a re-save. |

### Group E — Readiness scorecard

Anchor: seed data, reference date 2026-08-28.

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| E1 | 3.2.3 | Executive | Open the Dashboard. | Overall **64%** (90/140), gauge in the **yellow** zone |
| E2 | 3.2.3 | Executive | Read the five module bars. | Module 1 **100%** green, Module 2 **33%** red, Module 3 **62%** yellow, Module 4 **88%** green, Module 5 **45%** red |
| E3 | 3.2.3 critical path | Executive | Read the critical-path alerts. | **Module 2 fires** (33% < 50 **and** inside the 30-day window). **Module 5 does not** (45% < 50 but far outside it). An implementation that ORs the conditions raises a false alert on Module 5. |
| E4 | 3.2.3, D-08 | Executive | Look at a module with zero documents. | A hatched bar reading `N/A` — never 0%, never 100% — excluded from the overall score and from critical-path evaluation |
| E5 | 3.2.3, D-04 | **Executive** | Look for the top-overdue table and any document-level detail. | **Not shown to this role.** Document names, owners, links and sections are not projected into the client at all for an executive, not merely hidden. Repeat as a Director: the table appears, with exactly 5 rows (`readinessScoring.topOverdueCount`), most overdue first. |
| E6 | 6.2 gauge zones | Executive | Construct a test set producing exactly 49.5% and one producing 50%. | 49.5% displays as **50%** and is **yellow**. Showing "50% ready" beside an alert saying the module is below 50% would read as a bug. |
| E7 | 3.2.3 refresh | Executive | Change a document's status to `Approved` in another session and wait. | The scorecard updates within **30 seconds** (`performanceTargets.galleryRefreshSeconds`) without a manual refresh — **on whichever screen you are on**, because the loader is a component every screen hosts. |
| E8 | delegation | Executive | Watch for the truncation banner. | It must **not** appear. The probe is empirical (one row beyond the last loaded), so if it appears the numbers really are computed over a truncated, oldest-first subset. Check `Properties.json`'s `DataLimit` and the studio setting. |

### Group F — Audit log completeness

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| F1 | 3.2.6, 3.3.4 | Regulatory Director | Change `Status`, `Owner`, `Reviewer` and `DueDate` on one document in a single save. | **Four** audit rows, one per changed field, each with the correct `Action` and correct old/new values |
| F2 | D-15 | Regulatory Director | Change `eCTDModule`, `SharePointDocumentLink`, `ApprovalDate` and `Comments`. | **Four more rows**: `ModuleChange`, `DocumentLinkChange`, `ApprovalDateChange`, `CommentsChange`. These four were silent before contract 2.0.0 — repointing a link swaps the file behind an approved record, and clearing `Comments` erases the text `reviewerCommentsPresent` depends on. |
| F3 | **the version walk** | Regulatory Associate | In the SharePoint list UI, change `Status`, save, and within 30 seconds change `Section` (an untracked field) and save again. | **The `StatusChange` row is present.** One run fires, and it walks *both* version transitions from a single read. Before the fix this produced **zero** rows with the run reporting success — the erasure path the whole segregation-of-duties story rested on. |
| F4 | attribution | Two people | Have person A change `Owner`; before the logger runs, have person B change `DueDate`. | Two rows: the `OwnerChange` attributed to **A** and the `DueDateChange` to **B**, each from that version's own `Editor`. Neither is attributed to the other or to the service account. |
| F5 | watermark | IT Admin | Note `SystemState['AuditedVersion\|<itemId>']` before and after a change. | It advances to the version read at the start of the run — and **does not advance** if any row failed, which is what makes a replay possible. |
| F6 | 3.2.6 | Regulatory Director | Clear a document's `Reviewer`. | A `ReviewerChange` row with a populated `OldValue` and an **empty** `NewValue`. Clearing a field is a change. |
| F7 | D-02, `personRendering` | Regulatory Director | Inspect any audit row involving a person. | `ActorUser`, `OldValue` and `NewValue` all render people as **UPNs**, never display names. `EventTimestamp` is the version's `Modified`, not when the flow ran. |
| F8 | D-16 | Regulatory Associate | Delete a `Draft` document that has no review assignments. | One `DocumentDeleted` audit row within a minute, carrying the `DocumentID` in `DocumentIDText`. Confirm the readiness denominator dropped by one and that the deletion is traceable. |
| F9 | `DocumentIDText` | Regulatory Director | After F8, open the Admin audit viewer and find the deleted document's history. | Every historical row still **names** the document, because `DocumentIDText` is denormalised. The lookup column reads as unresolved — that is expected and is why the Text column exists. |
| F10 | 3.3.4 | IT Admin | Let `DailyReminder` stamp `EscalationLevel` and `LastReminderSent`. | **Zero** audit rows. Neither is a tracked field. Same for `AuditLogger`'s own shadow-column repair and escalation reset. |
| F11 | 3.3.4 | IT Admin | Let `DocumentApproval` write `Status` = `QC Pending` as the service account. | An audit row **is** written. `AuditLogger` is deliberately unfiltered — regulated status transitions belong in the trail whoever made them. |
| F12 | 3.2.6, 255-char limit | Regulatory Associate | Set a field value longer than 255 characters and change it. | The row is written with the value truncated to 255, not rejected and lost. |
| F13 | 8.1, D-03 | Regulatory Director | Open the Audit Log list directly in SharePoint and try to edit a row. | **Denied.** Directors hold Read only. |
| F14 | failure is loud | IT Admin | Revoke `AddListItems` from the service account on the Audit Log, then change a tracked field. | IT receives a high-importance email naming the item and the failures; the run terminates **`Failed`**; the watermark is not advanced. Restore the grant and change the item again: the missed transition is **replayed**. |
| F15 | D-18 | Regulatory Director | Inspect the `IP Address` column. | **Always blank** — nothing writes it. It must not be cited as a compliance control; use the Microsoft 365 unified audit log for access origin. |
| F16 | 3.2.6 export | Regulatory Director | Admin screen → filter → export CSV. | An RFC 4180 CSV covering **the rows currently loaded and filtered**, with any cell starting `= + - @` prefixed so a spreadsheet cannot evaluate it. The actor filter applies over loaded rows only (`ActorUser` has no Text shadow). |
| F17 | 3.2.6 | Regulatory Director | Filter by `Action` = `DocumentUpload`, then `EscalationSent`. | **Expected to return nothing.** Both are declared choices that no flow writes. Record the result; either the writes are missing or the contract's choice list is too wide. The other eleven choices are all written. |

### Group G — RBAC enforcement, per role

Each of these must be performed **signed in as a real member of the group**, not simulated with the
prototype's role switcher.

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| G1 | 3.1, 6.1 | Regulatory Director | Open the app; open each of the five containers directly in SharePoint. | All four screens visible. Full Control on Document Registry, Review Assignments and eCTD Documents. **Read only** on the Audit Log (D-03) and on System State — editing either is denied. |
| G2 | 3.1 | Regulatory Associate | Open the app; open the lists directly. | Dashboard, Registry and Review visible; **Admin hidden**. Contribute on the registry, assignments and library; Read on the Audit Log and System State. |
| G3 | 3.1 | Regulatory Associate | Attempt `QC Pending → Approved` via the app, then set `Status` = `Approved` directly in the SharePoint list form. | The app blocks it. **SharePoint does not** — the associate holds Contribute. Confirm the change appears in the audit log with their identity, and that `EscalationLevel` was reset server-side. This is the documented limit of the status machine as an application-layer control. |
| G4 | 3.1 | Document Reviewer | Open the app; open the lists directly. | **Only the Review screen**, populated by a server-side filter on `ReviewerEmailText`. Read on Document Registry — editing a document is denied. **No access at all** to the Audit Log or System State. |
| G5 | 3.1, D-09 | Document Reviewer | Open one of *your* Review Assignments rows and try to edit `ReviewerComments`. Then find another reviewer's row by id and try to edit it. | Editing another reviewer's row must be **denied**. Editing your own row is the D-09 control — **note that as shipped this is expected to fail too**, because the flow-side item-level permission stamping is not present in any committed flow definition. Record the actual behaviour; it is an acceptance blocker either way. |
| G6 | 3.1, 6.1, D-04 | Executive | Open the app; open the lists directly. | **Only the Dashboard, with no document-level detail.** Read on Document Registry. **No access** to Review Assignments, the Audit Log, System State or the library. Confirm no permanent error toast appears — the app does not issue reads this role is denied. |
| G7 | 3.1 | IT Admin | Open the app; open all five containers. | All four screens. Full Control everywhere, including the Audit Log and System State — a documented break-glass exception, reported loudly by `Set-ReguFlowPermissions.ps1` on every run. |
| G8 | role resolution | Any | Sign in as a user who is in **no** ReguFlow group. | The app lands on the least-privileged fallback role (`Executives`) — Dashboard only. It must **never** default to an admin role. |
| G9 | role resolution, uncertainty | IT Admin | Put a test user in a role group large enough that `ListGroupMembers` returns a full page without them. | The Dashboard shows **"role could not be confirmed"** rather than silently demoting them. Record the group size at which this starts; the supported fix is a Graph `/me/memberOf` flow. |
| G10 | 8.1 | IT Admin | `./New-ReguFlowGroups.ps1 -SiteUrl <site> -ClientId <appId> -VerifyOnly` | Passes. All five groups are Microsoft 365 (unified), `Private` or `HiddenMembership`, guest-blocked via `Group.Unified.Guest`, and have at least one owner. Then make one **Public** in the admin centre and re-run: it must fail, and a full run must remediate it. |
| G11 | 8.1 | SharePoint Admin | Check the site's sharing capability. | `Disabled`. This is a manual post-deployment step and is not automated. |
| G12 | convergence | IT Admin | Grant an unrelated user Contribute on the Document Registry by hand, then re-run `Set-ReguFlowPermissions.ps1`. | The binding is **removed** and the removal is reported. This runs whether or not inheritance was already broken — the case the old script silently skipped. |

### Group H — Teams delivery

| # | Requirement | Role | Steps | Expected |
|---|---|---|---|---|
| H1 | 6.1 | Any | Open ReguFlow as a Teams **personal app**. | The canvas app loads with no Power Apps chrome and no perpetual loading spinner |
| H2 | 6.1 | Regulatory Director | Add ReguFlow as a **channel tab** in Regulatory Affairs. | The configuration page runs and stores a content URL; the tab opens for other channel members |
| H3 | 6.2 | Document Reviewer | Receive a review-request card. | The card shows the document, due date, review instructions, a working SharePoint link, and Approve/Reject buttons |
| H4 | 3.1 in Teams | Executive | Open the personal app in Teams. | Still Dashboard only, still no document-level detail. The app enforces its own screen map; Teams is not relied on for it. |
| H5 | packaging | IT Admin | Run `build-package.sh` with one variable unset. | It **fails**, names the unresolved token, and produces no package. Then run it with all four set and confirm `manifest.json` is at the archive root with no nested folder. |

---

## 4. Performance targets (PRD §6.3)

None of these has been measured. They are targets restated in the contract's `performanceTargets`
block, with a defined measurement method for each.

| Metric | Target | Contract key | How to measure |
|---|---|---|---|
| App load time | **< 3 s** | `appLoadSeconds: 3` | Power Apps **Monitor**. Start a trace, launch the app cold, read the elapsed time to first interactive paint. Do it on the target device class (desktop and tablet) and on a representative network, not on a developer laptop on the corporate LAN. Repeat five times and take the median; the first launch after publish is unrepresentative. |
| Status update latency | **< 2 s** | `statusUpdateSeconds: 2` | Monitor trace: the elapsed time of the `Patch` from the move panel. Measure separately from the perceived time, which includes the optimistic UI update. Verify against a registry of at least 500 rows. |
| Teams notification delivery | **< 60 s** | `notificationDeliverySeconds: 60` | Run history: the delta between the trigger timestamp and the completion of the `PostCardToConversation`. For `DailyReminder`, measure the *last* owner's card, not the first — the per-owner loop is sequential because it writes back to SharePoint, so delivery time scales with the number of distinct owners. |
| Document registry search | **< 1 s** | `registrySearchSeconds: 1` | Monitor trace on the registry load-more query with a search term applied. This is the target most at risk from list growth: the prefix search uses `StartsWith` on `DocumentName`, which is **not indexed**. Re-measure at 1000, 3000 and 5000 rows. |
| Audit log query | **< 3 s** | `auditQuerySeconds: 3` | Monitor trace on the audit gallery, and separately `Get-PnPListItem` timing against the `All Events` view. Re-measure as the list grows — this is the list that will cross 5000 items first over a 7-year retention. |
| Gallery page size | 100 | `galleryPageSize: 100` | Inspect `nfGalleryPageSize`; confirm the "Load more" button appears after 100 rows |
| Scorecard refresh | 30 s | `galleryRefreshSeconds: 30` | Scenario E7 |
| Delegation limit | 2000 | `limits.powerAppsDelegationLimit` | `Properties.json` `DataLimit` and the studio setting. Scenario E8 confirms the truncation probe stays quiet. |

Two flows deserve their own measurement, because neither has a PRD target and both have a failure
mode that only appears at scale:

| What | Why measure it |
|---|---|
| `AuditLogger` end-to-end latency, and the depth of the version walk under load | The walk reads at most `versionWalkLimit` (20) versions. Record how many transitions a busy item actually accumulates between runs. |
| `DailyReminder` page count against `maxRegistryPages` | The run fails deliberately if paging truncates. Record how close a real registry comes to 40 pages of 500. |

Measure all of these **against a registry loaded to the expected production size** (~500 documents,
per `limits.expectedDocumentCount`), not against an empty list. Record the numbers; a target with no
recorded baseline cannot be regressed against.

---

## 5. Acceptance criteria

Sign-off requires all of the following:

1. `npm test`, `npm run typecheck` and `npm run validate` all green in CI on the commit being
   deployed — validation reporting **0 errors and 0 warnings across all ten checks** — plus the
   PowerShell parse and PSScriptAnalyzer jobs.
2. Every SharePoint smoke test in [`deployment.md`](deployment.md#81-sharepoint-layer) passes,
   including the Audit Log write-access verification and `New-ReguFlowGroups.ps1 -VerifyOnly`.
3. Every scenario in groups A–H passes, or has a recorded, accepted deviation with an owner.
   **G5 is a known open item** — see
   [`security.md`](security.md#reviewer-row-level-security-is-half-built-d-09). **C11 is a
   blocker**: an unauthenticated `200` from the Escalation endpoint is not a deviation to accept.
4. All PRD §6.3 targets measured against a production-sized registry, with the numbers recorded.
5. The pre-go-live security checklist in
   [`security.md`](security.md#10-pre-go-live-security-checklist) complete.
6. The Purview retention policy covering the Audit Log is in force
   ([`operations.md`](operations.md#6-7-year-audit-retention)) — it is the only thing that actually
   enforces the seven years.
7. Every finding still marked open in [`review-findings.md`](review-findings.md) has been read and
   explicitly accepted by whoever owns the risk.
