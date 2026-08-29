# ReguFlow

[![CI](https://github.com/ORG/REPO/actions/workflows/ci.yml/badge.svg)](https://github.com/ORG/REPO/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/engine%20tests-415-informational)](docs/testing.md)
[![Contract](https://img.shields.io/badge/contract-v2.0.0-informational)](contracts/reguflow.contract.json)

> The badge URLs above point at `ORG/REPO`. This clone has no git remote configured; replace
> `ORG/REPO` with the real owner and repository name once one exists. The workflow file itself is
> `.github/workflows/ci.yml`.

ReguFlow is a regulatory submission readiness tracker for an FDA eCTD filing, built entirely on
Microsoft 365: SharePoint Online lists hold the data, a Power Apps canvas app is the interface,
Power Automate runs the reminders and approvals, and the whole thing is delivered as a Microsoft
Teams tab. It tracks every submission document from `Draft` through `Submitted`, computes a live
readiness scorecard by eCTD module, escalates overdue work automatically, and writes an
append-only audit trail.

This repository is the complete, versioned source for that system plus an executable
specification of its business rules. It has never been deployed. See
[What this repo is and is not](#what-this-repo-is-and-is-not).

---

## The problem

A single eCTD submission is 200–500 documents spread across Modules 1 to 5, each with an owner, a
reviewer, a due date, a status, and a review history. Today that state lives in a spreadsheet and
in email:

- **Status is stale by construction.** The spreadsheet is only as current as the last person who
  remembered to update it. Answering "is Module 3 ready?" means asking six people and waiting.
- **Nothing escalates on its own.** A document that slips its due date stays silently late until
  somebody notices it in a weekly status meeting — the PRD baseline is *days* of escalation lag,
  done by hand.
- **There is no audit trail.** Who changed the owner of `REG-2026-0061`, when, and from whom? A
  spreadsheet's revision history is not a compliance record, and clinical record retention runs
  seven years.
- **Readiness is a meeting, not a number.** Leadership gets a percentage that somebody computed by
  hand the night before.

ReguFlow replaces all four with structured data, scheduled automation, and a scorecard that
recomputes from the registry every 30 seconds.

---

## Architecture

```mermaid
flowchart TB
    subgraph teams["Microsoft Teams"]
        tab["ReguFlow tab - personal app and Regulatory Affairs channel tab"]
        cards["Adaptive cards - reminder, review request, escalation, celebration"]
    end

    subgraph app["Power Apps canvas app - runs as the signed-in user"]
        dash["Dashboard - readiness gauge, module bars, critical path, top 5 overdue"]
        reg["Registry - search, filter, detail panel, status change"]
        rev["Review - select-then-move Kanban board"]
        adm["Admin - audit viewer, CSV export, programme target"]
    end

    subgraph sp["SharePoint Online - system of record"]
        dr["List: Document Registry"]
        ra["List: Review Assignments"]
        al["List: Audit Log - append only"]
        ss["List: ReguFlow System State - flow coordination"]
        lib["Library: eCTD Documents"]
    end

    subgraph pa["Power Automate - runs as the ReguFlow service account"]
        f1["DailyReminder - 08:00 ET recurrence"]
        f2["DocumentApproval - item created or modified"]
        f3["ModuleCompletion - item created or modified"]
        f4["AuditLogger - item created or modified"]
        f5["Escalation - authenticated HTTP request"]
        f6["FlowHealthMonitor - 09:30 ET recurrence"]
        f7["DocumentDeleted - item deleted"]
    end

    tab --> dash
    tab --> reg
    tab --> rev
    tab --> adm

    reg -->|read and write| dr
    rev -->|read and write| dr
    rev --> ra
    adm -->|read only| al
    dash --> dr
    reg --> lib

    dr -->|item created or modified| f2
    dr -->|item created or modified| f3
    dr -->|item created or modified| f4
    dr -->|item deleted| f7

    f1 -->|read due and overdue| dr
    f1 -->|write EscalationLevel and LastReminderSent| dr
    f1 -->|write heartbeat| ss
    f2 -->|write Status and Comments| dr
    f2 -->|create and complete assignment| ra
    f2 -->|ReviewSubmitted row| al
    f3 -->|read and claim completion marker| ss
    f4 -->|one row per changed field| al
    f4 -->|read and advance audit watermark| ss
    f4 -->|shadow emails and EscalationLevel reset| dr
    f7 -->|DocumentDeleted row| al

    f1 --> cards
    f2 --> cards
    f3 --> cards
    f5 --> cards
    f6 -->|read heartbeat| ss
    f6 --> cards
```

The data flow in one sentence: users act in the canvas app, the app writes to SharePoint,
SharePoint item events trigger Power Automate, and Power Automate writes back to SharePoint and
pushes adaptive cards into Teams. Every rule those layers apply — the status machine, the
readiness maths, the escalation tiers, the colour bands — is declared once in
[`contracts/reguflow.contract.json`](contracts/reguflow.contract.json).

Deeper treatment: [`docs/architecture.md`](docs/architecture.md).

---

## Repository map

| Path | What lives there | Who consumes it |
|---|---|---|
| `contracts/` | `reguflow.contract.json` — the canonical schema (four lists and one library), status machine, RBAC matrix, scoring rules, escalation tiers, auditing block, limits. `DEVIATIONS.md` — the eighteen documented departures from the PRD, D-01 through D-18. | Every other directory. The PnP scripts read it at run time; the engine loads and validates it at import; `tools/validate` diffs the artifacts against it. |
| `infra/sharepoint/` | PnP provisioning template plus six PowerShell scripts and one shared module that create the lists, indexes, Entra role groups and permissions. | Whoever provisions the tenant. Run once per environment, re-run to repair drift. |
| `src/flows/` | Seven Power Automate flow definitions in Logic Apps solution shape, four Adaptive Card reference payloads, and the connection reference manifest (six connections, all Standard tier). | Power Platform solution import. |
| `src/powerapps/` | Canvas app source in `pac canvas` unpacked layout — `App.fx.yaml`, four screens, five components, six data source descriptors and the connection descriptor. | `pac canvas pack`, and human review as text. |
| `src/teams/` | Teams manifest **template** (`v1.17`, tenant identifiers as `${TEAMS_*}` tokens), the two icons, and `build-package.sh`, which renders the template and refuses to build on an unresolved token. | Teams sideload or admin-center upload. |
| `engine/` | The TypeScript rules engine: eleven modules and 415 tests. The executable specification of the business logic. | CI (`npm test`), `tools/validate`, and any engineer arguing about a rule without a tenant. |
| `data/seed/` | 140 registry rows, 129 review assignments, 15 users, 2 system-state rows. Synthetic, internally consistent, anchored to a fixed reference date of 2026-08-28. | `Import-SampleData.ps1`, the prototype, and the UAT script. |
| `prototype/` | `index.html` — one self-contained file rendering all four screens from the seed data. No network requests. | Stakeholders reviewing the design without a tenant. |
| `tools/validate/` | The contract-conformance validator: ten checks over the whole tree, run by `npm run validate`. | CI, and anyone changing the contract. |
| `docs/` | This documentation set, including `docs/decisions/` (ADRs) and `docs/review-findings.md` (what the adversarial review found and what happened to each finding). | Everyone. |
| `.github/workflows/` | `ci.yml` — typecheck, tests, a test-count floor, cross-artifact validation, PowerShell parse and PSScriptAnalyzer, and offline schema gates. | GitHub Actions. |
| `LICENSE` | Proprietary, all rights reserved. The repository is readable; nothing is licensed. | Anyone who found this repository. |
| `REGUFLOW-PRD.md` | The original requirements document. Historical input, not the source of truth — the contract is. | Reviewers checking traceability. |

---

## Quick start

### Prerequisites

| Requirement | Version / detail |
|---|---|
| Microsoft 365 tenant | With SharePoint Online and Microsoft Teams |
| Power Platform environment | Where the canvas app and the seven flows are imported |
| PowerShell | **7.0 or later** (`pwsh`). Windows PowerShell 5.1 is not supported. |
| PnP.PowerShell | **2.2 or later** — `Install-Module PnP.PowerShell -MinimumVersion 2.2.0 -Scope CurrentUser` |
| Entra app registration | For interactive PnP sign-in, with SharePoint delegated `AllSites.FullControl`; Graph `Group.ReadWrite.All` and `Directory.ReadWrite.All` if `New-ReguFlowGroups.ps1` is to create or remediate the five role groups |
| Power Platform CLI (`pac`) | For `pac canvas pack` and `pac solution import` |
| Node.js | **22 or later** (`package.json` sets `engines.node >= 22`) |
| `zip` / `unzip` | Used by `src/teams/build-package.sh` |
| Roles | Site collection administrator on the target site; a directory role that can manage groups for the role-group step; SharePoint Administrator for the guest-sharing step; Teams administrator for tenant-wide app upload |
| Accounts | Five Entra groups (`Regulatory-Directors`, `Regulatory-Associates`, `Document-Reviewers`, `Executives`, `IT-Admins`) — Microsoft 365 (unified), private, guest-free — and one service account for the flows |

### Deploy sequence

Run these in order. Every step is idempotent and every SharePoint step supports `-WhatIf`.

```bash
# 0. Verify the source before touching a tenant.
npm install
npm test          # 415 engine tests
npm run typecheck # tsc --noEmit, strict
npm run validate  # ten contract-conformance checks across all artifacts
```

```powershell
# 1. Dry run the SharePoint provisioning. Connects, schema-validates, changes nothing.
cd infra/sharepoint/scripts
./Deploy-ReguFlow.ps1 `
    -SiteUrl  https://contoso.sharepoint.com/sites/RegulatoryAffairs `
    -TenantId contoso.onmicrosoft.com `
    -ClientId 00000000-0000-0000-0000-000000000000 `
    -WhatIf

# 2. Provision for real. This applies the PnP template, then chains
#    Add-ReguFlowIndexes.ps1, New-ReguFlowGroups.ps1, Set-ReguFlowPermissions.ps1
#    and Import-SampleData.ps1, in that order.
#    -GroupOwner creates any missing role group private and guest-free; without it
#    the groups are verified, not created. Always pass -SkipSampleData outside a
#    demo or dev environment.
./Deploy-ReguFlow.ps1 `
    -SiteUrl           https://contoso.sharepoint.com/sites/RegulatoryAffairs `
    -TenantId          contoso.onmicrosoft.com `
    -ClientId          00000000-0000-0000-0000-000000000000 `
    -ServiceAccountUpn svc-reguflow@contoso.com `
    -GroupOwner        regops.lead@contoso.com,it.admin@contoso.com `
    -SkipSampleData

# 3. Manual step the template cannot perform - guest sharing is tenant-scoped.
#    Requires SharePoint Administrator.
Connect-PnPOnline -Url https://contoso-admin.sharepoint.com -Interactive -ClientId 00000000-0000-0000-0000-000000000000
Set-PnPTenantSite -Identity https://contoso.sharepoint.com/sites/RegulatoryAffairs -SharingCapability Disabled
```

```bash
# 4. Create the six connection references from src/flows/connections.reference.json,
#    all authenticated as the service account, then pack and import the flows.
pac solution pack --zipfile ReguFlow.zip --folder ./ReguFlow --packagetype Unmanaged
pac solution import --path ReguFlow.zip

# 5. Pack and import the canvas app. NOTE: pac canvas pack needs CanvasManifest.json
#    and Entropy/, which only pac canvas unpack can produce and which are deliberately
#    not committed. See docs/deployment.md for the one-time bootstrap.
pac canvas pack --sources src/powerapps/Source --msapp ReguFlow.msapp

# 6. Render the Teams manifest from the environment and build the package. The
#    script fails if any ${TEAMS_*} token is still unresolved.
TEAMS_ENV_ID=... TEAMS_APP_ID=... TEAMS_TENANT_ID=... TEAMS_SSO_CLIENT_ID=... \
  ./src/teams/build-package.sh   # produces src/teams/ReguFlow.zip
```

Environment-specific values (site URL, tenant domain, director and IT email addresses, Teams
group and channel IDs, the Escalation caller allowlist, environment and app GUIDs) must be
replaced before step 4. They are collected into a single table in
[`docs/deployment.md`](docs/deployment.md#7-environment-specific-values).

---

## Tests and validation

```bash
npm test          # vitest run - 415 tests across 11 files in engine/tests/
npm run test:watch
npm run typecheck # tsc --noEmit with strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
npm run build     # emits dist/ (gitignored)
npm run validate  # tsx tools/validate/index.ts - ten checks, artifact conformance to the contract
```

`npm run validate` runs ten checks in order — `contract`, `sharepoint`, `flows`, `powerapps`,
`seed`, `engine`, `prototype`, `permissions`, `teams`, `hygiene` — and exits non-zero on any
error. The `hygiene` check scans documentation as well as code, so a stray literal GUID or a
non-placeholder domain in prose fails the build.

Offline checks that need no tenant and no Node:

```bash
# Teams manifest and flow definitions parse
for f in src/flows/*.json src/flows/adaptive-cards/*.json src/teams/manifest.json; do
  node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" || echo "INVALID: $f"
done

# PnP template is well-formed XML
python3 -c "import xml.dom.minidom; xml.dom.minidom.parse('infra/sharepoint/templates/reguflow-provisioning.xml')"

# PowerShell parses
pwsh -NoProfile -Command '
  $e=$null; Get-ChildItem infra/sharepoint/scripts -Include *.ps1,*.psm1 -Recurse | ForEach-Object {
    [System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$null,[ref]$e) > $null
    if ($e.Count) { throw "$($_.Name): $($e[0].Message)" }
  }; "OK"'
```

The full picture of what is tested, what is not, and the UAT script is in
[`docs/testing.md`](docs/testing.md).

---

## Try it without a tenant

```bash
open prototype/index.html            # macOS
xdg-open prototype/index.html        # Linux
start prototype\index.html           # Windows
```

`prototype/index.html` is a single self-contained file — no build, no server, no install, and
**zero network requests**. It renders all four screens (Dashboard, Registry, Review, Admin) from
the committed seed data, with working navigation, filters, search, a detail panel, and a role
switcher. Every percentage, count, colour band, escalation tier and alert is computed in the
browser using the contract's formulas; the Admin screen runs twenty conformance checks on every
page load and shows the results.

Everything is evaluated as of the seed's fixed reference date, **2026-08-28**, so the data tells
the same story whenever you open it. What you should see:

| Scope | Ready / total | Rounded | Gauge zone |
|---|---|---|---|
| Overall | 90 / 140 | 64% | yellow |
| Module 1 | 18 / 18 | 100% | green |
| Module 2 | 4 / 12 | 33% | red |
| Module 3 | 28 / 45 | 62% | yellow |
| Module 4 | 22 / 25 | 88% | green |
| Module 5 | 18 / 40 | 45% | red |

Two things worth checking during a design review: Module 2 raises a critical-path alert and
Module 5 does not (both are under 50% readiness, but only Module 2 is inside the 30-day window,
and the contract requires both conditions); and the 90 ready documents all have due dates in the
past yet render as "Complete", never "Overdue".

The prototype is a mock-up. Nothing writes, nothing authenticates, and the role switcher is a
demonstration of screen visibility — not a security control.

---

## Status, licensing and cost

**Status.** Source for all four PRD phases exists — SharePoint provisioning, canvas app, seven
flows, Teams package — plus a rules engine, a seed dataset, and a clickable prototype. None of it
has been executed against a Microsoft 365 tenant. The only things that have actually run are the
415 engine tests, the TypeScript compiler, the ten validator checks, and the offline parse checks
above. The system has, however, been adversarially reviewed; what that review found and what was
done about each finding is in [`docs/review-findings.md`](docs/review-findings.md).

**Repository licensing.** The root [`LICENSE`](LICENSE) is proprietary and all rights reserved:
the source is readable here, and **no licence to use, copy, modify or distribute it is granted**.
This is source-available, not open source. `package.json` correspondingly declares
`"private": true` and `"license": "UNLICENSED"`.

**Placeholders.** Every company name, domain, host, mailbox and identifier in this repository is a
placeholder: `Contoso Therapeutics`, `contoso.com`, `contoso.sharepoint.com`. No real
organisation, person, submission or tenant is described, and the `hygiene` validator check fails
the build if any other domain or a literal tenant GUID appears in a shipped artifact.

**Platform licensing** (PRD §9, cost control, and §11 risk 3):

| Who | Licence |
|---|---|
| Regulatory Director, Regulatory Associates | Power Apps per-user plan, roughly $20/user/month |
| Document Reviewers, Executives | Seeded Power Apps licence included with M365 E3/E5 |
| The `svc-reguflow` service account | Seeded licence — every connection it uses is Standard tier |

All six connection references in `src/flows/connections.reference.json` are **Standard tier**, and
the canvas app uses only Standard connectors (SharePoint, Office 365 Users, Office 365 Groups).
There is no premium dependency anywhere in the system. The dead man's switch used to be the one
exception — it polled the premium Power Automate Management connector for run history — and it is
now a heartbeat row in the `ReguFlow System State` list that `DailyReminder` stamps and
`FlowHealthMonitor` reads. That closed the one contradiction in the cost story: the flow whose
entire job was to notice that something had stopped working was the flow that needed a premium
licence to run.

No Azure resources are provisioned. PRD §10 targets total monthly platform cost under $100.

**Success metrics** the system is meant to move (PRD §10): document tracking wholly inside
ReguFlow rather than spreadsheets and email; time to find a document's status from 15+ minutes to
under 30 seconds; escalation lag from days to under 48 hours, automated; readiness from a weekly
meeting to a real-time scorecard.

---

## What this repo is and is not

**It is** the complete, versioned source for a Power Platform solution — every list column, every
permission grant, every flow action, every Power Fx formula, reviewable as text in a diff. And it
is an executable specification of the business rules: the TypeScript engine in `engine/` implements
the same status machine, readiness maths, escalation tiers, audit diff and colour bands that the
low-code artifacts implement, with 415 tests over the edge cases that matter — daylight-saving
transitions, tier boundaries to the minute, rounding at 49.5%, escalation idempotency, and a proof
that no registry shape can make the scorecard divide by zero.

**It is not a deployed application.** Nothing here has run against a live tenant. There is no
SharePoint site, no imported solution, no `.msapp`, no Teams app registration. The Teams manifest
ships as a template whose tenant identifiers are `${TEAMS_*}` tokens, and the defaults in the flow
definitions are placeholders that will not resolve.

**It is not runnable without a tenant.** The PowerShell scripts need SharePoint Online, the flows
need a Power Platform environment, the canvas app needs `pac` and an environment to bootstrap
`CanvasManifest.json` against. What *is* runnable offline: `npm test`, `npm run typecheck`,
`npm run validate`, the parse checks, and `prototype/index.html`.

**It is not the PRD.** Where `REGUFLOW-PRD.md` and `contracts/reguflow.contract.json` disagree,
the contract wins, and every disagreement is written down in `contracts/DEVIATIONS.md` with a
reason. Eighteen of them, D-01 through D-18.

---

## Documentation

| Document | What it covers |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | The four PRD architecture decisions and whether they held; layer-by-layer design; why business logic is deliberately duplicated; the contract-driven build and the ten validator checks; sequence diagrams for the three main journeys |
| [`docs/deployment.md`](docs/deployment.md) | The full runbook — ordered commands, the role-group step, the `pac canvas pack` bootstrap, the Teams token workflow, the environment-value replacement table, smoke tests, rollback and the teardown gates |
| [`docs/security.md`](docs/security.md) | The RBAC matrix as implemented, audit log integrity, the service account model, guest access, data classification, and the honest limitations — assertion by assertion against the current code |
| [`docs/operations.md`](docs/operations.md) | Day-two operations — the heartbeat dead man's switch, the failure playbook, the 5000-item threshold, connection expiry, 7-year retention and export, backup and restore |
| [`docs/testing.md`](docs/testing.md) | What the 415 tests cover, what the mutation-testing pass proved about them, what they cannot cover; what `tools/validate`'s ten checks enforce; the numbered UAT script; how to measure the PRD §6.3 performance targets |
| [`docs/review-findings.md`](docs/review-findings.md) | The adversarial review: every finding by severity, how it was resolved, and which ones remain open as accepted limitations |
| [`docs/decisions/`](docs/decisions/) | One ADR per significant choice |
| [`contracts/DEVIATIONS.md`](contracts/DEVIATIONS.md) | The eighteen deliberate departures from the PRD |
