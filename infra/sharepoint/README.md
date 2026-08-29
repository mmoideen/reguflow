# ReguFlow — SharePoint provisioning

Everything needed to stand up the ReguFlow data layer (PRD section 7, Phase 1):
four lists, one document library, five Entra role groups, five SharePoint groups,
the permission model, the column indexes and optional sample data.

`contracts/reguflow.contract.json` is the canonical schema. The template and the
scripts are transcriptions of it — the scripts literally read it at run time — so
a schema change starts in the contract, never here.

---

## Contents

| Path | What it is |
|---|---|
| `templates/reguflow-provisioning.xml` | PnP provisioning template (PnP schema 2022-09). Lists, library, columns, views, versioning, site groups. |
| `scripts/Deploy-ReguFlow.ps1` | Entry point. Validates, applies the template, then calls the other scripts in order. |
| `scripts/Add-ReguFlowIndexes.ps1` | Indexes every column the contract marks `"indexed": true`, applies `EnforceUniqueValues` where the contract asks for it, and enforces the 20-index budget. |
| `scripts/New-ReguFlowGroups.ps1` | Creates the five Entra role groups as **private, guest-free Microsoft 365 groups**, and verifies type, visibility and join policy on every run. |
| `scripts/Set-ReguFlowPermissions.ps1` | SharePoint groups, Entra claim mapping, role definitions, list ACLs, ACL convergence, `WriteSecurity`, Audit Log verification. |
| `scripts/Import-SampleData.ps1` | Loads `document-registry.seed.json`, then `review-assignments.seed.json`, then `system-state.seed.json`. |
| `scripts/Remove-ReguFlow.ps1` | Dev/test teardown. Refuses to run without an explicit acknowledgement switch, a site echo, and — over a threshold — an Audit Log acknowledgement. |
| `scripts/ReguFlow.Common.psm1` | Shared helpers: prerequisite checks, connection reuse, contract loading, console output. Imported by every script; not run directly. |

### The five containers

| Contract key | Title | Why it exists |
|---|---|---|
| `DocumentRegistry` | Document Registry | System of record for every eCTD document. |
| `ReviewAssignments` | Review Assignments | One row per review cycle. |
| `AuditLog` | Audit Log | Append-only 7-year compliance record. |
| `SystemState` | ReguFlow System State | Key/value scratchpad for the flows: idempotency markers, heartbeats. Keeps that bookkeeping out of the Audit Log, where the idempotency probe would otherwise have to filter an unindexed free-text column over a list that grows daily for seven years. |
| `eCTDDocuments` | eCTD Documents | Versioned storage for the physical files. |

---

## Prerequisites

**Tooling**

* PowerShell **7.0 or later** (`pwsh`). Windows PowerShell 5.1 is not supported.
* **PnP.PowerShell 2.2 or later**:
  ```powershell
  Install-Module PnP.PowerShell -MinimumVersion 2.2.0 -Scope CurrentUser
  ```
  Every script verifies this and stops with an actionable message if it is missing
  or too old.
* An **Entra app registration** for the interactive sign-in, with the SharePoint
  delegated permission `AllSites.FullControl`. For the Entra role groups it also
  needs the Microsoft Graph delegated permissions `Group.ReadWrite.All` (read and
  create groups) and `Directory.ReadWrite.All` (write the group-scoped guest
  setting). Read-only `Group.Read.All` is enough if you only ever run
  `New-ReguFlowGroups.ps1 -VerifyOnly` and supply `-EntraGroupOverride`.
  Pass its client id as `-ClientId`. PnP.PowerShell 3.x has no built-in fallback
  application, so this is effectively mandatory on current releases; PnP publishes
  `Register-PnPEntraIDAppForInteractiveLogin` to create one.

**Roles held by the person running the scripts**

| Task | Role required |
|---|---|
| Apply the template, create SharePoint groups, break inheritance, create role definitions | **Site collection administrator** on the target site |
| Create or correct the five Entra role groups | **Groups Administrator** (Global Administrator is not required) |
| Entra group resolution only | A directory role that can read groups (Global Reader is enough), or supply `-EntraGroupOverride` |
| Disable guest sharing (manual post-step) | **SharePoint Administrator** |

