# 0015 — The approval outcome is written before the registry status

*Source: `contract.approvalFlow.writeOrder = "assignmentBeforeRegistry"` and its `writeOrderNote`.
Refines `REGUFLOW-PRD.md` §3.3.2.*

## Context

When a reviewer answers an approval, `DocumentApproval.flow.json` has two writes to make: mark the
Review Assignment `Complete` with its `ReviewOutcome`, and move the registry `Status`. SharePoint
gives no transaction across two lists, so one happens first and the other can fail.

The flow originally patched the **registry status first**. Consider what happens when the second
write hits a routine 429 or 503 — Power Automate's most ordinary failure, and the reason every
write in these flows carries an exponential retry policy that can still exhaust:

- The document sits at `QC Pending`. The assignment has no `ReviewOutcome`.
- The `reviewApproved` guard reads the most recent assignment, finds no approval, and **blocks the
  director from approving**.
- `QC Pending → Rejected` requires `reviewerCommentsPresent`, and the director has no comments —
  the reviewer approved.
- The flow cannot re-run: its trigger condition requires `Status = 'In Review'`, and the status is
  now `QC Pending`.

The document is stuck. Every path out of `QC Pending` is closed, and the only remedy is a human
editing SharePoint by hand — on a regulated record, with no guidance anywhere in the product about
what to edit or why. Worse, nothing reports it: both writes were attempted, the run shows a single
failed action, and to anyone looking at the board the document simply stopped moving.

The reject path had the same ordering. It happened to be benign, because `Rejected` is reachable
from `In Review` by a director with the reviewer's comments in hand, but it was benign by accident
rather than by design.

## Decision

Declare the order in the contract — `approvalFlow.writeOrder: "assignmentBeforeRegistry"` — and
implement it on **both** outcome paths:

| Path | Write one | Write two |
|---|---|---|
| Approve | `Update_assignment_as_approved` → `ReviewStatus: Complete`, `ReviewOutcome: Approved`, `CompletedDate`, `ReviewerComments` | `Update_registry_status_to_QC_Pending` (`runAfter: [Succeeded]`) |
| Reject | `Update_assignment_as_rejected` → `ReviewStatus: Complete`, `ReviewOutcome: Rejected`, `CompletedDate`, `ReviewerComments` | `Update_registry_status_to_Rejected` plus the appended `Comments` |

The evidence the guard reads is therefore recorded **before** the state the guard gates.

Two supporting decisions come with it:

**The failure is reported, not merely survivable.** If the registry write fails after the assignment
succeeded, `Condition_registry_write_failed_on_approve` posts a card to the Regulatory Director
saying exactly what happened: the approval *is* recorded, `reviewApproved` *is* satisfied, and the
transition needs applying by hand. The `ReviewSubmitted` audit row written on the same path records
`RegistryStatus=UNCHANGED - the registry write failed after the assignment was recorded`, so the
trail says so too.

**CI enforces the order.** The `flows` validator check verifies that every registry status write in
the approval flow is sequenced after the assignment outcome via `runAfter`, on both the approve and
the reject path. The ordering is a one-line `runAfter` and would be trivially reversible in a future
edit; the check is what makes it a decision rather than a coincidence.

## Consequences

**Good.**
- The worst case is now **recoverable in the direction that has an exit**: a document at
  `In Review` with a completed, approved assignment. `In Review → QC Pending` is a legal transition
  for the director and its guard is satisfied.
- The recovery is *announced*. The person who can fix it is told, in the channel they already read,
  with the reason.
- The audit trail records the half-completed state explicitly, so a reconciliation months later does
  not have to infer it.

**Bad.**
- **The inverse failure is now possible**: the assignment says `Complete` / `Approved` while the
  registry still says `In Review`. Anyone reading the two lists side by side sees an inconsistency,
  and a report that counts approvals from the assignment list will disagree with one that counts
  them from the registry. That inconsistency is deliberate, and it is the cheaper of the two — but
  it is real, and it is why the director gets a card rather than being left to notice.
- There is still no transaction. Reordering two writes converts an unrecoverable failure into a
  recoverable one; it does not make them atomic. A genuinely atomic outcome would need both facts on
  one list item, which would collapse the one-to-many review history the reject-and-rework cycle
  depends on.
- The rule now lives in the contract, in the flow's `runAfter` graph, and in a validator check.
  Someone editing the flow in the maker portal — where `runAfter` is expressed as an invisible
  ordering rather than a visible property — can reverse it without realising, and will only find out
  when CI runs against the exported definition.

## Status

Accepted.
