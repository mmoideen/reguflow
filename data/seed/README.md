# ReguFlow seed dataset

Synthetic but internally consistent data for a single US BLA submission, used to populate a
development SharePoint site, to exercise the Power Automate flows before real documents exist,
and to drive the clickable prototype in `prototype/`.

Every property name is the **internal** column name from `contracts/reguflow.contract.json` -
not the display name. `DocVersion` is `DocVersion`, never `Version`; `RegistryDocumentID` is the
lookup, never `DocumentID`, on the child list.

| File | Rows | Maps to |
|---|---|---|
| `document-registry.seed.json` | 140 | `lists[].key == "DocumentRegistry"` |
| `review-assignments.seed.json` | 129 | `lists[].key == "ReviewAssignments"` |
| `users.seed.json` | 15 | Entra users referenced as `Owner` / `Reviewer` |
| `system-state.seed.json` | 2 | `lists[].key == "SystemState"` |

All four files are top-level JSON arrays. There is no wrapper object and no metadata block, so
`json.load(f)` gives you the rows directly.

---

## Contract 2.0.0 additions

**`OwnerEmailText` / `ReviewerEmailText`** are on every registry row and mirror `Owner` and
`Reviewer` exactly. They are indexed Text shadows of the Person columns, because a SharePoint
Person column is never delegable in Power Apps: filtering the registry by owner or reviewer
client-side truncates at the delegation limit and silently hides rows, which is how a reviewer
whose documents sit past the first page opens the Kanban board - their only screen - and sees
nothing. At runtime the Audit Logger flow maintains them on every write; in the seed they are
simply written alongside the person value.

`ReviewerEmailText` is `null` on exactly the 22 `Draft` rows where `Reviewer` is `null`. Anything
that loads this data and writes only the Person column, or writes the display name into the
shadow instead of the UPN, breaks the app's server-side filters without breaking any test that
only reads the Person column.

**`system-state.seed.json`** populates the new `SystemState` list, the small key/value list that
holds flow coordination state so that operational bookkeeping never enters the Audit Log - which
is a regulatory record of business events, not a scratchpad. Two rows:

| `StateKey` | Why it is here |
|---|---|
| `ModuleCompletionPosted\|Module 1` | Module 1 is the module at exactly 100% (edge case 1 below), so its celebration has already been posted. The marker is what stops `ModuleCompletion` posting it again on the next write to any Module 1 document. `StateKey` is unique and indexed, so writing a marker is an upsert, not an append. |
| `Heartbeat\|DailyReminder` | The dead man's switch. The key is the contract's `escalation.deadMansSwitch.heartbeatKey` verbatim - change one and you must change the other. `UpdatedAt` is `2026-08-28T12:02:31Z`, minutes after the 08:00 America/New_York reminder slot on the reference date, so it is fresh against `staleAfterHours: 72` and the health monitor does not alert. |

`UpdatedBy` is Text, not Person, because the writer is always the service account; it names the
flow that wrote the row.

**`reviewerIsNotOwner`** is now a contract guard on `Draft -> In Review`, not just a convention
described in this file. No registry row has `Reviewer == Owner`, no row has
`ReviewerEmailText == OwnerEmailText`, and no review assignment names the document's own owner as
its reviewer. Without it an author can review their own document and the only remaining control
is the director-only final sign-off.

---

## What it represents

A biologics licence application for the fictional investigational product **RFX-101**, filed as a
rolling submission. Module 1 administrative content and most of the nonclinical package have
already gone to the agency; the quality package is largely approved; the clinical study reports
and the CTD summaries are still in flight. That is a realistic mid-submission posture and it is
what produces the scorecard shape described below.

**No real company, product, person, study, or email domain appears anywhere in this dataset.**
User principal names are on the reserved `@contoso.com` domain (`example.com` is reserved
by RFC 2606 and can never be registered). Document links point at the placeholder SharePoint host
`contoso.sharepoint.com`. The programme code `RFX-101` and every study number
(`RFX101-101`, `RFX101-301`, ...) are invented for this dataset. `MF-11482` is an invented master
file number.

---

## Reference date

**2026-08-28.** Every date in the dataset is anchored to it. "Overdue", "due today", escalation
tiers, and the critical-path window are all evaluated as if today were 2026-08-28, so the dataset
tells the same story no matter when it is loaded.

- Programme submission target: **2026-11-15** (79 days out).
- Module 2 carries a per-document `SubmissionTargetDate` override of **2026-09-18** (21 days out).
  The CTD summaries must be locked ahead of the publishing cycle, which is exactly the situation
  the contract's per-document override exists for.

