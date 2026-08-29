# Adversarial review findings

Between contract 1.0.0 and 2.0.0 the artifacts in this repository were reviewed adversarially: not
read for style, but attacked. Three passes ran in parallel — one on security, one on runtime
semantics, one on the engine, the test suite and the validator — each looking for the specific
question "what does this claim, and what would actually happen?"

This document records what they found and what happened to each finding. It exists for two reasons.
The first is that the fixes are only legible with the failure in front of you: the version-walk
logic in `AuditLogger` looks like over-engineering until you know that the code it replaced could be
made to write **zero** audit rows while reporting success. The second is that **this is the only
evidence that the system was tested rather than merely written.** Nothing here has ever run against
a tenant, so a review that genuinely tried to break the artifacts is the strongest claim this
repository can make about its own quality — and a review whose findings are quietly absorbed into a
clean-looking codebase makes no claim at all.

Findings are grouped by the severity the review assigned. Status is one of:

- **Fixed** — the artifact changed, and this document names what it changed to.
- **Fixed, manual step required** — the code changed, and a human still has to configure something
  the repository cannot verify.
- **Open (accepted)** — real, understood, documented, and deliberately not fixed. Every one of these
  also appears in [`security.md`](security.md#9-honest-limitations) or
  [`architecture.md`](architecture.md#7-known-architectural-limitations).

None of these findings has been verified as fixed **at runtime**. They were found by reading the
artifacts and were fixed in the artifacts.

---

## Critical

### C1 — The audit trail could be erased by saving twice

`AuditLogger` used a polling `GetOnUpdatedItems` trigger (one minute) and computed its diff against
`first(skip(versions, 1))` — exactly one version back, read live at run time, against a trigger
snapshot taken at poll time. Two saves inside one poll window produced **one** run whose "previous
version" was already post-change. The diff came back empty, **zero rows were written, and the run
reported success.**

Any user holding Contribute could therefore change a tracked field in the SharePoint list UI,
re-save an untracked field (`Section`, `DocVersion`, `DocumentName`) within sixty seconds, and the
change would not exist in the seven-year record. It also fired benignly: `DailyReminder` patching
`EscalationLevel` at 08:00 erased any human edit in the preceding minute and misattributed the rest
to the service account.

`docs/security.md` rested the entire segregation-of-duties story on this detection.

**Status: Fixed.** The logger now reads the version collection **once**, looks up a durable
watermark in `SystemState` (`AuditedVersion|<itemId>`), computes a floor from it, and walks **every**
version transition at or above that floor — one audit row per changed field per transition, each
attributed to the `Editor` recorded on that version. The watermark advances only when every row of
the walk was written; otherwise it is deliberately left where it was so the next run replays.
Details in [`security.md`](security.md#the-diff-basis-fixed-and-this-is-the-most-important-change-in-contract-200).

### C2 — The Escalation flow was an unauthenticated HTTP endpoint

A `Request` / `Http` trigger in state `Started`, with no authorisation policy, no registry lookup,
and no output encoding. Four primitives fell out of a single anonymous POST: a Teams direct message
to any address, a channel post, a high-importance HTML email from the service account with
caller-supplied `documentName` and `documentLink` interpolated raw, and a `;`-joined recipient list
that made mass-mail a parameter.

**Status: Fixed, manual step required.** The definition now enforces a caller allowlist against the
`x-ms-client-principal-name` claim header (empty allowlist and missing header both fail closed with
`401`), reads every display value from the registry rather than the request body, validates
`documentId` and `tier` without calling `int()` on unparsed input, HTML-encodes email interpolation,
Markdown-escapes card text, and allowlists the document link host. **The trigger itself must still
be configured for tenant authentication at import time** — a flow definition cannot express its own
trigger auth policy — which is why that is item 6 on the pre-go-live checklist and UAT scenario C11
is a hard blocker.

### R-C1 — `EscalationLevel` never reset on `Approved`

`contract.statusMachine` resets the escalation tier on any ready status; the canvas app reset on
`IsTerminalStatus(target)`, and `IsTerminalStatus` was `"Submitted"` alone. So any document that had
ever been overdue carried its tier through approval, and its next overdue episode skipped the tier 1
owner nudge and opened at the Regulatory Director. A document that reached tier 3 and was later
reopened could **never notify again at all**, because the computed tier can never exceed 3 —
silently, with nothing in run history.

**Status: Fixed, and moved server-side.** The app uses `ResetsEscalationLevel()` compared against
`statusMachine.escalationResetStatuses` by CI, **and** `AuditLogger` performs the reset on every
write whichever client made it, so it holds when a status is set directly in the SharePoint list.
ADR [0014](decisions/0014-server-side-escalation-reset.md).

### R-C2 — The approval flow deadlocked at `QC Pending`

`DocumentApproval` patched the registry status **first** and marked the assignment complete second.
A routine 429 or 503 on the second write left the document at `QC Pending` with no approval
evidence: `reviewApproved` blocked the director from approving, `QC Pending → Rejected` needed
comments they did not have, and the trigger required `Status = 'In Review'` so the flow could not
re-run. The document was stuck until somebody edited SharePoint by hand, and nothing reported it.

**Status: Fixed.** `contract.approvalFlow.writeOrder` is now `assignmentBeforeRegistry`, both
outcome paths implement it, the director is sent a card when the registry write fails after the
assignment succeeded, the `ReviewSubmitted` audit row records that the status did not move, and the
`flows` validator check verifies the `runAfter` ordering on both paths. ADR
[0015](decisions/0015-assignment-before-registry-write-order.md).

### R-C3 — The scorecard truncation banner could never fire

The Dashboard loaded the registry through a non-delegable `ForAll`, capped by the app's **data row
limit setting** (studio default 500), and detected truncation by comparing the row count against
`nfDelegationLimit`, a **constant** of 2000. Re-import into a new environment gave 500 rows,
`500 >= 2000` is false, the banner stayed hidden, and the executive dashboard was silently computed
over a truncated set. `ForAll` returns oldest rows first, so the documents dropped were the newest —
which are the least complete — biasing readiness **upward**, in the one direction nobody
double-checks. The Review Assignments projection had the same cap and no truncation check at all,
which silently blocked legitimate sign-offs.

**Status: Fixed.** Truncation is now detected empirically — the loader asks the server for one row
beyond the highest ID it received, which holds whatever the real cap turns out to be — and the same
probe was added for Review Assignments. `src/powerapps/Source/Properties.json` now carries
`DataLimit` / `DefaultConnectedDataSourceMaxGetCount` = 2000 so the intended value survives a
`pac canvas` round trip.

### E-B1 — The role permission matrix was validated against nothing

`DocumentReviewers.AuditLog = "Contribute"` — write access to the append-only compliance log —
passed **both** `npm test` and `npm run validate`. So did `Executives.AuditLog = "Read"`. The two
most carefully argued compliance decisions in the repository (D-03 and D-04) had no automated
defence whatsoever.

**Status: Fixed.** The `permissions` check compares `roles[].listPermissions` against the
provisioning template's site groups and `Set-ReguFlowPermissions.ps1`'s level map, and treats any
write-capable Audit Log grant for a role other than `ITAdmins` as a hard error.

---

## High

| # | Finding | Status |
|---|---|---|
| **H1** | HTML injection into the tier-3 escalation email through `DocumentName`, reachable by any Associate | **Fixed.** `DailyReminder` HTML-encodes every interpolated value before the email body. |
| **H2** | Deleting a registry row was completely unaudited, and Associates hold Contribute (which includes delete). Deletion removes the document from the readiness denominator, which *raises* the score. | **Fixed.** `DocumentDeleted.flow.json` (DEVIATIONS D-16) writes a `DocumentDeleted` row, recovering the human-readable id from the last audit row; failure emails IT and terminates the run `Failed`. |
| **H3** | `AuditLogger` failures were silent, permanent and unmonitored: it collected a `FailureLog` and always reported `Succeeded`. | **Fixed.** High-importance email to IT naming the item and the failures, an explicit statement that the watermark was not advanced, and `Terminate` with `runStatus: Failed`. |
| **H4** | The audit trail recorded people as **display names**, contradicting `engine/src/auditDiff.ts`, `contract.auditing.personRendering` and `docs/security.md` at once. The validator never compared it. | **Fixed.** Every person expression coalesces `Email` / `UserName` before any display-name fallback, and the `flows` check compares the flow's tracked-field descriptors against the contract. |
| **H5** | Role groups had to be Microsoft 365 groups for the canvas role probe to work — and a **public** Microsoft 365 group is self-joinable, so any employee could grant themselves Director rights. Nothing created the groups or constrained their join policy. | **Fixed.** `New-ReguFlowGroups.ps1` creates and verifies all five groups as unified, `Private`/`HiddenMembership`, guest-blocked via the group-scoped `Group.Unified.Guest` setting, and owned — on every run, remediating Public to Private. `Deploy-ReguFlow.ps1` runs it in the chain. |
| **R-H1** | `AssignmentID` was allocated read-max-then-increment against a unique index. Two parallel runs computed the same id; the loser's create 400'd with **no `Catch`**, leaving the document at `In Review` with no assignment, no reviewer card and nothing to retry it — it looked normal and never moved. | **Fixed.** `Until_assignment_created` re-reads the maximum and retries, bounded by `maxAssignmentIdAttempts` (5), and notifies the director if it gives up. The query orders by `AssignmentID`, not by item id. |
| **R-H2** | Tier 2 and tier 3 escalations ran `runAfter` the owner's card **succeeding**. An owner who had left, or had no Teams licence, suppressed the director DM, the channel post and the manager email — the escalation that exists *because* the owner is unresponsive was gated on reaching the owner. | **Fixed.** Each tier runs on `[Succeeded, Failed, Skipped, TimedOut]`, records its own outcome, and partial failures are reported to IT. |
| **R-H3** | A distinct mechanism from C1: the diff compared a trigger snapshot against a versions array read at a **different instant**. | **Fixed** by the same single-read version walk. |
| **R-H4** | The Admin audit screen paged **oldest-first** (`ID > cursor` from 0) and sorted the newest-first gallery over only the 100 oldest loaded rows. On day 400 reaching today took 400 clicks, and the CSV export exported the oldest hundred. | **Fixed.** The cursor is seeded from the maximum id and pages descending (`ID < cursor`). |
| **R-H5** | `ModuleCompletion`'s idempotency marker was an Audit Log row read back by filtering the **unindexed** `NewValue` across a 90-day window — around nine thousand rows at a hundred a day, so past 5000 the query is *refused*. No `Catch`. The flow would have failed permanently and silently. The window also meant the marker expired. | **Fixed.** The marker is a `SystemState` row on a unique indexed key and never expires. DEVIATIONS D-14, ADR [0011](decisions/0011-system-state-as-a-separate-list.md). |
| **R-H6** | Reviewers saw an **empty board**. The Review screen fetched 100 documents by id and filtered `Reviewer` client-side, and Review is their only screen. A reviewer assigned documents 380–450 had to click "Load next 100" four times; at 5000 documents, fifty. The move buttons also read a collection only ever populated on a screen reviewers are navigated away from. | **Fixed.** Indexed `OwnerEmailText` / `ReviewerEmailText` shadows filtered server-side (DEVIATIONS D-13, ADR [0013](decisions/0013-delegable-shadow-columns-for-person-fields.md)), and the scorecard projection moved into a `ScorecardLoader` component every screen hosts. |
| **R-H7** | `Rejected → Draft` was a **dead end**. The app had no create form and no Patch call site that wrote `Reviewer`, `ReviewDueDate`, `DueDate`, `Owner`, `DocumentName` or `SharePointDocumentLink` — and `reviewDueDatePresent` requires a future date, so once a review date passed a reworked document could never re-enter `In Review` through the app. | **Fixed.** A create form allocates the next `DocumentID` at save time, and the detail panel edits `Reviewer`, `ReviewDueDate` and the other fields the rework cycle needs. |
| **R-H8** | Executives received a permanent error toast every 30 seconds: the Dashboard read Review Assignments unconditionally, a list the contract grants them `None`, on their only screen. | **Fixed.** The read is gated on `RoleCanReadReviewAssignments(varUserRole)` rather than on catching the expected 403. |
| **R-H9** | **No status-machine guard was enforced in any flow.** The approval flow substituted the literal `"No comments supplied."` and wrote `Status = Rejected` anyway, violating `reviewerCommentsPresent` — which the app *does* enforce. Nothing validated that the named reviewer was a reviewer. | **Fixed.** A rejection with no comments now closes the assignment, tells the responder comments are required, writes a `ReviewSubmitted` audit row recording the blocked attempt, and **leaves the registry status alone**. The flow also checks `reviewerIsNotOwner` and the reviewer's membership of `documentReviewersGroupId` before creating an assignment. |
| **R-H10** | Deployment was **unsatisfiable**: the docs required Microsoft 365 groups for role resolution, while `Set-ReguFlowPermissions.ps1` hard-coded the *security*-group claim `c:0t.c\|tenant\|…`. Unified groups → roles work, permissions broken. Security groups → permissions work, everyone silently demoted. | **Fixed.** The script branches on `GroupTypes -contains 'Unified'` and emits the matching claim; both kinds are supported and the docs describe both. |
| **E-2** | The transition guard and role table was **not pinned by the tests**. `statusMachine.test.ts` iterated the contract's own table to assert the contract's own table, and the fixture satisfied every guard. Dropping `reviewApproved` from `QC Pending → Approved` — the final regulatory sign-off — passed all 282 tests. | **Fixed.** All nine transitions' `allowedRoles` and `guards` are asserted as literals in the contract test. |
| **E-R19** | The readiness **ready-set was untested**: no test scored an `In Review` document, so mutating the ready set to include it passed everything. | **Fixed.** |
| **E-V5** | Three contract numbers were copied into artifacts and compared with nothing. `DailyReminder`'s `Compute_escalation_tier` carried `48` and `168` as literals: setting `escalation.tiers[1].overdueHoursAtLeast` to 24 failed the `powerapps` and `prototype` tier checks and left `flows` green, so the one artifact that decides when a director or a manager is actually notified kept the old thresholds. `nfDueSoonMaxDays` — the colour of every card on the board — and `nfScorecardRefreshMs` were absent from `checkNamedConstants`; changing `nfDueSoonMaxDays` to 5 passed the entire suite. | **Fixed.** `checkEscalationThresholds` parses the tier expression and compares every threshold with `escalation.tiers`, erroring rather than skipping when the expression stops being readable, and both named formulas are pinned in `checkNamedConstants`. |
| **E-V1…V4** | Four ways to make the validator pass vacuously: deleting the whole `DataSources/` directory (a glob with no floor), renaming a `ContractKey` inside a descriptor, deleting three of six flows (the check fired only at *zero*), and the Teams manifest not being validated at all. | **Fixed.** Expected-set floors on flows, cards and data sources; unknown descriptor keys reported; the manifest validated against a vendored 1.17 schema. |

---

## Medium

| # | Finding | Status |
|---|---|---|
| **M1 / R-M12** | The executive Dashboard showed the top-overdue table with document ids, names, owners and days overdue — a per-owner missed-deadline leaderboard, the exact thing D-04's rationale refuses, on the one screen executives can see. | **Fixed.** `RoleSeesDocumentDetail()` gates it, and the detail fields are **not projected into the client at all** for that role rather than being hidden by a `Visible` property. |
| **M2** | Owner == Reviewer was prevented nowhere but a seed README sentence, enabling a full self-approval chain: author sets themselves as reviewer, approves their own document, satisfies `reviewApproved`, and only the director-only sign-off remains. | **Fixed.** `reviewerIsNotOwner` is a contract guard on `Draft → In Review` (DEVIATIONS D-17), enforced in the engine, the app and `DocumentApproval` — which notifies the director as well as the owner when it fires. |
| **M3** | The identity of the actual approver was never recorded. Power Automate approvals can be reassigned, so an assignment reading `Reviewer = X` could be the record of an approval given by Y. | **Fixed.** A `ReviewSubmitted` audit row carries the responder identity on the approve, reject and blocked paths. |
| **M4** | Nine registry columns were editable with **zero** audit trail — notably `SharePointDocumentLink` (repointing it swaps the file behind an approved record), `ApprovalDate`, `eCTDModule` and `Comments`. Append-only protects a field's version history, not its current value. | **Fixed.** `contract.auditing.trackedFields` now declares eight fields and the logger carries all eight (DEVIATIONS D-15). |
| **M5** | `Set-ReguFlowPermissions.ps1` returned early when `HasUniqueRoleAssignments` was true, without inspecting the ACL, and **never removed non-contract principals** — while `docs/security.md` claimed the opposite: "any binding the contract does not mention is removed on every run". | **Fixed.** `Remove-ReguFlowUndeclaredListPrincipal` enumerates `RoleAssignments` and removes every principal the contract does not name, unconditionally, exempting only the service account and site collection administrators (by property, not by an allowlist of names). |
| **M6** | `src/teams/manifest.json` carried four literal GUIDs including a real-looking `tenantId`, and the `hygiene` check **blanket-allowlisted the whole file**, so the validator reported zero findings and `docs/security.md` said the repository contained no tenant identifiers. | **Fixed.** `${TEAMS_*}` tokens rendered by `build-package.sh`, which fails on any unresolved token; the hygiene exemption is now field-by-field (the app `id` and two nil-UUID properties only). |
| **M7** | Adaptive-card Markdown injection through `DocumentName` into director and channel cards; `selectAction.url` unvalidated. | **Fixed.** Markdown metacharacters escaped before every card `TextBlock`; link hosts allowlisted against the site URL, with the site root as the fallback. |
| **M8** | CSV formula injection: the export did RFC 4180 quoting but did not neutralise a leading `=`, `+`, `-`, `@` or tab. | **Fixed.** `CsvCell()` prefixes such cells with a single quote. |
| **R-M1** | The 72-hour timeout race: `ApprovalCompleted` was a Logic Apps variable, not safe across parallel branches, so both branches could act — a document approved **and** "review overdue" posted to the director and the channel. | **Fixed.** The timeout branch re-reads the assignment's `ReviewStatus` before posting anything. |
| **R-M2** | `ModuleCompletion` could double-post (read-then-write with no lock, marker written *after* the post) — and inversely, reading the previous version live meant an edit 20 seconds after the final approval made `PreviousStatus = "Approved"` and the celebration never fired, silently. | **Fixed.** The marker is taken **before** the post, as a lock, with a compensating delete if the post fails and an email to IT naming the exact row if the delete also fails. The previous version is located by the trigger's own version label rather than by position. |
| **R-M3** | `varToday` was frozen at `OnStart` and used for `ApprovalDate`. A session left open over a weekend stamped a stale approval date into a regulated record. | **Fixed.** `DayOnly(Now())` is evaluated at patch time. |
| **R-M4** | The Dashboard gauge cleared filter variables and navigated, but `Registry.OnVisible` only re-queried when the collection was empty — stale filtered rows presented as "all open documents". | **Fixed.** |
| **R-M5 / S3** | Group-member resolution reads only the first page of `Office365Groups.ListGroupMembers`, so a member past the page boundary was **silently demoted** to the `Executives` fallback. | **Partially fixed — see Open (accepted) 5.** The app now distinguishes "could not tell" from "not a member" and raises "role could not be confirmed"; the page-1 limit itself remains. |
| **R-M6 / S4** | `Comments` is append-only and written read-modify-write with no ETag: concurrent appenders lose updates, and the whole thread is rewritten on every status change. | **Open (accepted) — see 6.** |
| **R-M7** | The Admin bulk submission-target write was N+1 (`LookUp` inside `ForAll`) over the truncated scorecard, firing roughly 1500 flow runs, and its help text claimed the Audit Logger recorded it — `SubmissionTargetDate` is not a tracked field, so zero rows. | **Fixed.** The claim was removed and the write no longer iterates a truncated projection. |
| **R-M9** | Deleting a registry item stripped every historical audit row of its subject: the lookup resolves by join, so the Admin screen rendered `-`. | **Fixed.** `AuditLog.DocumentIDText` is a required, indexed, denormalised copy written at audit time, and it is what the screens and the export use. |
| **R-M10** | `$top: 5000` with `minimumItemCount: 5000` truncated silently past 5000 on a monotonically growing filter. | **Fixed.** Both flows page with an explicit page budget and **fail the run** when the budget is exhausted, rather than proceeding on a partial set. |
| **R-M11** | `Office365Users.ManagerV2()` was called inside a gallery template, re-firing on every render and scroll for up to 25 rows. | **Fixed.** Managers are resolved once, grouped by owner, into a collection the gallery reads. |
| **E-D1** | `reviewerCommentsPresent` accepted **inherited** comments, so a rejection could be justified by the previous cycle's *approving* comment — and the test ratified the behaviour rather than catching it. | **Fixed.** The contract's guard definition now requires comments supplied with this rejection, and the engine enforces it. |
| **E-S1…S3** | Mis-severitied warnings: renaming away all five contract-pinned named formulas produced five warnings and a **green** build; an unknown recurrence time zone and a missing adaptive card likewise. | **Fixed.** All three are errors. |
| **E-D2** | `DUE_SOON_MAX_DAYS = 2` was restated in TypeScript, contradicting the engine's own claim that nothing restates a contract value, and leaving the contract's `dueDateBands[].condition` strings as dead text. | **Fixed.** `dueDateBands.dueSoonMaxDays` is an explicit numeric in the contract. |
| **E-B2** | `approvalFlow.timeoutHours` (72) and `timeoutIso8601` (`PT72H`) could disagree silently — the flow implements the ISO form and every screen and document implements the hours. Changing `onApprove.setStatus` from `QC Pending` to `Approved`, skipping QC entirely, produced zero findings. | **Fixed.** The `contract` check parses the ISO duration and compares it against the hours, and the approve-path status is pinned. |
| **E-C1** | CI's `validation-report.json` was **corrupt on every run**: `npm run validate -- --json > file` prepended npm's two-line banner, `json.load` failed at line 2, and `\|\| true` plus a lenient upload policy hid it. | **Fixed.** CI invokes `tsx` directly, parses the result before uploading, and the upload fails when the file is missing. |

---

## Low

| # | Finding | Status |
|---|---|---|
| **L1** | `Import-SampleData.ps1 -WhatIf` **still wrote**: resolving a UPN calls `New-PnPUser`, an `EnsureUser` that stamps every seed UPN into the site's User Information List. | **Fixed.** Under `-WhatIf` the resolution is skipped entirely and a sentinel id is carried through the conversion. |
| **L2** | `Remove-ReguFlow.ps1` had no production guard; `-Confirm:$false` destroyed the Audit Log with no prompt. | **Fixed.** `-ExpectedSiteUrl` is mandatory and must match `-SiteUrl`; the Audit Log item count is read first and an item count over `-AuditLogItemThreshold` (default 25) requires `-IAcceptAuditLogDestruction`. |
| **L3** | CI installed unpinned `ajv@8` / `ajv-draft-04@1` / `ajv-formats@3` and PSScriptAnalyzer, and the manifest schema gate **failed open** on a network error. | **Fixed.** Exact versions for everything installed at run time; the schema is vendored at `tools/validate/schemas/teams-manifest-v1.17.schema.json`, so there is no network fetch to fail open on. |
| **L4** | `ClientIPAddress` was written by nothing, while D-05 and the docs described code that populated it "from the Teams/host context". | **Open (accepted) — see 2.** Documented honestly as D-18. |
| **L5** | The Teams manifest requested `messageTeamMembers` with no bot declared and nothing using it. | **Fixed.** `permissions` is `["identity"]`. |
| **E-D3** | `documentLinkPresent` was stricter than the contract text and rejected `ms-word:ofe|u|https://…` — the Office protocol-handler form real SharePoint hands out. | **Fixed.** The guard definition and the engine accept `http`, `https`, `ms-word`, `ms-excel` and `ms-powerpoint`. |
| **E-D4** | "Most recent assignment" ranked incommensurable clocks (`completedDate ?? assignedDate ?? dueDate`), so a still-pending assignment with a **future** due date outranked a review completed today — failing safe, but blocking legitimate sign-offs. | **Fixed.** `statusMachine.assignmentRanking` states the rule explicitly: completed assignments first, then `CompletedDate` descending; open ones by `AssignedDate` descending; **never** by `DueDate`. |
| **E-R1** | The `(ready * 100) / total` ordering the code calls load-bearing was itself untested. | **Fixed**, with the real discriminator (23/40 → 58 correct versus 57). The prototype computes it the same way and `npm run validate prototype` compares the two. |
| **E-misc** | Untested edges: `isSameDayInZone` comparing day-of-month only; sub-second zone offsets; **UPN dedupe and grouping being case-sensitive**, so `Alice@…` and `alice@…` became two owners with two escalation episodes. | **Fixed.** Person comparison normalises to lower case in the engine, and the audit diff compares people case-insensitively so a directory casing change is not recorded as a change of person. |
| **E-CI** | No coverage gate, no test-count floor, no `npm audit` step; a glob that stopped matching was a warning. | **Fixed.** `tools/validate/test-baseline.json` (11 files, 400 tests) is enforced as a hard floor, and CI audits dependencies. There is still no coverage gate. |
| **E-dead** | `readinessScoring.criticalPathAlert.excludesEmptyModules` was a **dead flag** — setting it false changed nothing, because the code skipped null-percent modules anyway. | **Fixed.** The flag is now read and honoured. |
| **misc** | `connections.reference.json` set `source: "Invoker"` on every connection while its own note said the flows must run as the service account — so every loop guard compared the item `Editor` against a parameter default belonging to a different principal, and failed **open**, silently. | **Fixed.** Every connection is `source: "Embedded"`, and the flows terminate `Failed` when `serviceAccountEmail` is empty rather than running with a vacuous guard. |
| **misc** | `FlowHealthMonitor` computed `mul(-24, 3) = 72` UTC hours and lost a run across the autumn DST boundary. | **Fixed.** Both windows are subtracted in the configured zone and converted back to UTC. |
| **misc** | DEVIATIONS D-12 described a heartbeat that **did not exist** — the monitor read run history. | **Fixed.** The heartbeat exists, and the mechanism change is ADR [0012](decisions/0012-heartbeat-over-run-history-polling.md). |
| **misc** | `Escalation.flow.json`'s description named a canvas-app caller that does not exist, and `int()` on an unvalidated payload threw **inside its own validation** — the run failed with no `Response` and the caller hung to timeout. | **Fixed.** The description matches reality (see Open 8), and validation no longer parses before it checks. |
| **misc** | The prototype freezes its reference date at 2026-08-28. | **Accepted.** It is a prototype over a fixed seed; a moving date would make the documented figures unreproducible. |

---

## Suspected findings, and what became of them

The reviews separated things they had **verified** from things they suspected and could not confirm
without a tenant. Recording the difference matters, because a suspicion presented as a finding is
how a review loses its credibility.

| # | Suspicion | Outcome |
|---|---|---|
| **S1** | `BreakRoleInheritance(copyRoleAssignments: $false)` may grant the running admin a direct Full Control ACE, which the Audit Log protection check would then throw on — failing the very first deployment on an artifact of its own previous step. | **Confirmed and handled.** The exemption is derived from a property of the principal — *is it a site collection administrator?* — rather than from a static allowlist of names, which would have to be edited per environment and would silence every future unexpected writer the same way. It is reported loudly on every run. |
| **S2** | `items(<id>)/versions` may not include the **current** version. If so, every diff would be off by one and every audit row wrong — the entire compliance record rests on this assumption. | **Mitigated, not resolved.** The walk locates the trigger's own version by label rather than assuming a position in the array, and falls back to the current version's `VersionId` when it cannot. It cannot be settled without a tenant, and it remains the single assumption the audit trail most depends on. |
| **S3** | `Office365Groups.ListGroupMembers` is non-delegable and paged; a member past page 1 falls back to `Executives` (fails closed). | **Confirmed.** See Open (accepted) 5. |
| **S4** | `Comments` append-only under a connector read-modify-write may duplicate or grow unbounded. | **Confirmed.** See Open (accepted) 6. |

## Verified clean

Reported plainly, because a review that only lists problems tells you nothing about what was
checked. These were examined and found correct:

- **Time handling.** `SpDay` / `ToUtcInstant` are correct under both possible connector semantics
  for negative UTC offsets, and the flow-side `Initialize_DueCutoffUtc` matches them. The ticks
  constant `36000000000` is exact.
- **No trigger loop** in any flow.
- **No divide-by-zero** anywhere, and the engine proves no registry shape can produce one.
- **Adaptive cards** are valid Adaptive Cards 1.4.
- **`Add-ReguFlowIndexes.ps1`** is correct, including its refusal to exceed 20 indexes per list and
  to index an unindexable type.
- **The fail-closed role default** points the right way: any failure leaves the least-privileged
  role in place.
- **CI's trigger and permission model.** `pull_request` rather than `pull_request_target`,
  `contents: read`, no secrets, environment variables rather than shell interpolation; fork PRs
  cannot obtain write access or secrets.
- **The prototype's `esc()`** is complete across all four `innerHTML` sinks.
- **`build-package.sh`** uses `set -euo pipefail` and quotes every expansion.
- **No ODATA or CAML injection** anywhere; **no credentials** written to disk, console or
  transcript.
- **`npm audit`: zero vulnerabilities**, zero production dependencies.
- **TypeScript strictness.** `tsc` exits 0 under `strict`, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes` and `verbatimModuleSyntax`, with zero `any`, zero
  `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`, and zero non-null assertions.
- **A validator check that throws** is caught, recorded as `check.crashed`, reported as an error and
  fails the build — it cannot pass by crashing.
- **`vitest` exits 1 with zero test files**, so the suite cannot vacuously pass by losing *all* its
  tests. (Losing *some* is what the test-count floor is for.)
- **Prototype versus engine rounding.** The prototype's real functions were executed against the
  real 140-row seed: 90/140 = 64% overall, modules 100/33/62/88/45, identical to the engine.
  Brute-forcing every `(ready, total)` pair for `total <= 500` found no case where the prototype's
  epsilon `roundHalfUp` and the engine's `floor(x + 0.5)` disagree.

---

## Open, accepted limitations

Each of these is real, understood, and deliberately not fixed. They are the items UAT acceptance
criterion 7 requires somebody to read and explicitly accept.

1. **Reviewer row-level security is half built (D-09).** The list-level own-items-only setting and
   the custom role definition exist; the flow-driven item-level permission stamping does not. As
   shipped, reviewers cannot edit their own assignment rows at all — a functional gap that fails
   closed, not a privilege escalation. UAT scenario G5 records the actual behaviour.
2. **`ClientIPAddress` is provisioned and written by nothing (D-18).** Power Apps has no client IP
   function and anything a flow could capture is the Power Platform gateway's address, not the
   user's. The column exists for schema compatibility with the PRD and is always blank.
   Access-origin questions are answered from the Microsoft 365 unified audit log.
3. **The email shadow columns lag.** They are maintained by `AuditLogger`, so a just-assigned
   reviewer appears on their own board only after the next cycle — and never while that flow is off.
   This is a consequence of the fix for R-H6, not a leftover.
4. **`AuditLog.ActorUser` has no Text shadow**, so the Admin screen's actor filter is client-side
   over the loaded page. Adding one would put a denormalised copy of the actor on the append-only
   write path, which is the one place an extra field is an extra thing that can fail after a row is
   committed. Compliance exports come from PnP instead.
5. **Group-member resolution still reads one Graph page.** The app now raises "role could not be
   confirmed" rather than silently demoting a user, which is a better failure, not a fix. The
   supported answer is a flow calling Graph `/me/memberOf`, which pages properly and works for pure
   security groups too.
6. **`Comments` appends are read-modify-write with no ETag.** Concurrent appenders can lose an
   update, and a status change rewrites the whole thread into a new version. The compensating
   control is list versioning, which the contract requires on the Document Registry — and which
   silently degrades append-only to overwrite if anybody turns it off.
7. **Two `Action` choices are declared and never written.** `DocumentUpload` (no flow watches the
   library) and `EscalationSent` (escalation state lives on the registry row). Filtering the audit
   log by either returns nothing. Either add the writes or narrow the choice list.
8. **The Escalation endpoint's authentication is a manual configuration step**, and nothing in this
   repository can verify it was performed. Every code-side control is worthless if the trigger is
   left anonymous.
9. **The version walk is bounded at 20 versions** (`versionWalkLimit`). A burst larger than that
   between two logger runs cannot be fully reconciled from a single read.
10. **The heartbeat proves execution, not success.** It is refreshed at the end of every run,
    including a failed one, because it answers "is this flow still running at all".
11. **Nothing watches the watcher.** If `FlowHealthMonitor` is turned off, no alert is generated.
    Compensated by a monthly manual check that it produced a run in the last 48 hours.
12. **The CSV export uses a `data:` URI**, which is capped at a few megabytes and is blocked
    outright in the Teams-embedded and mobile players. Large exports must come from PnP.
13. **There is no coverage gate** in CI, only a test-count floor and the point-in-time mutation
    score.
14. **Three mutation survivors remain in the engine.** Each was proved *equivalent* by exhaustive
    differential enumeration over the reachable input domain — no test could distinguish them —
    which is a different thing from being untested, and is recorded rather than rounded up to 100%.
15. **Nothing here has ever run against a live Microsoft 365 tenant.** Every fix above was made in
    an artifact and verified by reading, by the engine tests, or by the validator. None of it has
    been observed working. That is the honest state of this repository and no amount of review
    changes it.
