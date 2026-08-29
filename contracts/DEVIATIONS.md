# Deliberate deviations from the PRD

Every item below is a place where this implementation does **not** do what
`REGUFLOW-PRD.md` literally says. Each one is intentional, and each one has a
reason. Nothing here is a silent change — if you disagree with a call, the
contract (`contracts/reguflow.contract.json`) is the one file to edit and the
validator will propagate the disagreement to every artifact that drifts.

---

## D-01 — `Version` is provisioned as `DocVersion`

**PRD says** (§4.1): the Document Registry has a column named `Version`.

**We do**: internal name `DocVersion`, display name `Version`.

**Why**: `Version` is a reserved SharePoint field name. Creating a custom
column with that internal name either fails outright or silently binds to the
system version field, at which point every write is discarded. Users still see
"Version" in the UI; only the internal name differs. The same reasoning applies
to `FileStatus` in the document library, which would otherwise collide with the
registry's `Status` when both lists are in one Power Apps data context.

---

## D-02 — Audit Log columns renamed to `EventTimestamp` and `ActorUser`

**PRD says** (§4.1): columns `Timestamp` (auto, SharePoint default) and `User`.

**We do**: explicit `EventTimestamp` (DateTime) and `ActorUser` (Person).

**Why**: `Created` and `Author` are system fields that record when *the flow*
wrote the row and *which account* wrote it — always the service account, always
the write time. For a 7-year compliance record we need the time the business
event happened and the human who caused it, neither of which the system fields
can express. They must be first-class columns the flow sets explicitly.

---

## D-03 — Regulatory Directors get Read, not Full Control, on the Audit Log

**PRD says** (§3.1): `Regulatory-Directors` → Full Control on all lists.

**We do**: Full Control on Document Registry, Review Assignments and the
document library; **Read** on the Audit Log.

**Why**: PRD §8.1 requires that "the Audit Log list is write-only via Power
Automate; no user has direct edit access." The two requirements contradict each
other. An audit trail that the most senior operational user can edit is not an
audit trail, and for a submission record retained seven years the integrity
control has to win. Directors retain full read access, which is all any
described workflow needs.

---

## D-04 — Executives lose Audit Log access entirely

**PRD says** (§3.1): `Executives` → Read on Document Registry and Read on Audit
Log.

**We do**: Read on Document Registry only. No Audit Log access.

**Why**: PRD §6.1 defines the executive experience as "a single-page scorecard
showing submission readiness **without document-level detail**." The audit log
is the most document-level surface in the system, and it doubles as a per-user
activity record — who missed which deadline, how often. Granting it to the
C-suite contradicts the stated scope and creates a performance-surveillance
side effect nobody asked for.

---

## D-05 — `IPAddress` is best-effort and is not a control

**PRD says** (§3.2.6): Audit Log captures `IPAddress` "from Power Apps".

**We do**: provision `ClientIPAddress`, populate it from the host context when
one is available, and document that it is frequently blank.

**Why**: Power Apps has no first-party function that returns the client IP.
There is no supported way to obtain it from a canvas app. Rather than ship a
column that is always empty and looks like a broken feature, or fake it with a
server-side IP that would be the Power Platform gateway's rather than the
user's, the column is provisioned, populated where the Teams/host context
supplies it, and explicitly documented as non-authoritative. Compliance
questions about access origin should be answered from the native Microsoft 365
unified audit log, which does capture it reliably.

---

## D-06 — The Kanban board is select-then-move, not drag-and-drop

**PRD says** (§3.2.2): "Users can drag documents between statuses."

**We do**: select a card, then choose a target status from the valid
transitions for that card and that user's role.

**Why**: Power Apps canvas apps have no native drag-and-drop primitive. The
common workarounds are a paid third-party PCF control or a hidden-gallery
pointer hack that breaks on touch and is unusable with a keyboard. The
select-then-move interaction is one extra tap, works on tablet, is fully
keyboard- and screen-reader-accessible, and has the useful property that only
*legal* target statuses are offered — a drag interaction would have to reject
the drop after the fact.

---

## D-07 — Escalation is tiered and idempotent, with state on the item

**PRD says** (§3.2.4): the daily flow escalates at >48h and again at >7 days.

**We do**: the same three tiers, plus an `EscalationLevel` column on the
registry that records the highest tier already sent.

