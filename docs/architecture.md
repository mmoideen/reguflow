# Architecture

How ReguFlow is put together, why the pieces are arranged this way, and where the business rules
actually live.

Read [`contracts/reguflow.contract.json`](../contracts/reguflow.contract.json) alongside this
document. It is the authority; this file explains it.

---

## 1. The four PRD architecture decisions, and whether they held

`REGUFLOW-PRD.md` §2.3 commits to four decisions. Three were implemented as stated. One held in
substance but needed a mechanism the PRD did not anticipate.

### Decision 1 — SharePoint Lists as the system of record, not a separate database

**Upheld, with one addition.** Four lists and one library, all provisioned by
`infra/sharepoint/templates/reguflow-provisioning.xml`. No Azure SQL, no Dataverse tables, no
external store. The contract declares exactly five containers and every artifact is checked
against that set.

The addition is `ReguFlow System State` (DEVIATIONS **D-14**), a small key/value list holding flow
coordination state. The PRD defines three lists and a library; two flows nevertheless need durable
state that is not a business event, and the alternative was to keep it in the Audit Log. See
[§2.1](#the-fourth-list-and-why-it-is-not-the-audit-log).

The trade-off the PRD named — the 5000-item view threshold — is real and is engineered around
rather than assumed away:

- Every column the contract marks `"indexed": true` is indexed by
  `Add-ReguFlowIndexes.ps1`, which also enforces SharePoint's hard limit of 20 indexes per list.
  Current usage is 8 / 5 / 5 / 2 / 2 indexes across Document Registry, Review Assignments, Audit
  Log, System State and eCTD Documents.
- Every list view filters on indexed columns only. `Pending Review` deliberately does not `Or`
  together `In Review` and `QC Pending`, because `Or` is not index-eligible and would scan.
- The `DailyReminder` ODATA filter puts the indexed `DueDate` range clause **first**, because
  SharePoint cannot satisfy a negative operator (`ne 'Approved'`) from an index.
- Canvas galleries never bind straight to a list; each screen pages through a single delegable
  query with `ID > cursor`.
- Every query against System State is a single `StateKey eq '<key>'` read on a unique, indexed
  column, so it stays index-served no matter how the rest of the system grows.

The one place where the threshold is knowingly unguarded: `DocumentName` is not indexed, so the
registry's `StartsWith` search on it delegates but does not protect against the view threshold.
Fine at the expected ~500 documents; index it before the registry approaches 5000.

### Decision 2 — Power Apps Canvas app over model-driven

**Upheld.** `src/powerapps/Source/` is a canvas app: four screens, five custom components,
pixel-positioned. It buys the `ReadinessGauge` (an inline SVG donut in an `htmlViewer`, because
canvas has no arc primitive), the animated `ModuleProgressBars`, and a Kanban board.

What it costs, beyond the PRD's estimated 2–3 days:

| Canvas limitation | Consequence in this repo |
|---|---|
| No drag-and-drop primitive | The Kanban board is select-then-move (DEVIATIONS **D-06**, ADR [0008](decisions/0008-select-then-move-over-drag-and-drop.md)) |
| No master page or shared layout | The four-button navigation rail is repeated per screen, gated by `RoleCanSeeScreen()` |
| Components cannot nest | `DocumentCard` draws its own status pill instead of embedding `StatusBadge`; both call the same `StatusFill()` / `StatusTextColor()` so the colours cannot drift |
| `htmlViewer` has no `OnSelect` | A transparent focusable button is layered over the gauge and the card to carry the hit target |
| No behaviour-returning user-defined functions | Shared *actions* are hidden worker buttons other controls `Select()`; shared *rules* are UDFs |
| Canvas apps cannot write files | Audit CSV export is built in memory and handed to the browser as a `data:` URI, which browsers cap at a few megabytes |
| A screen's state does not follow the user | The scorecard projection and its 30-second refresh live in the `ScorecardLoader` component, which every screen hosts, rather than on the Dashboard a reviewer is navigated away from and never returns to |

### Decision 3 — Approval workflow via Power Automate, not custom code

**Upheld, with one gap the PRD did not mention.** `DocumentApproval.flow.json` uses the Approvals
connector's `StartAndWaitForAnApproval` with `approvalType: Basic`.

The gap: that action has **no timeout parameter**. It waits indefinitely. The PRD's "timeout: if
no response in 72 hours, auto-escalate" is therefore implemented as two scopes,
`Approval_branch` and `Timeout_branch`, declaring the same single predecessor so they run in
parallel; whichever completes first wins (DEVIATIONS **D-10**). The timeout branch re-reads the
assignment's `ReviewStatus` before it posts anything, so a reviewer who answered while the branch
was waiting does not also generate a "review overdue" post to the director and the channel.

The consequence, which the PRD does not state: after the timeout fires the approval stays
**open**. The reviewer can still respond. Auto-rejecting a regulatory document because a reviewer
was on leave would be worse than a late approval.

### Decision 4 — Document metadata is the source of truth for readiness scoring

**Upheld, and extended.** `readinessScoring` in the contract computes from
`Document Registry.Status` alone. Nothing scans the `eCTD Documents` library. A document can be
`Approved` in the registry while its file is still being formatted — which is exactly the
decoupling the PRD asked for.

The extension the PRD did not specify: **what a module with zero documents scores.** `0/0` has no
defensible reading. Scoring it 0% paints a permanent red bar for a module that may legitimately
have no documents yet; scoring it 100% claims an empty module is submission-ready. The contract
answers `notApplicable` (DEVIATIONS **D-08**), excludes empty modules from the overall score and
from critical-path evaluation, and the same rule appears in `ReadinessPercent()` in Power Fx
(returns `Blank()`), `computeReadiness()` in the engine, and the `ModuleCompletion` flow
(an empty module is asserted never to be "complete").

The PRD's readiness §3.2.3 also implies a critical-path alert needs a submission target date,
which the PRD schema does not carry. The contract adds `SubmissionTargetDate` as a per-document
override of a programme target. Since the contract declares no configuration list, the canvas app
derives the programme target from the registry itself and the Admin screen writes a chosen target
through to every document in scope — documented as an assumption in `src/powerapps/README.md` §8.

---

## 2. Layer by layer

### 2.1 Data — SharePoint Online

Five containers, all declared in `contracts/reguflow.contract.json`:

| Container | Key columns | Notes |
|---|---|---|
| **Document Registry** (list) | `DocumentID`, `DocumentName`, `eCTDModule`, `Section`, `Owner`, `OwnerEmailText`, `Status`, `DueDate`, `Reviewer`, `ReviewerEmailText`, `ReviewDueDate`, `ApprovalDate`, `DocVersion`, `Comments`, `SharePointDocumentLink`, `SubmissionTargetDate`, `EscalationLevel`, `LastReminderSent` | Versioning on, 500 major versions. `DocumentID` is unique + indexed because two lists take a lookup on it. |
| **Review Assignments** (list) | `AssignmentID`, `RegistryDocumentID`, `Reviewer`, `AssignedDate`, `DueDate`, `ReviewStatus`, `ReviewOutcome`, `ReviewerComments`, `CompletedDate` | One-to-many child. A document can be reviewed more than once (reject → rework → re-review), so `First()` is the wrong accessor; take the most recent by the contract's `assignmentRanking` rule. |
| **Audit Log** (list) | `EventTimestamp`, `ActorUser`, `Action`, `RegistryDocumentID`, `DocumentIDText`, `OldValue`, `NewValue`, `ClientIPAddress` | Append-only by permission, not by list setting. `Action` carries thirteen choices. Lookup delete behaviour is `None`, not `Restrict`, so the 7-year record survives deletion of the registry row it points at — and `DocumentIDText` is what still names the subject afterwards. |
| **ReguFlow System State** (list) | `StateKey` (unique, indexed), `StateValue`, `UpdatedAt`, `UpdatedBy` | Flow coordination state only. Three key shapes: `ModuleCompletionPosted\|<module>`, `Heartbeat\|DailyReminder`, `AuditedVersion\|<itemId>`. Tiny and index-served by construction. |
| **eCTD Documents** (library) | `eCTDModule`, `DocumentType`, `DocVersion`, `Owner`, `FileStatus` | Versioning on, 500 major versions, minor versions off. |

Three column names differ from the PRD, all for platform reasons (DEVIATIONS **D-01**, **D-02**):

- `Version` → `DocVersion`. `Version` is a reserved SharePoint field name; a custom column using it
  either fails outright or silently binds to the system version field and discards every write.
  Display name stays "Version". Same reasoning for `FileStatus` in the library, which would
  otherwise collide with the registry's `Status` in a shared Power Apps data context.
- `Timestamp` → `EventTimestamp`, `User` → `ActorUser`. The SharePoint system fields `Created` and
  `Author` record when *the flow* wrote the row and *which account* wrote it — always the service
  account, always the write time. A 7-year compliance record needs the time the business event
  happened and the human who caused it. Neither system field can express that.

Attachments are disabled on all four lists: files belong in the versioned library that
`SharePointDocumentLink` points at, and list attachments would create an unversioned shadow copy
of regulatory content.

#### The fourth list, and why it is not the Audit Log

Two flows need durable state that is not a business event: `ModuleCompletion`'s "this module has
already been celebrated" marker, and `DailyReminder`'s heartbeat. `AuditLogger` later added a
third, the per-item version watermark that bounds its diff walk. The PRD declares no configuration
list, so the only other place to put them was the Audit Log — and that is wrong twice over.

**It corrupts the record.** The old marker was an Audit Log row with `Action = "StatusChange"`,
`OldValue = ModuleIncomplete|<module>`, `NewValue = ModuleCompletionPosted|<module>`. It claimed to
be a status change and was not. An auditor reconciling status history against the registry over a
seven-year retention would have found rows describing changes that never happened, written by the
service account, with no explanation available anywhere in the system.

**It does not work.** Reading the marker back meant filtering on the **unindexed** `NewValue`
column across a 90-day `EventTimestamp` window. At a hundred audit rows a day that window holds
about nine thousand rows, and past SharePoint's 5000-item threshold the query is not slow — it is
**refused**. The action had no `Catch`, so the flow would have failed permanently, silently, with
nothing watching it. The 90-day window also meant the marker *expired*: a module reopened and
re-approved after 90 days would have been celebrated a second time, which is narrower than
DEVIATION D-11 claims.

Operational state and the compliance record have different lifecycles, different access rules and
different growth curves. The Audit Log grows forever and is read by regulators; System State holds
a handful of rows, is upserted on a unique indexed key, and is read only by flows. They belong in
different lists. ADR [0011](decisions/0011-system-state-as-a-separate-list.md).

### 2.2 Application — Power Apps canvas

```
src/powerapps/Source/
  App.fx.yaml                    named formulas, UDFs, OnStart, OnError
  ConnectionReferences.json      SharePoint, Office 365 Users, Office 365 Groups
  Themes.json                    documentation only; App.fx.yaml is authoritative
  DataSources/*.json             six data source descriptors
  Src/Dashboard.fx.yaml          scorecard + app bootstrap and role resolution
  Src/Registry.fx.yaml           registry gallery, search/filter, detail panel
  Src/Review.fx.yaml             Kanban board
  Src/Admin.fx.yaml              audit viewer, CSV export, configuration
  Src/Components/                ReadinessGauge, ModuleProgressBars, DocumentCard,
                                 StatusBadge, ScorecardLoader
```

Every business rule is a named formula or a user-defined function in `App.fx.yaml`, and each one
exists exactly once:

| Contract clause | Power Fx |
|---|---|
| `statusMachine.transitions` | `nfTransitions` — a `Table()` with pipe-delimited, pipe-wrapped `AllowedRoles` and `Guards`, so membership tests use `Find("\|Name\|", list)` and cannot be fooled by one role key being a substring of another |
| `statusMachine.guardDefinitions` | `TransitionBlockReason()`; `CanTransition()` wraps it |
| `statusMachine.readyStatuses` / `terminal` | `IsReadyStatus()` / `IsTerminalStatus()` |
| `statusMachine.escalationResetStatuses` | `ResetsEscalationLevel()`, called by both `EscalationLevel` writes. Named separately from `IsReadyStatus()` so the reset rule is greppable — and so the validator can compare the predicate against the contract |
| `readinessScoring` formulas and empty-module rule | `ReadinessPercent()` — the only division in the app, and it is guarded |
| `readinessScoring.gaugeZones` | `GaugeZone()`, `GaugeZoneColor()`, `GaugeZoneHex()` |
| `readinessScoring.criticalPathAlert` | `galCriticalPath.Items` — both conditions, empty modules excluded |
| `dueDateBands` | `DueBandLabel()`, `DueBandColor()`, `DueBandText()` |
| `roles[].screens` | `nfRoleGroups.Screens` and `RoleCanSeeScreen()`; `RoleSeesDocumentDetail()` gates the document-level surfaces D-04's rationale excludes executives from |
| `limits.powerAppsDelegationLimit` | `nfDelegationLimit` and the truncation banner |
| `performanceTargets.galleryPageSize` / `galleryRefreshSeconds` | `nfGalleryPageSize` = 100; the scorecard refresh at 30000 ms |

Two helpers exist purely to keep SharePoint's UTC storage from lying to users:
`SpDay()` converts a value read from SharePoint back to the calendar day it was meant to be, and
`ToUtcInstant()` converts a local calendar day into the UTC instant SharePoint stores, for use
inside delegated filters. Without them, `DueDate < Today()` marks everything due today as overdue
in any negative-UTC-offset tenant.

**Person columns are filtered through their Text shadows.** `Owner` and `Reviewer` are Person
columns and are never delegable; every server-side filter in the app uses the indexed
`OwnerEmailText` / `ReviewerEmailText` instead (DEVIATIONS **D-13**). The flows maintain the
shadows; the app only reads them.

**Role resolution runs after first paint, not in `OnStart`.** A canvas app does not paint until
`OnStart` returns, so `OnStart` does local, connector-free work and sets `varUserRole` to
`nfFallbackRole` = `"Executives"` — the least-privileged contract role. `tmrBootstrap` on the
Dashboard then calls `Office365Groups.ListGroups()` and `ListGroupMembers()`, matches the signed-in
user against each `roles[].entraGroup`, and widens the role. Access is only ever widened by an
explicit match; any failure leaves the fallback in place. Where the probe cannot tell — a
more-privileged group came back on a full page with no match — the app sets
`varRoleResolutionUncertain` and says so, rather than presenting a silent demotion as an answer.

### 2.3 Workflow — Power Automate

Seven flows, all running as the `svc-reguflow` service account through six Standard-tier
connections:

| Flow | PRD | Trigger | Writes |
|---|---|---|---|
| `DailyReminder.flow.json` | 3.3.1 / 3.2.4 | Recurrence, 08:00 `Eastern Standard Time` | `EscalationLevel`, `LastReminderSent` on the registry; the heartbeat row in System State |
| `DocumentApproval.flow.json` | 3.3.2 | SharePoint item created or modified | Review Assignments rows; registry `Status` and `Comments`; `ReviewSubmitted` audit rows |
| `ModuleCompletion.flow.json` | 3.3.3 / 3.2.5 | SharePoint item created or modified | The completion marker in System State, and nothing else |
| `AuditLogger.flow.json` | 3.3.4 / 3.2.6 | SharePoint item created or modified | Audit Log rows; the version watermark in System State; the registry's email shadows and `EscalationLevel` reset |
| `DocumentDeleted.flow.json` | — (D-16) | SharePoint item deleted | One `DocumentDeleted` audit row |
| `Escalation.flow.json` | 5.2 | Authenticated HTTP request | Nothing — notification fan-out and a JSON response |
| `FlowHealthMonitor.flow.json` | 9 | Recurrence, 09:30 `Eastern Standard Time` | Nothing |

Four of them trigger on the same list, and three of those write to it, so the loop guards are
load-bearing:

- **`DocumentApproval`** carries two trigger conditions, evaluated before a run is even created:
  `Status` must equal `In Review` (the flow only ever writes `QC Pending` or `Rejected`, so its
  own writes can never satisfy it), **and** the item's `Editor` must not be the service account.
  A third, in-body guard queries Review Assignments for an open assignment on the same document
  and exits quietly if one exists, so re-saving an in-review item does not raise a second approval.
- **`ModuleCompletion`** excludes service-account writes, and additionally reads the item's
  previous version to confirm this write actually moved the document *into* a ready status.
  Touching a document in a module completed months ago yields a previous status that was already
  ready, and the run exits without posting (DEVIATIONS **D-11**). A durable marker in System State
  closes the race where two documents in one module are approved seconds apart.
- **`AuditLogger`** is deliberately **unfiltered**. The approval flow's own status transitions are
  exactly the kind of regulated change that must appear in a 7-year trail. It does now write to the
  registry in two narrow cases — repairing the email shadows and resetting `EscalationLevel` — and
  each of those re-triggers it exactly once. That follow-up run finds no tracked-field change, no
  shadow drift and no transition into a ready status, writes nothing, and stops. The chain settles
  because the watermark records the version read at the *start* of the run, so the bookkeeping
  version this run created is walked once and found empty.
- **`DocumentDeleted`** triggers on `GetOnDeletedItems`, which no other flow uses, so it cannot
  interact with the others at all.

The recurrences use `"timeZone": "Eastern Standard Time"` rather than a raw UTC hour, so the
08:00 slot does not drift by an hour across daylight-saving transitions.

### 2.4 Delivery — Microsoft Teams

`src/teams/manifest.json` (schema `v1.17`) declares a personal `staticTab` and a `configurableTab`
scoped to `team` / `channelTab`. Both embed the canvas app at
`https://apps.powerapps.com/play/e/${TEAMS_ENV_ID}/a/${TEAMS_APP_ID}?tenantId=${TEAMS_TENANT_ID}&source=teamstab&hidenavbar=true`.

**The committed manifest is a template, not a shippable manifest.** Every tenant-specific
identifier is a `${TEAMS_*}` deployment token, because this repository is public and a tenant id is
the most useful piece of reconnaissance an attacker can be handed about a Microsoft 365 tenant.
`build-package.sh` renders the template from the environment, validates that every substituted
value is a well-formed GUID, and **refuses to build** while any token — or the nil-UUID sentinel
standing in for the SSO client id — survives.

No `bots` entry is declared. Adaptive cards are posted by Power Automate through the **Workflows**
app, not a custom bot registration. `permissions` is `["identity"]` — read the signed-in user, and
nothing else. Manager lookups for escalation happen server-side inside the flow under its own
connection, not from the tab.

`showLoadingIndicator` is `false` on purpose: Power Apps never calls
`microsoftTeams.app.notifySuccess()`, so a tab with the loading indicator enabled hangs on the
Teams spinner forever.

### 2.5 Specification — the TypeScript engine

`engine/` is not part of the running system. It is the reference implementation of every rule the
running system applies, in eleven modules with 415 tests. See §3.

---

## 3. Where the business logic lives, and why it is duplicated

The same rules exist in up to four places: the contract JSON, the TypeScript engine, Power Fx
formulas, and Power Automate expressions. That is deliberate, and the roles are not symmetric.

```mermaid
flowchart LR
    c["contracts/reguflow.contract.json<br/>declaration - thresholds, tables, limits"]
    e["engine/ TypeScript<br/>executable specification - 415 tests"]
    fx["Power Fx - App.fx.yaml<br/>runtime, client side"]
    fl["Power Automate - src/flows<br/>runtime, server side"]
    sp["PnP template and PowerShell<br/>runtime, schema and ACLs"]
    v["tools/validate<br/>ten conformance checks"]

    c --> e
    c --> fx
    c --> fl
    c --> sp
    v -->|reads| c
    v -->|diffs| fx
    v -->|diffs| fl
    v -->|diffs| sp
    v -->|runs| e
    e -->|"proves the rules are coherent"| c
```

**The contract declares. The engine specifies. The low-code artifacts run.**

### Why there is an engine at all

The Power Platform has no test harness. A Power Fx formula behind an `OnSelect`, a condition card
inside a scheduled flow, and a `Filter()` on a gallery are all real business rules, and none of
them can be unit tested, diffed meaningfully in review, or run in CI. The failure mode is not that
the logic is wrong on day one. It is that six months later nobody can tell whether the escalation
condition in the flow still matches the colour rule in the app, and the only way to find out is to
wait for a document to be late and watch what happens.

So the rules are written in TypeScript first, with tests, and the low-code artifacts are
transcriptions. Where they disagree, **the engine is right and the artifact is a bug** — that is
the contract between the two, stated in `engine/README.md`. ADR
[0002](decisions/0002-typescript-engine-as-executable-specification.md).

The split matters as much as the duplication does. The engine is **pure functions over plain
data**: no I/O, no ambient clock (`Date.now()` appears exactly once, inside `systemClock`; every
time-dependent function takes an explicit `now` or a `Clock`), no connector, no framework. That is
what makes it testable at all, and it is also what makes it *cheap to argue with* — you can
disagree with a rule in a pull request instead of in production. It is emphatically **not** a
runtime component: nothing imports it at execution time, because the execution happens inside
Power Apps and Power Automate, which cannot call it.

What the engine buys that the artifacts cannot:

- **Adversarial coverage.** Every declared transition against every permitted and forbidden role;
  every undeclared status pair; every guard in both states; both 2026 DST transitions; the 48-hour
  and 168-hour tier boundaries to the minute; the 49.5 / 50 / 79.5 / 80 rounding boundaries; ID gap
  and exhaustion behaviour; audit truncation at exactly 255 characters; and a proof that no
  registry shape can make the scorecard divide by zero.
- **A measurable standard for the tests themselves.** A mutation-testing pass over the engine
  scored 98.3% (174 of 177 mutants killed, the three survivors proved equivalent by differential
  enumeration). That number is what makes "415 tests" mean something. See
  [`testing.md`](testing.md#the-mutation-testing-pass).
- **The reasoning.** Comments explain *why* a rule is the way it is, which a Power Fx formula can
  never carry.

What the duplication costs: a rule change must land in the contract, then in the engine, then in
Power Fx, then in the flow. `tools/validate` is what stops those four from silently diverging.

### The contract-to-code coupling that catches renames

TypeScript cannot build a string-literal union from a JSON file — JSON imports widen to `string[]`.
So each union (`DocumentStatus`, `ECTDModule`, `ReviewStatus`, `AuditAction`, `RoleKey`, and the
internal guard, label and recipient-token names) is anchored to a `const` tuple in
`engine/src/contract.ts`, and every tuple is checked for exact set-equality against the contract
**while the module is being imported**. Rename a status in the JSON and importing the engine throws
`ContractError`; the whole suite goes red before a single rule runs.
`engine/tests/contract.test.ts` proves this by loading deliberately corrupted contract copies.

The loader also enforces cross-references no JSON schema can: that
`readinessScoring.readyStatuses` agrees with `statusMachine.readyStatuses`, that every transition
names a role and a guard that exist, that no edge is declared twice, that escalation tier
thresholds strictly increase, and that the two Audit Log value limits agree.

---

## 4. The contract-driven build, and how `tools/validate` prevents drift

Nothing in this repository restates a behavioural constant. Every artifact reads the contract, is
generated from it, or is diffed against it.

| Artifact | How it is bound to the contract |
|---|---|
| `infra/sharepoint/scripts/*.ps1` | Read `contracts/reguflow.contract.json` **at run time**. `Add-ReguFlowIndexes.ps1` indexes exactly what `"indexed": true` marks and refuses anything unindexable. `Set-ReguFlowPermissions.ps1` grants exactly `roles[].listPermissions` and removes every principal the contract does not name. `New-ReguFlowGroups.ps1` reads `roles[].entraGroup`. |
| `infra/sharepoint/templates/reguflow-provisioning.xml` | A transcription. `Deploy-ReguFlow.ps1` cross-checks that the template declares the same number of containers as the contract, and verifies every contract column exists after applying it. |
| `src/flows/*.flow.json` | Column internal names, choice values, status machine, escalation tiers, approval timeout, write order and time zone all come from the contract. No column outside it is read or written. |
| `src/powerapps/Source/**` | Named formulas and UDFs in `App.fx.yaml`; the mapping table is in `src/powerapps/README.md` §7. |
| `engine/**` | Loads and validates the contract at import; no behavioural constant is restated in TypeScript. |
| `data/seed/*.json` | Property names are the contract's **internal** column names. |
| `src/teams/manifest.json` | `manifestVersion` `1.17` from `teams.manifestVersion`; app name and short description from `teams.appName` / `appShortDescription`. |

`npm run validate` runs `tools/validate/index.ts`, which executes **ten checks in a fixed order** —
the contract is validated before anything is compared to it — and exits non-zero on any error. A
check that throws is caught, recorded as `check.crashed` and reported as an error, so a broken
check fails the build rather than passing vacuously.

| # | Check | What it proves |
|---|---|---|
| 1 | `contract` | The contract is self-consistent: statuses reachable from `Draft`, transitions naming roles and guards that exist, tier thresholds increasing, the `auditing` block coherent |
| 2 | `sharepoint` | The PnP provisioning template declares every contract container, column, type, `Required` / `Indexed` / `EnforceUniqueValues` flag, choice set, lookup target and delete behaviour — 44 fields with distinct field GUIDs |
| 3 | `flows` | All seven flows are present by name; every SharePoint column reference exists in the contract; the Audit Logger's tracked-field descriptors match `auditing.trackedFields` one for one; the deletion auditor writes a `DocumentDeleted` row; the approval flow's registry status writes are sequenced **after** the assignment outcome on both the approve and reject paths; the Escalation trigger gates every outbound action behind a caller-identity check |
| 4 | `powerapps` | The transcribed transition table matches the contract row for row; every SharePoint column reference and near-miss string literal is checked; the Person columns have indexed Text shadows and no non-delegable filter survives; every conditional `EscalationLevel` write is compared against `statusMachine.escalationResetStatuses` |
| 5 | `seed` | Seed rows use internal column names and declared choices; ids match the naming regexes and are unique; the invariants in `data/seed/README.md` hold, including that the System State seed carries the contract's heartbeat key |
| 6 | `engine` | The engine, run against the real seed data, produces the readiness, band, tier and alert figures the rest of the repository claims — and reports them, so a change of behaviour is visible in the build log |
| 7 | `prototype` | The prototype's embedded copy of the seed matches the seed files value for value, and it makes no network request |
| 8 | `permissions` | `roles[].listPermissions` is compared against the PnP template's site groups and the permission script's level map; **any write-capable grant on the Audit Log for a role other than `ITAdmins` is a hard error**; every deployment script is present |
| 9 | `teams` | The manifest validates against the vendored 1.17 schema, matches the contract's Teams block, and every navigable host in the repository is covered by `validDomains` |
| 10 | `hygiene` | No unfinished-work markers or committed secrets in code; no literal tenant GUID outside the allowlisted provisioning template and the manifest's three permitted fields; no SharePoint host or email domain other than the documented placeholders; every JSON, YAML and XML file parses; `.gitignore` covers the build outputs |

Two properties of check 10 are worth calling out because they change how you write. It scans
**documentation as well as code** — a literal GUID or a non-placeholder domain in a Markdown file
is a warning, and this repository treats a warning as a failed build. And the manifest is exempt
**field by field** rather than wholesale, which is precisely the change that stopped a real tenant
id sitting in a shipped file while the validator reported it clean.

The workflow when a rule changes:

1. Edit `contracts/reguflow.contract.json`. Nothing else, first.
2. `npm test` — the engine's import-time validator fails on renamed unions and broken
   cross-references before any rule runs.
3. Update the engine, and the tests that pin the old behaviour.
4. Update Power Fx, the flow definitions, the PnP template and the seed data.
5. `npm run validate` — every artifact that still disagrees is named, with file and location.
6. If the change is a departure from `REGUFLOW-PRD.md`, add an entry to `contracts/DEVIATIONS.md`.

---

## 5. Data flow for the three main journeys

### 5.1 Author a document → review → approve

```mermaid
sequenceDiagram
    actor A as Regulatory Associate
    participant App as Canvas app
    participant DR as Document Registry
    participant AL as Audit Log
    participant DA as DocumentApproval flow
    participant RA as Review Assignments
    participant T as Teams
    actor R as Document Reviewer
    actor D as Regulatory Director

    A->>App: Create document, set Owner, DueDate, Reviewer, link
    App->>DR: CreateItem with DocumentID REG-YYYY-NNNN
    DR-->>AL: AuditLogger writes DocumentCreated
    A->>App: Move card to In Review
    App->>App: CanTransition checks role then guards
    Note over App: Guards - reviewerAssigned, reviewerIsNotOwner, reviewDueDatePresent, documentLinkPresent
    App->>DR: Patch Status to In Review
    DR-->>AL: AuditLogger writes StatusChange
    DR->>DA: Item modified trigger, conditions pass
    DA->>DA: Re-check reviewer is not the owner, and is in the reviewer group
    DA->>RA: Create assignment RA-YYYY-NNNN, retrying on a unique-id conflict
    DA->>T: Post review request card to reviewer
    DA->>DA: Approval branch and PT72H timeout branch run in parallel
    R->>DA: Approve
    DA->>RA: Write one - ReviewStatus Complete, ReviewOutcome Approved, CompletedDate
    DA->>DR: Write two - Patch Status to QC Pending
    DA->>AL: ReviewSubmitted row naming the actual responder
    DA->>T: Notify owner
    DR-->>AL: AuditLogger writes StatusChange
    D->>App: Move QC Pending to Approved
    App->>App: Guard reviewApproved reads the most recent assignment
    App->>DR: Patch Status Approved and ApprovalDate
    DR-->>AL: AuditLogger writes StatusChange
```

The segregation-of-duties control is in the transition table, not the UI: `QC Pending → Approved`
allows only `RegulatoryDirectors` and `ITAdmins`. An associate cannot self-approve — and since
contract 2.0.0 they cannot review their own document either (`reviewerIsNotOwner`, D-17), so the
director-only sign-off is no longer the only thing standing between an author and their own
approval.

**Write order is part of the contract.** `approvalFlow.writeOrder` is `assignmentBeforeRegistry`.
The flow used to patch the registry status first and mark the assignment complete second; if that
second write hit a routine 429 or 503, the document sat at `QC Pending` with no approval evidence.
The `reviewApproved` guard reads the assignment, so the director could not approve it; `QC Pending
→ Rejected` needs comments they do not have; and the trigger requires `Status = 'In Review'`, so
the flow could not re-run. The document was stuck until somebody edited SharePoint by hand.

Reversing the order makes the failure recoverable in the direction that has an exit: the worst case
is now a document at `In Review` with a completed, approved assignment, which the director can
complete manually — and the flow tells them so. ADR
[0015](decisions/0015-assignment-before-registry-write-order.md).

**Assignment id allocation retries.** `AssignmentID` is unique and indexed, and the id is derived
by reading the maximum for the year and incrementing. Two parallel runs compute the same id and the
loser's create is rejected. The old code had no `Catch`, so the loser left the document at
`In Review` with no assignment, no reviewer card and nothing to retry it — it simply looked normal
and never moved. `Until_assignment_created` re-reads the maximum and tries again, bounded by
`maxAssignmentIdAttempts`, and tells the director if it gives up.

**Rejection and rework** takes the other branch. `In Review → Rejected` requires the
`reviewerCommentsPresent` guard — and since contract 2.0.0 the comments must be supplied with
*this* rejection, not inherited from an earlier cycle. The flow appends the reviewer's comments to
the registry `Comments` column (read-then-concatenate, because a connector `PATCH` overwrites an
append-only column) and notifies the owner. A rejection that arrives with no comments is refused:
the assignment is closed, the responder is told comments are required, an audit row records the
blocked attempt, and the registry status is left alone.

`Rejected → Draft` is open to associates, and the next `Draft → In Review` creates a **second**
Review Assignment row for the same document. That is why Review Assignments is a one-to-many child
and why `reviewApproved` reads the *most recent* assignment — ranked by the contract's
`assignmentRanking` rule: completed assignments first, then by `CompletedDate` descending, never by
`DueDate`. Ranking by `DueDate` lets a newly created, still-pending assignment with a distant
deadline outrank a review that actually completed today, silently blocking a legitimate sign-off.

### 5.2 Daily reminder → escalation → the heartbeat

```mermaid
sequenceDiagram
    participant Sch as Daily recurrence, 08 00 Eastern
    participant DRF as DailyReminder flow
    participant DR as Document Registry
    participant U as Office 365 Users
    participant T as Teams
    participant O as Outlook
    participant SS as System State
    participant FH as FlowHealthMonitor

    Sch->>DRF: Fire
    DRF->>DR: Paged GetItems, DueDate range clause first, then Status ne Approved and ne Submitted
    DR-->>DRF: Due today and overdue items
    loop per item
        DRF->>DRF: overdueHours from start of due day
        DRF->>DRF: tier 1 at 0h, tier 2 at 48h, tier 3 at 168h
        DRF->>DRF: act only if computed tier is strictly greater than stored EscalationLevel
    end
    DRF->>T: Tier 1 - one adaptive card per owner listing all their documents
    DRF->>T: Tier 2 - channel post plus direct message to the Regulatory Director
    DRF->>U: Tier 3 - Manager_V2 lookup inside a Try scope
    U-->>DRF: 404 when the owner has no manager, Catch leaves ManagerEmail empty
    DRF->>O: Tier 3 - email owner, manager if resolved, and director
    DRF->>DR: Patch EscalationLevel and LastReminderSent, after the notifications
    Note over DRF,DR: Write-back last, so a failed notification never suppresses tomorrow
    DRF->>SS: Upsert Heartbeat DailyReminder, unconditionally, at the end of every run
    FH->>SS: Next morning at 09 30, read the heartbeat row
    Note over FH: Older than staleAfterHours 72 is three consecutive missed days
```

Three properties of this journey are worth stating plainly.

**Idempotency is what makes escalation usable.** The PRD describes a stateless daily scan; run it
on a document nine days late and it satisfies both the 48-hour and 7-day conditions every single
morning, so the director and the owner's manager get the same email daily until the document
closes. The contract stores the highest tier already sent in `EscalationLevel` and acts only when
the computed tier *exceeds* it (DEVIATIONS **D-07**, ADR
[0007](decisions/0007-stateful-escalation-levels.md)). The level resets on **any** ready status —
not only the terminal one — and that reset is enforced server-side by `AuditLogger` so it holds
even when the status is set directly in the SharePoint list, bypassing the app. ADR
[0014](decisions/0014-server-side-escalation-reset.md).

**Escalation is not chained behind reaching the owner.** Tier 2 and tier 3 used to run only after
the owner's card succeeded. An owner who had left the company, or who had no Teams licence, failed
the owner post and thereby suppressed the director DM, the channel post and the manager email —
the escalation that exists *because* the owner is unresponsive was gated on reaching the owner.
Each tier now runs on `[Succeeded, Failed, Skipped, TimedOut]` and records its own outcome, and the
run reports partial failures to IT.

**Tier 1 fires for documents due today.** `overdueHoursAtLeast` is `0`, and hours are measured
from the *start* of the due day. That is the contract's explicit note on that tier, and it is why
`REG-2026-0019` in the seed data carries `EscalationLevel: 1` while still rendering in the
`dueSoon` colour band, never `overdue`. Escalation tiers and colour bands are different rules with
different boundaries; that row is the one that separates them.

`Escalation.flow.json` is the same fan-out factored for a single document behind an authenticated
HTTP trigger. `DailyReminder` deliberately does **not** call it: delegating the notification over
HTTP would put the notification and the `EscalationLevel` write-back in different runs, and a
notification that fails after the tier has been stamped would silently suppress the next day's
reminder.

**The heartbeat replaced run-history polling.** The monitor used to read the Daily Reminder's run
history through the Power Automate Management connector, which is premium — so the one flow whose
entire job is to notice that something stopped working was the one flow that needed a paid licence
to run, in a system whose cost story is "seeded licences, no premium connectors". The heartbeat is
a single row in System State, written unconditionally at the end of every run, read by a single
index-served query. ADR [0012](decisions/0012-heartbeat-over-run-history-polling.md) records what
that trade gives up.

### 5.3 Module completes → celebration

```mermaid
sequenceDiagram
    participant DR as Document Registry
    participant MC as ModuleCompletion flow
    participant REST as SharePoint versions REST
    participant SS as System State
    participant T as Teams
    participant IT as IT admin mailbox

    DR->>MC: Item created or modified, Editor is not the service account
    MC->>REST: GET items id versions
    REST-->>MC: Version collection, trigger version located by label
    alt REST call fails
        MC->>MC: Catch fails closed, exit without posting
    end
    MC->>MC: Guard 1 - proceed only if this write moved the item into a ready status
    MC->>DR: Count module documents not in a ready status
    alt count greater than zero
        MC->>MC: Exit, module still incomplete
    end
    MC->>DR: Page the module's documents for the owner list
    alt page limit reached
        MC->>MC: Exit, the module read is unusable
    end
    MC->>SS: Guard 2 - read marker ModuleCompletionPosted module
    alt marker found
        MC->>MC: Exit, already celebrated
    end
    MC->>SS: Create the marker - taking it is claiming the lock
    MC->>T: Post celebration card naming module, date and distinct owners
    alt post failed
        MC->>SS: Compensate - delete the marker so the module can be celebrated later
        MC->>IT: If the delete also failed, name the exact row a human must remove
    end
```

Two independent guards, because one is not enough. **Guard 1 (version diff)** is what stops the
re-post on every subsequent edit, with no time bound — touching a document in a module completed
months ago yields a previous status that was already ready. **Guard 2 (durable marker)** closes
the window where two documents in the same module are approved seconds apart and both runs see a
complete module.

**The marker is taken before the post, not after.** Writing it afterwards leaves a window in which
two runs both post; writing it first turns it into a lock, and a lock needs a release. If the
celebration post fails, the flow deletes the marker so the module can be celebrated on the next
qualifying write. If the *delete* also fails, IT is emailed with the exact `StateKey` and item id to
remove by hand — the one case where a human has to intervene, made explicit rather than left as a
module that can never be celebrated again.

The marker lives in `SystemState` and **never expires**, which is what DEVIATION D-11 has always
claimed and what the old 90-day Audit Log lookback did not deliver.

---

## 6. Cross-cutting: time

Time is the single most common source of quiet wrongness in this system, so it is handled the same
way everywhere.

| Concern | Rule | Where |
|---|---|---|
| Day arithmetic | Calendar days in a named zone (`America/New_York`), never 24-hour blocks. `America/New_York` is 23 hours long on the second Sunday in March and 25 on the first Sunday in November; dividing elapsed milliseconds by 86,400,000 silently changes a document's colour or tier for one day, twice a year. | `engine/src/dates.ts` measures the offset with `Intl.DateTimeFormat`; both 2026 DST transitions are tested |
| Ambient clock | Nothing reads it. Every time-dependent function takes an explicit `now: Date` or a `Clock`. `Date.now()` appears exactly once, inside `systemClock`. | `engine/src/types.ts` |
| SharePoint `DateOnly` storage | Stored at midnight UTC. Reading it back in a negative-offset tenant reports the previous day. | `SpDay()` / `ToUtcInstant()` in `App.fx.yaml`; `Import-SampleData.ps1` writes date-only values at 12:00 UTC so they render correctly from UTC-11 to UTC+11 |
| Flow schedules | `"timeZone": "Eastern Standard Time"` on the recurrence, not a UTC hour | `DailyReminder` 08:00, `FlowHealthMonitor` 09:30 |
| Staleness windows | Subtracted in the configured zone and converted back to UTC, so the autumn DST transition cannot shorten the window and lose a run that genuinely happened inside it | `FlowHealthMonitor`'s `HardWindowStart` (72h) and `SoftWindowStart` (26h) |
| The `DailyReminder` query cutoff | Midnight-Z of *tomorrow's local calendar date* — because `DateOnly` columns are stored at midnight UTC and are time-zone independent, the correct basis is the local calendar date rendered as a midnight-Z instant, not local midnight converted to UTC | `DailyReminder.flow.json` |
| Overdue measurement | Whole hours from the start of the due day. Due today evaluates to 0. | `engine/src/escalation.ts`, `DailyReminder.flow.json` |
| Colour bands | Whole days from the start of the current local day, so a card due today at 23:00 is yellow all day rather than red from midnight | `engine/src/dueDates.ts`, `DueBandLabel()` |

---

## 7. Known architectural limitations

Recorded here rather than discovered later. Security-specific limitations are in
[`security.md`](security.md); operational ones in [`operations.md`](operations.md); the full
history of what an adversarial review found is in [`review-findings.md`](review-findings.md).

1. **Screen hiding is not a security boundary.** The `.msapp` is downloaded to the client; every
   formula in it, including the role table and screen map, is readable, and a user can call the
   SharePoint connector directly with the same credentials. The enforceable boundary is the
   SharePoint permission set in `contract.roles`.
2. **Role resolution reads one page of group members.** `Office365Groups.ListGroupMembers` returns
   a single page, with no paging parameter and no way to follow `@odata.nextLink` from Power Fx.
   The app now distinguishes "could not tell" from "not a member" and says so, instead of silently
   demoting the user — but the supported fix is to resolve membership through a flow calling
   Microsoft Graph `/me/memberOf`, which also works for pure security groups. The five groups must
   still be Microsoft 365 groups for the connector to see them at all;
   `New-ReguFlowGroups.ps1` enforces that at deploy time.
3. **The email shadow columns are flow-maintained, so they lag.** A just-assigned reviewer appears
   on their own Kanban board only after the next `AuditLogger` cycle — normally within a minute,
   and never if that flow is off.
4. **`AuditLog.ActorUser` has no Text shadow**, so the Admin screen's actor filter is client-side
   over the loaded page rather than a server-side query.
5. **`DocumentName` is unindexed.** Registry prefix search delegates but is not protected against
   the 5000-item view threshold.
6. **CSV export is bounded by the browser.** Canvas apps cannot write files, so the audit export is
   a `data:` URI, capped at a few megabytes, and covers only the rows currently loaded and
   filtered. A large compliance export should be produced by a flow writing into the library, or by
   the PnP script in [`operations.md`](operations.md#exporting-for-a-compliance-request).
7. **`ClientIPAddress` is provisioned and written by nothing** (DEVIATIONS **D-18**, superseding
   half of D-05). Power Apps has no client IP function, and anything a flow could capture is the
   gateway's address. Access-origin questions are answered from the Microsoft 365 unified audit log.
8. **Reviewer row-level security is half built** (DEVIATIONS **D-09**) — the SharePoint list-level
   own-items-only setting is implemented; the flow-driven item-level permission stamping is not
   present in any committed flow definition. See
   [`security.md`](security.md#reviewer-row-level-security-is-half-built-d-09).
9. **The version walk is bounded at 20 versions.** `AuditLogger` reconciles every unaudited version
   transition from one read, up to `versionWalkLimit`. A burst larger than that between two runs
   cannot be fully reconciled from a single call.
10. **The heartbeat proves execution, not success.** It is stamped at the end of every run,
    including a failed one, because the question it answers is "is this flow still running at all".
    Success is reported separately, by run status and by the failure emails.
