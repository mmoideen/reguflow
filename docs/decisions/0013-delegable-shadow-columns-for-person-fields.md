# 0013 — Person columns carry an indexed text shadow

*Source: `contracts/DEVIATIONS.md` D-13. Adds columns `REGUFLOW-PRD.md` §4.1 does not describe.*

## Context

`Owner` and `Reviewer` on the Document Registry are SharePoint **Person** columns, which is the
right type: they resolve to real directory identities, they render as people, and the flows need
`Email` and manager relationships from them.

A SharePoint Person column is **not delegable in Power Apps**. Under any operator. Filtering on one
does not fail — it silently pulls the predicate client-side, where it is applied to at most the
app's data row limit worth of rows.

Silent truncation on a readiness tracker is the worst available failure mode, because the number
that comes back still looks like an answer. The concrete symptom found in review was narrower and
worse than a wrong percentage: the reviewer Kanban board fetched a page of documents by `ID` and
then filtered `Reviewer` client-side, so **a reviewer whose assigned documents happened to sit past
the first page opened their only screen and saw nothing at all.** No error, no banner, no empty-state
explanation — just a board that said they had no work. At 5000 documents they would have had to page
fifty times to find their own queue.

The alternatives were all worse:

- **Filter client-side and page harder.** Every screen pays the cost, the delegation limit is still
  a ceiling, and the user experience is "click Load more until your documents appear".
- **Store only the email and drop the Person type.** Loses the people picker, the directory
  validation, the manager lookup, and the ability to render a person as a person.
- **Move the query into a flow.** Adds a round trip and a second identity to every screen load, for
  a filter SharePoint can serve from an index.

## Decision

Keep the Person columns and add two indexed Text columns that mirror them:

| Column | Mirrors | Indexed | Required |
|---|---|---|---|
| `OwnerEmailText` | `Owner.EMail`, lower-cased | yes | no |
| `ReviewerEmailText` | `Reviewer.EMail`, lower-cased | yes | no (null wherever `Reviewer` is null) |

Every server-side filter in the canvas app uses the shadow. The Person column remains the display
and directory surface, and remains indexed for SharePoint's own views.

**The flows maintain them.** `AuditLogger` runs on every registry write and carries a
`Condition_shadow_columns_stale` check that compares the current person values against the shadows
and patches only when they disagree. Comparing against the shadow's own current value is what makes
the write self-limiting: once they agree, no further patch is issued, and the follow-up run the
patch triggers finds nothing to do and stops.

`Import-SampleData.ps1` derives the shadows from the same UPN it resolved for each Person value
where a seed row does not carry them explicitly, so a freshly seeded environment is consistent from
the first page load rather than from the first Audit Logger cycle.

`tools/validate`'s `powerapps` check asserts that every Person column has an indexed Text shadow
and that no non-delegable filter survives in the canvas source, so the pattern cannot be quietly
abandoned in one screen.

## Consequences

**Good.**
- The reviewer board, the owner filters and the "my documents" queries are all server-side,
  index-served, and correct past the delegation limit.
- The failure the columns exist to prevent — a screen that confidently shows an incomplete set —
  cannot recur silently in the paths that use them, and CI enforces that they are used.
- The Person columns keep everything a Person column is for.

**Bad.**
- **Duplicated data, which is a real cost.** Two columns now hold the same fact, and the copy can be
  wrong. The mitigation is that exactly one writer maintains them and it runs on every write.
- **They lag.** They are flow-maintained, so a just-assigned reviewer appears on their own board
  only after the next `AuditLogger` cycle — normally within a minute, longer under throttling, and
  **never if that flow is off**. Turning `AuditLogger` off now costs more than a gap in the audit
  trail.
- Two more indexes on the Document Registry, taking it from six to eight of the twenty SharePoint
  allows.
- Anything that writes the registry outside the app and the flows — a bulk import, a support
  intervention, a Power Query refresh — must write the shadow too, or it creates rows that are
  invisible to the very queries the shadows exist to make possible. The seed script does; a
  hand-written script will not unless somebody remembers.
- **`AuditLog.ActorUser` did not get the same treatment**, deliberately: adding a shadow there means
  the append-only write path carries a denormalised copy of the actor, and the Audit Log is the one
  list where an extra field is an extra thing that can fail after a row is committed. The
  consequence is that the Admin screen's actor filter is client-side over the loaded page, and a
  compliance export has to come from PnP rather than the screen.

## Status

Accepted.
