# ReguFlow — Power Automate workflow layer

Seven Power Automate cloud flows, delivered as Logic Apps workflow definitions in the shape a
Power Platform solution export uses: a root object whose `properties.definition` carries
`$schema`, `contentVersion`, `parameters`, `triggers` and `actions`, and whose
`properties.connectionReferences` names the connections the definition binds to.

Everything here is derived from **`contracts/reguflow.contract.json`** (contract **2.0.0**). Column
internal names, choice values, the status machine, the tracked audit fields, escalation tiers,
approval timeout, write ordering and time zone come from that file and nowhere else. No column
outside the contract is read or written.

| File | PRD | Trigger |
|---|---|---|
| `DailyReminder.flow.json` | 3.3.1 / 3.2.4 | Recurrence, daily 08:00 `Eastern Standard Time` |
| `DocumentApproval.flow.json` | 3.3.2 | SharePoint item created or modified (Document Registry) |
| `ModuleCompletion.flow.json` | 3.3.3 / 3.2.5 | SharePoint item created or modified (Document Registry) |
| `AuditLogger.flow.json` | 3.3.4 / 3.2.6 | SharePoint item created or modified (Document Registry) |
| `DocumentDeleted.flow.json` | 3.2.6 / `auditing.recordDeletions` | SharePoint **item deleted** (Document Registry) |
| `Escalation.flow.json` | 5.2 | Request (HTTP), Entra-authenticated + caller allowlist |
| `FlowHealthMonitor.flow.json` | 9 | Recurrence, daily 09:30 `Eastern Standard Time` |

Supporting files:

- `connections.reference.json` — the six connection references (SharePoint, Office 365 Users,
  Office 365 Outlook, Microsoft Teams, Approvals, Office 365 Groups) with logical names, connector
  ids, the operations each flow uses, and the environment settings to supply at import. Every
  connection is `source: "Embedded"`; see **Connection binding** below for why that is a security
  property and not a formatting detail.
- `adaptive-cards/` — the Adaptive Card payloads (schema **1.4**, the version Teams renders
  reliably). Each file is the readable reference copy of a card that a flow builds in a `Compose`
  action; the flow copies carry the binding expressions in place of the sample values.

---

## The four pieces of durable state

Three of these are new in contract 2.0.0 and they are what makes the idempotency claims below
actually true rather than approximately true.

| Where | Key / column | Written by | Read by | Purpose |
|---|---|---|---|---|
| `SystemState` | `Heartbeat\|DailyReminder` | `DailyReminder`, end of **every** run | `FlowHealthMonitor` | Dead man's switch |
| `SystemState` | `ModuleCompletionPosted\|<module>` | `ModuleCompletion`, **before** the post | `ModuleCompletion` | Celebrate a module exactly once, ever |
| `SystemState` | `AuditedVersion\|<itemId>` | `AuditLogger`, after a clean walk | `AuditLogger` | Lower bound of the version walk |
| `DocumentRegistry` | `EscalationLevel` | `DailyReminder` after delivery; **`AuditLogger` resets it to 0** | `DailyReminder` | Monotonic escalation tier |

`SystemState.StateKey` is indexed **and unique**. Both properties are load-bearing: indexed keeps
every read a single index-served row for the life of the system, and unique turns the marker write
itself into a lock, because a second writer is rejected by SharePoint rather than winning a race.

---

## DailyReminder.flow.json

**What it does.** At 08:00 America/New_York it reads every Document Registry item that is due
today or overdue and is not already in a ready status, derives an escalation tier per item, groups
the results by owner, and sends **one** Teams adaptive card per owner listing all of that owner's
documents — not one card per document.

**Time zone.** The recurrence sets `"timeZone": "Eastern Standard Time"` rather than a raw UTC
hour, so the 08:00 slot does not drift by an hour across daylight saving transitions
(contract `escalation.scheduleNote`).

**Query — cursor paged, never silently truncated.** Each page is:

```
ID gt <cursor> and DueDate lt datetime'<midnight-Z of tomorrow's local date>' and Status ne 'Approved' and Status ne 'Submitted'
```

ordered by `ID asc`, `$top = registryPageSize` (500), inside a `Do until` that stops when a short
page comes back. `ID` leads so the page is served from the primary key; the indexed `DueDate` range
clause is next; the `ne` clauses come last because SharePoint cannot satisfy a negative operator
from an index. The previous single `$top: 5000` read with `paginationPolicy.minimumItemCount: 5000`
truncated **silently** once the registry passed the view threshold — on a monotonically growing
filter that means owners stop being reminded and nothing says so. If the loop reaches
`maxRegistryPages` with a full page still coming back, the run records the truncation, emails IT and
**terminates as `Failed`**: an incomplete reminder set is never reported as a green run.

