# Deployment runbook

Everything needed to take this repository from a clean clone to a working ReguFlow installation in
a Microsoft 365 tenant.

**Nothing in this repository has been run against a live tenant.** This runbook is written from the
artifacts — every parameter name, script name and command line below was checked against the
committed source during the contract 2.0.0 reconciliation — but no step has been executed end to
end. Treat the first deployment as a pilot in a non-production environment, and dry-run every
SharePoint step with `-WhatIf` first.

---

## 1. Prerequisites

### Tooling

| Tool | Version | Used for |
|---|---|---|
| PowerShell | **7.0+** (`pwsh`). Windows PowerShell 5.1 is not supported. | `infra/sharepoint/scripts/*.ps1` |
| PnP.PowerShell | **2.2+** — `Install-Module PnP.PowerShell -MinimumVersion 2.2.0 -Scope CurrentUser` | SharePoint provisioning. Every script verifies the version and stops with an actionable message if it is missing or too old. |
| Power Platform CLI (`pac`) | Current | `pac canvas download/unpack/pack`, `pac solution pack/import` |
| Node.js | **22+** | `npm test`, `npm run validate` |
| `zip` / `unzip` | Any | `src/teams/build-package.sh` |
| `python3` or `node` | Any | Manifest JSON validation inside `build-package.sh` |
| `envsubst` (GNU gettext) | Any | Substituting `${...}` bindings in the canvas data sources |

### Tenant objects that must exist first

1. **A SharePoint site** — reuse the Regulatory Affairs site or create one.
2. **A service account** for the flows, e.g. `svc-reguflow@contoso.com` (PRD §8.1: flows run under
   a service account with least-privilege access).
3. **An Entra app registration** for the interactive PnP sign-in, holding the SharePoint delegated
   permission `AllSites.FullControl`. Pass its client id as `-ClientId`. PnP.PowerShell 3.x has no
   built-in fallback application, so this is effectively mandatory on current releases; PnP
   publishes `Register-PnPEntraIDAppForInteractiveLogin` to create one.
   - For automatic Entra group **resolution** in `Set-ReguFlowPermissions.ps1`, add Graph delegated
     `Group.Read.All`.
   - For `New-ReguFlowGroups.ps1` to **create or remediate** the role groups, add Graph delegated
     `Group.ReadWrite.All` and `Directory.ReadWrite.All`. The second is what the group-scoped guest
     setting needs.
4. **A Power Platform environment** for the canvas app and the seven flows.

**The five Entra role groups are no longer a manual prerequisite.** `New-ReguFlowGroups.ps1`
creates and verifies `Regulatory-Directors`, `Regulatory-Associates`, `Document-Reviewers`,
`Executives` and `IT-Admins` — the names come from the contract's `roles[].entraGroup` — and
`Deploy-ReguFlow.ps1` runs it as part of the chain. Membership of these groups *is* ReguFlow's
authorisation model, which is why their configuration is a deployment-time control rather than an
identity team's private business:

- A Microsoft 365 group created with the portal's default visibility is **Public**, and any
  employee in the tenant can join a public group themselves with no approval. That single wrong
  click is self-service Full Control over the submission record.
- The groups must be **Microsoft 365 (unified)**, not pure security groups, or
  `Office365Groups.ListGroups()` cannot see them and every user lands on the least-privileged
  `Executives` fallback. Group type is fixed at creation and cannot be remediated in place.

With `-GroupOwner` the script creates missing groups private and guest-free; without it, it
verifies and still fails the deployment when an existing role group is public, admits guests, or
has no owner. Populate the groups with real members before the first sign-in.

### Admin roles

| Task | Role required |
|---|---|
| Apply the PnP template, create SharePoint groups, break role inheritance, create role definitions | **Site collection administrator** on the target site |
| Create or remediate the five Entra role groups | A directory role that can manage groups — **Groups Administrator** is enough; Global Administrator is not required |
| Automatic Entra group resolution for the claim strings | A directory role that can read groups (**Global Reader** suffices), or supply `-EntraGroupOverride` |
| Disable guest sharing on the site | **SharePoint Administrator** |
| Import the solution, create connection references | **Environment Maker** at minimum; **Environment Admin** to create environment variables |
| Configure the `Escalation` trigger's Entra authorization policy | **Environment Admin** or the flow's owner |
| Sideload the Teams package | Custom app upload enabled in the Teams setup policy for the account |
| Tenant-wide Teams app upload and pinning | **Teams Administrator** |

### Licensing

Standard-tier connectors only, everywhere. The canvas app uses SharePoint, Office 365 Users and
Office 365 Groups; the flows use those three plus Office 365 Outlook, Microsoft Teams and
Approvals. All six connection references in `src/flows/connections.reference.json` are Standard.

So reviewers and executives run on seeded M365 E3/E5 licences, the Regulatory Director and
associates need the Power Apps per-user plan, and **the service account needs no premium licence**.
The dead man's switch used to be the exception — it polled the premium Power Automate Management
connector — and is now a heartbeat row in the `ReguFlow System State` list. Audit licences before
day one anyway (PRD §11, risk 3).

---

## 2. Verify the source before touching a tenant

```bash
npm install
npm test          # 415 engine tests across 11 files
npm run typecheck # tsc --noEmit, strict
npm run validate  # ten cross-artifact checks; must report 0 errors and 0 warnings
```

`npm run validate` ends with a per-check summary line
(`contract=0E/0W  sharepoint=0E/0W  …`). Anything other than `0E/0W` across all ten is a reason to
stop: the artifacts and the contract disagree, and the deployment scripts read the contract.

Offline artifact checks:

```bash
# Every flow definition, adaptive card and the Teams manifest parse as JSON
for f in src/flows/*.json src/flows/adaptive-cards/*.json src/teams/manifest.json; do
  node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" || echo "INVALID: $f"
done

# The PnP template is well-formed XML
python3 -c "import xml.dom.minidom; xml.dom.minidom.parse('infra/sharepoint/templates/reguflow-provisioning.xml')"

# Full PnP schema validation - needs PnP.PowerShell, no tenant connection
pwsh -NoProfile -Command 'Read-PnPSiteTemplate -Path infra/sharepoint/templates/reguflow-provisioning.xml | Out-Null; "schema OK"'

# Every PowerShell file parses
pwsh -NoProfile -Command '
  $e=$null; Get-ChildItem infra/sharepoint/scripts -Include *.ps1,*.psm1 -Recurse | ForEach-Object {
    [System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$null,[ref]$e) > $null
    if ($e.Count) { throw "$($_.Name): $($e[0].Message)" }
  }; "OK"'
```

