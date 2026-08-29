# 0008 — Select-then-move instead of drag-and-drop

*Source: `contracts/DEVIATIONS.md` D-06. Departs from `REGUFLOW-PRD.md` §3.2.2.*

## Context

PRD §3.2.2 specifies a Kanban board where "users can drag documents between statuses (with
validation: cannot move to 'Approved' without reviewer sign-off)".

Power Apps canvas exposes no pointer-move event, no drop target and no gallery reorder gesture.
There is no supported way to build a drag-to-column Kanban. The two workarounds in circulation are a
paid third-party PCF control — a new vendor, a new licence and a new dependency, all of which the
project's premises exclude — or a hidden-gallery pointer hack that breaks on touch and is unusable
with a keyboard.

There is also a design problem inside the requirement itself: a drag interaction has to accept the
drop and *then* reject it, because the user commits to a target before the system evaluates whether
the move is legal.

## Decision

Select a card, then choose a target status from a move panel that lists **only** the transitions
that exist in `contract.statusMachine.transitions` and that the caller's role is allowed to perform.
Each button is disabled while its guards fail, the failing guard's reason is shown beneath it, and
the rule is re-evaluated at the moment of the move.

## Consequences

**Good.**
- Only *legal* targets are ever offered, so there is no reject-after-the-fact. The interaction is
  honest about what is possible before the user commits.
- It works on tablet, which PRD §2.3 Decision 2 names as a target device.
- It is fully keyboard- and screen-reader-accessible. A drag gesture is not.
- Guard failures become teaching moments: the panel says *why* a move is blocked
  (`reviewerAssigned`, `reviewApproved`, `reviewerCommentsPresent`) rather than silently refusing.
- The same `CanTransition()` / `TransitionBlockReason()` functions serve the Registry screen and the
  board, so there is one copy of the rule.

**Bad.**
- It is one extra tap per move, and it does not look like the Kanban boards users know from Jira or
  Trello. Expect the comparison in UAT.
- The PRD's literal wording is not met. Anyone reading the PRD and the app side by side will notice,
  which is why D-06 exists.
- Bulk moves are not addressed. Moving twenty documents is twenty select-then-move cycles; a
  multi-select action would be new work.

## Status

Accepted.
