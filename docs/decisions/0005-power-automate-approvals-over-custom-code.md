# 0005 — Power Automate approvals over custom code

*Source: `REGUFLOW-PRD.md` §2.3, Decision 3.*

## Context

The review workflow is a linear chain: QC → regulatory review → final sign-off. Building it as
custom code — an Azure Function, a queue, a state table, a notification service — is roughly a week
of work and introduces failure modes (retry storms, lost notifications, orphaned approvals,
delegation when a reviewer is on leave) that a platform already solves.

## Decision

Use Power Automate's `StartAndWaitForAnApproval` action, `approvalType: Basic` (Approve/Reject,
first to respond), inside `DocumentApproval.flow.json`. Native Teams notifications, an email
fallback, delegation and the Approvals hub all come for free.

## Consequences

**Good.**
- A week of development avoided, along with the operational surface that would have come with it.
- Reviewers act from a Teams adaptive card or the Approvals hub, in a UI they already know.
- Approval state lives in the platform's own store, not in a hand-rolled table that would need its
  own backup and its own consistency story.

**Bad.**
- **The approval action has no timeout parameter.** "Start and wait for an approval" waits
  indefinitely, so PRD §3.3.2's "timeout: if no response in 72 hours" had to be built as a parallel
  `PT72H` delay branch alongside the approval, acting on whichever completes first (DEVIATIONS
  D-10). A `Terminate` with `Succeeded` after the outcome cancels the pending wait, so an approval
  answered in ten minutes does not park a run for three days.
- **After the timeout fires, the approval stays open.** The reviewer can still respond, and the flow
  escalates rather than cancelling. Auto-rejecting a regulatory document because a reviewer was on
  leave would be worse than a late approval — but this consequence is not in the PRD and had to be
  chosen.
- Approval records live in Dataverse, outside the contract's schema. They are not backed up by
  anything in this repository and are not part of the 7-year audit record; the Audit Log's
  `ReviewSubmitted` and `StatusChange` rows are.
- The trigger fires on *every* modification while a document is `In Review`, so a third in-body
  guard was needed — the flow queries Review Assignments for an open assignment on the same document
  and exits quietly if one exists. Without it, re-saving an in-review item raises a second approval.
- Approval logic is now only as flexible as the connector. Anything beyond a linear
  Approve/Reject — conditional reviewers per module, parallel sign-off, quorum — is not available
  without leaving this decision.

## Status

Accepted.
