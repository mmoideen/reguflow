# Architecture decision records

One record per significant choice. Every record uses the same four headings —
**Context**, **Decision**, **Consequences**, **Status** — and is short on purpose: an
ADR that nobody rereads has failed.

An ADR is never edited to change its decision. If a decision is reversed, add a new
record and mark the old one `Superseded by NNNN`.

| # | Title | Status | Source |
|---|---|---|---|
| [0001](0001-contract-as-source-of-truth.md) | Contract as the single source of truth | Accepted | This repository |
| [0002](0002-typescript-engine-as-executable-specification.md) | A TypeScript engine as the executable specification | Accepted | This repository |
| [0003](0003-sharepoint-lists-as-system-of-record.md) | SharePoint Lists as the system of record | Accepted | PRD §2.3 Decision 1 |
| [0004](0004-canvas-app-over-model-driven.md) | Canvas app over model-driven app | Accepted | PRD §2.3 Decision 2 |
| [0005](0005-power-automate-approvals-over-custom-code.md) | Power Automate approvals over custom code | Accepted | PRD §2.3 Decision 3 |
| [0006](0006-metadata-as-readiness-source-of-truth.md) | Document metadata as the readiness source of truth | Accepted | PRD §2.3 Decision 4 |
| [0007](0007-stateful-escalation-levels.md) | Stateful, idempotent escalation levels | Accepted | DEVIATIONS D-07 |
| [0008](0008-select-then-move-over-drag-and-drop.md) | Select-then-move instead of drag-and-drop | Accepted | DEVIATIONS D-06 |
| [0009](0009-audit-log-integrity-over-role-convenience.md) | Audit log integrity over role convenience | Accepted | DEVIATIONS D-03, D-04 |
| [0010](0010-external-dead-mans-switch.md) | The dead man's switch lives outside the flow it watches | Accepted; **mechanism superseded by 0012** | DEVIATIONS D-12, PRD §9 |
| [0011](0011-system-state-as-a-separate-list.md) | Flow coordination state lives in its own list, not the Audit Log | Accepted | DEVIATIONS D-14 |
| [0012](0012-heartbeat-over-run-history-polling.md) | The dead man's switch reads a heartbeat, not run history | Accepted | DEVIATIONS D-12, contract `escalation.deadMansSwitch` |
| [0013](0013-delegable-shadow-columns-for-person-fields.md) | Person columns carry an indexed text shadow | Accepted | DEVIATIONS D-13 |
| [0014](0014-server-side-escalation-reset.md) | The escalation reset is enforced server-side, in the Audit Logger | Accepted | Contract `statusMachine.escalationResetStatuses` |
| [0015](0015-assignment-before-registry-write-order.md) | The approval outcome is written before the registry status | Accepted | Contract `approvalFlow.writeOrder` |

Records 0011 through 0015 came out of the adversarial review that took the contract from 1.0.0 to
2.0.0. What that review found, and what happened to each finding, is in
[`../review-findings.md`](../review-findings.md).