**Why**: the PRD's flow is described as a stateless daily scan. Run it on a
document that has been overdue for nine days and it satisfies both conditions
every single morning — the director and the owner's manager get the same email
every day until the document closes. Storing the tier and only acting when the
computed tier *exceeds* the stored one makes repeat runs silent, which is the
difference between an escalation people act on and one they filter to a folder.

**The subtlety that bit us**: the level must reset on *any* ready status, not
just the terminal one. An earlier build reset only on `Submitted`, so a document
that had ever been overdue carried its tier through approval. Its next overdue
episode then started from that stored tier — meaning the gentle tier-1 nudge to
the owner was skipped and the first thing anyone saw was an escalation to the
Regulatory Director. A document that reached tier 3 and was later reopened could
never notify again at all, because the computed tier can never exceed 3. The
contract now states the reset set explicitly and CI compares the app's predicate
against it.

---

## D-08 — Empty modules report `N/A`, not a percentage

**PRD says** (§3.2.3): module-level breakdown as progress bars with counts.

**We do**: a module containing zero documents renders as `N/A` and is excluded
from the overall score and from critical-path evaluation.

**Why**: `0/0` has no defensible reading. Scoring it 0% puts a permanent red
bar on the executive dashboard for a module that may legitimately have no
documents yet; scoring it 100% claims a module is submission-ready when it is
empty. On a readiness scorecard the second failure mode is the dangerous one.
`N/A` is the honest answer, and it keeps the arithmetic free of divide-by-zero.

---

## D-09 — Reviewer row-level security needs two mechanisms, not one

**PRD says** (§3.1): `Document-Reviewers` get Contribute on Review Assignments
"only rows where `ReviewerEmail = [Me]`".

**We do**: the list-level "create and edit items that were created by the user"
setting, **plus** flow-driven item-level permission stamping when an assignment
is created.

**Why**: SharePoint cannot scope edit rights by an arbitrary person column.
`[Me]` works in a *view* filter, which controls what is displayed, not what is
permitted — a reviewer who guesses another item's ID could still edit it
through the API. The built-in own-items-only setting keys off `Author`, and the
assignment's author is the flow, not the reviewer. So the flow explicitly
grants the assigned reviewer contribute rights on their own item and breaks
inheritance. It is more moving parts than the PRD implies, but it is the only
combination that actually holds.

---

## D-10 — Approval timeout is implemented as a parallel branch

**PRD says** (§3.3.2): "Timeout: if no response in 72 hours, auto-escalate."

**We do**: run the approval alongside a `PT72H` delay branch and act on
whichever completes first.

**Why**: the Power Automate approval action has no timeout parameter. "Start
and wait for an approval" waits indefinitely. A parallel delay is the supported
pattern. Note the consequence, which the PRD does not: the approval stays
*open* after the timeout fires. The reviewer can still respond, and the flow
escalates rather than cancelling, because auto-rejecting a regulatory document
because a reviewer was on leave would be worse than a late approval.

---

## D-11 — Module completion posts once, not on every touch

**PRD says** (§3.3.3): on any status update, count incomplete documents in the
module; if zero, post a celebration.

**We do**: the same check, gated on whether a completion has already been
recorded for that module.

**Why**: as literally specified, every subsequent edit to any document in a
finished module re-posts the celebration to the Teams channel. The morale
feature becomes a spam source within a day of a module closing. The flow also
has to exclude its own writes, or an audit-log-adjacent update can re-trigger
it in a loop.

**Where the marker lives**: in the `SystemState` list, not the Audit Log. An
earlier build stored it as an Audit Log row with `Action = "StatusChange"`,
which put synthetic entries into a seven-year regulatory record that claimed to
be status changes and were not — an auditor reconciling status history against
the registry would have found unexplained rows. It was also unworkable: reading
the marker back meant filtering on the unindexed `NewValue` column over a
90-day window, which exceeds SharePoint's 5000-row threshold within months and
would have failed the flow permanently, with nothing watching it.

---

## D-12 — A separate flow watches the reminder flow

**PRD says** (§9): add a dead man's switch to the Daily Reminder flow — if it
fails three consecutive days, email the IT admin.

**We do**: a separate `FlowHealthMonitor` flow that checks a heartbeat the
reminder flow stamps into `SystemState`.