Do not proceed if any of these fail.

---

## 3. Step 1 — SharePoint provisioning

All scripts are in `infra/sharepoint/scripts/`. All are idempotent; re-running is the supported way
to repair drift.

| Script | What it does |
|---|---|
| `Deploy-ReguFlow.ps1` | Orchestrator. Applies the PnP template, verifies the schema, then chains the other four. |
| `Add-ReguFlowIndexes.ps1` | Indexes every column the contract marks `"indexed": true`; enforces SharePoint's 20-index-per-list limit. |
| `New-ReguFlowGroups.ps1` | Creates and verifies the five Entra role groups: unified, private, guest-free, owned. |
| `Set-ReguFlowPermissions.ps1` | Applies `roles[].listPermissions`, creates the two custom role definitions, converges each ACL on the contract, verifies Audit Log write access. |
| `Import-SampleData.ps1` | Loads the registry seed, then the review-assignment seed that hangs off it. |
| `Remove-ReguFlow.ps1` | Teardown. Dev and test only. See [§9.4](#94-sharepoint). |
| `ReguFlow.Common.psm1` | Shared helpers: contract loading, PnP version checks, consistent output. |

### 3.1 Dry run

`-WhatIf` connects, schema-validates the template, reports what exists and what would change, and
writes nothing. It propagates to every chained script, and `Import-SampleData.ps1` honours it
properly: resolving a UPN to a site user is a `New-PnPUser` **write** that stamps the account into
the site's User Information List, so under `-WhatIf` the resolution is skipped entirely and a
sentinel id is carried through the conversion.

```powershell
cd infra/sharepoint/scripts

./Deploy-ReguFlow.ps1 `
    -SiteUrl  https://contoso.sharepoint.com/sites/RegulatoryAffairs `
    -TenantId contoso.onmicrosoft.com `
    -ClientId 00000000-0000-0000-0000-000000000000 `
    -WhatIf
```

### 3.2 Provision

```powershell
./Deploy-ReguFlow.ps1 `
    -SiteUrl           https://contoso.sharepoint.com/sites/RegulatoryAffairs `
    -TenantId          contoso.onmicrosoft.com `
    -ClientId          00000000-0000-0000-0000-000000000000 `
    -ServiceAccountUpn svc-reguflow@contoso.com `
    -GroupOwner        regops.lead@contoso.com,it.admin@contoso.com `
    -SkipSampleData
```

Pass `-SkipSampleData` for anything that is not a demo or a dev box. Omit it to load the seed
dataset.

`Deploy-ReguFlow.ps1` checks prerequisites, connects interactively, schema-validates the template
with `Read-PnPSiteTemplate`, cross-checks that the template declares the same number of containers
as the contract, reports a pre-flight inventory, applies the template, verifies every contract
column now exists, then chains the other four scripts **in this order** — and the order matters:

| # | Step | Why here |
|---|---|---|
| 1 | The PnP template | Document Registry first, because two other lists carry a lookup into it and PnP must have registered its list id token before those lookup columns are created |
| 2 | `Add-ReguFlowIndexes.ps1` | Index before the lists fill up. Indexing a list that has already passed the 5000-item view threshold is deferred to a background job. |
| 3 | `New-ReguFlowGroups.ps1` | Role groups before permissions, because `Set-ReguFlowPermissions.ps1` maps those groups into the SharePoint groups it grants — and the claim string it emits depends on the group's actual type |
| 4 | `Set-ReguFlowPermissions.ps1` | ACLs after the lists and the groups exist |
| 5 | `Import-SampleData.ps1` | Seed rows land under the final permission model |

Any failure exits non-zero.

**Group-provisioning switches on `Deploy-ReguFlow.ps1`:**

| Switch | Effect |
|---|---|
| `-GroupOwner <upn>[,<upn>]` | Passed through as `-Owners`. Missing groups are **created** private and guest-free with these owners. On a private group the owners are the people who approve join requests, so this is not decoration. |
| *(no `-GroupOwner`)* | The group step runs `-VerifyOnly`: nothing is created, but the deployment still fails if an existing role group is public, admits guests, or has no owner. |
| `-AllowSecurityGroups` | Downgrades "this is a security group, not a Microsoft 365 group" from a failure to a loud notice. `Set-ReguFlowPermissions.ps1` emits the correct claim either way, so the ACL will be right — but role resolution in the canvas app will not be, and every member lands on the fallback role. |
| `-SkipGroupProvisioning` | Skips the step entirely and prints what has therefore not been checked. |

### 3.3 Manual step — disable guest sharing

`SharingCapability` is tenant-scoped and cannot be set from a web-scoped provisioning template. The
deployment script prints this as a required manual post-step and never silently assumes it is in
place. Requires **SharePoint Administrator**.

```powershell
Connect-PnPOnline -Url https://contoso-admin.sharepoint.com -Interactive -ClientId 00000000-0000-0000-0000-000000000000
Set-PnPTenantSite -Identity https://contoso.sharepoint.com/sites/RegulatoryAffairs -SharingCapability Disabled
```

Note this is the *site-level* control. Guest membership of the five role groups is a separate
control, enforced per group by `New-ReguFlowGroups.ps1` through the `Group.Unified.Guest` directory
setting. Both are required.

### 3.4 Running the sub-scripts standalone

Each script runs on its own, which is how you fix one concern without re-applying everything:

```powershell
./Add-ReguFlowIndexes.ps1     -SiteUrl <url> -ClientId <appId>
./New-ReguFlowGroups.ps1      -SiteUrl <url> -ClientId <appId> -Owners regops.lead@contoso.com
./New-ReguFlowGroups.ps1      -SiteUrl <url> -ClientId <appId> -VerifyOnly
./Set-ReguFlowPermissions.ps1 -SiteUrl <url> -ClientId <appId> -ServiceAccountUpn svc-reguflow@contoso.com
./Import-SampleData.ps1       -SiteUrl <url> -ClientId <appId>
```

`New-ReguFlowGroups.ps1 -VerifyOnly` is worth scheduling as a recurring check: it audits the five
groups without touching them and fails on any finding.

If automatic Entra group resolution fails — no Graph scope, or a group the people picker cannot
see — supply the claims explicitly. **The claim form depends on the group type**, and getting it
wrong does not error: `Add-PnPGroupMember` accepts a well-formed claim for a principal that does
not exist, leaving a phantom member and every real user on the fallback role.

```powershell
./Set-ReguFlowPermissions.ps1 -SiteUrl <url> -ClientId <appId> -EntraGroupOverride @{
    # Microsoft 365 (unified) group - what ReguFlow expects
    'Regulatory-Directors'  = 'c:0o.c|federateddirectoryclaimprovider|11111111-1111-1111-1111-111111111111'
    'Regulatory-Associates' = 'c:0o.c|federateddirectoryclaimprovider|22222222-2222-2222-2222-222222222222'
    'Document-Reviewers'    = 'c:0o.c|federateddirectoryclaimprovider|33333333-3333-3333-3333-333333333333'
    'Executives'            = 'c:0o.c|federateddirectoryclaimprovider|44444444-4444-4444-4444-444444444444'
    # Pure Entra security group - permissions work, canvas role resolution does not
    'IT-Admins'             = 'c:0t.c|tenant|55555555-5555-5555-5555-555555555555'
}
```

Object ids come from Entra admin center → Groups → **Object ID**.

### 3.5 Seed data

`Import-SampleData.ps1` runs **two passes, in this order**:

1. `data/seed/document-registry.seed.json` → Document Registry (140 rows).
2. `data/seed/review-assignments.seed.json` → Review Assignments (129 rows).

The second depends on the first: an assignment's `RegistryDocumentID` is a SharePoint **lookup**,
written as the target row's numeric item id rather than the business key, so the registry pass
records the `DocumentID` → item id mapping it creates (plus the mapping already on the site) and
the assignment pass resolves each seed row through it. Skipping pass 2 leaves a full registry and
an empty review queue — every reviewer's only screen is blank, and nothing about the review
workflow can be demonstrated or tested. Use `-SkipReviewAssignments` if that is genuinely what you
want.

The script also derives `OwnerEmailText` / `ReviewerEmailText` from the same UPN it used to resolve
each Person value, where the seed row does not carry them explicitly. At run time the Audit Logger
maintains those shadows; at seed time there is no flow, and rows written with only the Person
column are invisible to the very queries the shadows exist to make possible.

Two files are **not** imported:

- `users.seed.json` describes the Entra users identity management provisions; it is not SharePoint
  content.
- `system-state.seed.json` is flow coordination state. `DailyReminder` creates its heartbeat row on
  its first run, `ModuleCompletion` creates a marker when a module completes, and `AuditLogger`
  creates a watermark per item. The list starts empty and that is correct. (The seed file exists so
  the validator and the prototype have something to check against.)

A missing seed file is a warning and exit 0, not a failure. Rows whose `DocumentID` (pass 1) or
`AssignmentID` (pass 2) already exists are skipped, so re-running never duplicates. Choice values
are validated against the contract's choice list before the write, so a typo in the seed fails with
a readable message instead of creating a row SharePoint later rejects. A row that fails is
reported and the import continues; the script exits non-zero at the end if anything failed.

### 3.6 One caveat about re-applying

The template declares `RemoveExistingViews="true"`, so re-applying it resets each list to its
canonical views. **Ad-hoc views created by users on these lists are removed by a re-apply.** That
is a deliberate trade for deterministic views; drop the attribute if your environment needs user
views to survive.

---

## 4. Step 2 — Import the seven flows

### 4.1 Create the connection references first

Create the six connection references described in
[`src/flows/connections.reference.json`](../src/flows/connections.reference.json), **all
authenticated as the ReguFlow service account**. It is the only principal with write access to the
Audit Log (PRD §8.1, contract `roles`).

| Logical name | Connector | Tier | Operations | Used by |
|---|---|---|---|---|
| `reguflow_sharedsharepointonline` | SharePoint | Standard | `GetOnUpdatedItems`, `GetOnDeletedItems`, `GetItems`, `GetItem`, `PostItem`, `PatchItem`, `DeleteItem`, `HttpRequest` | All seven flows |
| `reguflow_sharedoffice365users` | Office 365 Users | Standard | `Manager_V2` | DailyReminder, Escalation |
| `reguflow_sharedoffice365` | Office 365 Outlook | Standard | `SendEmailV2` | DailyReminder, Escalation, FlowHealthMonitor, AuditLogger, DocumentDeleted, ModuleCompletion |
| `reguflow_sharedteams` | Microsoft Teams | Standard | `PostCardToConversation` | DailyReminder, DocumentApproval, ModuleCompletion, Escalation, FlowHealthMonitor |
| `reguflow_sharedapprovals` | Approvals | Standard | `StartAndWaitForAnApproval` | DocumentApproval |
| `reguflow_sharedoffice365groups` | Office 365 Groups | Standard | `ListGroupMembers` | DocumentApproval |

The `reguflow_` prefix is the solution publisher prefix; replace it with yours if it differs.

**Every connection is `source: "Embedded"`**, meaning the connection saved *with* the flow — the
service account — is the identity that runs it. Under `source: "Invoker"` a flow runs as whoever
triggered it, while every loop guard still compares the item `Editor` against the
`serviceAccountEmail` parameter; when those two identities differ the guards compare against the
wrong principal and fail **open**, silently.

### 4.2 Pack and import

```bash
# From your unpacked solution folder, with the seven *.flow.json files placed under Workflows/
pac solution pack --zipfile ReguFlow.zip --folder ./ReguFlow --packagetype Unmanaged
pac solution import --path ReguFlow.zip
```

Either map `host.connectionName` to your connection reference logical names during import, or
rename the `properties.connectionReferences` keys to match your solution's prefix before packing.
For a quick single-flow trial, "Import Package (Legacy)" in the maker portal also accepts these
definitions once the connections exist.

### 4.3 Rebinding connection references

Each flow definition's `properties.connectionReferences` block names the connections it binds to,
using the keys `shared_sharepointonline`, `shared_office365users`, `shared_office365`,
`shared_teams`, `shared_approvals`, `shared_office365groups`. After import, confirm in the maker
portal that each flow's connections resolve to the service-account connections you created and not
to the importing user's own connections — Power Automate will happily bind a flow to whoever
imported it, which would silently give an interactive user's identity write access to the Audit
Log and break the integrity model in [`security.md`](security.md).

### 4.4 Supply the environment settings

Every environment-specific value is a declared workflow definition **parameter** with a default.
Back each one with a Power Platform environment variable of the matching type. See
[§7](#7-environment-specific-values) for the complete replacement table.

`serviceAccountEmail` is the one to get right first: every flow that depends on it begins with a
`Condition_service_account_missing` that terminates the run `Failed` if it is empty, so a
misconfigured import fails closed rather than running with vacuous loop guards.

### 4.5 Turn the flows on, in this order

```
AuditLogger → DocumentDeleted → DocumentApproval → ModuleCompletion → DailyReminder
            → Escalation → FlowHealthMonitor
```

`AuditLogger` and `DocumentDeleted` first, so no change or deletion goes unrecorded while the rest
come up. `FlowHealthMonitor` last, because it alerts on a heartbeat that does not exist until
`DailyReminder` has run once — expect its first alert if you enable it more than 72 hours before
the reminder's first run, and either run `DailyReminder` manually once or create the
`Heartbeat|DailyReminder` row by hand.

Then two wiring steps that can only be done after enabling:

1. **Configure the `Escalation` trigger for tenant authentication.** In the maker portal, open the
   flow → the manual trigger → set "Who can trigger the flow" to **Anyone in my tenant**, and
   attach an Entra ID authorization policy pinning the issuer and audience. **Without this the
   endpoint is anonymous and the SAS URL alone is a credential.** The definition's own caller
   allowlist (`allowedCallerUpns`, compared against the `x-ms-client-principal-name` claim header)
   is a second layer, not a substitute: with no tenant authentication there is no claim header, and
   the flow will refuse every request — which is the correct failure, but it means the endpoint is
   unusable until this step is done.
2. Copy the `Escalation` HTTP POST URL out of the enabled flow into whatever will call it, and into
   `escalationFlowUrl` in `connections.reference.json` if you keep that file in step with the
   environment. See the note in [§5.4](#known-gap-the-escalate-now-action).

---

## 5. Step 3 — Pack and import the canvas app

### 5.1 The `CanvasManifest.json` / `Entropy` bootstrap

`pac canvas pack` needs a `CanvasManifest.json` file and an `Entropy/` directory that **only**
`pac canvas unpack` can produce. They carry the app id, the document version and the studio's
checksum state. Writing them by hand would be fabrication, so they are deliberately **not** in this
repository. Bootstrap them once per app identity:

```bash
# 1. Create an empty canvas app in the target environment and download it.
pac canvas download --name ReguFlow --file /tmp/ReguFlow-empty.msapp

# 2. Unpack it to get CanvasManifest.json, Entropy/ and the pac-native folder shape.
pac canvas unpack --msapp /tmp/ReguFlow-empty.msapp --sources /tmp/reguflow-src

# 3. Copy the generated scaffolding next to this source, then overlay this source.
cp /tmp/reguflow-src/CanvasManifest.json src/powerapps/Source/
cp -R /tmp/reguflow-src/Entropy          src/powerapps/Source/
cp -R src/powerapps/Source/Src           /tmp/reguflow-src/

# 4. Pack.
pac canvas pack --sources src/powerapps/Source --msapp ReguFlow.msapp
```

### 5.2 Two file locations differ from raw `pac canvas unpack` output

The repository layout is fixed by the project structure, so two files sit somewhere `pac` does not
expect. Fix both **before** packing. These are copies, not moves — the originals stay where the
repository expects them so reviews and diffs keep working.

| This repo | `pac canvas unpack` emits | Fix before packing |
|---|---|---|
| `Source/App.fx.yaml` | `Source/Src/App.fx.yaml` | `cp Source/App.fx.yaml Source/Src/App.fx.yaml` |
| `Source/ConnectionReferences.json` | `Source/Connections/Connections.json` | `mkdir -p Source/Connections && cp Source/ConnectionReferences.json Source/Connections/Connections.json` |

### 5.3 Substitute the data source bindings

`DataSources/*.json` and `ConnectionReferences.json` carry `${...}` bindings wherever a value is
genuinely environment-specific. These are deployment inputs, not placeholders standing in for
missing work — a list GUID does not exist until the list is provisioned. The GUIDs are emitted by
the PnP provisioning step in `infra/sharepoint`.

```bash
export SHAREPOINT_SITE_URL="https://contoso.sharepoint.com/sites/RegulatoryAffairs"
export DOCUMENT_REGISTRY_LIST_GUID="<guid>"
export REVIEW_ASSIGNMENTS_LIST_GUID="<guid>"
export AUDIT_LOG_LIST_GUID="<guid>"
export ECTD_DOCUMENTS_LIBRARY_GUID="<guid>"
export SHAREPOINT_CONNECTION_ID="<guid>"
export OFFICE365USERS_CONNECTION_ID="<guid>"
export OFFICE365GROUPS_CONNECTION_ID="<guid>"

for f in src/powerapps/Source/DataSources/*.json src/powerapps/Source/ConnectionReferences.json; do
  envsubst < "$f" > "$f.resolved" && mv "$f.resolved" "$f"
done
```

> Do this on a working copy, not on the committed tree, or you will commit tenant values. The
> `hygiene` validator check will fail the build if you do.

The canvas app has **no data source for `ReguFlow System State`**, by design: nothing in the app
reads or writes flow coordination state.

### 5.4 Required app settings

`src/powerapps/Source/Properties.json` carries the two values that must survive a round trip, and
the feature switches that must be confirmed by hand:

| Setting | Value | Why |
|---|---|---|
| Named formulas (`EnableNamedFormulas`) | On | `App.fx.yaml` `Formulas:` holds `nfTransitions`, `nfRoleGroups`, the palette and the contract constants |
| User-defined functions (`EnableUserDefinedFunctions`) | On | The status-machine guard, the readiness maths and the colour maps are UDFs |
| Data row limit for non-delegable queries (`DataLimit` / `DefaultConnectedDataSourceMaxGetCount`) | **2000** | `contract.limits.powerAppsDelegationLimit`. The studio default is 500 — exactly `expectedDocumentCount` — so it would begin truncating the scorecard on the day the registry reached its planned capacity. |
| Delayed load (`DelayedLoad`) | On | Keeps first paint inside `contract.performanceTargets.appLoadSeconds` = 3 |

The two data-limit properties are kept equal on purpose: `DataLimit` is the human-facing name and
`DefaultConnectedDataSourceMaxGetCount` is what `pac canvas pack` actually reads. **`pac canvas
unpack` regenerates this file**, so after a round trip re-apply both values and keep the rest of
what the studio wrote. The feature switches are studio toggles rather than plain properties;
confirm them in **Settings → Updates** after import.

The scorecard loader detects truncation **empirically** — it asks the server for one row beyond the
highest ID it received — so the banner fires whatever the real cap turns out to be, rather than
comparing against a constant that may not be the limit in force. Confirm the banner stays hidden in
UAT scenario E8; if it appears, the numbers on screen really are computed over a truncated,
oldest-first subset.

#### Known gap: the "Escalate now" action

`Escalation.flow.json` performs the tier fan-out for a single document behind an authenticated HTTP
trigger. **No in-app action invokes it**: the canvas app declares three connections (SharePoint,
Office 365 Users, Office 365 Groups), none of which can start a flow. In practice the endpoint is
reachable only by an operator or another flow posting to its URL with a tenant-authenticated
identity that appears in `allowedCallerUpns`. If you want the in-app button, you will need to add a
Power Automate connection to the app and a `Run()` call; that is new work, not configuration.

---

## 6. Step 4 — Build and sideload the Teams package

`src/teams/manifest.json` is a **template**. Every tenant-specific identifier in it is a
`${TEAMS_*}` deployment token, because this repository is public and a tenant id is the most useful
piece of reconnaissance an attacker can be handed about a Microsoft 365 tenant. **Do not edit the
manifest by hand.** Export the four variables and run the build script, which renders the template,
validates every substituted value is a well-formed GUID, and fails if any token survives.

```bash
export TEAMS_ENV_ID="<power-platform-environment-guid>"
export TEAMS_APP_ID="<canvas-app-guid>"
export TEAMS_TENANT_ID="<entra-tenant-guid>"
export TEAMS_SSO_CLIENT_ID="<entra-app-registration-client-guid>"

./src/teams/build-package.sh
```

The script:

- refuses any value that is not a GUID, and refuses the RFC 4122 nil UUID, which is the unset
  sentinel rather than a real identifier;
- substitutes `TEAMS_SSO_CLIENT_ID` for the nil UUID in `webApplicationInfo.id` and `.resource` —
  those two properties cannot be `${...}` tokens because the Teams schema pattern-matches them as
  GUIDs and the committed template has to stay schema-valid for CI;
- scans the rendered text for **any** remaining `${...}` token, including one added to the template
  later without updating the script's list, and exits non-zero naming it;
- stages `manifest.json` plus the two icons in `build/` and zips from **inside** that directory, so
  every entry is a bare filename at the archive root — Teams rejects a package whose
  `manifest.json` is nested, and zipping the folder instead of its contents is the single most
  common packaging mistake;
- verifies the archive layout after building.

`src/teams/ReguFlow.zip` and `src/teams/build/` are build outputs and are gitignored. **Never
commit a rendered manifest**; the `hygiene` check will fail the build if you do.

### 6.1 Sideload for a pilot

Sideloading requires **Custom app upload** enabled for your account: Teams admin center →
*Teams apps → Setup policies → Global* (or a pilot policy) → **Upload custom apps: On**. Policy
changes can take up to 24 hours to reach a client.

1. Run `build-package.sh` as above.
2. In Teams, open **Apps** in the left rail.
3. **Manage your apps → Upload an app → Upload a custom app**.
4. Select `src/teams/ReguFlow.zip`.
5. **Add** for the personal app, or **Add to a team** to place the channel tab in Regulatory
   Affairs.

If Teams reports *"We couldn't add the app"*, check in this order: manifest at the archive root;
`id` is a valid GUID and not already installed under a different version; every URL is `https`;
`validDomains` covers the host in every `contentUrl`.

### 6.2 Tenant-wide upload

1. Teams admin center → *Teams apps → Manage apps*.
2. **Actions → Upload new app**, pick `ReguFlow.zip`.
3. Set **Status: Allowed**.
4. *Teams apps → Setup policies*: create a `ReguFlow-Regulatory` policy, add ReguFlow to **Pinned
   apps**, assign it to `Regulatory-Directors`, `Regulatory-Associates` and `Document-Reviewers`.
5. To publish a new version: bump `version` in the manifest **template** (semver), rebuild, and use
   **Update** on the existing app row. **Never change `id` for an update** — a new `id` installs a
   second, unrelated app and every existing tab keeps pointing at the old one.

### 6.3 Manifest constraints worth not breaking

- `webApplicationInfo.resource` must be exactly `api://apps.powerapps.com/<client-id>` on the Entra
  app registration, because the tab content is served from `apps.powerapps.com`. Anything else
  fails SSO with `resourceDisabled`.
- `validDomains` must not contain a bare wildcard such as `*.sharepoint.com` — Teams store
  validation rejects overly broad wildcards, and one concrete host is enough. The `teams` validator
  check verifies that every navigable host referenced anywhere in the repository is covered.
- Do **not** delete `showLoadingIndicator: false`. Power Apps never calls
  `microsoftTeams.app.notifySuccess()`, so the tab would hang on the Teams spinner forever.
- Field limits enforced by validation: `developer.name` 32, `name.short` 30, `name.full` 100,
  `description.short` 80, `description.full` 4000, `staticTabs[].entityId` 64, `staticTabs[].name`
  16, any URL 2048. The committed manifest is inside all of them.

---

## 7. Environment-specific values

Every value below is a placeholder in the committed source and must be replaced. This is the single
list; nothing else in the repository carries tenant identity.

### 7.1 SharePoint provisioning — script parameters

| Parameter | Example | Where to find it |
|---|---|---|
| `-SiteUrl` | `https://contoso.sharepoint.com/sites/RegulatoryAffairs` | SharePoint admin center |
| `-TenantId` | `contoso.onmicrosoft.com` or the tenant GUID | Entra admin center → Overview |
| `-ClientId` | GUID of the PnP sign-in app registration | Entra → App registrations → **Application (client) ID** |
| `-ServiceAccountUpn` | `svc-reguflow@contoso.com` | Your identity management team |
| `-GroupOwner` / `-Owners` | `regops.lead@contoso.com,it.admin@contoso.com` | The people who should approve join requests on the five role groups |
| `-EntraGroupOverride` | `@{ 'IT-Admins' = 'c:0t.c\|tenant\|<objectId>' }` | Entra → Groups → **Object ID**. Only needed if automatic resolution fails; the claim prefix must match the group type. |
| `-ExpectedSiteUrl` | The same value as `-SiteUrl` | `Remove-ReguFlow.ps1` only. Type it twice on purpose. |

No secrets, certificates or tenant URLs are stored in this repository. All are parameters with no
defaults.

### 7.2 Power Automate — flow definition parameters

Committed defaults are placeholders on `contoso.sharepoint.com` / `contoso.com`, which do not
resolve. Replace every one that is not marked "usually unchanged".

| Parameter | Committed default | Replace with | Used by |
|---|---|---|---|
| `spSiteUrl` | `https://contoso.sharepoint.com/sites/ReguFlow` | Your site URL. Also the allowlist prefix every outbound document link must match. | All seven |
| `documentRegistryList` | `Document Registry` | Usually unchanged. Must be the list **title**, not a GUID — it is used verbatim in `getbytitle()` REST paths. | AuditLogger, DailyReminder, DocumentApproval, DocumentDeleted, Escalation, ModuleCompletion |
| `reviewAssignmentsList` | `Review Assignments` | Usually unchanged | DocumentApproval |
| `auditLogList` | `Audit Log` | Usually unchanged | AuditLogger, DocumentApproval, DocumentDeleted |
| `systemStateList` | `ReguFlow System State` | Usually unchanged | AuditLogger, DailyReminder, FlowHealthMonitor, ModuleCompletion |
| `serviceAccountEmail` | `svc-reguflow@contoso.com` | Your service account UPN. Drives the loop guards — **empty fails the run closed; wrong fails open.** | AuditLogger, DocumentApproval, DocumentDeleted, ModuleCompletion |
| `regulatoryDirectorEmail` | `regulatory.director@contoso.com` | Director's mailbox | DailyReminder, DocumentApproval, Escalation, FlowHealthMonitor |
| `itAdminEmail` | `it-admins@contoso.com` | IT admin distribution list | AuditLogger, DailyReminder, DocumentDeleted, FlowHealthMonitor, ModuleCompletion |
| `regulatoryTeamGroupId` | `${REGULATORY_TEAM_GROUP_ID}` | Entra **group id** of the Regulatory Affairs team | DailyReminder, DocumentApproval, Escalation, ModuleCompletion |
| `regulatoryChannelId` | `19:9a1c7d3e5b8f42a0b6c4d2e1f70a5c93@thread.tacv2` | **Channel id** of the Regulatory Affairs channel (Teams → channel → *Get link to channel*, read the `threadId`) | DailyReminder, DocumentApproval, Escalation, ModuleCompletion |
| `documentReviewersGroupId` | `${DOCUMENT_REVIEWERS_GROUP_ID}` | Entra **group id** of `Document-Reviewers`; the approval flow checks the named reviewer belongs to it | DocumentApproval |
| `allowedCallerUpns` | `svc-reguflow@contoso.com;regulatory.director@contoso.com;it-admins@contoso.com` | Semicolon-separated UPNs permitted to invoke the Escalation endpoint. **Empty fails closed.** | Escalation |
| `registryAppUrl` | `https://apps.powerapps.com/play/e/default-contoso/a/reguflow-registry` | Deep link to the published canvas app; used by every adaptive card | All except AuditLogger and DocumentDeleted |
| `flowTimeZone` | `Eastern Standard Time` | Keep, unless the programme moves zone. Matches `contract.escalation.timezone`. | DailyReminder, DocumentApproval, Escalation, FlowHealthMonitor, ModuleCompletion |
| `heartbeatKey` | `Heartbeat\|DailyReminder` | Keep; matches `contract.escalation.deadMansSwitch.heartbeatKey`. **Change one and you must change the other.** | DailyReminder, FlowHealthMonitor |
| `staleAfterHours` | `72` | Keep; matches `contract.escalation.deadMansSwitch.staleAfterHours` | FlowHealthMonitor |
| `warnAfterHours` | `26` | Keep. Two hours of slack so a run that started slightly late yesterday is not reported missing today. | FlowHealthMonitor |
| `consecutiveFailureThreshold` | `3` | Keep; matches `contract.escalation.deadMansSwitch` | FlowHealthMonitor |
| `approvalTimeoutHours` | `72` | Keep; matches `contract.approvalFlow.timeoutHours` | DocumentApproval |
| `defaultReviewWindowDays` | `3` | Tune to your review SLA | DocumentApproval |
| `maxAssignmentIdAttempts` | `5` | Keep. Retries on a unique-id conflict when two runs allocate the same `AssignmentID`. | DocumentApproval |
| `valueMaxLength` | `255` | Keep; matches `contract.auditing.valueMaxLength` | AuditLogger, DocumentApproval, DocumentDeleted |
| `documentIdMaxLength` | `16` | Keep; matches `AuditLog.DocumentIDText.maxLength` | AuditLogger, DocumentApproval, DocumentDeleted |
| `versionWalkLimit` | `20` | Keep unless you have a reason. How many versions the audit walk reads in one call. | AuditLogger, ModuleCompletion |
| `registryPageSize` / `maxRegistryPages` | `500` / `40` | Keep unless the reminder set exceeds 20,000 rows | DailyReminder |
| `modulePageSize` / `maxModulePages` | `500` / `20` | Keep | ModuleCompletion |

Also in `connections.reference.json`: `escalationFlowUrl` — the HTTP POST URL of the enabled
`Escalation` flow, only knowable after import.

### 7.3 Power Apps — `${...}` bindings

| Binding | Source |
|---|---|
| `${SHAREPOINT_SITE_URL}` | Your site URL |
| `${DOCUMENT_REGISTRY_LIST_GUID}` | Emitted by the PnP provisioning step |
| `${REVIEW_ASSIGNMENTS_LIST_GUID}` | Emitted by the PnP provisioning step |
| `${AUDIT_LOG_LIST_GUID}` | Emitted by the PnP provisioning step |
| `${ECTD_DOCUMENTS_LIBRARY_GUID}` | Emitted by the PnP provisioning step |
| `${SHAREPOINT_CONNECTION_ID}` | Created when the app is imported and the maker consents |
| `${OFFICE365USERS_CONNECTION_ID}` | Same |
| `${OFFICE365GROUPS_CONNECTION_ID}` | Same |

### 7.4 Teams manifest — tokens and hosts

| Token in `src/teams/manifest.json` | Replace with | Where to find it |
|---|---|---|
| `${TEAMS_ENV_ID}` | Power Platform **environment id** | Power Apps maker portal → Settings → Session details |
| `${TEAMS_APP_ID}` | Canvas **app id** | Power Apps maker portal → Apps → ReguFlow → Details |
| `${TEAMS_TENANT_ID}` | Entra **tenant id** | Entra admin center → Overview |
| `TEAMS_SSO_CLIENT_ID` (substituted for the nil UUID) | Entra app registration client id used for tab SSO | Entra → App registrations → ReguFlow |
| `contoso.sharepoint.com` (`validDomains`) | Your SharePoint Online host | SharePoint admin center |
| `https://contoso.com/reguflow*` (`developer` URLs) | Real, reachable website / privacy / terms URLs | Your intranet or public site |

The manifest's own root `id` is the app's published identity, not your tenant's — keep it as
committed unless you are forking ReguFlow into a separate Teams app, in which case generate a new
one with `uuidgen`.

`${TEAMS_ENV_ID}` and `${TEAMS_APP_ID}` each appear in more than one tab URL; the renderer replaces
all occurrences.

---

## 8. Smoke tests

Run these in order after deployment. Each one confirms a specific layer.

### 8.1 SharePoint layer

`Deploy-ReguFlow.ps1` self-verifies (every contract column present, no unexpected Audit Log
writer) and exits non-zero if either check fails. To confirm by hand:

```powershell
Connect-PnPOnline -Url <site> -Interactive -ClientId <appId>

# 1. Five containers exist, with versioning and unique permissions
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

# 6. The five role groups are unified, private, guest-free and owned
./New-ReguFlowGroups.ps1 -SiteUrl <site> -ClientId <appId> -VerifyOnly
```

**Expected result of check 4 on the Audit Log:** `ReguFlow Directors` = Read, `ReguFlow Associates`
= Read, the service account = `ReguFlow Audit Writer`, `ReguFlow Administrators` = Full Control, and
neither `ReguFlow Reviewers` nor `ReguFlow Executives` present at all. On the first run the person
who ran the deployment may also hold a direct Full Control binding — an artifact of breaking
inheritance without copying assignments — which the script reports and exempts because a site
collection administrator holds that access regardless of any ACL.

Expected index counts: **8** on Document Registry (the two email shadows are indexed), 5 on Review
Assignments, 5 on Audit Log (`DocumentIDText` is indexed), 2 on System State, 2 on eCTD Documents.
Expected views: `All Documents`, `My Documents`, `Overdue`, `Pending Review` on the registry;
`All Assignments`, `My Reviews` on assignments; `All Events` on the audit log; `All State` on
System State; `All Documents` on the library.

### 8.2 Flow layer

| Flow | Smoke test | Expected |
|---|---|---|
| `AuditLogger` | Change `DueDate` on one registry item | One `DueDateChange` row, `ActorUser` = you (not the service account), `EventTimestamp` = the version's `Modified`, `DocumentIDText` populated. A `SystemState` row `AuditedVersion\|<itemId>` appears or advances. |
| `AuditLogger` — coalesced writes | Change `DueDate`, then within 30 seconds change `Owner` | **Both** rows are written, each attributed to its own version's editor. This is the finding that motivated the version walk; one row, or none, means the walk is broken. |
| `AuditLogger` — server-side reset | Set `EscalationLevel` to 2 on a document, then set `Status` to `Approved` **directly in the SharePoint list**, bypassing the app | `EscalationLevel` returns to 0, and **no** audit row is written for it |
| `DocumentDeleted` | Delete a registry row that has no assignments | One `DocumentDeleted` audit row naming the `DocumentID` in `DocumentIDText`, within a minute |
| `DocumentApproval` | Set a document with a Reviewer (not the Owner), a ReviewDueDate and a document link to `In Review` | An `RA-YYYY-NNNN` row appears; the reviewer receives a review-request card and an approval in their Approvals hub. Re-save the item: **no second** assignment or approval. |
| `DocumentApproval` — self review | Set a document whose Reviewer equals its Owner to `In Review` directly in SharePoint | The owner *and* the director are notified, no assignment is created, the run terminates. This is `reviewerIsNotOwner` (D-17) enforced where the app cannot reach. |
| `DocumentApproval` — write order | Approve a review, then inspect the assignment and the registry | The assignment is `Complete` / `Approved` **before** the registry moves to `QC Pending`. If the registry write fails, the director gets a card saying the approval is recorded and the status is not. |
| `ModuleCompletion` | Approve the last open document in a module | One celebration card in the Regulatory Affairs channel, and a `ModuleCompletionPosted\|<module>` row in System State. Edit any document in that module again: **no second** card. |
| `DailyReminder` | Trigger manually, or wait for 08:00 ET | One card per owner listing all their due/overdue documents — not one card per document. `EscalationLevel` and `LastReminderSent` stamped. The `Heartbeat\|DailyReminder` row's `UpdatedAt` is now. Run it again the same day: sends nothing, heartbeat still refreshes. |
| `DailyReminder` — unreachable owner | Trigger with an owner who has no Teams presence | The owner card fails, **the tier 2 and tier 3 channels still fire**, and IT gets a partial-failure email |
| `Escalation` | `POST` a valid payload with a tenant-authenticated identity in `allowedCallerUpns` | `200` with a JSON body listing `tierName`, `managerResolved`, `notificationCount` and every notification sent |
| `Escalation` — unauthenticated | `POST` with no claim header, or from an identity not in the allowlist | `401`, nothing sent. If this returns `200`, the trigger is anonymous — stop and fix [§4.5](#45-turn-the-flows-on-in-this-order). |
| `FlowHealthMonitor` | Age the `Heartbeat\|DailyReminder` row's `StateValue` past 26 hours, then past 72 | 26h: a quiet early-warning card to IT. 72h: high-importance email to IT admins, cc the director, plus a Teams card. Delete the row entirely: the read succeeds and returns nothing, which resolves to the 1900 sentinel and trips the same stale alert — a missing heartbeat reads as a dead flow, by design. |
| `FlowHealthMonitor` — blindness | Break the SharePoint connection, or point `systemStateList` at a list that does not exist | IT gets an email saying **the monitor is blind**, stating explicitly that this is not a report that the reminder failed, and the run terminates `Failed` |

### 8.3 Canvas app layer

| Check | Expected |
|---|---|
| Open the app as a Regulatory Director | Dashboard, Registry, Review and Admin all reachable from the rail |
| Open as an Executive | Only Dashboard, and **no document-level detail** on it — no top-overdue table of named owners |
| Open as a Document Reviewer | Bootstrap forwards to the Review board, and the board is populated by a server-side filter on `ReviewerEmailText` |
| Role could not be confirmed | Put a test user in a large group so `ListGroupMembers` returns a full page without them; the Dashboard shows the "role could not be confirmed" notice rather than silently demoting them |
| Scorecard against the seed data | Overall 64%, Module 1 100%, Module 2 33%, Module 3 62%, Module 4 88%, Module 5 45% |
| Critical path | Module 2 raises the alert, Module 5 does not |
| An empty module | Hatched bar reading `N/A`, never 0% and never 100% |
| A ready document with a past due date | Renders "Complete", never "Overdue" |
| Move panel on a Kanban card | Only transitions that exist in the contract *and* are allowed for that role; failing guards disable the button and show the reason, including `reviewerIsNotOwner` |
| Truncation banner | Must not appear. It is detected empirically, so if it appears the numbers on screen really are over a truncated set. |
| Admin → CSV export | Downloads the loaded, filtered audit rows as RFC 4180 CSV, with any cell starting `= + - @` prefixed so a spreadsheet cannot evaluate it |

### 8.4 Teams layer

1. The personal app opens the canvas app with no Power Apps chrome (`hidenavbar=true`) and no
   perpetual spinner (`showLoadingIndicator: false`).
2. Adding the tab to the Regulatory Affairs channel runs the configuration page and stores a
   content URL.
3. An adaptive card posted by `DailyReminder` renders in the channel and its deep link opens the
   registry.
4. Create a document whose name contains `**bold**`, `[link](https://contoso.com)` and `<b>` and
   let it go overdue. The card must show those characters **literally** — Teams renders card text
   as Markdown, and the escaping is what stops a document name injecting a link into a card the
   director trusts.

---

## 9. Rollback

Rollback is per layer, in the reverse of the deployment order. Nothing here is a single
transaction, so roll back the layer that is broken rather than everything.

### 9.1 Teams

- **Pilot / sideload:** Teams → Apps → Manage your apps → ReguFlow → **Remove**.
- **Tenant-wide:** Teams admin center → Manage apps → ReguFlow → set **Status: Blocked**, or delete
  the app. Existing tabs stop resolving.
- **To roll back a version:** rebuild from the previous manifest template (`version` bumped down is
  not accepted — bump *forward* to a corrected version) and **Update** the existing row. Never
  change `id`.

### 9.2 Canvas app

Power Apps keeps every published version. Maker portal → Apps → ReguFlow → **Details → Versions**
→ **Restore** the previous version. This is the fastest rollback in the system and needs no
re-import.

### 9.3 Flows

- **Immediate:** turn the offending flow **Off** in the maker portal. The system degrades
  gracefully by design — PRD §8.3: if a flow fails, manual status updates in SharePoint still work.
  What you lose per flow:

  | Flow off | What stops |
  |---|---|
  | `AuditLogger` | Changes are not recorded; the email shadows stop being maintained, so newly assigned reviewers do not see their documents; the server-side `EscalationLevel` reset stops. Unacceptable for more than a short window. |
  | `DocumentDeleted` | Registry deletions become invisible — the failure mode D-16 exists to close |
  | `DocumentApproval` | `In Review` never routes to a reviewer |
  | `ModuleCompletion` | No celebration cards |
  | `DailyReminder` | No reminders, no escalation — **and the heartbeat goes stale, which is exactly what `FlowHealthMonitor` will report.** Expect the alert. |
  | `Escalation` | The single-document endpoint stops answering. Nothing else depends on it. |
  | `FlowHealthMonitor` | You lose the dead man's switch, and nothing watches that. |

- **Version rollback:** flows keep no built-in version history in an unmanaged solution. Re-import
  the previous `ReguFlow.zip` solution package, or re-import the individual `*.flow.json` from a
  known-good commit.
- **After any flow rollback**, re-verify the connection references bind to the service account
  ([§4.3](#43-rebinding-connection-references)) and that the `Escalation` trigger is still
  tenant-authenticated.

### 9.4 SharePoint

There is **no supported rollback of the PnP template** — re-applying an older template updates
columns forward, it does not remove new ones. Options, in increasing severity:

1. **Repair drift** by re-running the scripts. This is the intended path: every script diffs
   current state and applies only the delta.
2. **Remove a specific grant** by editing `contracts/reguflow.contract.json` and re-running
   `Set-ReguFlowPermissions.ps1`, which converges each list's ACL on the contract and removes every
   principal the contract does not name.
3. **Full teardown — dev and test only:**

```powershell
./Remove-ReguFlow.ps1 `
    -SiteUrl         https://contoso.sharepoint.com/sites/ReguFlowDev `
    -ExpectedSiteUrl https://contoso.sharepoint.com/sites/ReguFlowDev `
    -WhatIf

./Remove-ReguFlow.ps1 `
    -SiteUrl         https://contoso.sharepoint.com/sites/ReguFlowDev `
    -ExpectedSiteUrl https://contoso.sharepoint.com/sites/ReguFlowDev `
    -ClientId        <appId> `
    -IUnderstandThisDeletesData
```

`Remove-ReguFlow.ps1` is deliberately hard to run, and two of its gates exist because
`-Confirm:$false` on a `ConfirmImpact = 'High'` script is one keystroke away from destroying a
seven-year compliance record with no prompt at all:

| Gate | Behaviour |
|---|---|
| `-ExpectedSiteUrl` | **Required.** The script refuses to run unless it is supplied *and* matches `-SiteUrl` after trailing-slash normalisation. It cannot be satisfied by a habit; you have to type the target twice. |
| `-IUnderstandThisDeletesData` | Required before anything is removed. |
| `-AuditLogItemThreshold` (default 25) | The Audit Log's item count is read first. Over the threshold, the script stops and names the number, and only `-IAcceptAuditLogDestruction` gets past it. |
| `-PermanentlyDelete` | Without it, lists are **recycled** and recoverable from the site recycle bin. |
| `-RemoveSharePointGroups` / `-RemoveRoleDefinitions` | Without them, groups and the two custom role definitions survive the teardown. |

Deletion runs in reverse provisioning order, because SharePoint will not delete a list that is
still the target of an enforced lookup relationship.

**Do not run `Remove-ReguFlow.ps1` against production.** For accidental deletion of a list in
production, recover from the site recycle bin (93 days) or open a Microsoft support case for a
site-collection restore. See [`operations.md`](operations.md#7-backup-and-restore).
