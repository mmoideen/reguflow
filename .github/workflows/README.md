# CI

One workflow, `ci.yml`, runs on every push and pull request to `main`. It has
`permissions: contents: read` at the workflow level — nothing here writes to the
repository — and a `concurrency` group keyed on the ref, so a new push cancels
the run it superseded.

Three jobs run in parallel on `ubuntu-latest`.

## `verify` — types, tests and cross-artifact validation

Node 22 with the npm cache, then `npm ci`, `npm run typecheck`, `npm test` and
`npm run validate`.

`npm run validate` is the interesting one. `contracts/reguflow.contract.json` is
the single source of truth for this system, and every other artifact — the PnP
provisioning template, the six Power Automate definitions, the Power Fx canvas
source, the seed data, the prototype and the rules engine — is a projection of
it. The validator (`tools/validate/`) proves the projections still agree:

| check        | what it enforces |
| ------------ | ---------------- |
| `contract`   | Internal names are valid, unique and not SharePoint-reserved; every Lookup target is a real column that is indexed **and** unique; ≤ 20 indexes per list; the status machine has no dead guards, no unreachable states and no non-terminal dead ends; gauge zones tile 0–100 with no gap or overlap; escalation tiers ascend; role permissions and screens resolve. |
| `sharepoint` | Every contract list, library and column is provisioned, with matching type, Required, Indexed, EnforceUniqueValues, MaxLength/NumLines, choice values *and order*, default, DateTime format, UserSelectionMode, Lookup List/ShowField/RelationshipDeleteBehavior and AppendOnly. Field IDs are syntactically valid v4 GUIDs and unique. No view filters or sorts on an unindexed column. No field in the template that is absent from the contract. |
| `flows`      | Every flow parses; every `runAfter` resolves to a sibling action; no duplicate action names; every SharePoint column referenced in a write body, `$filter`, `$orderby` or `$select` is a contract column (connector suffixes stripped); every literal Choice value is legal; every `host.connectionName` is declared both in the flow and in `connections.reference.json`; the approval timeout matches `approvalFlow.timeoutIso8601`; the daily recurrence matches `escalation.scheduleCron` and timezone. Adaptive cards are `AdaptiveCard`, version ≤ 1.5, with a `body` array. |
| `powerapps`  | Every `.fx.yaml` parses; every SharePoint column reference resolves; `DocVersion` is used and no bare `Version` column is; every Status/module/role string literal is spelled exactly as the contract spells it; the transcribed transition table, role → screen map, gauge zone bounds and escalation tier thresholds match the contract as sets; no non-delegable `Search(`, ` in ` or `CountRows(dataSource)` in an executable formula. `DataSources/*.json` column metadata is compared to the contract column by column. |
| `seed`       | Every property is a contract column; every Choice value is legal; IDs match the contract regexes and are unique; DateOnly columns are `YYYY-MM-DD` and DateTime columns are full ISO-8601; required columns are non-null. Cross-file: assignment lookups resolve, every Owner/Reviewer/manager UPN resolves, the manager graph is acyclic, role keys are real. Semantics: `ApprovalDate` is set iff the status is ready, `EscalationLevel` is 0 in a ready status, `ReviewOutcome` is set iff `ReviewStatus` is `Complete`. |
| `engine`     | Loads the rules engine and scores the real seed data, then asserts the computed escalation tier for every document is ≥ its stored `EscalationLevel` (the stored level records what was already sent) and that no ready document is banded overdue. Prints the computed overall and per-module readiness so a human can eyeball it. |
| `prototype`  | `prototype/index.html` loads nothing over the network; its inlined `REGISTRY`, `ASSIGNMENTS` and `USERS` arrays are compared value-by-value with `data/seed/*.seed.json`; its transcribed gauge zones, tiers, statuses, modules and role screens match the contract; the status badge palette lands in the colour families PRD 6.2 specifies. |
| `hygiene`    | No `TODO`/`FIXME`/`XXX`/`PLACEHOLDER`/`<<`/lorem ipsum in code or config; no committed secrets; no real-looking tenant GUIDs, SharePoint hosts or email domains outside the documented placeholders; every JSON, YAML and XML file parses; `.gitignore` covers `node_modules/`, `dist/`, `*.msapp` and `.env`. |

Findings carry an `ERROR` or `WARN` severity. **Any `ERROR` fails the build;
`WARN`s are printed and do not.** Every finding names the file, the location,
what was expected and what was found. The job also uploads
`validation-report.json` (`npm run validate -- --json`) as a build artifact on
every run, pass or fail, so a failure can be triaged without re-running locally.

Run a single check locally by name:

```bash
npm run validate -- flows powerapps
npm run validate -- --json
```

## `powershell` — parse and lint

The deployment scripts talk to a live tenant, so CI never executes them. It
proves two things instead:

1. Every `.ps1` and `.psm1` parses, using
   `[System.Management.Automation.Language.Parser]::ParseFile`. Parse errors are
   emitted as GitHub annotations pinned to the file, line and column.
2. PSScriptAnalyzer runs over the repository at `Error` and `Warning` severity.
   **Errors fail the job; warnings are annotated and non-fatal.**
   `PSAvoidUsingWriteHost` and `PSUseSingularNouns` are excluded: deployment
   scripts write progress for a human watching a console, and `ReguFlow.Common`
   exports `Confirm-ReguFlowPrerequisites` and `Test-ReguFlowListExists`, which
   read correctly as English and would only get worse if renamed for a linter.

## `schema` — Microsoft-owned schemas

The three artifacts whose shape Microsoft defines:

1. **Teams manifest** — validated with Ajv against the exact schema URL the
   manifest itself declares in `$schema`. If that host is unreachable (retried
   three times with backoff), the step degrades to a required-property check and
   emits a warning rather than failing a build nobody here can fix.
2. **PnP provisioning template** — parsed, and its root element asserted to be
   the PnP 2022-09 `Provisioning` element.
3. **Adaptive cards** — every card parses, declares `type: "AdaptiveCard"`, has a
   `body` array, and uses a version Teams supports (≤ 1.5).

## Adding a check

Add a module to `tools/validate/checks/` exporting `id`, `title` and
`run(ctx, out)`, then register it in the `CHECKS` array in
`tools/validate/index.ts`. Push findings through `out.error(...)` /
`out.warn(...)` with `{ file, location, expected, actual }`, and use `out.note()`
for context worth printing even when the check passes.

Never weaken a check to make the build green. If a check fails, either the
contract is wrong or the artifact is — fix whichever one is, and let the
validator propagate the change everywhere else.