**Why**: a failure handler that lives inside the flow it monitors cannot report
the failure modes that matter most — the flow being turned off, the connection
expiring, the service account being disabled, the trigger never firing. In all
of those the flow does not run, so its own error branch does not run either.
The watcher has to be outside.

---

## D-13 — Person columns get an indexed text shadow

**PRD says** (§4.1): `Owner` and `Reviewer` are Person columns.

**We do**: keep the Person columns and add indexed `OwnerEmailText` /
`ReviewerEmailText` Text columns that the flows maintain.

**Why**: a SharePoint Person column is not delegable in Power Apps. Filtering
on one forces the whole predicate client-side, which silently truncates at the
delegation limit — and silent truncation on a readiness tracker is the worst
possible failure, because the number that comes back still looks like an answer.
The concrete symptom was a reviewer whose assigned documents happened to sit
past the first page opening the Kanban board — their only screen — and seeing
nothing at all. A duplicated email column is redundant data, which is a real
cost; the alternative was a UI that lies about what exists.

---

## D-14 — Flow coordination state lives in `SystemState`, not the Audit Log

**PRD says**: nothing. The PRD defines three lists and a library.

**We do**: add a fourth, tiny key/value list.

**Why**: two flows need durable state that is not a business event — the
module-completion marker and the daily reminder heartbeat. The only other place
to put them is the Audit Log, and that is wrong twice over. It corrupts a
seven-year regulatory record with synthetic rows describing bookkeeping rather
than anything a person did, and it does not work: reading a marker back out of
an audit log means filtering an unindexed column across a window that crosses
SharePoint's 5000-row threshold within months, after which the query is refused
and the flow fails permanently. Operational state and the compliance record have
different lifecycles, different access rules, and different growth curves. They
belong in different lists.

---

## D-15 — The audit trail records eight fields, not four

**PRD says** (§3.3.4): compare old and new values for Status, Owner, Reviewer
and DueDate.

**We do**: those four plus `eCTDModule`, `SharePointDocumentLink`,
`ApprovalDate` and `Comments`, declared once in the contract's `auditing`
block.

**Why**: the four in the PRD are the ones a person thinks of, but the omissions
are the ones worth tampering with. Repointing `SharePointDocumentLink` swaps
the file behind an approved record. Editing `ApprovalDate` back- or forward-dates
a regulatory sign-off. Changing `eCTDModule` moves a document between modules
and quietly changes the readiness arithmetic. Clearing `Comments` erases the
reviewer's rejection — the very text the `reviewerCommentsPresent` guard depends
on. Append-only protects the version history of that field, not its current
value, so a direct API write empties what everyone actually reads. Any of these
was previously a silent edit to a regulated record.

---

## D-16 — Deletions are audited

**PRD says**: nothing about deletion.

**We do**: a delete-triggered flow writes a `DocumentDeleted` entry.

**Why**: Regulatory Associates hold Contribute, which in SharePoint includes
delete. A document that has never been sent for review has no child rows, so
nothing blocks removing it. Deleting it takes it out of the readiness
denominator — which *raises* the score — and left no trace anywhere. An audit
trail that records every edit but not the one irreversible action is not
complete.

---

## D-17 — A reviewer may not be the document's owner

**PRD says**: nothing. Owner and Reviewer are independent fields.

**We do**: a `reviewerIsNotOwner` guard on `Draft → In Review`, enforced in the
app, the engine, and the approval flow.

**Why**: without it an author sets themselves as reviewer, sends their own
document for review, receives their own approval card, and approves it. That
satisfies the `reviewApproved` guard, leaving the director-only final sign-off
as the single remaining control. Segregation of duties should not rest on one
check, and the seed data already assumed this rule held — it was documented as
an invariant in prose while nothing enforced it.

---

## D-18 — `ClientIPAddress` is provisioned and left empty

Supersedes the second half of **D-05**.

**We do**: provision the column; no code writes it.

**Why**: D-05 said the column would be "populated from the Teams/host context
when available". Review found that no such code existed, and on inspection
there is no supported way to write it — Power Apps exposes no client IP, and
anything a flow could capture is the Power Platform gateway's address, not the
user's. Describing a control that does not exist is worse than not having it,
so the honest position is: the column exists for schema compatibility with the
PRD, it is always blank, and questions about access origin are answered from
the Microsoft 365 unified audit log, which records it properly.
