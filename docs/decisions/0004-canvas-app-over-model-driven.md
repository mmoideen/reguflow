# 0004 — Canvas app over model-driven app

*Source: `REGUFLOW-PRD.md` §2.3, Decision 2.*

## Context

The interface has an executive audience. The readiness scorecard is the artefact a C-suite reader
will judge the whole system by, and it needs a circular gauge, animated per-module progress bars and
a deliberate layout.

A model-driven app would be roughly a day of work against SharePoint-backed tables, but it renders a
generic Dynamics-style shell with no meaningful control over layout. A canvas app is 2–3 days and
gives pixel-level control.

## Decision

Build a Power Apps **canvas** app: four screens (Dashboard, Registry, Review, Admin) and four
presentational components (`ReadinessGauge`, `ModuleProgressBars`, `DocumentCard`, `StatusBadge`),
committed as `pac canvas` unpacked source so it can be reviewed as text.

> A fifth component, `ScorecardLoader`, was added later. It is not presentational: it carries the
> scorecard projection and its 30-second refresh so that state follows the user instead of staying
> behind on the Dashboard, which reviewers are navigated away from and never return to. Canvas apps
> have no shared layout, so a component every screen hosts is the only way to express that.

## Consequences

**Good.**
- The scorecard looks like something built for the audience rather than a database front end.
- `.fx.yaml` source is diffable, so business rules in Power Fx can be code-reviewed.
- Every business rule lives once, as a named formula or user-defined function in `App.fx.yaml`, and
  the whole app binds to those names rather than to theme slots — so a missing or replaced theme
  cannot change a status badge colour or a gauge zone.

**Bad — a list of platform constraints that all became work.**

| Limitation | Consequence |
|---|---|
| No drag-and-drop primitive | The Kanban board is select-then-move (ADR 0008) |
| No master page or shared layout | The four-button navigation rail is repeated per screen |
| Components cannot nest | `DocumentCard` draws its own status pill rather than embedding `StatusBadge`; both call the same colour functions so they cannot drift |
| No arc, path or drawing primitive | `ReadinessGauge` is an inline SVG donut inside an `htmlViewer`, and every number pushed into the SVG goes through `Text(x, "[$-en-US]0.00")` because a comma-decimal locale would emit `50,00` into a `stroke-dasharray` and the arc would not draw |
| `htmlViewer` has no `OnSelect` | A transparent focusable button is layered over the gauge and the card |
| User-defined functions cannot return behaviour | Shared *actions* are hidden worker buttons other controls `Select()`; shared *rules* are UDFs |
| Canvas apps cannot write files | The audit CSV export is a `data:` URI, capped by the browser at a few megabytes |
| `pac canvas pack` needs `CanvasManifest.json` and `Entropy/` | Those can only be produced by `pac canvas unpack`, so they are not committed and a one-time bootstrap is required before the first pack |
| The `.msapp` is downloaded to the client | Screen hiding is not a security boundary — see `docs/security.md` |

## Status

Accepted.