The cutoff is midnight-Z of *tomorrow's local calendar date*. SharePoint `DateOnly` columns are
stored at midnight UTC and are time-zone independent, so the correct comparison basis is the local
calendar date rendered as a midnight-Z instant, not local midnight converted to UTC.

**Tiers.** Overdue hours are whole hours between the start of today's local calendar date and the
item's `DueDate`, via `div(sub(ticks(a), ticks(b)), 36000000000)`. Due today evaluates to 0. Tiers
follow `escalation.tiers` exactly: `>= 0h` → 1, `>= 48h` → 2, `>= 168h` → 3.

- Tier 1 — adaptive card to the owner.
- Tier 2 — additionally posts the escalation card to the **Regulatory Affairs** channel and DMs the
  **Regulatory Director**.
- Tier 3 — additionally emails owner + manager + director via Office 365 Outlook `SendEmailV2`,
  with the manager resolved through Office 365 Users `Manager_V2`.

**Escalation is not chained behind reaching the owner.** Tier 2 runs on
`["Succeeded","Failed","Skipped","TimedOut"]` of the owner's card, tier 3 likewise on tier 2, and the
director DM is decoupled from the channel post. An owner who has left the company or has no Teams
licence used to suppress the director, the channel *and* the manager email — the escalation exists
*because* the owner is unresponsive, so gating it on reaching them inverted its purpose. Each
outcome is recorded explicitly (`Record_owner_card_outcome`, `Record_channel_post_outcome`,
`Record_tier_3_email_outcome`) so a failure that no longer fails the branch is still reported.

**Idempotency.** An item is actionable only when its newly computed tier is **strictly greater**
than the `EscalationLevel` stored on it. After the notifications, `EscalationLevel` and
`LastReminderSent` are written back, so a second run the same day filters to an empty set. The
write-back is gated on `OwnerNotifyFailed` being false: if any notification for that owner failed,
the tier is deliberately left where it was so tomorrow retries. The write itself carries an
exponential retry policy, and a final failure is escalated to IT with the explicit consequence
("this escalation will be re-sent every morning until `EscalationLevel` is corrected"), because a
delivered notification whose write-back failed silently repeats for ever otherwise.

**Heartbeat.** At the end of **every** run — including a run that found nothing to send and a run
whose body scope failed — the flow upserts `SystemState` key `Heartbeat|DailyReminder` with the
current UTC instant. It answers "is this flow still executing at all", which is a different question
from "did today's run succeed"; the latter is reported by the failure email and by the run status.
The `Failed` terminate happens *after* the heartbeat write, deliberately.

**Injection.** `DocumentName`, `DocumentID`, `Section` and the owner display name are escaped once,
when the pending-item list is built: a Markdown-escaped variant for Adaptive Card `TextBlock.text`
(Teams renders it as Markdown) and an HTML-encoded variant for the tier-3 mail body. The
`SharePointDocumentLink` is allowlisted to `spSiteUrl` and degrades to `registryAppUrl` otherwise, so
a link typed into the registry by an Associate cannot be handed to the director as a trusted target.
The diagnostic `FailureLog` is HTML-encoded before it reaches a mail body for the same reason.

**Failure modes handled.**

- `Manager_V2` returns **HTTP 404** for a user with no manager attribute in Entra ID. It sits in
  `Try_get_manager`, with `Catch_get_manager` on `["Failed","TimedOut"]`; `ManagerEmail` stays empty
  and the tier-3 email falls back to owner + director.
- One owner failing wholesale is contained by the per-owner `Try_owner` / `Catch_owner` pair.
- A systemic failure is caught by the outer `Try` / `Catch`, which emails IT, writes the heartbeat,
  and then terminates the run as `Failed`.

**Concurrency.** Every loop that appends to an array variable or writes to SharePoint carries
`"runtimeConfiguration": { "concurrency": { "repetitions": 1 } }`.

---

## DocumentApproval.flow.json

**What it does.** On a document entering `In Review`, verifies the contract guards, creates a Review
Assignments row, posts a review-request card to the reviewer, and starts an Approve/Reject approval
with a 72-hour timeout.

**Infinite-loop guard.** This flow writes `Status` back to the list it is triggered by, so the
trigger carries two `conditions`, evaluated before a run is even created (and therefore free):

1. `@equals(triggerOutputs()?['body/Status/Value'], 'In Review')` — the flow only ever writes
   `QC Pending` or `Rejected`, so its own writes can never satisfy this.
