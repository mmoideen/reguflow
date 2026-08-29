# 0003 — SharePoint Lists as the system of record

*Source: `REGUFLOW-PRD.md` §2.3, Decision 1.*

## Context

ReguFlow needs structured storage for ~500 documents' worth of metadata, plus review assignments and
a 7-year audit trail. The obvious alternatives are Azure SQL, Cosmos DB, or Dataverse.

Contoso Therapeutics' constraint is not technical capacity. It is that the system must be deployable in under
two weeks, require no new vendor, no new infrastructure and no new operational skill, and be
maintainable by the SharePoint administrators who already exist.

## Decision

All structured data lives in SharePoint Lists on the existing tenant: three lists (Document
Registry, Review Assignments, Audit Log) and one document library (eCTD Documents). No external data
store of any kind.

> A fourth list, `ReguFlow System State`, was added in contract 2.0.0 for flow coordination state —
> not business data. It does not change this decision; it is a consequence of it, and the reasoning
> is in ADR [0011](0011-system-state-as-a-separate-list.md).

## Consequences

**Good.**
- Backups, permissions, retention and eDiscovery are handled by tooling Contoso Therapeutics already operates.
- Versioning is free and is load-bearing: it is what makes the append-only `Comments` column work
  and what `AuditLogger` and `ModuleCompletion` read to recover an item's previous state.
- No Azure resources, which keeps the platform cost inside the PRD §10 target of under $100/month.
- Entra group membership maps directly onto list permissions, so RBAC needs no application-level
  identity model.

**Bad, and engineered around rather than assumed away.**
- **The 5000-item view threshold is real.** Past it, a filter or sort on an unindexed column fails
  outright. Every column the contract marks `"indexed": true` is indexed by
  `Add-ReguFlowIndexes.ps1`, which also enforces SharePoint's hard limit of 20 indexes per list;
  every view filters on indexed columns only; and no view `Or`s two conditions together, because
  `Or` is not index-eligible. `DocumentName` is the one known-unindexed column in an active query
  path, and it is documented as such.
- **Power Apps delegation truncates silently at 2000 rows.** A non-delegable predicate does not
  error — it evaluates over the first N rows, which for a readiness scorecard means quietly
  reporting the wrong number. `Search()`, `in`, `CountRows()` and any predicate on a Person or
  Lookup column are therefore never delegated, and the scorecard raises a visible banner if its
  projection ever comes back at the limit.
- **ODATA filters have to be written for the index, not for readability.** The `DailyReminder`
  query leads with the indexed `DueDate` range clause because SharePoint cannot satisfy a negative
  operator (`ne 'Approved'`) from an index.
- **Some things SharePoint simply cannot express**, and each one becomes work elsewhere: there is
  no append-only list setting (integrity comes from a custom `ReguFlow Audit Writer` role that omits
  `EditListItems` and `DeleteListItems`), no way to scope edit rights by an arbitrary person column
  (ADR 0009's neighbour, DEVIATIONS D-09), and reserved field names (`Version`, `Created`, `Author`)
  that force the internal names `DocVersion`, `EventTimestamp` and `ActorUser`.
- **Site collection administrators always retain full control**, whatever the ACL says. No
  application-level control can close that; the compensating control is the tenant's own unified
  audit log.

The threshold is a growth problem rather than a launch problem: the contract expects ~500 documents.
The Audit Log is the list that will cross 5000 first, over seven years of retention.

## Status

Accepted.