### Date formats

The contract distinguishes `displayFormat: "DateOnly"` from `displayFormat: "DateTime"`, and the
seed follows it:

- `DueDate`, `ReviewDueDate`, `ApprovalDate`, `SubmissionTargetDate`, `AssignedDate` - `YYYY-MM-DD`.
- `LastReminderSent`, `CompletedDate` - full ISO-8601 UTC, `YYYY-MM-DDTHH:MM:SSZ`.

`LastReminderSent` is always `2026-08-28T12:00:00Z`, which is 08:00 in `America/New_York` on that
date - the contract's `escalation.scheduleCron` slot, expressed in UTC.

---

## The scorecard this data produces

Computed with the contract's formulas (`count(ready) / count(all)`, `roundHalfUp`, precision 0;
ready = `Approved` or `Submitted`):

| Scope | Ready / total | Exact | Rounded | Gauge zone |
|---|---|---|---|---|
| **Overall** | 90 / 140 | 64.2857% | **64%** | yellow |
| Module 1 | 18 / 18 | 100.0000% | **100%** | green |
| Module 2 | 4 / 12 | 33.3333% | **33%** | red |
| Module 3 | 28 / 45 | 62.2222% | **62%** | yellow |
| Module 4 | 22 / 25 | 88.0000% | **88%** | green |
| Module 5 | 18 / 40 | 45.0000% | **45%** | red |

Status mix: 64 Approved, 26 Submitted, 22 Draft, 16 In Review, 8 QC Pending, 4 Rejected.

---

## Deliberate edge cases

**1. Module 1 is at exactly 100%** - exercises the module completion celebration flow
(PRD 3.2.5 / workflow 3.3.3). It is the only module with no open documents.

**2. Two modules are below 50%, but only one raises a critical-path alert.**
The contract requires **both** conditions (`requiresBothConditions: true`):

| Module | Readiness | Days to target | Alert |
|---|---|---|---|
| Module 2 | 33% (< 50) | 21 (< 30) | **fires** |
| Module 5 | 45% (< 50) | 79 (not < 30) | does not fire |

Module 5 is the trap: an implementation that ORs the two conditions, or that ignores the
submission target entirely, will raise a false alert here. Module readiness is scored against the
*earliest* `SubmissionTargetDate` among that module's documents, since that is the binding date.

**3. Thirteen genuinely overdue documents across all three escalation tiers.**
Overdue means `DueDate < 2026-08-28` and `Status` not in `["Approved", "Submitted"]`.
`EscalationLevel` on each row is the tier the daily flow would already have reached, so a
re-run on 2026-08-28 is a no-op - which is the idempotency property the contract describes.

| Tier | Threshold | Count | Documents |
|---|---|---|---|
| 1 - OwnerReminder | >= 0h overdue | 4 | `REG-2026-0030`, `0125`, `0126`, `0133` (all 24h) |
| 2 - DirectorEscalation | >= 48h | 5 | `REG-2026-0029` (96h), `0050` (144h), `0070` (72h), `0091` (48h), `0118` (120h) |
| 3 - ManagerEscalation | >= 168h | 4 | `REG-2026-0021` (384h), `0023` (264h), `0061` (576h), `0121` (192h) |

`REG-2026-0091` sits exactly on the 48h boundary and `REG-2026-0121` exactly on 192h; both are
useful for checking `>=` versus `>` in a tier implementation.

**4. The missing-manager escalation path.** `REG-2026-0023` (2.5 Clinical Overview) is a tier-3
overdue document owned by `priya.raghunathan@contoso.com`, whose `managerUpn` is `null`.
Tier 3 notifies `["owner", "ownerManager", "regulatoryDirector"]`, so the flow must send to the
owner and the regulatory director and skip the manager without failing the run. A naive
"Get manager (V2)" step with no null branch fails the whole flow here.

**5. A document due today, not overdue.** `REG-2026-0019` (2.1 CTD Table of Contents) has
`DueDate` equal to the reference date. It is **not** overdue and must render in the `dueSoon`
band, never `overdue`. Its `EscalationLevel` is nevertheless `1`, because tier 1 has
`overdueHoursAtLeast: 0` and the contract explicitly notes it "also fires for documents due
today". This is the row that separates the escalation rule from the colour-band rule.

**6. Ready documents with due dates in the past.** All 90 ready documents were due before the
reference date. Every one has `EscalationLevel: 0` and no `LastReminderSent`, and the due-date
bands must classify them as `complete`, never `overdue` (`dueDateBands.excludedStatuses`).
Any implementation that colours by date before checking status will paint 90 documents red.