2. `@not(equals(toLower(coalesce(triggerOutputs()?['body/Editor/Email'], '')), toLower(parameters('serviceAccountEmail'))))`
   — no service-account write re-enters.

Condition 2 compares against a **parameter**, so the flow refuses to start when
`serviceAccountEmail` is empty (`Condition_service_account_missing`) rather than running with a
comparison that is vacuously true. A third, non-trigger guard follows in the body: an open Review
Assignment for the same document exits the run quietly, so re-saving an in-review item does not
raise a second approval.

**Contract guards enforced here, not assumed.**

- `reviewerAssigned` — an empty `Reviewer` notifies the owner and terminates; no approval is created
  with no approver and the status is left untouched.
- `reviewerIsNotOwner` — `Owner/Email` and `Reviewer/Email` are compared case-insensitively before
  the assignment is created. A match notifies the owner *and* the director (an attempted self-review
  is a segregation-of-duties event, not a typo) and terminates.
- **Reviewer role** — the Reviewer must be a member of `roles.DocumentReviewers.entraGroup`
  (`Document-Reviewers`), checked with Office 365 Groups `ListGroupMembers`. The verdict has three
  states, not two: `member`, `notMember`, and `indeterminate`. The connector pages members and
  accepts no server-side filter, so a miss against a full page is *not* proof of non-membership;
  `indeterminate` (a full page, or a directory outage) proceeds and tells the director, because
  blocking every review in a group larger than one page would be a worse failure than the one the
  check defends against. `notMember` blocks.
- `reviewerCommentsPresent` — see **Outcomes**.

**Assignment id.** `RA-YYYY-NNNN` per `namingConventions.assignmentIdRegex`, allocated inside a
retry loop (`Until_assignment_created`, up to `maxAssignmentIdAttempts`). `AssignmentID` is indexed
with `EnforceUniqueValues`, so read-max-then-increment is a race: two parallel runs compute the same
identifier and the loser's create is rejected. Each iteration re-reads the maximum and tries again.
Three further details:

- the read is `$orderby AssignmentID desc`, **not** `ID desc` — the newest *row* is not the largest
  *identifier* once a row has been deleted and re-created;
- a sequence that would exceed `9999` stops with an explicit error, because
  `formatNumber(10000, '0000')` renders five digits and fails the contract regex while SharePoint
  accepts it happily;
- `AssignedDate` and the id's year both come from `convertFromUtc(utcNow(), flowTimeZone)`, so an
  assignment created at 21:00 Eastern is no longer stamped with tomorrow's date.

There is deliberately no delay action between attempts: this repository's flow validator pins every
`Wait` in an approval-bearing flow to the contract's 72-hour approval timeout, so a short delay
cannot be expressed as one. The re-read round trip plus the create's own exponential retry policy
provide the spacing. If every attempt fails, the director is told and the run fails loudly — the
document must not sit at `In Review` looking normal with nothing behind it.

**Trigger concurrency is deliberately NOT 1.** A run of this flow parks on a human decision for up
to 72 hours. Pinning trigger concurrency to 1 would mean one document in the whole company could be
under review at a time, and every other `In Review` transition would queue behind it or be dropped.
The retry loop is the race fix. (`ModuleCompletion`, whose runs are short, *is* pinned to 1.)

**Timeout.** `Approval_branch` and `Timeout_branch` are two scopes declaring the same single
predecessor, which makes them parallel. `Timeout_branch` waits `PT72H` (`approvalTimeoutHours`,
contract `approvalFlow.timeoutHours`) and then **re-reads the assignment row's `ReviewStatus`**. It
does not read a workflow variable: a Logic Apps variable is not a safe hand-off across parallel
branches, so the timeout branch could see it still `false` while the approval branch was mid-write
and the same document would be both approved and reported to the director as overdue. The assignment
row is durable shared state and settles the question by itself. The approval is not cancelled or
reassigned (contract `approvalFlow.onTimeout`).

**Write order — `approvalFlow.writeOrder: "assignmentBeforeRegistry"`.** On both the approve and the
reject path the **assignment outcome is written first** and the registry status second. Writing the
status first meant a throttled second write left the document at `QC Pending` with no approval
evidence: `reviewApproved` then refused the director's sign-off, `QC Pending → Rejected` needed
comments they did not have, and the trigger could not re-fire because it requires `In Review`. With
the order reversed, the same failure leaves a document `In Review` with a completed, approved
assignment — a state the director can act on — and they are told about it.

**Outcomes.**

- *Approve* → assignment `Complete` / `Approved` / `CompletedDate`; then registry `Status` =
  `QC Pending`; then a `ReviewSubmitted` audit row; then the owner is notified.
