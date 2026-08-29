# 0009 — Audit log integrity over role convenience

*Source: `contracts/DEVIATIONS.md` D-03 and D-04. Departs from `REGUFLOW-PRD.md` §3.1.*

## Context

The PRD contradicts itself about the Audit Log.

- §3.1 grants `Regulatory-Directors` **Full Control on all lists**, and grants `Executives` **Read**
  on the Audit Log.
- §8.1 requires that "the Audit Log list is write-only via Power Automate; **no user has direct edit
  access**."

Both cannot be true. Separately, §6.1 defines the executive experience as "a single-page scorecard
showing submission readiness **without document-level detail**" — and the audit log is the most
document-level surface in the system.

The Audit Log is a 7-year compliance record for a regulatory submission. It also doubles as a
per-user activity record: who missed which deadline, and how often.

## Decision

The integrity requirement wins over the RBAC table.

- **Regulatory Directors get Read, not Full Control, on the Audit Log** (D-03). They keep Full
  Control on Document Registry, Review Assignments and the eCTD Documents library, which is all any
  described workflow needs.
- **Executives lose Audit Log access entirely** (D-04). Read on Document Registry only.

The write model is built from three parts rather than a list setting, because SharePoint has no
append-only flag:

1. A custom role definition `ReguFlow Audit Writer` granting `ViewListItems`, `AddListItems`,
   `ViewFormPages`, `ViewPages`, `Open`, `UseRemoteAPIs` — and deliberately **not**
   `EditListItems` or `DeleteListItems`.
2. Exactly one holder of that role: the `svc-reguflow` service account. Under contract 2.0.0 three
   flows write rows as that account — `AuditLogger`, `DocumentApproval` (the `ReviewSubmitted`
   rows) and `DocumentDeleted`. `ModuleCompletion` no longer writes to this list at all; its
   completion marker moved to `ReguFlow System State`, because a bookkeeping row that claimed to be
   a status change had no business in a regulatory record (ADR
   [0011](0011-system-state-as-a-separate-list.md)).
3. Verification rather than assumption: `Set-ReguFlowPermissions.ps1` enumerates every principal
   with write access after applying grants and **fails** on anything unexpected.

## Consequences

**Good.**
- An audit trail the most senior operational user cannot edit is actually an audit trail.
- Removing executive access closes a performance-surveillance side effect nobody asked for and
  aligns the executive experience with the scope §6.1 already stated.
- The lookup from Audit Log to Document Registry uses `relationshipDeleteBehavior: "None"`, so the
  record survives deletion of the thing it describes. Surviving is not the same as remaining
  legible: a Lookup resolves by join and renders blank once its target is gone, which is why
  contract 2.0.0 adds the required, indexed `DocumentIDText` column carrying the same identifier
  denormalised at write time, and why `DocumentDeleted.flow.json` records the deletion itself
  (D-16).

**Bad, and accepted.**
- **`ITAdmins` retain Full Control on the Audit Log.** This is a break-glass administrative
  exception rather than an application path. `Set-ReguFlowPermissions.ps1` reports it loudly on
  every run; remove `ITAdmins` from that grant in the contract if your compliance posture forbids it.
- **Site collection administrators always retain full control**, regardless of any ACL. This is a
  SharePoint invariant no application-level control can close. The compensating control is the
  tenant's own Microsoft 365 unified audit log.
- A director who needs a row corrected cannot correct it. That is the point, but it will be raised.
  Corrections are made by adding a new row, not by editing an old one.
- The system now differs from the PRD's RBAC table in two visible cells, which anyone comparing the
  two documents will notice. That is why D-03 and D-04 exist and why they are cross-referenced from
  the contract's `roles[].notes`.

## Status

Accepted.