**Before you start**

1. A SharePoint site exists (reuse the Regulatory Affairs site or create one).
2. Decide who owns the five Entra role groups named in the contract:
   `Regulatory-Directors`, `Regulatory-Associates`, `Document-Reviewers`,
   `Executives`, `IT-Admins`.

   They **must be Microsoft 365 (unified) groups**, not pure security groups — see
   *Microsoft 365 groups, not security groups* below. Pass `-GroupOwner` and
   `Deploy-ReguFlow.ps1` creates any that are missing, private and guest-free.
   Omit it and the groups are verified rather than created: a missing group is
   reported and provisioning continues (the SharePoint groups are created empty
   and the unresolved names listed at the end), but a group that exists and is
   **public, or admits guests, fails the deployment**. Membership itself is never
   managed here; who belongs in `Regulatory-Directors` is an identity-management
   decision.
3. A service account exists for the Power Automate flows (PRD 8.1: "flows run
   under a service account with least-privilege access"). Pass it as
   `-ServiceAccountUpn`. Without it the flows get no grants at all, **and ACL
   convergence is skipped** — the script will not remove undeclared principals
   when it cannot tell the flow account apart from one.

---

## Running it

Always dry-run first. `-WhatIf` connects, schema-validates the template, reports
what exists and what would change, and writes nothing.

```powershell
cd infra/sharepoint/scripts

# 1. Dry run
./Deploy-ReguFlow.ps1 `
    -SiteUrl  https://contoso.sharepoint.com/sites/RegulatoryAffairs `
    -TenantId contoso.onmicrosoft.com `
    -ClientId 00000000-0000-0000-0000-000000000000 `
    -WhatIf

# 2. Real deployment
./Deploy-ReguFlow.ps1 `
    -SiteUrl           https://contoso.sharepoint.com/sites/RegulatoryAffairs `
    -TenantId          contoso.onmicrosoft.com `
    -ClientId          00000000-0000-0000-0000-000000000000 `
    -ServiceAccountUpn svc-reguflow@contoso.com `
    -GroupOwner        regops.lead@contoso.com,it.admin@contoso.com

# 3. Manual step: disable guest sharing (SharePoint Administrator)
Connect-PnPOnline -Url https://contoso-admin.sharepoint.com -Interactive -ClientId 00000000-0000-0000-0000-000000000000
Set-PnPTenantSite -Identity https://contoso.sharepoint.com/sites/RegulatoryAffairs -SharingCapability Disabled
```

Add `-SkipSampleData` for any environment that is not a demo or a dev box.

`Deploy-ReguFlow.ps1` runs the others in this order, and the order matters:

1. **Template** — Document Registry first, because the two child lists carry a
   lookup into it and PnP must have registered its list id token before those
   lookup columns are created.
2. **`Add-ReguFlowIndexes.ps1`** — indexes before the lists fill up. Indexing a
   list that has already passed the 5000-item view threshold is deferred to a
   background job.
3. **`New-ReguFlowGroups.ps1`** — role groups before permissions, because
   `Set-ReguFlowPermissions.ps1` maps them into the SharePoint groups it grants.
   Skip it with `-SkipGroupProvisioning` only if something else verifies join
   policy.
4. **`Set-ReguFlowPermissions.ps1`** — ACLs after the lists exist.
5. **`Import-SampleData.ps1`** — seed rows land under the final permission model,
   and the System State pass runs last of all.

Each script also runs standalone with the same parameters, which is how you fix a
single concern without re-applying everything:

```powershell
./New-ReguFlowGroups.ps1      -SiteUrl <url> -ClientId <appId> -Owners regops.lead@contoso.com
./New-ReguFlowGroups.ps1      -SiteUrl <url> -ClientId <appId> -VerifyOnly   # audit only
./Set-ReguFlowPermissions.ps1 -SiteUrl <url> -ClientId <appId> -ServiceAccountUpn svc-reguflow@contoso.com
./Add-ReguFlowIndexes.ps1     -SiteUrl <url> -ClientId <appId>
./Import-SampleData.ps1       -SiteUrl <url> -ClientId <appId> -SeedPath ../../../data/seed/document-registry.seed.json
```

If Entra group resolution fails (no Graph scope, or a group the people picker
cannot see), pass the claims explicitly. **The correct claim prefix depends on the
group's type** — see below:

```powershell
./Set-ReguFlowPermissions.ps1 -SiteUrl <url> -ClientId <appId> -EntraGroupOverride @{
    # Microsoft 365 (unified) group — what ReguFlow requires
    'Regulatory-Directors'  = 'c:0o.c|federateddirectoryclaimprovider|11111111-1111-1111-1111-111111111111'
    # pure security group — supported, but see the warning below
    'IT-Admins'             = 'c:0t.c|tenant|22222222-2222-2222-2222-222222222222'
}
```

---

## What each script does

### `Deploy-ReguFlow.ps1`
Checks prerequisites, connects interactively, schema-validates the template with
`Read-PnPSiteTemplate`, cross-checks that the template declares the same number of
containers as the contract, reports a pre-flight inventory, applies the template,
verifies every contract column now exists, then chains the other three scripts and
prints the remaining manual step. Any failure exits non-zero.

### `Add-ReguFlowIndexes.ps1`
Reconciles indexes with the contract. The template's `Indexed="TRUE"` and
`EnforceUniqueValues="TRUE"` only apply at field-creation time, so a column that
pre-existed keeps its old state; this script is the authoritative pass for both.
It indexes first and enforces uniqueness second, because SharePoint implements
uniqueness *as* a unique index and rejects it on an unindexed column. It refuses
to exceed **20 indexes per list** (a SharePoint hard limit), rejects any contract
change that marks an unindexable type (Note, multi-value Choice/Lookup/Person,
Calculated) as indexed, and reports — without deleting — indexes that exist on the
site but are not in the contract.

Current contract usage, all comfortably inside the budget of 20:

| Container | Indexes | Columns |
|---|---|---|
| Document Registry | 8 | `DocumentID`, `eCTDModule`, `Owner`, `OwnerEmailText`, `Status`, `DueDate`, `Reviewer`, `ReviewerEmailText` |
| Review Assignments | 5 | `AssignmentID`, `RegistryDocumentID`, `Reviewer`, `DueDate`, `ReviewStatus` |
| Audit Log | 5 | `EventTimestamp`, `ActorUser`, `Action`, `RegistryDocumentID`, `DocumentIDText` |
| ReguFlow System State | 2 | `StateKey`, `UpdatedAt` |
| eCTD Documents | 2 | `eCTDModule`, `FileStatus` |

### `New-ReguFlowGroups.ps1`
Creates the five Entra role groups as **private, guest-free Microsoft 365 groups**
and verifies that posture on every run: unified group type, `Private` (or
`HiddenMembership`) visibility, the group-scoped `Group.Unified.Guest` setting with
`AllowToAddGuests=false`, and at least one owner. A public group or one that admits
guests is a **failure**, and is corrected before the run ends unless `-VerifyOnly`.
Group *type* cannot be corrected in place and is a hard failure unless
`-AllowSecurityGroups` says the tenant accepted that trade deliberately.

Membership is not managed here. See *Membership is authorisation* below for why the
join policy is.

### `Set-ReguFlowPermissions.ps1`
Creates the SharePoint groups, maps the Entra groups into them with the claim that
matches each group's *type*, breaks role inheritance on each list *without* copying
the inherited ACL, grants each role exactly what `roles[].listPermissions`
specifies, grants the flow service account, and then **enumerates each list's ACL
and removes every principal the contract does not name**. Also creates two custom
role definitions and verifies the Audit Log. See "Design decisions" below.

### `Import-SampleData.ps1`
Three passes, in order:

| # | Seed file | Target |
|---|---|---|
| 1 | `document-registry.seed.json` | Document Registry |
| 2 | `review-assignments.seed.json` | Review Assignments |
| 3 | `system-state.seed.json` | ReguFlow System State |

Pass 2 depends on pass 1, because an assignment's `RegistryDocumentID` is a
SharePoint **lookup** — stored as the target row's numeric item id, not as
`REG-2026-0001` — so pass 1 records the `DocumentID → item id` mapping it creates
(plus what is already on the site) and pass 2 resolves through it. Pass 3 depends
on neither, but runs last because its rows describe the state of a system the
first two have just finished building.

Every pass reads property names as contract internal names, people as UPNs and
dates as ISO-8601; resolves and caches UPNs; converts each value using its
contract column type; and validates choices and the `DocumentID` / `AssignmentID`
formats. Passes 1 and 2 **skip** rows whose id already exists. Pass 3 **upserts**
on `StateKey`: that column carries `EnforceUniqueValues`, so a blind create
against an existing key is a 400 from the unique index rather than a no-op — and
unlike a document, a state row's whole point is its *current* value, so leaving a
stale one in place would be the wrong kind of idempotency.

Pass 1 additionally back-fills `OwnerEmailText` and `ReviewerEmailText` from the
same UPNs when the seed row does not carry them — at run time the Audit Logger
flow maintains those columns, but at seed time nothing does, and a registry whose
email shadows are empty is a registry the delegable "my documents" and
reviewer-queue filters cannot see. A seed value always wins over the derived one.

A missing seed file is a warning and exit 0, not a failure. Rows that fail are
reported individually and the script exits non-zero at the end so CI still notices.
`-SkipReviewAssignments` and `-SkipSystemState` drop a pass each; there is no
switch to import assignments without the registry rows they point at, because that
cannot be written at all.

Scope note: `data/seed/users.seed.json` is not imported — it describes the Entra
users identity management provisions, not SharePoint content.

#### The heartbeat row is rewritten on import, on purpose

`system-state.seed.json` carries the key named by the contract's
`escalation.deadMansSwitch.heartbeatKey`. Every other seed row is data *about
documents*; that one is state about the **system**, and the Flow Health Monitor
reads it to decide whether the Daily Reminder has died.

Importing it verbatim would be actively harmful. Its `UpdatedAt` is frozen at the
seed's `2026-08-28` reference date, so from three days after that onwards — i.e.
for the entire life of the repository — the monitor's first run finds a heartbeat
already stale and fires the dead man's switch before the Daily Reminder has ever
had the chance to write a real one. Its `StateValue` is worse: a fabricated run
summary ("14 notified, 5 tier1 …") describing a run that never happened, in a
system whose entire argument is that its records are true.

Skipping the row does not help either. The monitor **fails closed** — a missing
heartbeat is treated as stale, deliberately, because a monitor that cannot see the
heartbeat is as blind as a flow that stopped writing it. An absent row produces
the same day-one alert.

So the importer writes the row with `UpdatedAt` = now, `StateValue` =
`Provisioned|Import-SampleData|no DailyReminder run yet`, and `UpdatedBy` =
`Import-SampleData`. That is a true "the system was stood up at T and no reminder
run has happened yet" marker. It buys exactly `staleAfterHours` of grace, which
comfortably covers the first scheduled reminder run — and if the Daily Reminder is
never switched on, the marker ages out and the switch fires correctly three days
later instead of never. The substitution is printed on every run.

#### The fully-complete module never celebrates

`system-state.seed.json` also seeds `ModuleCompletionPosted|Module 1`, and that row
**is** imported verbatim. Module 1 is the module the registry seed puts at exactly
100%, and `ModuleCompletion.flow.json` reads exactly this marker before posting —
the marker write *is* its lock.

So on a seeded environment **Module 1 never posts a completion celebration**, and
that is the intended behaviour, not a broken flow. Without the marker the flow
would announce the completion of a module that was already finished before the
system existed, on the next unrelated edit to any Module 1 document. If you want to
see the celebration fire in a demo, delete that one row from the System State list
(or take a Module 1 document out of a ready status and put it back).

### `Remove-ReguFlow.ps1`
Dev/test teardown, behind four independent gates:

1. `-IUnderstandThisDeletesData` — no default, no environment variable, no config
   file can supply it.
2. `-ExpectedSiteUrl` must be passed **and match `-SiteUrl`**. A confirmation
   prompt is not a control here, because `-Confirm:$false` removes every prompt in
   one token; typing the target twice is the check that survives it, and a command
   line copied from a dev runbook fails against production on the mismatch.
3. If the Audit Log holds more than `-AuditLogItemThreshold` items (default 25),
   the run stops and names the count unless `-IAcceptAuditLogDestruction` is also
   passed. That gate runs before the first deletion and before the first prompt.
4. `ConfirmImpact = 'High'`, so it still prompts per deletion by default.

Lists are recycled (recoverable) unless `-PermanentlyDelete` is passed; groups and
role definitions survive unless `-RemoveSharePointGroups` / `-RemoveRoleDefinitions`
are passed. Deletion runs in reverse provisioning order because SharePoint will not
delete a list that is still the target of an enforced lookup relationship.

```powershell
./Remove-ReguFlow.ps1 -SiteUrl https://contoso.sharepoint.com/sites/ReguFlowDev -WhatIf

./Remove-ReguFlow.ps1 `
    -SiteUrl         https://contoso.sharepoint.com/sites/ReguFlowDev `
    -ExpectedSiteUrl https://contoso.sharepoint.com/sites/ReguFlowDev `
    -ClientId        <appId> `
    -IUnderstandThisDeletesData
```

---

## Verifying success

`Deploy-ReguFlow.ps1` self-verifies (every contract column present, no unexpected
Audit Log writer) and exits non-zero if either check fails. To confirm by hand:

```powershell
Connect-PnPOnline -Url <site> -Interactive -ClientId <appId>

# 1. Five containers exist
Get-PnPList | Where-Object Title -in 'Document Registry','Review Assignments','Audit Log','ReguFlow System State','eCTD Documents' |
    Select-Object Title, ItemCount, EnableVersioning, MajorVersionLimit, HasUniqueRoleAssignments

# 2. Columns and indexes match the contract
Get-PnPField -List 'Document Registry' |
    Where-Object { $_.Group -eq 'ReguFlow' } |
    Select-Object InternalName, Title, TypeAsString, Required, Indexed, EnforceUniqueValues |
    Format-Table -AutoSize

# 3. Views exist and filter only on indexed columns
Get-PnPView -List 'Document Registry' | Select-Object Title, DefaultView, ViewQuery

# 4. Permissions are unique per list and match the contract
$l = Get-PnPList -Identity 'Audit Log'
Get-PnPProperty -ClientObject $l -Property RoleAssignments | ForEach-Object {
    $m = Get-PnPProperty -ClientObject $_ -Property Member
    $r = Get-PnPProperty -ClientObject $_ -Property RoleDefinitionBindings
    '{0,-30} {1}' -f $m.Title, ($r.Name -join ', ')
}

# 5. Reviewer scoping is in place
$ra = Get-PnPList -Identity 'Review Assignments'
Get-PnPProperty -ClientObject $ra -Property WriteSecurity   # expect 2
```

Expected result of check 4 on the Audit Log: `ReguFlow Directors` = Read,
`ReguFlow Associates` = Read, the service account = `ReguFlow Audit Writer`,
`ReguFlow Administrators` = Full Control, and neither `ReguFlow Reviewers` nor
`ReguFlow Executives` present at all. `ReguFlow Reviewers` and `ReguFlow
Executives` may appear with `Limited Access` only — SharePoint maintains that
itself and the scripts never touch it.

A **site collection administrator** may also appear with Full Control directly.
That is expected and is not a finding; see *The site-admin ACE on a clean deploy*
below.

```powershell
# 6. Role groups are private, unified and guest-free
./New-ReguFlowGroups.ps1 -SiteUrl <site> -ClientId <appId> -VerifyOnly
```

**Offline validation** (no tenant required, suitable for CI):

```bash
# XML well-formedness
python3 -c "import xml.dom.minidom; xml.dom.minidom.parse('templates/reguflow-provisioning.xml')"

# PowerShell parses
pwsh -NoProfile -Command '
  $e=$null; Get-ChildItem scripts -Include *.ps1,*.psm1 -Recurse | ForEach-Object {
    [System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$null,[ref]$e) > $null
    if ($e.Count) { throw "$($_.Name): $($e[0].Message)" }
  }; "OK"'

# Full PnP schema validation (needs PnP.PowerShell, no connection)
pwsh -NoProfile -Command 'Read-PnPSiteTemplate -Path templates/reguflow-provisioning.xml | Out-Null; "schema OK"'
```

---

## Idempotency

Re-running any script is safe and is the supported way to repair drift.

* Lists, columns, groups and role definitions are checked before creation.
* Permission bindings are diffed; only the delta is applied.
* Indexes and uniqueness are only added where missing.
* Entra role groups are matched by exact display name; an existing group is
  verified and corrected, never recreated.
* Seed rows are matched on `DocumentID` and `AssignmentID`, both unique and
  indexed for exactly this reason. System State rows are upserted on `StateKey`,
  which is unique and indexed for the same reason — a re-run refreshes the
  provisioning heartbeat rather than colliding with the unique index.
* ACL convergence removes undeclared principals, so the second run of a repaired
  site removes what the first run found. A third run removes nothing.
* The one place re-running is not a no-op: the template declares
  `RemoveExistingViews="true"`, so re-applying it resets each container to its
  canonical view set (4 / 2 / 1 / 1 / 1 across the five containers). **Ad-hoc
  views created by users on these lists are removed by a re-apply.** That is a
  deliberate trade for deterministic views; drop the attribute if your environment
  needs user views to survive.

---

## Design decisions worth knowing

**`DocVersion`, `EventTimestamp`, `ActorUser`.** `Version` is a reserved
SharePoint field name; `Created` cannot be back-dated by a flow; `Author` holds the
flow's service account rather than the human who acted. The contract's internal
names encode all three constraints and are used verbatim.

**`Title` is relaxed to optional** on the four lists. The contract's display
column is `DocumentName`; its note "maps to Title internally" is honoured by the
app and by `Import-SampleData.ps1`, which mirror `DocumentName` into `Title` so
search and item links stay useful. `Title` is not hidden because its
`CanToggleHidden` flag is false and hiding it would throw.

**Views filter only on indexed columns.** `My Documents` filters on `Owner`,
`Overdue` leads with `DueDate < [Today]`, `Pending Review` and `My Reviews` are
single equalities on `Status` / `Reviewer`. `Pending Review` deliberately does not
`Or` together "In Review" and "QC Pending": `Or` is not index-eligible and would
scan the list past the view threshold. The Kanban board covers the other bucket.

**`ContributeOwnItemsOnly` is two halves.** SharePoint cannot scope edit rights by
an arbitrary `Reviewer` person column. `Set-ReguFlowPermissions.ps1` supplies half
(a): a Contribute clone plus `WriteSecurity = 2` ("create and edit items that were
created by the user"). The Assignment flow must supply half (b): item-level
permissions stamped onto each assignment row for the assigned reviewer. Half (a)
alone denies reviewers any edit, because the flow's service account creates the
rows; half (b) alone leaves hand-created rows editable by every reviewer. Both are
required.

**`ReguFlow Audit Writer`** grants `ViewListItems`, `AddListItems`,
`ViewFormPages`, `ViewPages`, `Open`, `UseRemoteAPIs` — add without edit or
delete, the closest SharePoint offers to append-only for a service principal.

**Microsoft 365 groups, not security groups.** SharePoint addresses a directory
group by a claim, and the claim differs by group type:

| Group type | SharePoint claim |
|---|---|
| Microsoft 365 (unified) | `c:0o.c\|federateddirectoryclaimprovider\|<objectId>` |
| pure security group | `c:0t.c\|tenant\|<objectId>` |

Getting it wrong does not error. `Add-PnPGroupMember` accepts a well-formed claim
for a principal that does not exist, so the SharePoint group ends up holding a
phantom member and every real user silently falls through to the app's fail-closed
default role — Executives.

ReguFlow needs the groups to be **unified**, because the canvas app resolves a
user's role through `Office365Groups.ListGroups()`, which never returns security
groups. `New-ReguFlowGroups.ps1` creates them that way.
`Set-ReguFlowPermissions.ps1` does not assume it: it reads `groupTypes` from the
directory and emits whichever claim matches, so a tenant that already provisioned
security groups still gets a correct ACL — and is told, on every run, that its
users will all resolve to the fallback role until the groups are converted.

**Membership is authorisation, so the join policy is a deployment control.**
Membership of `Regulatory-Directors` is not a label: it is Full Control on the
registry, the assignments and the library, plus director-only final sign-off. A
Microsoft 365 group created with the portal's default visibility is **public**, and
any employee can join a public group with nobody's approval. One wrong click at
creation time therefore means self-service director rights over a submission
record, with nothing anywhere reporting it.

A private Microsoft 365 group cannot be self-joined — a non-member can only
request, and an owner approves. Microsoft 365 groups have no separate join-policy
property, which is why "private" and "owner-approved join" are the same control and
are verified as one. `New-ReguFlowGroups.ps1` enforces it on every run, together
with `AllowToAddGuests=false` and the existence of at least one owner (an approval
policy with nobody to approve is not a policy).

**ACL convergence is real, not aspirational.** Breaking inheritance without copying
assignments produces an empty ACL only the *first* time. If anything ever broke
inheritance **with** copy — an administrator, a site template, a half-completed run
— the inherited bindings (the site's Members/Contribute group, or "Everyone except
external users") are now direct, permanent list-level grants.
`HasUniqueRoleAssignments` is `true` in both cases and says nothing about the ACL's
contents, and applying the contract's own grants never touches a principal the
contract does not name. So those grants used to survive silently across every
re-run, on the Document Registry and Review Assignments, forever.

`Set-ReguFlowPermissions.ps1` now enumerates `list.RoleAssignments` on every run
and strips every principal the contract does not name, reporting each removal.
Three exemptions, all narrow:

* the flow **service account**, which the contract describes in prose rather than
  in `roles[]` because it is not a human role;
* **site collection administrators**, read from the live site — never a literal
  list in a file — because they hold full control by a SharePoint invariant no ACL
  can revoke;
* principals holding **only `Limited Access`**, which SharePoint maintains itself
  so that item-scoped grants stay reachable. Removing those would break the
  item-level permissions the Assignment flow stamps for reviewers.

Convergence is **skipped**, loudly, when `-ServiceAccountUpn` is not supplied:
without it the script cannot tell the flow account from an unwanted principal, and
removing it would break every flow. Refusing to converge is the safe failure;
converging on an incomplete set is not.

**Audit Log write access is verified, not assumed.** After applying grants the
script enumerates every principal with write on the Audit Log and fails on
anything unexpected. Two principals are expected: the service account, and
`ReguFlow Administrators` because the contract grants `ITAdmins` FullControl there.
That grant is a break-glass administrative exception rather than an application
path and is reported loudly on every run; remove `ITAdmins` from the contract if
your compliance posture forbids it.

**The site-admin ACE on a clean deploy.** `BreakRoleInheritance(copyRoleAssignments:
false)` does *not* leave an empty ACL. SharePoint refuses to orphan a securable
object, so it clears the inherited assignments and then grants the **caller** Full
Control directly. On a first, entirely clean deployment every list — the Audit Log
included — therefore ends the run carrying a direct Full Control binding for
whoever ran `Deploy-ReguFlow.ps1`. A naive enumeration classifies that as an
unexpected writer and fails the very first deployment on an artifact of its own
previous step.

The fix is *not* an allowlist of people. That would have to be edited per
environment, would outlive whoever was named in it, and would give every future
genuine finding an obvious way to be silenced. Instead the exemption is a
**property of the principal, read from the live site**: is it a site collection
administrator? Such a principal already holds full control over every list by a
SharePoint invariant that no ACL can revoke, so the direct binding grants nothing
that removing it would take away. It is reported loudly on every run, and the
compensating control for that entire class of access is the native Microsoft 365
unified audit log (PRD 8.4), not this ACL.

**Guest sharing is not touched.** `SharingCapability` is tenant-scoped and cannot
be set from a web-scoped provisioning template. It is documented in the template,
printed as a required manual step at the end of a successful deployment, and never
silently assumed to be in place.

**Attachments are disabled** on the four lists. Documents belong in the versioned
`eCTD Documents` library that `SharePointDocumentLink` points at; list attachments
would create an unversioned shadow copy of regulatory content.

**Interactive auth only.** No secrets, certificates or tenant URLs are stored in
this repository. `-SiteUrl`, `-TenantId`, `-ClientId` and `-ServiceAccountUpn` are
all parameters with no defaults.
