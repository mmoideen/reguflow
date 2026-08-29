# 0012 — The dead man's switch reads a heartbeat, not run history

*Source: `contracts/DEVIATIONS.md` D-12, `contract.escalation.deadMansSwitch.mechanism`.
Supersedes the **mechanism** chosen in ADR [0010](0010-external-dead-mans-switch.md); the decision
that the watcher lives outside the flow it watches still stands.*

## Context

ADR 0010 established that a dead man's switch must be a separate flow, because a failure handler
inside the monitored flow cannot report the failures that matter most — the flow turned off, the
connection expired, the service account disabled, the trigger never firing. That reasoning is
unchanged.

It then chose the **Power Automate Management connector's run history** as the source of truth,
because that source distinguishes three states a naive heartbeat cannot: *did not run*, *ran and
failed*, and *ran and succeeded with nothing to do*.

The problem is what that connector costs. **Power Automate Management is premium.** The service
account owning the flows therefore needed a Power Automate Premium licence, and the README's cost
story — Standard connectors only, reviewers and executives on seeded licences, under $100 a month —
had exactly one exception: the flow whose entire job is to notice when something stops working was
the flow that could not run without a paid licence. In practice that is the licence somebody
declines, and the first thing anyone learns about the omission is that nothing told them the
reminders had stopped three weeks ago.

It also carried two operational dependencies that fail quietly: the connection identity had to
remain a **co-owner of the Daily Reminder flow** (or an environment admin), and `environmentName`
and `dailyReminderFlowName` had to hold the real environment id and the real *imported* workflow
id — both knowable only after import, and both easy to get wrong in a way that produces a confident
false alarm about a flow that is running perfectly.

## Decision

`DailyReminder` writes a heartbeat row into `ReguFlow System State` (ADR
[0011](0011-system-state-as-a-separate-list.md)):

```
StateKey   = Heartbeat|DailyReminder      (contract escalation.deadMansSwitch.heartbeatKey)
StateValue = <run completion instant, yyyy-MM-ddTHH:mm:ssZ>
UpdatedAt  = <the same instant>
UpdatedBy  = ReguFlow-DailyReminder
```

`FlowHealthMonitor` reads that one row and compares its age against two windows: `warnAfterHours`
(26) for a quiet early-warning card, and `staleAfterHours` (72) for the hard alert. Both windows are
computed by converting `utcNow()` into the configured zone, subtracting there, and converting back
to UTC, so the autumn DST transition does not shorten the window and lose a run that genuinely
happened inside it.

Three properties are deliberate and each answers an objection ADR 0010 raised:

**The heartbeat is written unconditionally, at the end of every run — including a run that found
nothing to send and a run whose body scope failed.** ADR 0010's objection to a heartbeat was that
`LastReminderSent` would be falsely *green* on a quiet day. That objection applies to a heartbeat
derived from the work; it does not apply to one written by the flow itself as its last act. A quiet
day and a busy day both end with the row refreshed.

**The run is terminated as `Failed` after the heartbeat is written, not instead of it.** A failed
run is reported by its own failure email and by its run status. Refreshing the heartbeat cannot hide
that, because the heartbeat is not the channel a failure is reported on.

**A missing or unreadable heartbeat reads as dead.** A row that does not exist, an empty
`StateValue`, or one that will not parse all resolve to `1900-01-01`, which is older than every
window and trips the hard alert. If the *read itself* fails — expired connection, missing list,
throttling — the monitor sends a different email saying explicitly that **the monitor is blind**,
and terminates `Failed`.

Consecutive-day counting still needs no counter: the monitored flow runs once a day, so a heartbeat
older than 72 hours is three consecutive missed days, self-clearing the moment one run writes it.

## Consequences

**Good.**
- **No premium connector anywhere in the system.** All six connection references are Standard tier,
  and the cost model in the README is now true without an asterisk.
- Two fragile deployment inputs are gone. There is no `environmentName`, no
  `dailyReminderFlowName`, and no co-ownership relationship to lose. What remains is a SharePoint
  connection and a list, which every other flow needs anyway.
- The read is a single index-served row against a unique key, and stays that way for the life of the
  system.
- The signal is legible to a human. "Is the reminder flow alive?" is answered by opening a
  SharePoint list, not by holding an environment-admin role in the maker portal.

**Bad.**
- **It answers a narrower question.** Run history distinguished *did not run* from *ran and failed*.
  The heartbeat does not: a failed run still refreshes it. The heartbeat means "still executing",
  and success has to be read from run history and the failure emails. `docs/operations.md` §2 says
  so in those words, because the mechanism looks like it means more than it does.
- The monitored flow is now **complicit in its own monitoring**. A `DailyReminder` that has been
  edited to skip the heartbeat write, or whose heartbeat write is the only thing failing, is
  invisible to the monitor in one direction and produces a false alarm in the other. Run-history
  polling had the useful property of not depending on the monitored flow's cooperation at all.
- One more shared parameter to keep aligned: `heartbeatKey` must match between the two flows. They
  default to the contract value; change one without the other and the monitor watches a row nobody
  writes and alerts every morning.
- The first enable is a known false positive — the row does not exist until `DailyReminder` has run
  once.
- **Nothing still watches the watcher.** Unchanged from ADR 0010, and still compensated only by a
  monthly manual check.

## Status

Accepted. Supersedes the mechanism in ADR 0010.
