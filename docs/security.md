# Security review

The review PRD §7 Phase 4 calls for. This is a design review of the committed artifacts. **No
penetration test, no tenant assessment and no runtime verification has been performed** — nothing
in this repository has run against a live Microsoft 365 tenant.

Authority for everything here is `contracts/reguflow.contract.json` (v2.0.0), not
`REGUFLOW-PRD.md`. Where they differ, `contracts/DEVIATIONS.md` records why.

**How to read this document.** Every control below is labelled with what it actually is:

- **Implemented** — the mechanism exists in a committed artifact, and this document names the file
  it lives in. It has still never been executed.
- **Manual** — a real control, but a human has to apply it. The repository can only tell you to.
- **Not implemented** — described somewhere, absent from the code. Listed anyway, because a
  documented control that does not exist is worse than an admitted gap.

An earlier revision of this file asserted several controls that the code did not honour. Each
assertion here was re-checked against the current artifacts during the reconciliation pass, and
the ones that turned out to be false are recorded in
[`review-findings.md`](review-findings.md) rather than quietly deleted.

---

## 1. RBAC matrix as implemented

Five Entra groups map to five SharePoint groups, and each SharePoint group gets exactly the
permission level the contract's `roles[].listPermissions` specifies across **five containers** —
the fourth list, `ReguFlow System State`, was added in contract 2.0.0 (DEVIATIONS **D-14**).

| Contract role key | Entra group | SharePoint group | Document Registry | Review Assignments | Audit Log | System State | eCTD Documents | Canvas screens |
|---|---|---|---|---|---|---|---|---|
| `RegulatoryDirectors` | `Regulatory-Directors` | ReguFlow Directors | Full Control | Full Control | **Read** | Read | Full Control | Dashboard, Registry, Review, Admin |
| `RegulatoryAssociates` | `Regulatory-Associates` | ReguFlow Associates | Contribute | Contribute | Read | Read | Contribute | Dashboard, Registry, Review |
| `DocumentReviewers` | `Document-Reviewers` | ReguFlow Reviewers | Read | **Contribute, own items only** | **None** | **None** | Read | Review |
| `Executives` | `Executives` | ReguFlow Executives | Read | None | **None** | **None** | **None** | Dashboard |
| `ITAdmins` | `IT-Admins` | ReguFlow Administrators | Full Control | Full Control | Full Control | Full Control | Full Control | Dashboard, Registry, Review, Admin |
| *(service account)* | — | — | Contribute | Contribute | **`ReguFlow Audit Writer`** (add, no edit, no delete) | Contribute | Contribute | n/a |

Bold cells are where the implementation differs from the PRD's §3.1 table. The PRD does not
mention System State at all — it is a ReguFlow addition, and its grants follow from what the list
is for.

### Why System State is Read for two roles and None for the other two