- *Reject with comments* → assignment `Complete` / `Rejected`; then registry `Status` = `Rejected`
  with **append-only** comments; then a `ReviewSubmitted` audit row; then the owner is notified.
- *Reject with no comments* → **the status is not written at all.** Contract guard
  `reviewerCommentsPresent` requires comments supplied *with this rejection*; the old code
  substituted the literal `"No comments supplied."` and wrote `Rejected` anyway, which is exactly
  the guard the canvas app enforces. The assignment is still completed with `ReviewOutcome =
  Rejected` and empty comments — that records what the reviewer did, leaves `reviewApproved` false so
  nobody can sign the document off on the strength of it, and releases the duplicate-approval guard
  so a properly justified review can be raised. The responder is told comments are mandatory and the
  run terminates as `Failed`.

**Approver identity.** Approvals can be reassigned in the Approvals hub, so the row could say
`Reviewer = X` while `Y` approved. `responses[0].responder` is read into `Compose_responder` and is
what the rejection comment history names, what the `ReviewSubmitted` audit row records as
`ActorUser`, and what the owner's card shows as "Responded by". The contract's `ReviewAssignments`
list has no responder column, so the audit row is where that identity is preserved.

**Append-only comments.** `Comments` is declared `appendOnly` in the contract, but a connector
`PATCH` still overwrites the visible value. The flow reads the item first (`GetItem`), concatenates
the existing text with a timestamped new entry, and writes the concatenation. Newlines use
`decodeUriComponent('%0A')` because Logic Apps string literals have no backslash escapes.

---

## ModuleCompletion.flow.json

**What it does.** When the last document in an eCTD module reaches a ready status, posts a
celebration card to the Regulatory Affairs channel naming the module, the completion date and the
distinct owners.

**Idempotency — two guards.**

1. **Version diff (primary), computed inside one read.** The flow reads
   `_api/web/lists/getbytitle('Document Registry')/items(<id>)/versions?$top=<versionWalkLimit>` and
   evaluates *the transition the trigger fired for*, located by the trigger's
   `{OData__UIVersionString}` — not whatever `versions[1]` happens to be by the time the run starts.
   Reading `versions[1]` live meant an unrelated edit seconds after the final approval made
   `PreviousStatus = "Approved"` and the celebration silently never fired. Both halves are checked:
   the evaluated version must be in a ready status, and the one before it must not be.
2. **Durable marker (secondary), which is also the lock.** `SystemState` key
   `ModuleCompletionPosted|<module>` is read and then created **before** the post. Because
   `StateKey` enforces unique values, a concurrent run that gets past the read is rejected by
   SharePoint on the create instead of double-posting. If the post then fails, the marker is deleted
   again so a retry can still celebrate; if that compensating delete also fails, IT is emailed the
   exact `StateKey` to remove by hand — the one case that needs a human, made explicit rather than
   left as a permanently silent module.

   The marker used to live in the **Audit Log** as a fake `Action = "StatusChange"` row: flow
   bookkeeping written into a 7-year FDA submission record, read back with a filter on the
   **unindexed** `NewValue` over a 90-day window. At ~100 rows/day that query crosses the 5000-row
   list view threshold within months, after which SharePoint refuses it — and with no `Catch`, the
   flow would have failed for ever, unmonitored. It is gone. There is also no lookback window any
   more, so DEVIATION D-11's "posts once" is now literally true rather than "once per 90 days".

**Trigger concurrency is 1.** Unlike the approval flow, no run of this flow ever waits on a person,
so serialising it costs nothing and removes the read-then-write race outright.

**Module read.** Cursor-paged by `ID gt <cursor>` exactly like the daily reminder. A truncated read
would produce a celebration with a partial owner list and a wrong document count, so truncation
abandons the celebration rather than posting a wrong one; the module is celebrated on the next
qualifying write.

**Empty modules.** `readinessScoring.emptyModuleBehaviour` is `notApplicable`, so a module with zero
documents is explicitly asserted never to be "complete".

**Failure modes.** If the versions REST call fails, `Catch_read_previous_version` **fails closed**:
without a trustworthy previous status the flow cannot distinguish a genuine completion from an
incidental re-save, so it exits without posting.

---

## AuditLogger.flow.json

**What it does.** Writes one Audit Log row per changed field, for **all eight** columns in
`auditing.trackedFields`: `Status`, `Owner`, `Reviewer`, `DueDate`, `eCTDModule`,
`SharePointDocumentLink`, `ApprovalDate` and `Comments`, each with its own contract `Action` value.

