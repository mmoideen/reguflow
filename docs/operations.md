# Operations

Day-two operation of a deployed ReguFlow installation: what to watch, what breaks, what to do about
it, and how to answer a compliance request.

Deployment itself is in [`deployment.md`](deployment.md). Nothing in this repository has run against
a live tenant, so the failure modes below are derived from the flow definitions' own error handling
and from the platform's documented behaviour, not from production experience.

---

## 1. Monitoring

### What to look at, and how often

| Surface | Where | Cadence |
|---|---|---|
| Flow run history | Maker portal → Solutions → ReguFlow → each flow → **28-day run history** | Daily for `DailyReminder`; weekly for the rest |
| `FlowHealthMonitor` alerts | IT admin mailbox and Teams | Whenever one arrives — see [§2](#2-the-dead-mans-switch) |
| `AuditLogger` failure emails | IT admin mailbox | **Whenever one arrives, immediately.** An audit row that was not written is a compliance incident, not a transient warning. |
| `DocumentDeleted` failure emails | IT admin mailbox | Immediately. A registry deletion that was not recorded needs the recycle bin consulted before it ages out. |
| `DailyReminder` partial-failure email | IT admin mailbox | Whenever one arrives. A run can succeed with failures inside it. |
| `ReguFlow System State` list | SharePoint | Weekly glance: is `Heartbeat\|DailyReminder` fresh, and is the `AuditedVersion\|…` row count roughly the number of items that have been edited? |
| Power Apps monitor | Maker portal → Apps → ReguFlow → **Monitor** | On a performance complaint, and before each release |
| List item counts against the 5000 threshold | `Get-PnPList \| Select Title, ItemCount` | Monthly — see [§4](#4-the-5000-item-view-threshold) |
| Connection reference health | Maker portal → Solutions → Connection references | Monthly, and after any service-account credential change |
| Microsoft 365 unified audit log | Purview compliance portal | On request; it is the authority for access origin, not `ClientIPAddress` |

Power Automate keeps **28 days** of run history. Anything older is gone, which matters for a
7-year compliance posture: the Audit Log list — not run history — is the durable record.

### Reading a `DailyReminder` run correctly

`DailyReminder` distinguishes three outcomes that look similar in a run list and are not:

| Outcome | What it means |
|---|---|
| **Succeeded**, no notifications | Correct and healthy. There were no due or overdue documents, or every actionable item's computed tier did not exceed its stored `EscalationLevel`. The heartbeat is still refreshed. |
| **Succeeded**, with a partial-failure email to IT | Some owners were notified and some were not. The per-owner `Try_owner` / `Catch_owner` pair contained the failure, appended it to a `FailureLog` array, and emailed IT at the end. Read the email; the run itself is green. |
| **Failed** | The outer `Try` / `Catch` caught a systemic failure — or the registry paging loop hit `maxRegistryPages` and truncated the reminder set — emailed IT, and then **terminated the run as `Failed` on purpose**. A false green would misrepresent an incomplete day. |

The write-back of `EscalationLevel` and `LastReminderSent` runs *after* the notifications, so a
failed notification never silently advances the stored tier and suppresses tomorrow's reminder.
The heartbeat is written after **both**, deliberately including the failed case — see §2.

### Reading an `AuditLogger` run correctly

| Outcome | What it means |
|---|---|
| **Succeeded**, no rows | Normal. The write touched no tracked field, or it was the flow's own bookkeeping write settling. |
| **Succeeded**, rows written, watermark advanced | Normal. `SystemState['AuditedVersion\|<itemId>']` now holds the version id read at the start of the run. |
| **Failed**, with an email to IT | At least one audit row could not be written. **The watermark was deliberately not advanced**, so the next change to that item replays the same transitions and may write duplicates. Duplicates are recoverable; a missing entry is not. Reconcile by hand and keep both. |

---

## 2. The dead man's switch

`FlowHealthMonitor.flow.json` is PRD §9's dead man's switch and the contract's
`escalation.deadMansSwitch`. It runs daily at **09:30 Eastern**, ninety minutes after
`DailyReminder`, so a slow but healthy run is never reported as missing.

### Why it is a separate flow

A failure handler inside the flow it monitors cannot report the failure modes that matter most —
the flow being turned off, the connection expiring, the service account being disabled, the trigger
never firing. In all of those the flow does not run, so its own error branch does not run either.
The watcher has to be outside (DEVIATIONS **D-12**, ADR
[0010](decisions/0010-external-dead-mans-switch.md)).

### The heartbeat model

`DailyReminder` writes a single row into `ReguFlow System State`:

| Column | Value |
|---|---|
| `StateKey` | `Heartbeat\|DailyReminder` — the contract's `escalation.deadMansSwitch.heartbeatKey`, verbatim |
| `StateValue` | The run's completion instant, `yyyy-MM-ddTHH:mm:ssZ` |
| `UpdatedAt` | The same instant |
| `UpdatedBy` | `ReguFlow-DailyReminder` |

`StateKey` is unique and indexed, so the write is an upsert that cannot create a duplicate and the
monitor's read is a single index-served row for the life of the system.

It is written **unconditionally at the end of every run**, including a run that found nothing to
send and a run whose body scope failed, and the run is only then terminated as `Failed` if
something went wrong. That ordering is deliberate:

- A quiet day is not a dead flow. Refusing to write on a day with no overdue documents would raise
  a false alarm every time the team was on top of its work.
- A failed run is reported by its own failure email and by its run status. Refreshing the heartbeat
  cannot hide that.
- A heartbeat write that itself fails leaves the row stale — which is exactly the signal the
  monitor should raise, because a flow that cannot write to SharePoint cannot do its job either.

**So the heartbeat answers "is the reminder flow still executing?", not "did today's run
succeed?".** Those are different questions and this mechanism only answers the first. The second is
answered by run history and by the failure emails, and both are in [§1](#1-monitoring) for that
reason.

This replaced polling the Daily Reminder's run history through the **Power Automate Management**
connector. That connector is premium, so the one flow whose entire job was to notice that something
had stopped working was the one flow that required a paid licence to run — in a system whose stated
cost model is seeded licences and no premium connectors. ADR
[0012](decisions/0012-heartbeat-over-run-history-polling.md) records what the trade gives up: run
history could distinguish *did not run* from *ran and failed*; the heartbeat cannot, and does not
try to.

### How the consecutive-day count works with no counter

Because `DailyReminder` is scheduled exactly once per day, **a heartbeat older than 72 hours is
three consecutive missed days** (`consecutiveFailureThreshold × 24`, carried as
`staleAfterHours`). No counter row, no reset logic, and no class of bug where a stale counter never
clears — it is self-clearing the moment one run writes the heartbeat.

Both windows are computed by converting `utcNow()` into the configured zone, subtracting the hours
there, and converting back to UTC. Across the autumn DST transition the 72-hour window is a real 73
UTC hours, which is what keeps a run that genuinely happened inside it.

### What it sends

| Condition | Alert |
|---|---|
| Heartbeat older than `staleAfterHours` (72) | High-importance email to `itAdminEmail`, cc `regulatoryDirectorEmail`, plus a Teams card |
| Heartbeat older than `warnAfterHours` (26) but not yet stale | A quiet early-warning card to IT. 26 rather than 24 gives two hours of slack so a run that started slightly late yesterday is not reported as missing today. |
| Healthy | A terminal `Compose` so run history shows what was evaluated |
| **The heartbeat row does not exist**, or `StateValue` is empty or unparseable | Treated as `1900-01-01`, which is older than every window, so it trips the hard alert. A missing heartbeat reads as a dead flow, by design. |
| **The SystemState read itself failed** | A different email, stating explicitly that **the monitor is blind** — this is not a report that the reminder failed. The run terminates `Failed`. Causes: expired connection, the list not provisioned, environment throttling. |

### Its prerequisites, which are also its failure modes

- The SharePoint connection must be healthy and the `ReguFlow System State` list must exist. That
  is the whole dependency list — there is no longer a premium licence or a co-ownership
  relationship to lose.
- `heartbeatKey` must match between `DailyReminder` and `FlowHealthMonitor`. They default to the
  contract value; change one and you must change the other, or the monitor watches a row nobody
  writes and alerts every single day.
- The first enable is a known false positive: the row does not exist until `DailyReminder` has run
  once. Run the reminder manually, or expect one alert.

**Who watches the watcher?** Nothing does. If `FlowHealthMonitor` is itself turned off or its
connection expires, no alert is generated. Compensate by checking that it produced a run in the last
48 hours as part of the monthly checks in [§8](#8-periodic-checks).

---

## 3. Flow failure playbook

| Symptom | Likely cause | Fix |
|---|---|---|
| **`DailyReminder`** — no cards sent, run succeeded | No due or overdue documents, or every item's computed tier already equals its stored `EscalationLevel` | Nothing. This is correct. Confirm by checking `EscalationLevel` on a known-overdue row. |
| **`DailyReminder`** — same escalation emailed every morning | The `EscalationLevel` write-back is failing, so the tier is never recorded as sent | Check `Apply_to_each_item_to_stamp` for `PatchItem` errors. Confirm the service account still holds Contribute on the registry. The stamp sits in its own `Try` / `Catch`, so failures appear in the partial-failure email rather than killing the run. |
| **`DailyReminder`** — a document that was overdue months ago escalates straight to the director | `EscalationLevel` was never reset when the document reached a ready status | This is what `AuditLogger`'s server-side reset exists to prevent. Check that `AuditLogger` is **on** and that its `Condition_reset_escalation_level` is not failing; set the level to 0 by hand to recover the individual row. |
| **`DailyReminder`** — run **Failed** with a truncation message | The registry paging loop hit `maxRegistryPages` (40 pages × `registryPageSize` 500 = 20,000 rows). The reminder set is incomplete. | Narrow the query or raise the page budget. The run is failed on purpose: a partial reminder day must not look green. |
| **`DailyReminder`** — tier 3 email missing the manager | The owner has no `manager` attribute in Entra ID. `Manager_V2` returns **HTTP 404**, `Catch_get_manager` runs, `ManagerEmail` stays empty | Working as designed — the email still reaches owner + director. If the manager should exist, fix the Entra attribute. |
| **`DailyReminder`** — partial-failure email lists an owner | Unresolvable Teams chat (owner left, or was never in the team) or a transient throttle | Confirm the owner is a licensed Teams user. Reassign the document's `Owner` if the person has left. **Note the tier 2 and tier 3 notifications still went out** — they are no longer chained behind the owner's card. |
| **`DailyReminder`** — fires an hour early or late for two weeks | Recurrence configured with a raw UTC hour instead of `"timeZone": "Eastern Standard Time"` | Restore the `timeZone` property on the recurrence trigger |
| **`DocumentApproval`** — nothing happens on `In Review` | Trigger condition 1 not met (status is not exactly `In Review`), or condition 2 rejected the write because the `Editor` was the service account | Check the trigger's condition evaluation in trigger history. Verify `serviceAccountEmail` matches the real account. |
| **`DocumentApproval`** — run terminates immediately, owner notified | The document has no `Reviewer`, the Reviewer **is** the Owner (`reviewerIsNotOwner`, D-17), or the named reviewer is not in the `Document-Reviewers` group. Each has its own card. | Fix the reviewer and set the status again. This is designed behaviour, not a bug. For the self-review case the Regulatory Director is notified as well. |
| **`DocumentApproval`** — director gets an "assignment could not be created" card | `Until_assignment_created` exhausted `maxAssignmentIdAttempts` (5), or the sequence for the year is exhausted | Usually sustained contention. Re-save the document to retry. If it recurs, check for a malformed `AssignmentID` in the list that breaks the max-plus-one derivation. |
| **`DocumentApproval`** — document at `In Review` with a completed, approved assignment | **The recoverable half of the old deadlock.** The assignment was written first (contract `approvalFlow.writeOrder`), the registry status write then failed. | The director is sent a card saying exactly this. `reviewApproved` is satisfied, so they can apply `In Review → QC Pending` by hand. |
| **`DocumentApproval`** — two approvals for one document | The in-body open-assignment guard did not find the existing row — usually because the prior assignment was closed or the lookup id is wrong | Close the duplicate approval manually. Check `Get_open_assignments_for_document`'s filter. |
| **`DocumentApproval`** — timeout fired but the approval is still open | Working as designed (DEVIATIONS **D-10**). The flow escalates rather than cancelling; auto-rejecting because a reviewer was on leave would be worse | Chase the reviewer, or have a director apply the transition directly |
| **`DocumentApproval`** — a reviewer rejected and nothing happened to the document | The rejection carried no comments. The assignment is closed, the responder is told comments are required, a `ReviewSubmitted` audit row records the blocked attempt, and the registry status is deliberately left alone | Ask the reviewer to reject again with comments. `reviewerCommentsPresent` is a contract guard and the flow now enforces it rather than substituting placeholder text. |
| **`ModuleCompletion`** — celebration never posted for a finished module | `Catch_read_previous_version` **failed closed** (the versions REST call failed), or a stale marker row is still present in `SystemState` | Confirm versioning is on and the service account can call `_api/…/items(<id>)/versions`. Then check `SystemState` for `ModuleCompletionPosted\|<module>` — see the next row. |
| **`ModuleCompletion`** — "marker is stuck" email to IT | **Compensation failed.** The marker is taken *before* the celebration is posted, because it is a lock; the post failed, and the compensating delete of the lock row also failed. Until that row is removed the module can never be celebrated. | Delete the named `SystemState` row by hand — the email gives the exact `StateKey` and item id — then re-save any document in the module to re-run the check. |
| **`ModuleCompletion`** — celebration posted twice | Both guards failed: the version diff and the durable marker | Check that the marker row exists and that `Compose_marker_key` still matches `ModuleCompletionPosted\|<module>`. The marker never expires, so a second post means the row is missing, not aged out. |
| **`ModuleCompletion`** — celebration for an empty module | Should be impossible — an empty module is asserted never to be complete | Treat as a bug; check that condition still exists |
| **`AuditLogger`** — no rows for a change | The change touched no tracked field. Eight are diffed (`Status`, `Owner`, `Reviewer`, `DueDate`, `eCTDModule`, `SharePointDocumentLink`, `ApprovalDate`, `Comments`); `EscalationLevel`, `LastReminderSent`, `Section`, `DocVersion`, `DocumentName`, `SubmissionTargetDate` and the email shadows produce nothing | Working as designed. If a column needs auditing, add it to `contract.auditing.trackedFields` — the validator then requires the flow to carry it. |
| **`AuditLogger`** — run **Failed**, email to IT | One or more rows could not be written | **Treat as a compliance incident.** The watermark was not advanced, so the next change replays; reconcile duplicates manually and keep them. Check the service account still holds `ReguFlow Audit Writer`. |
| **`AuditLogger`** — duplicate rows after an outage | Expected. The watermark only advances on a clean run, so a recovered run replays the transitions it could not write last time | Keep both; a duplicated audit row is recoverable and a missing one is not. Note the replay in your record. |
| **`AuditLogger`** — a change is missing entirely from the trail | The watermark for that item is **ahead** of where it should be — normally because somebody edited the `AuditedVersion\|<itemId>` row | This is why System State write access is the service account and `ITAdmins` only. Recover the change from SharePoint item version history and record it. Setting the watermark back replays everything after it. |
| **`AuditLogger`** — `ActorUser` is the service account on a human's change | The version's `Editor` claims were unavailable, so the fallback fired — **or** the change genuinely was a service-account write | Check the item's version history. Service-account writes appearing in the trail is correct and deliberate. |
| **`AuditLogger`** — a reviewer's board is missing a document they were just assigned | The `OwnerEmailText` / `ReviewerEmailText` shadow has not been repaired yet, or `AuditLogger` is off | Wait one cycle. If the flow is off, the shadows stop being maintained and the board stays wrong until it is back on. |
| **`DocumentDeleted`** — "could not audit the deletion" email | The `DocumentDeleted` row could not be written after a registry row was deleted | Recover the deleting principal and the document identity from the **site recycle bin** (`DeletedBy` / `DeletedDate`) and record the deletion by hand. A deleted document also leaves the readiness denominator, which raises the score. |
| **`Escalation`** — HTTP `401` | No caller claim header, or the caller's UPN is not in `allowedCallerUpns` | If every request gets `401`, the trigger is probably not configured for tenant authentication, so no claim header is ever presented. See [`deployment.md`](deployment.md#45-turn-the-flows-on-in-this-order). |
| **`Escalation`** — HTTP `400` | `documentId` did not match `^REG-(19\|20)[0-9]{2}-[0-9]{4}$`, or `tier` was outside 1–3 | Fix the payload. A `400` is a clean termination, not a partial fan-out. |
| **`Escalation`** — HTTP `404` | The document id is well formed but no registry row has it | Correct the id. The endpoint reads the document from the registry rather than trusting the caller's description of it. |
| **`Escalation`** — a card's link points at the site root instead of the document | The stored `SharePointDocumentLink` does not start with `spSiteUrl`, so the link allowlist replaced it | Fix the link on the registry row. This is the control that stops a notification from the service account carrying a link to somewhere else entirely. |
| **`FlowHealthMonitor`** — "the monitor is blind" email | The SystemState read failed: expired connection, missing list, throttling | Re-authenticate the SharePoint connection; confirm `systemStateList` names the real list |
| **`FlowHealthMonitor`** — daily false alarm | `heartbeatKey` does not match the key `DailyReminder` writes | Align both parameters with `contract.escalation.deadMansSwitch.heartbeatKey` |
| **Any flow** — every run fails on the connector step | Connection reference expired or the service account was disabled | See [§5](#5-connection-reference-expiry) |
| **Any flow** — terminates immediately with `ReguFlowServiceAccountNotConfigured` | `serviceAccountEmail` is empty | Set it. The flows fail closed rather than running with vacuous loop guards. |
| **Any registry-triggered flow** — runs loop | A service-account write is re-entering. Almost always `serviceAccountEmail` does not match the account the connections authenticate as, or a connection is bound as `Invoker` rather than `Embedded` | Turn the flow off immediately, correct the parameter and the connection binding, then re-enable |

### General triage order

1. Is the flow **on**? A turned-off flow produces no runs and no errors.
2. Does the **connection** still authenticate? Maker portal → Connections shows a broken status.
3. Did the **trigger condition** reject the run? Trigger evaluations that fail produce no run at
   all — check the flow's trigger history, not its run history.
4. Read the **`Catch` scope's output**. Every flow here logs handled failures rather than
   swallowing them, and the ones that matter also email IT.
5. Only then look at the action that errored.

### The three coordination rows, and what happens if you delete them

`ReguFlow System State` is small enough to be tempting to tidy. Do not.

| Row | Deleting it causes |
|---|---|
| `Heartbeat\|DailyReminder` | The monitor reads nothing, resolves to the 1900 sentinel, and raises the hard alert. `DailyReminder` recreates it on its next run. |
| `ModuleCompletionPosted\|<module>` | That module will be celebrated again on the next qualifying write. Harmless, if noisy — and it is exactly what the "marker is stuck" remediation asks you to do on purpose. |
| `AuditedVersion\|<itemId>` | The next `AuditLogger` run for that item has no lower bound and audits from the trigger's own version forward. Transitions between the deleted watermark and now are **not** replayed. Prefer editing it downward over deleting it. |

---

## 4. The 5000-item view threshold

SharePoint Online throttles list views at **5000 items**. Past that, a filter or sort on an
**unindexed** column fails outright rather than running slowly. Power Apps additionally truncates
non-delegable queries at the app's data row limit, silently — which for a readiness scorecard means
quietly reporting the wrong number.

The contract expects ~500 documents (`limits.expectedDocumentCount`), so this is a growth problem,
not a launch problem. It becomes one when a second submission programme lands in the same registry
or when the Audit Log accumulates — the Audit Log is the list that will cross 5000 first, because
it gains rows on every tracked change across eight tracked fields and is retained seven years.

`ReguFlow System State` will not: it holds one heartbeat row, at most five module markers, and one
watermark per registry item that has ever been edited. Every read against it is a single
`StateKey eq '<key>'` on a unique indexed column.

### The indexing response

`Add-ReguFlowIndexes.ps1` is the authoritative, re-runnable pass. It indexes every column the
contract marks `"indexed": true`, refuses to exceed **20 indexes per list** (a SharePoint hard
limit), rejects any contract change that marks an unindexable type as indexed (Note, multi-value
Choice/Lookup/Person, Calculated), and reports — without deleting — indexes that exist on the site
but are not in the contract.

Current usage, with ample headroom, verified on every run:

| List | Indexes | Which |
|---|---|---|
| Document Registry | 8 / 20 | `DocumentID` (unique), `eCTDModule`, `Owner`, `OwnerEmailText`, `Status`, `DueDate`, `Reviewer`, `ReviewerEmailText` |
| Review Assignments | 5 / 20 | `AssignmentID` (unique), `RegistryDocumentID`, `Reviewer`, `DueDate`, `ReviewStatus` |
| Audit Log | 5 / 20 | `EventTimestamp`, `ActorUser`, `Action`, `RegistryDocumentID`, `DocumentIDText` |
| ReguFlow System State | 2 / 20 | `StateKey` (unique), `UpdatedAt` |
| eCTD Documents | 2 / 20 | `eCTDModule`, `FileStatus` |

A column with `EnforceUniqueValues` consumes an index — uniqueness *is* a unique index — so
`DocumentID`, `AssignmentID` and `StateKey` indexes are mandatory, not optimisations.

The Person columns are indexed **and** shadowed: `Owner` / `Reviewer` for SharePoint views,
`OwnerEmailText` / `ReviewerEmailText` for Power Apps, which cannot delegate a Person predicate
under any operator.

### Monthly check

```powershell
Connect-PnPOnline -Url <site> -Interactive -ClientId <appId>
Get-PnPList | Where-Object Title -in 'Document Registry','Review Assignments','Audit Log','ReguFlow System State','eCTD Documents' |
    Select-Object Title, ItemCount
```

### Response by threshold

| Item count | Action |
|---|---|
| Under 3000 | Nothing |
| 3000–4500 | **Index now, before you need to.** Adding an index to a list that has already exceeded the threshold can be blocked in the foreground; SharePoint schedules such builds in the background and they may take hours. Re-run `Add-ReguFlowIndexes.ps1`. |
| Over 4500 on the Document Registry | Index `DocumentName` — it is the one known-unindexed column in an active query path (the registry's `StartsWith` prefix search). Either add it to the contract's `indexed` set and re-run the script, or drop it from the search predicate. |
| Over 4500 on the Audit Log | Consider archiving. See [§6](#6-7-year-audit-retention). Every query against the Audit Log already leads with an indexed column for this reason. |
| Any list over 5000 | Verify every view's `ViewQuery` filters on an indexed column first, and that no view `Or`s two conditions together — `Or` is not index-eligible |

### Rules that must not be broken while working around this

- **The `DailyReminder` ODATA filter puts the indexed `DueDate` range clause first.** SharePoint
  cannot satisfy a negative operator (`ne 'Approved'`) from an index. Reordering the clauses breaks
  the query past 5000 items.
- **Canvas galleries never bind straight to a list.** Each screen pages a single delegable query
  with `ID > cursor`, appending to a collection. Page size is 100.
- **Person columns are filtered through their Text shadows, never directly.** A predicate on a
  Person column is not delegable under any operator; the shadows are the whole reason the reviewer
  board works past the first page.
- **`Search()`, `in`, `CountRows()` and any predicate on a Lookup column are never delegated.** They
  are used only over in-memory collections, and every unavoidably client-side filter is declared at
  its point of use — including the Admin screen's actor filter, which has no shadow to use.
- **The scorecard watches for its own truncation empirically.** It asks the server for one row past
  the highest ID it loaded; if anything comes back, the load was cut short. If that banner appears,
  the numbers on the dashboard are wrong — treat it as an incident, not a cosmetic issue.

---

## 5. Connection reference expiry

All six connection references authenticate as the `svc-reguflow` service account and are bound
`source: "Embedded"`. Connections break for three reasons, and only the first is obvious:

| Cause | Symptom |
|---|---|
| Credential rotation on the service account | Every flow using that connector fails at its first connector action |
| Conditional access / MFA policy change requiring interactive re-auth | Same, and it cannot be self-healed by the flow |
| The service account disabled or deleted | Every flow fails. `DailyReminder` stops writing the heartbeat, so `FlowHealthMonitor` raises the hard alert — unless its own SharePoint connection is the one that broke, in which case it reports itself blind instead. |

### Re-authenticating

1. Maker portal → **Connections**. A broken connection shows a status other than *Connected*.
2. Sign in as (or with delegated access to) the service account and choose **Fix connection**.
3. Maker portal → Solutions → ReguFlow → **Connection references**. Confirm each of the six still
   points at the repaired connection and not at a new one created under a different identity.
4. Re-verify that no connection has silently rebound to an interactive user, and that none has
   flipped to `Invoker` — either would give a human identity write access to the Audit Log and make
   every loop guard compare against the wrong principal.
5. Re-run the smoke tests in [`deployment.md`](deployment.md#82-flow-layer) for every affected flow.

### Reducing the frequency

- Exclude the service account from policies that force periodic interactive re-authentication —
  scoped, audited, and never as a global exemption.
- Schedule credential rotation deliberately, with the re-authentication of all six connection
  references in the same change window.
- Keep at least two people able to sign in as, or manage, the service account. A single-owner
  service account is an availability risk.

---

## 6. 7-year audit retention

PRD §8.5 requires the audit log be retained for seven years, aligned with clinical record
retention. The contract restates it as `retention.auditLogYears: 7`.

**What the repository provides:** an Audit Log list whose lookup to the Document Registry uses
`relationshipDeleteBehavior: "None"` so audit rows survive deletion of the documents they describe;
an indexed `DocumentIDText` column so those rows still *name* their subject afterwards; an
append-only permission model where no interactive user can edit or delete a row; explicit
`EventTimestamp` / `ActorUser` columns; and a version-walk logger that cannot be defeated by two
saves inside one polling window.

**What the repository does not provide:** any retention policy, retention label, or archival
mechanism. Nothing stops a site collection administrator from deleting the list.

### What to configure in the tenant

| Control | Where | Why |
|---|---|---|
| A **Purview retention policy** or retention label scoped to the ReguFlow site, set to 7 years, retain-only (no auto-delete before the term) | Microsoft Purview compliance portal | This is the only thing that actually enforces the seven years |
| **Preservation hold** or a litigation hold if a regulatory action is anticipated | Purview | Blocks deletion even by an administrator |
| Documented ownership of the retention policy | Your quality system | A control nobody owns is not a control |

Do this before go-live. Retroactively applying a retention policy does not recover rows already
deleted.

### Growth planning

The Audit Log gains one row per changed tracked field **per version transition**, one
`DocumentCreated` row per new document, one `DocumentDeleted` row per deletion, and one
`ReviewSubmitted` row per approval outcome. At 500 documents with a handful of changes each, expect
low thousands of rows per submission programme — but seven years of programmes will cross 5000. See
[§4](#4-the-5000-item-view-threshold).

Of the contract's thirteen `Action` choices, eleven are written by a flow:

| Written | By |
|---|---|
| `StatusChange`, `OwnerChange`, `ReviewerChange`, `DueDateChange`, `ModuleChange`, `DocumentLinkChange`, `ApprovalDateChange`, `CommentsChange` | `AuditLogger` — the eight `auditing.trackedFields` |
| `DocumentCreated` | `AuditLogger`, on an item's first version |
| `DocumentDeleted` | `DocumentDeleted` |
| `ReviewSubmitted` | `DocumentApproval`, on the approve, reject and blocked-rejection paths |

Two are declared and never written: **`DocumentUpload`** (no flow watches the `eCTD Documents`
library) and **`EscalationSent`** (`DailyReminder` and `Escalation` notify but do not write to the
Audit Log; the escalation state lives on the registry row as `EscalationLevel`). Filtering the
audit log by either returns nothing. Either add the writes or narrow the contract's choice list —
recorded as an open item in [`review-findings.md`](review-findings.md).

### Exporting for a compliance request

Three routes, in increasing capability:

**1. The Admin screen's CSV export (small, ad hoc).** Filter the audit viewer to what you need, load
enough pages to cover the range, then export. The export builds RFC 4180 CSV in memory and hands it
to the browser through a `data:` URI. Three limits: browsers cap `data:` navigations at a few
megabytes; **the export covers only the rows currently loaded and filtered**; and the actor filter
is client-side over those loaded rows, because `ActorUser` is a Person column with no Text shadow.
Treat the resulting file as a controlled document.

**2. A SharePoint list export (medium).** Open the Audit Log's `All Events` view → **Export to
Excel** or **Export to CSV**. Subject to the 5000-item view threshold, so filter to an indexed range
first.

**3. PnP PowerShell (large, scriptable, and the right answer for a regulatory response).**

```powershell
Connect-PnPOnline -Url https://contoso.sharepoint.com/sites/RegulatoryAffairs -Interactive -ClientId <appId>

# Bounded by the indexed EventTimestamp so the query stays index-served.
$from = '2026-01-01T00:00:00Z'
$to   = '2026-12-31T23:59:59Z'

$query = @"
<View><Query><Where><And>
  <Geq><FieldRef Name='EventTimestamp'/><Value Type='DateTime' IncludeTimeValue='TRUE'>$from</Value></Geq>
  <Leq><FieldRef Name='EventTimestamp'/><Value Type='DateTime' IncludeTimeValue='TRUE'>$to</Value></Leq>
</And></Where></Query><RowLimit Paged='TRUE'>2000</RowLimit></View>
"@

Get-PnPListItem -List 'Audit Log' -Query $query -PageSize 2000 |
    ForEach-Object {
        [pscustomobject]@{
            EventTimestamp  = $_['EventTimestamp']
            ActorUser       = $_['ActorUser'].Email
            Action          = $_['Action']
            # DocumentIDText, not the lookup: the lookup resolves by join and reads
            # as blank once the registry row has been deleted, which is exactly the
            # case a compliance request is most likely to be asking about.
            DocumentID      = $_['DocumentIDText']
            LookupResolves  = [bool]$_['RegistryDocumentID']
            OldValue        = $_['OldValue']
            NewValue        = $_['NewValue']
        }
    } | Export-Csv -Path ./reguflow-audit-2026.csv -NoTypeInformation -Encoding utf8
```

**Do not cite `ClientIPAddress` in a regulatory response.** It is provisioned and written by nothing
(DEVIATIONS **D-18**, superseding half of D-05): Power Apps has no client IP function and anything a
flow could capture is the Power Platform gateway's address. Access-origin questions are answered
from the **Microsoft 365 unified audit log** in Purview, which captures client IP reliably.

---

## 7. Backup and restore

There is no ReguFlow-specific backup. Everything relies on platform capabilities, which have
different retention windows and different restore granularity. Know which one applies before you
need it.

| Layer | Mechanism | Window | Granularity |
|---|---|---|---|
| List items | SharePoint recycle bin (site → second stage) | 93 days total | Individual items |
| Whole lists | Site recycle bin | 93 days | Whole list, recoverable by `Restore-PnPRecycleBinItem` |
| Item field history | SharePoint list versioning | 500 major versions on Document Registry and the library; 100 on Review Assignments; **versioning is off on the Audit Log and on System State** | Per-item, per-version |
| Whole site | Microsoft support-initiated site collection restore | 14 days | Whole site collection, to a point in time |
| Canvas app | Power Apps version history | Retained per app | Published versions, restorable in the maker portal |
| Flows | Solution export | Whatever you keep | Re-import a `ReguFlow.zip`, or re-import `*.flow.json` from a known-good commit |
| Schema and permissions | **This repository** | Git history | Re-run `Deploy-ReguFlow.ps1`, which is idempotent and repairs drift |
| Documents | Library versioning, 500 major versions | Per file | Per version |

### Restoring a deleted list item

```powershell
Connect-PnPOnline -Url <site> -Interactive -ClientId <appId>
Get-PnPRecycleBinItem | Where-Object { $_.LeafName -like '*<DocumentID>*' } | Format-List Id, Title, DeletedDate, DeletedByEmail
Restore-PnPRecycleBinItem -Identity <guid>
```

Deleting a Document Registry row **does not** delete its audit history — the Audit Log lookup uses
`relationshipDeleteBehavior: "None"` on purpose, `DocumentDeleted` records the deletion, and
`DocumentIDText` keeps every historical row legible even while the lookup does not resolve.
Restoring the row does not necessarily re-link the lookup; verify it after a restore, and note that
the restored item may receive a new id, in which case the historical rows keep pointing at the old
one and `DocumentIDText` is what ties them together.

### Restoring the schema

The schema and the permission model are code. `Deploy-ReguFlow.ps1` is idempotent: it checks lists,
columns, groups and role definitions before creating anything, converges permission bindings on the
contract, adds only missing indexes, and skips seed rows whose id already exists. Re-running it is
the supported way to repair drift.

**The one place re-running is not a no-op:** the template declares `RemoveExistingViews="true"`, so
re-applying resets each list to its canonical views. **Ad-hoc views created by users are removed.**
That is a deliberate trade for deterministic views; drop the attribute if your environment needs
user views to survive.

### What is not backed up

- **Power Automate run history** — 28 days, then gone. If a run's detail matters for an
  investigation, export it before it ages out.
- **Approval records** in the Approvals hub, which are Dataverse-backed and outside this schema.
- **Adaptive cards already posted to Teams** — they are chat messages, subject to Teams retention.
- **The Audit Log's own version history** — versioning is deliberately off on that list, because
  the list is append-only and versions would only record the service account's single write.
- **`ReguFlow System State`** — versioning is off, and the rows are rebuildable rather than
  restorable. Losing the heartbeat costs one false alert; losing a module marker costs one repeat
  celebration; losing a watermark means the transitions before it are not replayed. See the table
  at the end of [§3](#3-flow-failure-playbook).

---

## 8. Periodic checks

| Cadence | Check |
|---|---|
| Daily | `DailyReminder` produced a run; no `AuditLogger` or `DocumentDeleted` failure email in the IT mailbox |
| Daily | `SystemState['Heartbeat\|DailyReminder']` is less than 26 hours old |
| Weekly | No failed runs on any of the seven flows in the last seven days |
| Monthly | Item counts against the 5000 threshold ([§4](#4-the-5000-item-view-threshold)) |
| Monthly | All six connection references still authenticate as the service account, are bound `Embedded`, and none has rebound to an interactive user |
| Monthly | `FlowHealthMonitor` itself produced a run in the last 48 hours — nothing else watches it |
| Monthly | The `ReguFlow Audit Writer` grant is intact and no unexpected principal holds write access to the Audit Log or System State: re-run `Set-ReguFlowPermissions.ps1`, which converges each ACL and fails on anything unexpected |
| Monthly | `./New-ReguFlowGroups.ps1 -VerifyOnly` — the five role groups are still unified, private, guest-free and owned. A tenant policy change or a well-meaning admin can undo any of those. |
| Quarterly | The `Escalation` trigger is still tenant-authenticated and `allowedCallerUpns` still names only principals that should be able to escalate |
| Quarterly | Guest sharing is still `Disabled` on the site — a tenant-level policy change can re-enable it |
| Quarterly | Versioning is still on for the Document Registry (append-only `Comments` degrades silently to overwrite without it) |
| Quarterly | The Purview retention policy covering the Audit Log is still in force |
| On every schema change | `npm test`, `npm run validate` (all ten checks at 0E/0W), then re-run `Deploy-ReguFlow.ps1 -WhatIf` before applying |