`ReguFlow System State` holds three kinds of row, all written by flows:
`ModuleCompletionPosted|<module>`, `Heartbeat|DailyReminder`, and `AuditedVersion|<itemId>` (the
audit walk's watermark). None of it is a business record and none of it is a secret, but the
watermark is *load-bearing for the audit trail*: a principal who can edit it can wind the
watermark forward and cause the next Audit Logger run to skip real version transitions.

So write access is exactly the service account plus the break-glass `ITAdmins` grant. Directors
and associates get Read — enough to answer "did the reminder flow run this morning?" from the
list without opening the maker portal — and reviewers and executives get nothing, matching their
posture on the Audit Log. The service account needs Contribute rather than an add-only role here
because `ModuleCompletion` **deletes** its own marker row as a compensating action when the
celebration post fails; an add-only role would strand that lock permanently.

### Convergence: **implemented**

`Set-ReguFlowPermissions.ps1` breaks role inheritance on each container **without copying the
inherited ACL** (`Set-PnPList -BreakRoleInheritance -CopyRoleAssignments:$false
-ClearSubscopes:$true`), grants exactly the contract's levels, and then runs
`Remove-ReguFlowUndeclaredListPrincipal`, which **enumerates the resulting `RoleAssignments` and
removes every principal the contract does not name — on every run, whether or not inheritance was
already broken.**

This is the assertion an earlier revision of this document made while the script did not do it:
the old code checked `HasUniqueRoleAssignments`, and if inheritance had already been broken it
returned satisfied without ever inspecting the ACL. An environment where somebody had added a
principal by hand converged on nothing. The convergence pass now runs unconditionally.

Two exemptions, both derived from a property of the principal rather than a name allowlist:

- **The flow service account**, which the contract grants explicitly.
- **Site collection administrators.** SharePoint grants them full control over every list by an
  invariant no ACL can revoke, so removing the binding would take nothing away. Breaking
  inheritance with `copyRoleAssignments = false` does not leave an empty ACL — SharePoint refuses
  to orphan a securable object and grants the *caller* Full Control directly — so on a first clean
  deployment the person who ran the script is in the ACL by construction. It is reported loudly on
  every run; the compensating control for that whole class of access is the tenant unified audit
  log (PRD §8.4).

### The Entra claim string depends on the group type: **implemented**

SharePoint addresses a directory group by a claim, and the claim differs by group kind:

| Group kind | Claim |
|---|---|
| Microsoft 365 (unified) | `c:0o.c\|federateddirectoryclaimprovider\|<objectId>` |
| Pure Entra security group | `c:0t.c\|tenant\|<objectId>` |

Getting this wrong does not error. `Add-PnPGroupMember` accepts a well-formed claim for a
principal that does not exist, so the SharePoint group ends up holding a phantom member and every
real user falls through to the app's fail-closed default role. The script previously hard-coded
the security-group form, which made the documented deployment (unified groups, so the canvas app's
role probe can see them) *unsatisfiable*: role resolution worked and permissions silently did not.

It now reads the group's `GroupTypes` and emits the matching claim, so both kinds are supported.
`New-ReguFlowGroups.ps1` still requires unified groups by default — because
`Office365Groups.ListGroups()` does not return pure security groups — and downgrades that to a
loud notice only under `-AllowSecurityGroups`.

### The two deliberate reductions

**D-03 — Regulatory Directors get Read, not Full Control, on the Audit Log.**
PRD §3.1 grants directors Full Control on all lists. PRD §8.1 requires that the Audit Log be
"write-only via Power Automate; no user has direct edit access". The two requirements contradict
each other. An audit trail that the most senior operational user can edit is not an audit trail,
and for a submission record retained seven years the integrity control has to win. Directors keep
full read access, which is all any described workflow needs. See ADR
[0009](decisions/0009-audit-log-integrity-over-role-convenience.md).

**D-04 — Executives lose Audit Log access entirely.**
PRD §3.1 grants executives Read on the Audit Log. PRD §6.1 defines the executive experience as "a
single-page scorecard showing submission readiness **without document-level detail**." The audit
log is the most document-level surface in the system, and it doubles as a per-user activity
record — who missed which deadline, and how often. Executives get Read on the Document Registry
only.

> The review found that D-04's *rationale* was not honoured by the Dashboard, which showed every
> role the top-overdue table with document ids, names, owners and days overdue — a per-owner
> missed-deadline leaderboard. The screen is now gated on `RoleSeesDocumentDetail(varUserRole)`.
> See [`review-findings.md`](review-findings.md).

### A second authorisation layer: the status machine

List permissions govern *whether you can write*. The contract's `statusMachine.transitions` governs
*which state changes are legal for your role*, and it is stricter:

| Transition | Allowed roles | Guards |
|---|---|---|
| `Draft → In Review` | Directors, Associates, IT Admins | `reviewerAssigned`, **`reviewerIsNotOwner`**, `reviewDueDatePresent`, `documentLinkPresent` |
| `In Review → QC Pending` | Reviewers, Directors, IT Admins | `reviewApproved` |
| `In Review → Rejected` | Reviewers, Directors, IT Admins | `reviewerCommentsPresent` |
| `In Review → Draft` | Directors, IT Admins | — |
| `QC Pending → Approved` | **Directors, IT Admins only** | `reviewApproved` |
| `QC Pending → Rejected` | Directors, IT Admins | `reviewerCommentsPresent` |
| `Rejected → Draft` | Directors, Associates, IT Admins | — |
| `Approved → Submitted` | Directors, IT Admins | — |
| `Approved → Draft` | Directors, IT Admins | — |

Three guard changes in contract 2.0.0 are security-relevant:

**`reviewerIsNotOwner` (new, D-17).** Without it an author sets themselves as reviewer, sends
their own document for review, receives their own approval card and approves it. That satisfies
`reviewApproved`, leaving the director-only final sign-off as the single remaining control.
Enforced in three places: the engine's `applyTransition()`, the canvas app's
`TransitionBlockReason()`, and `DocumentApproval.flow.json`, which checks
`Condition_reviewer_is_owner` **before** creating an assignment, notifies both the owner and the
Regulatory Director, and terminates. The flow check is the one that holds when the status is set
directly in the SharePoint list.

**`reviewerCommentsPresent` (tightened).** It previously accepted comments inherited from an
earlier review cycle, so an *approving* comment from a previous round could stand as the
justification for a rejection. The guard now requires comments supplied with this rejection.

**`documentLinkPresent` (widened, deliberately).** It now accepts `http`, `https` and the Office
protocol-handler schemes `ms-word`, `ms-excel` and `ms-powerpoint` that SharePoint hands out for
open-in-client links. The previous form rejected links real SharePoint produces, which pushed
people towards pasting something else.

`QC Pending → Approved` excluding associates is the **segregation-of-duties control**: an associate
who authors a document cannot sign it off. But note that an associate holds Contribute on the
Document Registry, so SharePoint itself would permit a direct write. The status machine is a
*business* control implemented in the application layer, not a platform-enforced one — with one
exception, below, where the consequence of bypassing it is now repaired server-side.

---

## 2. Audit log integrity

### The model

The Audit Log is append-only **by permission**, not by a list setting. SharePoint has no
"append-only list" flag, so integrity is built from three parts:

1. **A least-privilege role definition. Implemented.** `Set-ReguFlowPermissions.ps1` creates
   `ReguFlow Audit Writer`, granting exactly `ViewListItems`, `AddListItems`, `ViewFormPages`,
   `ViewPages`, `Open`, `UseRemoteAPIs`. It deliberately omits `EditListItems` and
   `DeleteListItems`. That is the closest SharePoint offers to append-only for a service principal.
2. **Exactly one writer. Implemented.** Only the `svc-reguflow` service account holds that role.
   Three flows write rows — `AuditLogger.flow.json`, `DocumentApproval.flow.json` (the
   `ReviewSubmitted` rows) and `DocumentDeleted.flow.json` — and all three run as that account. No
   interactive user anywhere in the RBAC matrix holds write access.
3. **Verification, not assumption. Implemented.** After applying grants,
   `Test-ReguFlowAuditLogIsProtected` enumerates every principal holding a write-capable role
   definition on the Audit Log and **throws** on anything unexpected. Expected: the service
   account and `ReguFlow Administrators`. Site collection administrators are exempted by property,
   not by name — see §1.

### The diff basis: **fixed, and this is the most important change in contract 2.0.0**

The old logger diffed the trigger snapshot against `first(skip(versions, 1))` — exactly one
version back, read live at run time. The trigger polls once a minute, so two saves inside one
poll window produced **one** run whose "previous version" was already post-change: the diff came
back empty and **zero audit rows were written, with the run reporting success**. Any user holding
Contribute could make a change in the SharePoint list UI, re-save an untracked field within sixty
seconds, and the change would not exist in the seven-year record. The entire
segregation-of-duties story rested on that detection.

What `AuditLogger.flow.json` does now:

| Step | Action | What it fixes |
|---|---|---|
| Read the version collection **once** | `Get_item_versions`, bounded by `versionWalkLimit` (20) | The old code compared a trigger snapshot taken at poll time against a versions array read at run time — two different instants |
| Look up the watermark | `Get_audit_state` on `SystemState` where `StateKey eq 'AuditedVersion\|<itemId>'` | Gives the walk a durable lower bound that survives a coalesced poll |
| Compute the floor | `Compose_min_version_id_to_audit`: one past the watermark, or the trigger's own `VersionId` when there is no watermark | Every unaudited transition is in scope, not just the last one |
| Walk every transition | `Apply_to_each_transition` over consecutive version pairs | One audit row per changed field **per version transition**, not per poll |
| Attribute each transition | `Compose_transition_actor` reads the `Editor` recorded **on that version** | A later save by somebody else — or by the service account — can no longer be recorded as the author of an earlier change |
| Advance the watermark | `Condition_advance_watermark`, only when `FailureLog` is empty | A failed row leaves the watermark where it was, so the next run replays the same transitions. A duplicated audit row is recoverable; a missing one is not. |

`VersionId` is SharePoint's monotonically increasing internal version number, compared
numerically, so the walk never has to locate a label's position in an array — something the
expression language cannot do.

**The bound is real and worth knowing.** `versionWalkLimit` is 20. A burst of more than twenty
versions between two runs of the logger cannot be fully reconciled from one read. Twenty covers
any realistic burst inside a sixty-second poll window; it is not a guarantee.

### Failures are loud: **implemented**

The old logger collected a `FailureLog` and then always reported `Succeeded`, with no
notification. It now emails `itAdminEmail` at high importance naming the item and the failures,
states explicitly that the watermark was *not* advanced so the next change will replay and may
duplicate, and then **terminates the run as `Failed`** so the gap is visible in run history rather
than swallowed by a green tick.

### Deletions are audited: **implemented** (D-16)

Regulatory Associates hold Contribute, which in SharePoint includes delete. A document that has
never been sent for review has no child rows, so nothing blocks removing it — and deleting it
takes it out of the readiness denominator, which *raises* the score.

`DocumentDeleted.flow.json` triggers on `GetOnDeletedItems`, recovers the human-readable
`DocumentID` from the most recent audit row for that item id, and writes a `DocumentDeleted` row.
If that write fails it emails IT with instructions to recover the deleting principal from the site
recycle bin (`DeletedBy` / `DeletedDate`) and terminates `Failed`.

### The audit row survives its subject: **implemented**

`AuditLog.RegistryDocumentID` uses `relationshipDeleteBehavior: "None"`, not `"Restrict"`, so
deleting a registry row does not delete or block its audit history. But a SharePoint Lookup
resolves its value by join, so after the deletion every historical row rendered its subject as
`-`. `AuditLog.DocumentIDText` is a required, indexed Text column carrying the same `DocumentID`
denormalised at write time. The lookup still exists for navigation; the Text column is what the
record actually stands on, and what the Admin screen and the deletion auditor filter by.

### Eight tracked fields, not four: **implemented** (D-15)

`contract.auditing.trackedFields` declares eight, and `Compose_field_diffs` in the logger carries
exactly those eight pairs:

| Column | Action | Why the four the PRD omitted matter |
|---|---|---|
| `Status` | `StatusChange` | |
| `Owner` | `OwnerChange` | |
| `Reviewer` | `ReviewerChange` | |
| `DueDate` | `DueDateChange` | |
| `eCTDModule` | `ModuleChange` | Moving a document between modules silently changes the readiness arithmetic |
| `SharePointDocumentLink` | `DocumentLinkChange` | Repointing the link swaps the file behind an approved record |
| `ApprovalDate` | `ApprovalDateChange` | Back- or forward-dates a regulatory sign-off |
| `Comments` | `CommentsChange` | Append-only protects the version history of the field, not its current value. A direct API write empties what everyone reads — including the text `reviewerCommentsPresent` depends on. |

Person values are compared case-insensitively, so a directory casing change is not recorded as a
change of person. Values are truncated with `take(x, 255)` to `auditing.valueMaxLength` rather
than being rejected by SharePoint and lost. Clearing a field is a change and is logged with an
empty `NewValue`.

### The approver's identity is recorded: **implemented**

`ReviewAssignments` has no responder column, and a Power Automate approval can be reassigned, so
an assignment saying `Reviewer = X` could be the record of an approval given by Y.
`DocumentApproval.flow.json` writes a `ReviewSubmitted` audit row whose `ActorUser` is
`Compose_responder` — the identity that actually responded — on the approve path, the reject path,
and the blocked path where a rejection arrived with no comments. The approve-path row also records
whether the registry status write succeeded, so a half-completed approval is legible from the
audit trail alone.

### Why the event columns are custom

The SharePoint system fields cannot carry a compliance record (DEVIATIONS **D-02**):

| PRD column | Contract column | Why |
|---|---|---|
| `Timestamp` (auto) | `EventTimestamp` (explicit DateTime) | `Created` records when *the flow* wrote the row. The logger writes the version's own `Modified` value, which is when the business event happened. |
| `User` | `ActorUser` (explicit Person) | `Author` is the account that wrote the row — always the service account. `ActorUser` is the `Editor` recorded on the version being audited. |

`contract.auditing.personRendering` is `"upn"`, and the flow honours it: every person expression
coalesces `Email` and `UserName` **before** falling back to `LookupValue` or `Title`. The old code
coalesced the display name first, contradicting the engine, the contract and this document at
once. A display name is neither unique nor stable — two employees can share one, and anyone who
changes their name retroactively orphans their own history in a record that has to stand up seven
years later.

### Bookkeeping does not enter the record

`AuditLogger` now writes to the Document Registry in two narrow cases — repairing the
`OwnerEmailText` / `ReviewerEmailText` shadows, and resetting `EscalationLevel`. Neither emits an
audit row, because neither column is one of the eight tracked fields, and both writes are
self-limiting: they compare against the current value and stop once it agrees. The follow-up run
that the write triggers finds no tracked-field change and no drift, writes nothing, and stops.

The same reasoning is why the module-completion marker and the audit watermark live in
`SystemState` and not in the Audit Log (D-11, D-14). Synthetic rows describing bookkeeping do not
belong in a regulatory record of business events — and the old marker rows claimed
`Action = StatusChange`, so an auditor reconciling status history against the registry would have
found entries that described no status change at all.

### The one deliberate non-filter

`AuditLogger` is the only registry-triggered flow with **no service-account exclusion**. That is
correct: the approval flow's own status transitions are exactly the kind of regulated change that
must appear in a seven-year trail.

### Two residual write paths, both accepted and documented

1. **`ITAdmins` hold Full Control on the Audit Log.** A break-glass administrative exception rather
   than an application path, reported loudly by `Set-ReguFlowPermissions.ps1` on every run. Remove
   `ITAdmins` from the Audit Log grant in the contract if your compliance posture forbids it.
2. **Site collection administrators always retain full control**, regardless of any ACL. A
   SharePoint invariant no application-level control can close. The compensating control is the
   native Microsoft 365 unified audit log (PRD §8.4).

---

## 3. One control that is now enforced server-side

Everything in §1's status machine is an application-layer control, with one exception worth
separating out because it is the pattern the rest of the system does *not* follow.

**`EscalationLevel` reset. Implemented in `AuditLogger.flow.json`.**

`contract.statusMachine.escalationResetStatuses` is `["Approved", "Submitted"]`: the escalation
tier resets on **any** ready status, not only the terminal one. The canvas app resets it on its own
transitions, but client-side is not enforcement — an associate holding Contribute can set `Status`
from the SharePoint list UI or the REST API, bypassing every Power Fx formula. `DailyReminder`
cannot be the enforcer either, because its filter excludes ready statuses, so it never sees the
transition.

`AuditLogger` does see it, on every write, whichever client made it.
`Condition_transition_into_ready` evaluates the same old-versus-new version pair the audit rows
were written from, and `Condition_reset_escalation_level` patches the level to 0.

Why it matters: `DailyReminder` acts only when the computed tier strictly exceeds the stored
level. A document that was ever overdue and kept its tier through approval starts its *next*
overdue episode above tier 1 — the gentle owner nudge is skipped and the first thing anybody sees
is an escalation to the Regulatory Director. A document that reached tier 3 and was later reopened
could never notify again at all, silently, with nothing in run history to show for it.

The reset patch sits in its own `Try` / `Catch`: a failure lands in the `FailureLog` and is
reported, and the audit rows already written stand.

---

## 4. Service account model

PRD §8.1: "All Power Automate flows run under a service account with least-privilege access."

| Property | Implementation |
|---|---|
| Identity | One account, e.g. `svc-reguflow@contoso.com`, supplied as `-ServiceAccountUpn` and as the `serviceAccountEmail` flow parameter |
| Connections | All six connection references in `src/flows/connections.reference.json` are `source: "Embedded"` and authenticated as this account |
| Connector tier | **All six are Standard.** There is no premium connector in the system. |
| SharePoint scope | Contribute on Document Registry, Review Assignments, System State and eCTD Documents; `ReguFlow Audit Writer` (add-only) on the Audit Log. It is **not** a site collection administrator and holds no Full Control anywhere. |
| Graph scope | None requested by the Teams manifest. Manager lookups use the Office 365 Users connector's `Manager_V2` under the flow's own connection, server-side, never from the tab. |
| Loop containment | `serviceAccountEmail` is what the trigger conditions in `DocumentApproval` and `ModuleCompletion` test against, so the account's own writes cannot re-enter those flows |
| Misconfiguration behaviour | Every flow that depends on the identity begins with `Compose_service_account` / `Condition_service_account_missing` and **terminates `Failed`** if the parameter is empty |

Two things about that last row are worth stating plainly, because both were previously wrong.

**`source: "Embedded"`, not `"Invoker"`.** Under `Invoker` a flow runs as whoever triggered it,
while every loop guard compares the item `Editor` against the `serviceAccountEmail` *parameter*.
Those two identities need not be the same, and when they are not, the guards compare against the
wrong principal and **fail open, silently**: the audit trail attributes writes to the wrong person,
the approval flow can re-enter on its own writes, and the Audit Log write is attempted by a
principal the contract gives no write access to.

**An empty `serviceAccountEmail` used to be a vacuous guard.** `empty('') == ''` matches nothing,
so an unconfigured import ran with every loop guard permanently false. The flows now refuse to
start, which fails closed.

**Operational requirements this implies**, none of which the repository can enforce:

- The account must be excluded from any policy that forces interactive MFA on the connection
  identity, or connections will expire in a way that cannot be self-healed. Use a conditional
  access exclusion scoped to that account and audited, not a global exemption.
- Credential rotation must be coordinated with re-authentication of all six connection references.
  See [`operations.md`](operations.md#5-connection-reference-expiry).
- It must not be used interactively. Anything it does appears in the Audit Log as the service
  account and is indistinguishable from an automated write.
- If it is disabled or deleted, every flow stops. The heartbeat dead man's switch is what tells
  you — see [`operations.md`](operations.md#2-the-dead-mans-switch).

---

## 5. The Escalation HTTP endpoint

`Escalation.flow.json` is the one flow with an inbound network surface, and it was the most
serious finding of the review: a `Request` / `Http` trigger in state `Started`, with no
authorisation policy, no registry lookup and no output encoding. Four primitives fell out of a
single anonymous POST — a Teams direct message to any address, a channel post, a
high-importance HTML email from the service account with caller-supplied text interpolated raw,
and a semicolon-joined recipient list that made mass-mail a parameter.

What the definition now enforces, in order:

| Control | Mechanism | Status |
|---|---|---|
| Tenant authentication | The trigger **must be configured at import time** as "Anyone in my tenant" with an Entra authorization policy pinning issuer and audience | **Manual.** A flow definition cannot express its own trigger auth policy. Without this step the SAS URL alone is a credential. |
| Caller allowlist | `Condition_caller_not_authorised` compares the `x-ms-client-principal-name` claim header against the `allowedCallerUpns` parameter, delimited on both ends so a substring cannot match a whole entry. No header, or an empty allowlist, refuses the request | **Implemented**, fails closed, responds `401` |
| The body is not trusted for content | The trigger schema carries only `documentId` and `tier`. Everything the notification says — owner, name, module, due date, link — is read from the registry row by `Get_registry_document` | **Implemented** |
| Input validation without throwing | `documentId` is regex-checked and `tier` is range-checked without calling `int()` on unparsed input; a malformed payload gets `400` and a clean termination, not a run that dies inside its own validation with no response | **Implemented** |
| HTML encoding | `Compose_document_name_html`, `Compose_document_id_html`, `Compose_owner_email_html` escape `& < > " '` before any email interpolation | **Implemented** |
| Markdown escaping | `Compose_document_name_markdown` and friends escape `\ * _ [ ] \`` before any Adaptive Card `TextBlock` — Teams renders card text as Markdown, so a document name could otherwise inject a link or an image into a card the Regulatory Director trusts | **Implemented** |
| Link allowlist | `Compose_document_link` uses the stored `SharePointDocumentLink` only when it starts with the ReguFlow site URL; anything else degrades to the site root | **Implemented** |

`DailyReminder.flow.json` carries the same encoding and escaping treatment on its own card and
email bodies, for the same reason: `DocumentName` is free text that any Associate can set.

**The manual step is the weak point.** Every code-side control above is worthless if the trigger
is left as an anonymous endpoint, and nothing in this repository can verify that it was not. It is
item 6 in the pre-go-live checklist for that reason.

---

## 6. Why hiding a screen in a canvas app is not a security boundary

`roles[].screens` and `RoleCanSeeScreen()` control which of the four screens a user can navigate
to. **This is a usability affordance, not a control.** Three reasons, all structural:

1. **The `.msapp` is downloaded to the client.** Every formula in it — including `nfRoleGroups`,
   `nfTransitions`, the screen map and the whole role table — is readable by anyone who can open
   the app. There are no secrets in it, by design, but there is also nothing hidden.
2. **The connector runs with the user's own credentials.** A user can call the SharePoint REST API
   directly with the same identity the app uses and read or write anything their SharePoint
   permissions allow. Bypassing the app does not bypass anything.
3. **`Visible` and `DisplayMode` are client-side rendering properties.** They are defence in depth
   and nothing more.

The **enforceable** boundary is the SharePoint permission set in §1. **If the SharePoint
permissions are wrong, none of the app-side gating matters.**

### Role resolution: fail-closed, and now honest about uncertainty

The canvas app resolves `varUserRole` in `tmrBootstrap` after first paint by probing
`Office365Groups.ListGroups()` and `ListGroupMembers()`. It starts at `nfFallbackRole` =
`"Executives"` — the least-privileged contract role — and only ever *widens* on an explicit match,
ranked `ITAdmins > RegulatoryDirectors > RegulatoryAssociates > DocumentReviewers > Executives`.
Any failure leaves the fallback in place; the app never defaults to an admin role.

`ListGroupMembers` returns **one page**, with no paging parameter on the connector action and no
way to follow `@odata.nextLink` from Power Fx. A member sitting past the page boundary of a large
group simply is not in the response — and that used to be indistinguishable from "not a member":
the user was silently demoted to the fallback and lost their screens with no error at all.

The app now records `PageWasFull` per probed group and sets `varRoleResolutionUncertain` when a
group **more privileged than the one it settled on** came back on a full page without matching.
The Dashboard says "role could not be confirmed" instead of pretending. That is a better failure,
not a fixed one: **the supported fix is to stop asking this connector** and resolve membership
through a flow calling Microsoft Graph `/me/memberOf`, which returns every group in one
authenticated, fully paged request and works for pure security groups too.

Both group-type failure modes still apply, and both are now checked at deploy time by
`New-ReguFlowGroups.ps1` rather than left to chance — see §7.

---

## 7. Group posture and guest access

PRD §8.1: "Guest access is disabled on the SharePoint site."

### The group join policy: **implemented** (this was a finding, not a design choice)

Membership of `Regulatory-Directors` is not a label — it carries Full Control on the Document
Registry, the Review Assignments list and the eCTD library, plus the director-only final sign-off
on a regulatory submission. A Microsoft 365 group created with the admin centre's **default
visibility is Public**, and any employee in the tenant can join a public group themselves with no
approval from anybody. Nothing in this repository created the groups or said anything about how
they should be configured, so the single most consequential decision in the authorisation model
was left to whoever clicked "New group".

`New-ReguFlowGroups.ps1` now enforces five properties on every one of the five role groups, on
every run, and collects all findings before throwing so one run tells you the whole story:

1. The group exists.
2. It is a **unified** (Microsoft 365) group. A pure security group silently demotes every member
   to the app's fallback role, and group type is fixed at creation — so this is a hard failure
   unless `-AllowSecurityGroups` says the tenant accepted that trade deliberately.
3. Visibility is `Private` or `HiddenMembership`. Public is a failure and is **remediated** to
   Private before the run ends unless `-VerifyOnly`. A private group cannot be self-joined: a
   non-member can only request membership and an owner must approve. Microsoft 365 groups have no
   separate join-policy property, which is exactly why "we set it private" and "we require owner
   approval" are one control and have to be verified as one.
4. Guest membership is blocked, through the group-scoped `Group.Unified.Guest` directory setting
   with `AllowToAddGuests = false`. An **absent** setting is treated as a failure rather than a
   default, because absent means "whatever the tenant currently allows".
5. The group has at least one owner. An owner-approval join policy with no owner approves nothing.

`Deploy-ReguFlow.ps1` runs it between the index step and the permission step; without
`-GroupOwner` it runs `-VerifyOnly`, so a deployment that does not create groups still fails when
an existing role group is public or admits guests. `-SkipGroupProvisioning` skips it and says
loudly what has not been checked.

### Site-level guest sharing: **manual**

`SharingCapability` is tenant-scoped and cannot be set from a web-scoped PnP provisioning template.
The repository documents it in the template, prints it as a required manual post-step at the end
of a successful deployment, and **never silently assumes it is in place**.

```powershell
Connect-PnPOnline -Url https://contoso-admin.sharepoint.com -Interactive -ClientId <appId>
Set-PnPTenantSite -Identity https://contoso.sharepoint.com/sites/RegulatoryAffairs -SharingCapability Disabled
```

Requires **SharePoint Administrator**. Verify it after every deployment and after any tenant
sharing-policy change; a tenant-level policy change can re-enable sharing on a site that was
previously locked down. It is in the periodic checks in
[`operations.md`](operations.md#8-periodic-checks).

### The Teams surface

`src/teams/manifest.json` requests `permissions: ["identity"]` only and declares no bot, so there
is no additional external surface to secure. It previously also requested `messageTeamMembers`,
which no declared component used — cards are posted by Power Automate through the Workflows app,
not by this app.

### Tenant identifiers are not committed: **implemented**

The manifest used to carry four literal GUIDs, including a real-looking `tenantId`, and the
`hygiene` validator check blanket-allowlisted the whole file, so the validator reported it clean.
A tenant id is the single most useful piece of reconnaissance an attacker can be handed about a
Microsoft 365 tenant, and this repository is public.

The manifest now carries `${TEAMS_ENV_ID}`, `${TEAMS_APP_ID}` and `${TEAMS_TENANT_ID}` tokens;
`webApplicationInfo.id` and `.resource` hold the RFC 4122 nil UUID, because the Teams schema
pattern-matches those two properties as GUIDs and would reject a token in a file CI has to
schema-validate. `build-package.sh` renders the template from the environment, validates every
substituted value is a well-formed GUID, treats the nil UUID exactly like an unresolved token, and
**exits non-zero if any token survives** — including one added to the template later without
updating the script's list. The `hygiene` check is now exempt field by field rather than
wholesale: the app's own `id` (a published app identity, not a tenant secret) and the two nil-UUID
properties, and nothing else.

---

## 8. Data classification

PRD §8.5: **no patient data is stored; only regulatory document metadata.**

| Data class | Present? | Where |
|---|---|---|
| Patient-level clinical data, PHI | **No** | — |
| Submission document *content* | Only as files in the `eCTD Documents` library, under SharePoint versioning and the same ACLs | `eCTDDocuments` |
| Document *metadata* | Yes — names, module, CTD section, status, dates, version | Document Registry |
| Internal personal data | Employee identity only: UPNs, display names, and manager relationships resolved at run time for escalation | `Owner`, `Reviewer`, `OwnerEmailText`, `ReviewerEmailText`, `ActorUser` |
| Per-user activity history | Yes, and this is the sensitive part — who changed what and when, retained seven years | Audit Log |
| Flow coordination state | Timestamps, module markers and version watermarks. No personal data. | System State |
| Credentials, secrets, tenant identifiers | **None in this repository.** `-SiteUrl`, `-TenantId`, `-ClientId` and `-ServiceAccountUpn` are parameters with no defaults; the Teams manifest carries tokens; `.gitignore` excludes `.env*`, `*.pfx`, `*.cer`, `*.pem`, `appsettings.local.json`, `tenant.local.json` | — |

The per-user activity history is why **D-04** removes executive access to the Audit Log: an
append-only record of every missed deadline, attributable by name, is a performance-surveillance
dataset if it is handed to the wrong audience.

**Placeholders are uniform and enforced.** Every company name, person, product, study, host and
mailbox in this repository is invented: `Contoso Therapeutics`, `contoso.com`,
`contoso.sharepoint.com`, the programme code `RFX-101`, the master file number `MF-11482`. The
`hygiene` validator check fails the build on any other SharePoint host or email domain in a
shipped artifact, and warns on one in prose — which is why a documentation change can fail CI. An
earlier revision of this document flagged the flow defaults as an inconsistency to fix before
deployment; they were reconciled to the same placeholders and the finding is closed.

No submission content leaves the tenant boundary: SharePoint, Power Apps, Power Automate and Teams
are all first-party, and no premium, third-party or outbound-webhook connector is declared
anywhere in `src/`.

---

## 9. Honest limitations

These are real weaknesses in the design as it stands. None of them is a reason not to deploy; all
of them are reasons to know what the control actually buys you.

### `ClientIPAddress` is provisioned and written by nothing (D-18)

PRD §3.2.6 says the Audit Log captures `IPAddress` "from Power Apps". **Power Apps has no
first-party function that returns the client IP**, and there is no supported way to obtain one from
a canvas app.

D-05 originally said the column would be "populated from the Teams/host context when available".
Review found that no such code existed, and on inspection there is no supported way to write it:
anything a flow could capture is the Power Platform gateway's address, not the user's. D-18
supersedes that half of D-05 and states the honest position: **the column exists for schema
compatibility with the PRD, it is always blank, and no code writes it.** The Admin screen and the
prototype both render it as "not captured".

**Compliance questions about access origin must be answered from the native Microsoft 365 unified
audit log**, which captures client IP reliably. Do not cite `ClientIPAddress` in a regulatory
response.

### The email shadow columns lag by one AuditLogger cycle

`OwnerEmailText` and `ReviewerEmailText` are indexed Text shadows of the Person columns, added
because a SharePoint Person column is **never delegable** in Power Apps: filtering on one forces
the whole predicate client-side, which truncates silently at the delegation limit. The concrete
symptom was a reviewer whose assigned documents happened to sit past the first page opening the
Kanban board — their only screen — and seeing nothing at all (D-13).

They are maintained by `AuditLogger`'s `Condition_shadow_columns_stale` repair, not by the app.
So a reviewer who has just been assigned a document **does not see it on their board until the
next Audit Logger cycle** — normally within a minute, longer if the flow is throttled, and never
if the flow is off. The seed data writes them alongside the person value, and
`Import-SampleData.ps1` derives them from the same UPN it resolved, so a seeded environment is
consistent from the start. Anything else that writes only the Person column creates rows that are
invisible to the queries these columns exist to make possible.

### `AuditLog.ActorUser` has no Text shadow, so the Admin actor filter is client-side

`ActorUser` is a Person column and is not delegable either, but it did not get a shadow: adding one
would mean the Audit Log's write path carries a denormalised copy of the actor, and the Audit Log
is the one list where an extra write is an extra thing that can fail after a row is committed.

The consequence is that the Admin screen's actor dropdown is **built from the rows already
fetched**, and filtering by actor applies over the loaded page rather than the whole list. It is
correct for what it shows and incomplete for what it does not. For a compliance response, use the
PnP export in [`operations.md`](operations.md#exporting-for-a-compliance-request), which queries
the list directly.

### Reviewer row-level security is half built (D-09)

PRD §3.1 asks for `Document-Reviewers` to hold Contribute on Review Assignments "only rows where
`ReviewerEmail = [Me]`". SharePoint cannot do that. `[Me]` works in a **view filter**, which
controls what is *displayed*, not what is *permitted* — a reviewer who guessed another item's ID
could still edit it through the API.

The control is two halves, and **both are required**:

| Half | What it is | Where it lives | Status |
|---|---|---|---|
| (a) | Custom role definition `ReguFlow Contribute (Own Items Only)` cloned from Contribute, plus `WriteSecurity = 2` on Review Assignments | `Set-ReguFlowPermissions.ps1` | **Implemented** |
| (b) | Flow-driven item-level permission stamping: after the flow creates an assignment row as the service account, it breaks inheritance on that row and grants the assigned reviewer edit rights | intended for `DocumentApproval.flow.json` | **Not implemented** |

Half (a) alone is not sufficient because assignment rows are created by the flow's service account,
not by the reviewer, so `WriteSecurity = 2` denies the reviewer any edit at all. Half (b) alone is
not sufficient either, because without `WriteSecurity = 2` a reviewer holding Contribute could edit
any row whose item-level permissions were never stamped. Together they fail closed.

> **Still open.** No committed flow definition contains an item-level permission action —
> `DocumentApproval.flow.json` creates the assignment row and stops there. As shipped, the
> effective behaviour is half (a) alone: **reviewers cannot edit their own assignments at all.**
> That fails closed rather than open — a functional gap, not a privilege escalation — but the
> D-09 control is not complete. Either add the permission-stamping step, or amend D-09 to describe
> what is built. UAT scenario G5 records the actual behaviour either way.

### The status machine is an application control

An associate holds Contribute on the Document Registry and could, through the SharePoint UI or REST
API, set `Status` to `Approved` directly, bypassing `QC Pending → Approved`'s role restriction.
Detection is the compensating control, and it is now a real one: the version walk means the change
is recorded even if the associate immediately re-saves to cover it, and it is attributed to that
version's own editor.

The one consequence that is *repaired* rather than merely recorded is `EscalationLevel` — see §3.
If prevention is required for the status itself, it needs a SharePoint column validation setting
or a remediation flow, neither of which exists today.

### The heartbeat answers a narrower question than it looks like

`FlowHealthMonitor` reads `SystemState['Heartbeat|DailyReminder']`, which `DailyReminder` stamps
**unconditionally at the end of every run** — including a run that found nothing to send and a run
whose body scope failed. So the heartbeat answers *"is the reminder flow still executing?"*, not
*"did today's run succeed?"*.

That is deliberate: leaving it unrefreshed on a quiet day would raise a false dead man's switch
alert, and a failed run is reported separately, by its own failure email and by terminating the run
as `Failed`. But it means the heartbeat alone is not a success signal. Read it together with run
history and the partial-failure emails, as [`operations.md`](operations.md#2-the-dead-mans-switch)
sets out.

### Further limitations

- **CSV export leaves the platform's audit boundary.** The Admin screen's audit export produces a
  file on the user's machine, outside SharePoint's controls, containing per-user activity history.
  Treat exported audit CSVs as controlled documents. `CsvCell()` performs RFC 4180 quoting; a cell
  beginning `= + - @` is additionally prefixed so a spreadsheet cannot interpret an audit value as
  a formula.
- **`Comments` is append-only only while list versioning is on.** SharePoint silently degrades
  append-only to overwrite without versioning. The contract sets `enableVersioning: true` on the
  Document Registry for exactly this reason; verify it after any list-settings change. Concurrent
  appends are read-modify-write with no ETag, so a lost update is possible.
- **No data loss prevention or sensitivity labelling is configured.** The repository provisions no
  DLP policy, no retention label and no sensitivity label. The 7-year audit retention in PRD §8.5
  is a *requirement*, not something the scripts implement — see
  [`operations.md`](operations.md#6-7-year-audit-retention).
- **`Remove-ReguFlow.ps1` is guarded but is still a destructive script.** It refuses to run without
  `-ExpectedSiteUrl` matching `-SiteUrl`, and refuses to remove an Audit Log holding more than
  `-AuditLogItemThreshold` (default 25) items without `-IAcceptAuditLogDestruction`. Those gates
  stop a reflex, not a determined mistake. Never point it at production.
- **Nothing here has been security tested.** No static analysis of the Power Fx, no flow
  penetration testing, no tenant configuration review, no deployment. This document reviews the
  design, and an adversarial review of the artifacts — [`review-findings.md`](review-findings.md) —
  is the closest thing to evidence that exists.

---

## 10. Pre-go-live security checklist

| # | Check | How |
|---|---|---|
| 1 | Guest sharing disabled on the site | `Get-PnPTenantSite -Identity <site> \| Select SharingCapability` |
| 2 | The five Entra groups are Microsoft 365 groups, private, guest-free and owned | `./New-ReguFlowGroups.ps1 -SiteUrl <url> -ClientId <appId> -VerifyOnly` — it fails on any finding |
| 3 | Audit Log write access is exactly the expected set | `Set-ReguFlowPermissions.ps1` self-verifies; confirm by hand with check 4 in [`deployment.md`](deployment.md#81-sharepoint-layer) |
| 4 | Every list has unique permissions and no undeclared principal | Re-run `Set-ReguFlowPermissions.ps1`; it converges the ACL and reports every removal |
| 5 | `WriteSecurity = 2` on Review Assignments | `Get-PnPProperty -ClientObject (Get-PnPList 'Review Assignments') -Property WriteSecurity` |
| 6 | **The `Escalation` trigger is tenant-authenticated, not anonymous**, and `allowedCallerUpns` names only principals that should be able to escalate | Maker portal → Escalation → Edit → manual trigger settings, plus the flow's Entra authorization policy |
| 7 | All six connection references authenticate as the service account, not the importing user | Maker portal → Solutions → Connection references |
| 8 | The service account is not a site collection administrator | `Get-PnPSiteCollectionAdmin` |
| 9 | `serviceAccountEmail` in the flow parameters matches the real account | Maker portal → each flow → parameters. Empty now fails the run closed; **wrong** still fails open. |
| 10 | Versioning is on for the Document Registry and the library | `Get-PnPList \| Select Title, EnableVersioning, MajorVersionLimit` |
| 11 | No tenant values were committed after the `envsubst` step, and no rendered manifest was committed | `git diff` on `src/powerapps/Source/DataSources/`, `ConnectionReferences.json` and `src/teams/manifest.json`; `npm run validate hygiene` |
| 12 | D-09 half (b) is either implemented or the documentation is corrected | See §9 |
| 13 | Decide and record whether `ITAdmins` keep Full Control on the Audit Log and System State | Contract `roles.ITAdmins.listPermissions` |
| 14 | A Purview retention policy covers the Audit Log for seven years | [`operations.md`](operations.md#6-7-year-audit-retention) — it is the only thing that enforces the term |