**The diff is computed inside ONE read of the versions collection.** This is the fix for the
audit-erasure defect. The old flow diffed `triggerOutputs()` — a snapshot taken at *poll* time —
against `first(skip(versions, 1))` read live at *run* time. Those are two different instants, and
the 1-minute polling trigger coalesces multiple changes into a single run: two saves inside one poll
window produced an empty diff, **zero audit rows, and a run that reported `Succeeded`**. Any
Contribute user could self-approve in the SharePoint list UI, re-save an untracked field, and the
change vanished from the record the segregation-of-duties story rests on.

Now: fetch the versions once, and walk **every transition that has not yet been audited**, comparing
`versions[i]` with `versions[i+1]` from that same payload. The walk is bounded below by the
`SystemState` row `AuditedVersion|<itemId>`, holding the newest `VersionId` already audited; with no
watermark yet it falls back to the trigger's own `{OData__UIVersionString}`, so at minimum the
transition the trigger fired for is recorded. The watermark advances **only** when every row of the
walk was written, so a failure replays rather than skips: a duplicated audit row is recoverable, a
missing one is not.

**Attribution.** Each version carries its own `Editor`, and that is the `ActorUser` for that
transition — not the item's current editor. A later save by somebody else (or by the service
account) can no longer be recorded as the author of an earlier change.

**Person rendering is the UPN.** `Owner/Email` and `Reviewer/Email` are resolved **first**, then the
`OwnerEmailText` / `ReviewerEmailText` shadow columns, and only then a display name. Contract
`auditing.personRendering` is `upn` and `engine/src/types.ts` `renderPerson` returns the UPN: a
display name is neither unique nor stable, and two people can share one. Person comparisons are
case-insensitive so a directory casing change is not logged as a change of person.

**Row contents.** `EventTimestamp` is the version's own `Modified` value in UTC, not `utcNow()` —
that is exactly why the contract defines a custom `EventTimestamp` column. `RegistryDocumentID` is
written through the connector's `RegistryDocumentIDId` lookup parameter, and the new required
`DocumentIDText` carries the same identifier denormalised, so an audit row still names its subject
after the registry row is deleted. Values are truncated with `take(x, valueMaxLength)` — `take`
cannot overrun, unlike `substring`.

**Shadow columns.** When the current version's `Owner`/`Reviewer` no longer matches
`OwnerEmailText`/`ReviewerEmailText`, the flow patches the text shadows so the canvas app's
delegable, server-side filters keep working. Because the comparison is against the shadow's own
current value, the write is self-limiting: it produces one extra version whose only change is an
untracked column, which yields no audit rows and no further patch.

**Escalation reset is enforced here (R-C1).** `statusMachine.escalationResetStatuses` is
`[Approved, Submitted]` — `EscalationLevel` resets on **any** ready status, not only the terminal
one. The canvas app resets it on the transitions it makes, and the app is the only route to
`Approved`/`Submitted` in the normal path (`DocumentApproval` only ever writes `QC Pending` or
`Rejected`). But client-side is not enforcement: a Regulatory Associate holds Contribute on the
Document Registry and can set `Status` straight from the SharePoint list UI or the API, bypassing
every Power Fx formula. That document is then permanently degraded — its next overdue episode skips
the tier-1 owner reminder and opens at the Regulatory Director, or, if it had reached tier 3, never
notifies again — silently, with no error and nothing in run history.

`DailyReminder` cannot be the enforcer: its filter excludes ready statuses, so it never observes the
transition. This flow does, on every write, whichever client made it. When a walked transition lands
*on* a ready status from a non-ready one and the row still carries a non-zero `EscalationLevel`, the
level is set to 0 and `LastReminderSent` cleared. Three properties, all deliberate:

- **No audit row.** `EscalationLevel` is not one of the eight `auditing.trackedFields`. It is system
  bookkeeping, not a business event — the same reasoning that moved the module-completion marker out
  of the Audit Log.
- **It converges.** The patch creates a version, but the watermark records the version read at the
  *start* of the run, so the next run walks the bookkeeping version, finds no tracked change and no
  transition into a ready status, writes nothing and stops. Identical in shape to the shadow-column
  repair, and the two are independently guarded so at most two bookkeeping versions result.
- **It cannot cost an audit row.** The patch has its own `Try`/`Catch`; a failure lands in the
  `FailureLog` (with the consequence spelled out) and the rows already written stand.

**Trigger is deliberately unfiltered.** Unlike its siblings, this flow has no service-account
exclusion: the approval flow's own status transitions are exactly the kind of regulated change that
must appear in a 7-year audit trail.

