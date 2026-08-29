# 0011 — Flow coordination state lives in its own list, not the Audit Log

*Source: `contracts/DEVIATIONS.md` D-14. Adds a container `REGUFLOW-PRD.md` does not describe.*

## Context

Two flows need durable state that is not a business event:

- `ModuleCompletion` needs to know whether a module's celebration has already been posted, or it
  re-posts on every subsequent edit to any document in that module.
- `DailyReminder` needs to leave a mark proving it ran, so something outside it can notice when it
  stops (ADR [0012](0012-heartbeat-over-run-history-polling.md)).

`AuditLogger` later added a third: a per-item watermark recording the last version it successfully
audited, which is what lets it replay every unaudited transition rather than only the one a poll
happened to observe.

The PRD declares three lists and a library and no configuration list. So the only place to put this
state was the Audit Log, and an earlier build did exactly that: the module marker was an Audit Log
row with `Action = "StatusChange"`, `OldValue = ModuleIncomplete|<module>`,
`NewValue = ModuleCompletionPosted|<module>`.

That was wrong twice over.

**It corrupts the record.** The row claimed to be a status change and was not. An auditor
reconciling status history against the registry across a seven-year retention would have found
entries describing changes that never happened, written by the service account, with no explanation
available anywhere in the system. An audit log that contains synthetic rows is not an audit log; it
is a table that mostly contains audit rows.

**It does not work.** Reading the marker back meant filtering on the **unindexed** `NewValue`
column across a 90-day `EventTimestamp` window. At around a hundred audit rows a day that window
holds roughly nine thousand rows, and past SharePoint's 5000-item threshold the query is not slow —
it is refused. The action had no `Catch`, so the flow would have failed permanently and silently,
with nothing watching it. The 90-day window also meant the marker *expired*, so a module reopened
and re-approved after 90 days would have been celebrated again — narrower than D-11 claims.

## Decision

A fourth list, `ReguFlow System State`, with four columns: `StateKey` (Text, **required, indexed,
unique**), `StateValue` (Text), `UpdatedAt` (DateTime, required, indexed) and `UpdatedBy` (Text).

Keys are namespaced strings. Three shapes exist today:

| Key | Written by | Meaning |
|---|---|---|
| `ModuleCompletionPosted\|<module>` | `ModuleCompletion` | This module's celebration has been posted. Never expires. |
| `Heartbeat\|DailyReminder` | `DailyReminder` | The instant the last reminder run finished. |
| `AuditedVersion\|<itemId>` | `AuditLogger` | The `VersionId` of the last version successfully audited for that registry item. |

`StateKey` being unique and indexed is the whole design: every read is a single index-served
`StateKey eq '<key>'`, and every write is an upsert that the platform itself prevents from
duplicating. A race between two runs surfaces as a rejected write rather than two rows.

`UpdatedBy` is Text rather than Person because the writer is always the service account; what is
worth recording is *which flow* wrote the row.

RBAC follows what the list is for: the service account holds Contribute (`ModuleCompletion`
**deletes** its own marker as a compensating action, so an add-only role would strand the lock),
`ITAdmins` hold Full Control as the same break-glass exception they hold on the Audit Log,
directors and associates get Read, and reviewers and executives get nothing.

## Consequences

**Good.**
- The Audit Log contains only business events. Every row in it describes something a person did to
  a regulated record.
- Every coordination read is one index-served row, forever. The list holds one heartbeat, at most
  five module markers, and one watermark per registry item ever edited — it cannot approach the
  5000-item threshold the way the Audit Log will.
- The module marker no longer expires, which is what D-11 always claimed.
- Operational state and the compliance record now have separate lifecycles, access rules and growth
  curves, which is the actual reason they belong apart.

**Bad.**
- A fifth container to provision, index, permission and reason about. The PRD's "three lists and a
  library" is no longer literally true, and every diagram and repo map had to change.
- The watermark is **load-bearing for the audit trail**. A principal who can edit
  `AuditedVersion|<itemId>` can wind it forward and cause the next logger run to skip real
  transitions. That is why write access is exactly the service account plus `ITAdmins`, and it is a
  new thing to protect that did not exist before.
- Deleting rows has consequences that are not obvious from looking at them: losing the heartbeat
  costs one false alert, losing a module marker costs one repeat celebration, and losing a
  watermark means the transitions before it are never replayed. `docs/operations.md` §3 spells this
  out because the list looks disposable and is not.
- Versioning is off on this list, so there is no history of what a row used to say.

## Status

Accepted.
