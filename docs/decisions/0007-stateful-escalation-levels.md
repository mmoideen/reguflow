# 0007 — Stateful, idempotent escalation levels

*Source: `contracts/DEVIATIONS.md` D-07. Departs from `REGUFLOW-PRD.md` §3.2.4.*

## Context

PRD §3.2.4 describes the daily reminder flow as a stateless scan: every morning, find documents past
their due date; if overdue by more than 48 hours, notify the Regulatory Director; if overdue by more
than 7 days, email the owner, their manager and the director.

Run that on a document that has been overdue for nine days and it satisfies both conditions **every
single morning**. The director and the owner's manager receive the same email daily until the
document closes. Within a week, everyone involved has a mail rule filing ReguFlow escalations into a
folder nobody reads — at which point the feature has inverted: an escalation that fires every day is
indistinguishable from noise, and a genuinely new escalation is invisible inside it.

## Decision

Keep the three tiers exactly as the PRD describes them, and add an `EscalationLevel` number column
(0–3) on the Document Registry recording the highest tier already notified for the current overdue
episode.

The flow acts on an item **only when the computed tier is strictly greater than the stored
`EscalationLevel`**. Each tier fires once per episode. Reaching a ready or terminal status resets the
level to 0, so a reopened document starts a fresh episode.

Two ordering details are part of the decision:

- **The write-back runs after the notifications.** A notification that fails must not silently
  advance the stored tier and suppress tomorrow's reminder.
- **Tiers are measured from the start of the due day**, in whole hours, which is why tier 1
  (`overdueHoursAtLeast: 0`) also catches documents due *today* — exactly as the contract's note on
  that tier says.

## Consequences

**Good.**
- An escalation that arrives means something new happened. That is the entire value of the feature.
- Repeat runs are silent: a second run on the same day filters to an empty set and sends nothing.
  This is directly testable and is scenario C6 in the UAT script.
- The seed dataset encodes the property — every overdue row carries the tier the daily flow would
  already have reached, so a re-run on the reference date is a no-op.

**Bad.**
- The daily flow now **writes** to the list it reads, which makes it a trigger source for the three
  registry-triggered flows. Every one of them had to declare its position: `DocumentApproval`
  ignores it twice over (status is not `In Review`, and the editor is the service account),
  `ModuleCompletion` ignores it (service account), and `AuditLogger` deliberately does **not** ignore
  it but produces zero rows because `EscalationLevel` and `LastReminderSent` are not tracked fields.
- The loop `Apply_to_each_owner` and its inner stamping loop must run with
  `concurrency.repetitions: 1`, because they write back to SharePoint and mutate workflow variables.
  Notification delivery therefore scales with the number of distinct owners, which is what the
  PRD §6.3 notification target must be measured against.
- State on the item can drift. A hand-edit of `EscalationLevel` in SharePoint suppresses or replays
  escalations with no audit trail of why — `EscalationLevel` is not a tracked field in the audit
  diff.
- Tiers being measured from the start of the due day is a defensible-but-not-obvious reading of the
  PRD; the alternative (measuring from the *end* of the due day) is also defensible and would shift
  every tier by one day. The contract's own note on tier 1 is what settles it, and the engine records
  the interpretation explicitly.

## Status

Accepted. **Extended by ADR [0014](0014-server-side-escalation-reset.md)**, which fixes the reset
predicate — the level resets on **any** ready status, not only the terminal one — and moves
enforcement of that reset into `AuditLogger`, so it holds when a status is set directly in the
SharePoint list rather than through the app.