**Failures are neither silent nor permanent.** Handled failures are still collected per row, but the
run now emails `itAdminEmail` and **terminates as `Failed`** whenever the `FailureLog` is non-empty.
The old flow collected failures and then always reported `Succeeded` with no notification, which
made an incomplete compliance record invisible to run history and to any monitor.

---

## DocumentDeleted.flow.json

**What it does.** Implements `auditing.recordDeletions`. Associates hold Contribute on the Document
Registry, which includes `DeleteListItems`, and until this flow existed nothing observed a deletion:
a deleted document leaves the readiness *denominator*, which **raises** the reported score, and left
no trace at all in the audit log. The flow reacts to SharePoint's "when an item is deleted" trigger
and writes a `DocumentDeleted` audit row.

**Two limitations, stated rather than hidden.**

- The deleted item's field values are gone by the time the trigger fires, so the human-readable
  `DocumentID` is recovered from the most recent Audit Log row for the same registry item id —
  which is precisely what the new indexed `DocumentIDText` column exists for.
- SharePoint's delete trigger does not carry the deleting user, so `ActorUser` falls back to the
  service account. The deleting principal must be read from the site recycle bin (`DeletedBy`) or the
  site collection audit log. The row records the *deletion event*; it does not make an attribution
  claim it cannot support.

A failure to write the row emails IT and fails the run.

---

## Escalation.flow.json

**What it does.** A request-triggered, single-document escalation endpoint (PRD 5.2) that performs
the tier fan-out and returns a `Response` describing exactly what was sent and to whom.

**This endpoint was an unauthenticated, public HTTP trigger that sent high-importance mail as the
service account.** Four things changed.

1. **Authentication.** The trigger sets `operationOptions: "IncludeAuthorizationHeadersInOutputs"`
   so the Entra claim headers are visible to the definition, and the body then enforces a **caller
   allowlist**: `x-ms-client-principal-name` must appear in `allowedCallerUpns`, or the request is
   answered `401` before anything is sent. A missing header — the signature of an anonymous call —
   fails closed. **This is not sufficient on its own.** At import time the trigger MUST also be
   configured with *Who can trigger the flow = Anyone in my tenant* plus an Entra ID authorization
   policy on the flow; without it the SAS URL alone is a credential. The flow `description` repeats
   this so it travels with the definition.
2. **The request body is not trusted for content.** The schema now carries only `documentId` and
   `tier`. `ownerEmail`, `documentName`, `documentLink`, `module`, `dueDate` and the overdue hours
   are all read from the **registry row** identified by `documentId`; an id that does not resolve is
   answered `404` and nothing is sent. That removes the mass-mail and spoofing primitives: a caller
   can no longer name a recipient, put arbitrary HTML in a high-importance email sent by the service
   account, or hand the owner an arbitrary link.
3. **Output encoding.** Every interpolation into a mail body is HTML-encoded and every interpolation
   into a card `TextBlock` is Markdown-escaped. The document link is allowlisted to `spSiteUrl` and
   falls back to the site root.
4. **Validation that cannot throw.** `int()` is only ever applied to a string `isInt()` has already
   accepted, or to the literal `'0'`. The old code called `int()` on the raw payload *inside* the
   condition meant to validate it, so a malformed body threw before the `400` could be returned and
   the caller hung until its own timeout. `documentId` is checked for length, the `REG-` prefix and
   the absence of a quote character before it is interpolated into an ODATA literal.

The registry lookup is wrapped so a SharePoint outage answers `502` rather than leaving the caller
waiting on a run that failed with no `Response`.

**Relationship to DailyReminder — a deliberate decision.** `DailyReminder` performs its own inline
fan-out and does **not** call this endpoint. The daily flow must keep the notification and the
`EscalationLevel` write-back in the same run; delegating the notification over HTTP would split that
pair across two runs, and calling both paths would double-notify.

---

## FlowHealthMonitor.flow.json

**What it does.** The dead man's switch of PRD section 9 and contract `escalation.deadMansSwitch`.
Runs daily at 09:30 ET, 90 minutes after the reminder flow, so a slow but healthy run is never
reported as missing.

**Mechanism: the heartbeat, per `deadMansSwitch.mechanism: "heartbeat"`.** The monitor reads the
`SystemState` row `Heartbeat|DailyReminder` and alerts when it is older than `staleAfterHours` (72).
The heartbeat is written by `DailyReminder` **unconditionally at the end of every run**, including a
run that found nothing to send, which is what stops a quiet day being mistaken for a dead flow — the
objection that originally motivated reading run history instead.

