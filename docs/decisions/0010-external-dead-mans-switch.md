# 0010 — The dead man's switch lives outside the flow it watches

*Source: `contracts/DEVIATIONS.md` D-12. Refines `REGUFLOW-PRD.md` §9.*

> **The mechanism chosen below is superseded by ADR
> [0012](0012-heartbeat-over-run-history-polling.md).** The decision that the watcher must be a
> separate flow still stands and is unchanged. What changed is the *source of truth* it reads: the
> Power Automate Management connector's run history is premium-licensed, which contradicted the
> system's seeded-licence cost model for the one flow whose entire job is to notice that something
> stopped working. It now reads a heartbeat row in `ReguFlow System State`. This record is left
> intact, including its objections to a heartbeat — ADR 0012 answers each of them, and the
> objections are why the heartbeat is written the way it is.

## Context

PRD §9 asks for a dead man's switch on the Daily Reminder flow: "if the flow fails 3 consecutive
days, send an email to IT admin" — implying a failure handler inside that flow.

A failure handler inside a flow cannot report the failure modes that matter most: the flow being
turned off, its connection expiring, the service account being disabled, the recurrence trigger
never firing. In all of those the flow does not run, so its own error branch does not run either.
The silence is indistinguishable from health.

A second, subtler problem: a naive heartbeat — for example "is there a recent `LastReminderSent`?" —
is **falsely green whenever there were simply no overdue documents that day**. The flow succeeded and
correctly wrote nothing. It is also silent about a run that started, failed after the first owner,
and stamped nothing.

## Decision

A separate flow, `FlowHealthMonitor.flow.json`, running daily at 09:30 Eastern — ninety minutes
after the reminder, so a slow but healthy run is never reported as missing.

It reads the **Power Automate Management connector's run history** for the Daily Reminder flow,
because that source distinguishes the three states a dead man's switch must tell apart: *did not
run*, *ran and failed*, and *ran and succeeded with nothing to do*. It also satisfies the
independence requirement literally — the monitor reads the platform's own record of the monitored
flow, so it does not depend on that flow being alive, or even enabled.

Consecutive-day counting needs no stored state. Because the monitored flow is scheduled exactly once
per day, **zero successful runs in the last 72 hours *is* three consecutive missed days**
(`consecutiveFailureThreshold × 24`). No counter row, no reset logic, and no class of bug where a
stale counter never clears — it is self-clearing the moment one run succeeds. A run counts only if it
reached `Succeeded`; `Running`, `Failed` and `Cancelled` all count as a missed day, which is why
`DailyReminder`'s own `Catch` scope deliberately terminates the run as `Failed` rather than reporting
a false green.

## Consequences

**Good.**
- The failure modes that actually happen in production — flow disabled, connection expired, service
  account locked — are the ones this detects.
- No stateful counter means no stale-counter bug class.
- Three graded outcomes: one missed day gets a quiet early-warning card; three days get a
  high-importance email to IT admins, cc the Regulatory Director, plus a Teams card; healthy runs
  leave a terminal `Compose` in run history so you can see what was evaluated.
- The monitor reports its **own** blindness: if the management API call fails,
  `Catch_check_reminder_health` emails IT stating explicitly that this is a report that the monitor
  cannot see, not a report that the reminder failed.

**Bad.**
- **The Power Automate Management connector is premium.** This is the single place the "no premium
  connectors, seeded licences" cost story does not hold. The service account needs a Power Automate
  Premium licence or the switch cannot run at all.
- The connection identity must be a **co-owner of the Daily Reminder flow** (or an environment
  admin). Losing co-ownership blinds the monitor until the `Catch` fires.
- `environmentName` and `dailyReminderFlowName` must hold the real environment id and the real
  imported workflow id — both only knowable after import, and both easy to get wrong in a way that
  produces a confident false alarm.
- **Nothing watches the watcher.** If `FlowHealthMonitor` is itself turned off, no alert is
  generated. The compensating control is a monthly manual check that it produced a run in the last
  48 hours, in `docs/operations.md`.

## Status

Accepted. **Mechanism superseded by ADR
[0012](0012-heartbeat-over-run-history-polling.md)** — the watcher is still a separate flow; it
reads a heartbeat row rather than the Power Automate Management connector's run history.