**7. Five documents in the `dueSoon` band** (`DueDate` between today and today + 2 days
inclusive) so the yellow band is populated in more than one Kanban column:
`REG-2026-0019` (today, Draft), `REG-2026-0074` and `REG-2026-0096` (tomorrow, Draft and
In Review), `REG-2026-0071` and `REG-2026-0116` (today + 2, In Review and Draft). The band edge
at today + 2 is inclusive, per the contract's `dueDateBands` note about whole days.

**8. Rejected documents.** Four rows carry `Status: "Rejected"`; each one's most recent review
assignment is `ReviewStatus: "Complete"` with `ReviewOutcome: "Rejected"` and non-empty
`ReviewerComments`, which is what the `reviewerCommentsPresent` guard requires.

**9. Documents with more than one review cycle.** Eleven documents carry two assignments - an
earlier `Complete`/`Rejected` cycle followed by a later `Complete`/`Approved` one. Review
Assignments is a one-to-many child list, and any code that assumes one assignment per document
(or takes `First()` rather than the most recent) will read the wrong outcome for these.

**10. Two users with no manager.** `priya.raghunathan` is the most senior ReguFlow user
(Senior Director, Regulatory Affairs) and `karl.osterhagen` is the VP of Technical Operations;
both report to people outside the application's user scope, which is what an Entra export scoped
to app users actually looks like. Priya is the one that matters for testing, because she owns an
overdue tier-3 document (edge case 4 above).

**11. Workload is deliberately lopsided.** `elena.vasquez` owns 5 of the 13 overdue documents.
The clinical summary and CSR workstream is the bottleneck in this dataset, which is why Module 2
and Module 5 are the two modules under 50%. The top-5 overdue table on the dashboard is meant to
surface exactly this pattern.

---

## Invariants the data satisfies

These hold for every row and are what `tools/validate` should assert:

- `DocumentID` matches `^REG-(19|20)[0-9]{2}-[0-9]{4}$`, is unique, and runs sequentially
  `REG-2026-0001` .. `REG-2026-0140`. `AssignmentID` likewise, `RA-2026-0001` .. `RA-2026-0129`.
- Every `Status` is one of the six contract choices; every `eCTDModule` is one of the five;
  every `Section` begins with its module number.
- `ApprovalDate` is non-null **if and only if** `Status` is `Approved` or `Submitted`, and is
  never later than the reference date.
- `Reviewer` and `ReviewDueDate` are non-null for every document past `Draft`, and null for
  every `Draft` document (a draft has not been routed yet).
- `Reviewer` is never the same person as `Owner` - segregation of duties, the same control that
  stops an associate self-approving in the status machine. This is the contract guard
  `reviewerIsNotOwner` on `Draft -> In Review`, and it holds for the review assignments too: no
  assignment names the document's own owner as its reviewer.
- `OwnerEmailText` equals `Owner` and `ReviewerEmailText` equals `Reviewer` on every row,
  including the `null` case.
- Every `StateKey` in `system-state.seed.json` is unique; the heartbeat key is exactly
  `escalation.deadMansSwitch.heartbeatKey`; a `ModuleCompletionPosted|<module>` marker exists for
  the module at 100% and for no other module.
- `EscalationLevel` is `0` for every ready document, `0` for every document with a future due
  date, and equal to the computed tier for every document at or past its due date.
  `LastReminderSent` is non-null exactly when `EscalationLevel > 0`.
- Every `RegistryDocumentID` in the review assignments resolves to a document in the registry,
  and no assignment exists against a `Draft` document.
- `ReviewOutcome` and `CompletedDate` are non-null **if and only if** `ReviewStatus` is
  `Complete`. Every `Rejected` outcome carries non-empty `ReviewerComments`.
- No open assignment (`Pending` / `In Progress`) has a due date in the past; those are `Overdue`.
- Every `Owner` and `Reviewer` UPN resolves to a row in `users.seed.json`; every `managerUpn`
  resolves within the file; there are no manager cycles; every `roleKey` is one of the five
  contract role keys, and all five are represented.

## Loading it

The JSON uses UPN strings where SharePoint expects a person field. Whatever loads this
(`infra/sharepoint/scripts`) has to resolve each UPN to a site user and write the resulting
lookup id - a person column will not accept a bare string. `Comments` is append-only, which only
behaves correctly once list versioning is on, so enable versioning before the first insert or the
comment history silently collapses to the last write.