**The premium dependency is gone.** The previous implementation polled the Power Automate Management
connector, which is **premium-licensed** — it broke the seeded-licence cost model for the one flow
whose entire job is to notice that something stopped working, and it required the monitor identity
to remain a co-owner of the monitored flow. This flow now uses only SharePoint, Outlook and Teams.

**Daylight saving.** Both windows are computed by subtracting hours in the **configured time zone**
and converting back to UTC, not by subtracting from `utcNow()`. Across the autumn transition a local
day is 25 hours, so `addHours(utcNow(), -72)` excluded a run that genuinely happened and would have
reported a healthy flow as dead.

**What a green result does not mean.** `DailyReminder` writes the heartbeat on *every* run,
including one whose body scope failed. The heartbeat answers "is the reminder flow still executing
at all", **not** "did today's run succeed" — a flow that runs and fails every morning keeps a fresh
heartbeat and this monitor stays quiet. That is the deliberate trade-off: writing the heartbeat only
on success would fire a false dead man's switch on any quiet day (a day with nothing overdue is a
*successful* run that correctly sends nothing), and an alert that fires on ordinary days is one
people learn to ignore. The failing-run case is carried by a different signal and must stay carried
by it — `DailyReminder` emails `itAdminEmail` and terminates as `Failed`, so a persistently failing
run shows in its own run history and in that mailbox. If those two signals are ever consolidated,
this monitor becomes the only one and the gap becomes real. The same note is in the flow's own
`description`, so an operator reading the definition sees it without finding this file.

**Fail closed.** A missing row, an empty `StateValue` or an unparseable one all resolve to a 1900
sentinel, which is older than every window and trips the alert. A monitor that cannot see the
heartbeat is exactly as blind as a flow that stopped writing it. If the SharePoint read itself
fails, IT is emailed that the switch is *blind* — not that the reminder failed — and the run
terminates as `Failed`.

**Alerts.** Older than `staleAfterHours` → high-importance email to IT Admins (cc the Regulatory
Director) plus a Teams card. Older than `warnAfterHours` (26) but not yet stale → a quiet
early-warning card to IT. Healthy → a terminal `Compose` so run history shows what was evaluated.

---

## Connection binding

`connections.reference.json` sets `source: "Embedded"` on every connection, meaning the connection
saved **with the flow** — the ReguFlow service account — is the identity that runs it.

It was previously `Invoker`: the identity of whoever triggered the run. That is not a cosmetic
difference. Every loop guard in these flows compares the item's `Editor` against the
`serviceAccountEmail` **parameter default**, and under `Invoker` those two identities need not be the
same principal. When they are not, the guards compare against the wrong identity and fail **open**,
silently — the audit trail attributes writes to the wrong person, the approval flow can re-enter on
its own writes, and the Audit Log write can be attempted by a principal the contract grants no write
access to. The flows additionally refuse to start when `serviceAccountEmail` is empty, so an
unconfigured import fails closed instead of running with a vacuous guard.

---

## Importing

### 1. Provision the SharePoint lists first

The flows bind to `Document Registry`, `Review Assignments`, `Audit Log` and the new
**`ReguFlow System State`** list exactly as declared in `contracts/reguflow.contract.json`, including
the indexes on `Status`, `DueDate`, `eCTDModule`, `Owner`, `Reviewer`, `OwnerEmailText`,
`ReviewerEmailText`, `DocumentID`, `AssignmentID`, `EventTimestamp`, `Action`, `DocumentIDText` and
`StateKey`. `SystemState.StateKey` must be indexed **and** unique — the uniqueness is what makes the
module-completion marker a lock rather than a hint. List versioning must be on for the Document
Registry: `AuditLogger` and `ModuleCompletion` read the versions collection, and the append-only
`Comments` column degrades to overwrite without it.

### 2. Create the connection references

Create the six connection references described in `connections.reference.json`, all authenticated as
the ReguFlow **service account** (NFR 8.1) and all bound as **Embedded**, not Invoker.

### 3. Import the flows

Import each `*.flow.json` as a workflow inside a Power Platform solution:

```bash
pac solution add-reference --path .            # from your solution folder
# or place the files under Workflows/ in an unpacked solution and:
pac solution pack --zipfile ReguFlow.zip --folder ./ReguFlow --packagetype Unmanaged
pac solution import --path ReguFlow.zip
```

Either map `host.connectionName` to your connection reference logical names during import, or
rename the `properties.connectionReferences` keys to match your solution's prefix before packing.

### 4. Replace every parameter default

Every environment-specific value is a declared definition **parameter**, so nothing is hard-coded
inside an action body. That is not the same as being placeholder-free: **every parameter ships with a
tenant-shaped default** — a real-looking site URL, service account, director and IT mailbox, Entra
group ids, a Teams channel id and a Power Apps deep link. They are examples, not configuration.
Importing without replacing them yields a flow that looks configured and mails a tenant that is not
yours. Back each one with a Power Platform environment variable of the matching type.

| Parameter | Meaning |
|---|---|
| `spSiteUrl` | ReguFlow SharePoint site URL. Also the allowlist prefix for every outbound document link |
| `documentRegistryList` / `reviewAssignmentsList` / `auditLogList` / `systemStateList` | List titles. `AuditLogger` and `ModuleCompletion` use the registry value inside a `getbytitle()` REST path, so it must be the list **title**, not a GUID |
| `serviceAccountEmail` | Identity the flows run as; drives the trigger-condition loop guards. Empty fails the run closed |
| `regulatoryDirectorEmail`, `itAdminEmail` | Escalation, guard-violation and dead man's switch recipients |
| `regulatoryTeamGroupId`, `regulatoryChannelId` | Entra group id and channel id of the Regulatory Affairs channel |
| `documentReviewersGroupId` | Entra group id of `Document-Reviewers`, for the reviewer role check |
| `allowedCallerUpns` | Semicolon-separated UPNs permitted to call the Escalation endpoint |
| `registryAppUrl` | Deep link used by the adaptive cards |
| `flowTimeZone` | `Eastern Standard Time`, matching contract `escalation.timezone` |
| `heartbeatKey`, `staleAfterHours`, `warnAfterHours` | Dead man's switch, from `escalation.deadMansSwitch` |
| `registryPageSize` / `maxRegistryPages`, `modulePageSize` / `maxModulePages`, `versionWalkLimit` | Paging and version-walk bounds |

### 5. Turn the flows on in order

`AuditLogger` → `DocumentDeleted` → `DocumentApproval` → `ModuleCompletion` → `DailyReminder` →
`Escalation` → `FlowHealthMonitor`. Configure the `Escalation` trigger for tenant authentication and
attach an Entra authorization policy **before** enabling it, then copy its POST URL into the canvas
app. The health monitor needs no flow id any more — it reads the heartbeat row.

### 6. Verify

```bash
for f in src/flows/*.json src/flows/adaptive-cards/*.json; do
  node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" || echo "INVALID: $f"
done
npm run validate -- flows
```

---

## Cross-flow interactions

`DailyReminder` stamps `EscalationLevel` and `LastReminderSent` on registry items as the service
account. Those writes fire the registry-triggered flows, so each one states its position explicitly:

- `DocumentApproval` — ignored twice over: `Status` is not `In Review` for an overdue-reminder
  stamp, and the `Editor` is the service account.
- `ModuleCompletion` — ignored: the `Editor` is the service account.
- `AuditLogger` — **not** ignored, by design. The write is evaluated and produces zero rows, because
  `EscalationLevel` and `LastReminderSent` are not tracked fields. This keeps genuine
  service-account changes such as the approval flow's status transitions inside the audit trail.

`AuditLogger` is the one flow that writes to the Document Registry without being ignored by itself.
It has two such writes — the shadow-column repair and the `EscalationLevel` reset — and each
re-triggers it exactly once; that follow-up run finds no tracked-field change, no shadow drift and
no transition into a ready status, writes nothing and stops. `DocumentApproval` writes `Status` = `QC Pending` or
`Rejected`, which cannot re-satisfy its own trigger condition. `ModuleCompletion` and
`DocumentDeleted` write only to `SystemState` and the Audit Log, which nothing is triggered by.

## Conventions used throughout

- `@{...}` for expressions interpolated inside a string; a bare `@...` when the expression is the
  whole value.
- Every action carries a `runAfter` object; first actions in a scope use `{}`.
- Adaptive cards are built as real JSON objects in `Compose` actions and passed to Teams with
  `@{string(outputs('Compose_...'))}`, so the card structure stays readable and diffable instead of
  being hidden inside an escaped string. Variable-length card sections are produced by a `Select`
  action and spliced in as a `Container.items` value.
- Anything a person typed is escaped **once**, in a `Compose` whose name says so — `*_markdown` for
  Adaptive Card text, `*_html` for mail bodies — and only the escaped variant reaches a renderer.
- `take(x, n)` rather than `substring(x, 0, n)` wherever a value is truncated, because `take` cannot
  overrun a short string.
- `first(skip(a, n))` rather than `a[n]` wherever an array might be shorter than expected.
- Cursor paging (`ID gt <cursor>`, ordered by `ID asc`) rather than `$top` with a pagination policy,
  and a page limit that reports truncation instead of hiding it.
