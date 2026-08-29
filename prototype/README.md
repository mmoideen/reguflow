# ReguFlow clickable prototype

`index.html` — one self-contained HTML file that renders the four ReguFlow screens from the
committed seed dataset, so stakeholders can review the design before the Power Apps build starts.

## How to open it

Double-click `prototype/index.html`, or:

```bash
open prototype/index.html            # macOS
xdg-open prototype/index.html        # Linux
start prototype\index.html           # Windows
```

No build step, no server, no install. Everything — data, styles, and logic — is inlined in the one
file, so it works from `file://` and makes **zero network requests**. There is no CDN, no web font,
no analytics, and no remote image.

## What it is

- A **design prototype**: the four screens from PRD 6.1 (Dashboard, Registry, Review, Admin) with
  working navigation, filters, search, a document detail panel, and a role switcher.
- Rendered from `data/seed/document-registry.seed.json`, `review-assignments.seed.json`, and
  `users.seed.json`. The three arrays are inlined verbatim as JavaScript object literals.
- Every percentage, count, colour band, escalation tier, and alert is **computed in the browser**
  from that data using the formulas in `contracts/reguflow.contract.json`. Nothing is a hardcoded
  number. Open the Admin screen to see twenty conformance checks that assert exactly this and
  re-run on every page load.
- Readiness is computed as `(ready * 100) / total`, not `(ready / total) * 100`. That is the
  ordering in `engine/src/readiness.ts` and the ordering the Power Fx layer is being corrected to.
  Multiplying first keeps exact halves such as 99/200 = 49.5 exactly representable, so the
  `roundHalfUp` boundary cases are deterministic rather than a coin toss on the last bit.

## What it is not

**This is not the product.** It is a static mock-up:

- No SharePoint, no Power Apps, no Power Automate, no Microsoft Graph, no authentication.
- Nothing writes. Changing the role, typing in a filter, or opening a document changes only what is
  drawn on screen.
- The role switcher demonstrates screen-level visibility from `roles[].screens`. It is **not** a
  security control. In the real system, list-level permissions in SharePoint are the control, and
  hiding a tab is only a usability courtesy on top of them.
- The role switcher does, however, mirror one real design decision: per PRD 6.1 an **Executive gets
  no document-level detail**, which is also the reasoning DEVIATIONS D-04 gives for withholding the
  audit log from that role. Switch to Executive and the overdue card becomes a per-module aggregate
  — counts, longest elapsed time, highest escalation tier — with no document ID, no document name
  and no owner anywhere, and the critical-path alert keeps its module-level sentence but stops
  naming the documents and owners behind it. Leaving the detail in would have handed Executives
  exactly the per-owner missed-deadline leaderboard that D-04 exists to refuse. A conformance check
  on the Admin screen renders the markup the Executive role is actually served and asserts that no
  document ID, document name, owner name or UPN appears in it.
- Document links are placeholder URLs on a host that does not resolve. They are rendered as plain
  text, not as clickable links, so nobody follows a dead link during a demo.
- Drag-and-drop on the Kanban board is not implemented. The board is a read-only view of the same
  status data.
- The audit log is **derived** from the registry and review assignments at page load, not read from
  a seeded audit file. It reconstructs the events that would have produced the seeded state so the
  Admin screen has something faithful to show rather than something invented. Escalation entries
  are attributed to the ReguFlow service principal, because in the real system the audit logger
  flow — not a person — writes those rows.

  Contract 2.0.0 widened `Action` from four choices to thirteen. Eight of them are derivable from
  this seed and are emitted: `DocumentCreated`, `DocumentUpload`, `ReviewerChange`, `StatusChange`,
  `ReviewSubmitted`, `ApprovalDateChange`, `CommentsChange` (one per line of the append-only
  comment thread, attributed to the author named in the line), and `EscalationSent`. The other
  five — `OwnerChange`, `DueDateChange`, `ModuleChange`, `DocumentLinkChange`, `DocumentDeleted` —
  are **not** invented: they appear in the action filter with a count of zero, and selecting one
  says in plain words why this dataset cannot evidence it. A seed whose whole purpose is internal
  consistency should not manufacture an owner reassignment that never happened.

  Every entry carries `DocumentIDText`, the denormalised Text copy of the registry `DocumentID`
  added in 2.0.0, and the table shows it in its own column next to the Lookup. A SharePoint Lookup
  resolves its display value by join, so deleting a registry row would leave seven years of audit
  entries pointing at nothing; the screen filters on `DocumentIDText` for exactly that reason and
  renders the Lookup as "unresolved" when it no longer resolves. People are recorded as UPNs, never
  display names (`auditing.personRendering`), and every value is clipped to
  `auditing.valueMaxLength` (255) the way the Text column would clip it.

## Fixed reference date

Everything is evaluated as of **2026-08-28**, the seed dataset's reference date, shown in the page
header. The prototype deliberately does not use the system clock: if it did, every document would
drift into "overdue" the moment the file got old, and the story the dataset is built to tell would
fall apart.

## What the seed data produces

| Scope | Ready / total | Rounded | Gauge zone |
|---|---|---|---|
| Overall | 90 / 140 | **64%** | yellow |
| Module 1 | 18 / 18 | 100% | green |
| Module 2 | 4 / 12 | 33% | red |
| Module 3 | 28 / 45 | 62% | yellow |
| Module 4 | 22 / 25 | 88% | green |
| Module 5 | 18 / 40 | 45% | red |

13 overdue documents, 5 due soon, 90 complete, 32 on track.

## Things worth looking at during a review

**The critical-path alert fires for Module 2 but not Module 5.** Both are below 50% readiness. Only
Module 2 is inside the 30-day submission window (21 days, versus 79 for Module 5), and the contract
requires both conditions. The dashboard says so explicitly rather than silently omitting Module 5.

**Module 1 raises the completion celebration** at exactly 100%, naming the owners the flow would
credit in the Teams channel.

**Empty modules read N/A.** The five module bars are drawn from the contract's module list, not
from the keys present in the data, so a module with no documents renders a hatched bar and the text
"N/A", never 0% or 100%. Every division is guarded: `readinessPercent([])` returns `null`, and the
Admin conformance table asserts it on every load.

**Ready documents are never flagged overdue.** 90 of the 140 documents have a due date in the past
and are Approved or Submitted. They render as "Complete", which is what `dueDateBands.excludedStatuses`
requires. `REG-2026-0019` is the opposite edge: due exactly today, so it is "Due soon", never
"Overdue", even though escalation tier 1 has already fired on it.

**Module readiness is scored against the earliest submission target in that module.** The contract
allows a per-document `SubmissionTargetDate` override; the earliest one is the date the module
actually has to be ready for, so that is what the days-to-target figure uses.

## Accessibility

- Real semantic structure: `header`, `nav`, `main`, `section`, `table` with `<caption>` and
  `scope` on every header cell, `dl` for the KPI list.
- The screen switcher is a proper `role="tablist"` with roving `tabindex`, `aria-selected`,
  `aria-controls`, and Left/Right/Home/End key handling.
- Every interactive element is a real `button`, `select`, or `input` — including the document ID in
  each registry row, which is a button rather than a clickable table row, so it is reachable by Tab
  and operable by Enter and Space.
- Visible 3px focus ring on every focusable element via `:focus-visible`.
- **Colour is never the only signal.** Every status badge carries its status text next to the dot;
  every due-date band carries "Overdue" / "Due soon" / "On track" / "Complete" next to the stripe;
  the RBAC grid says "visible" / "hidden" rather than using a colour or a tick.
- The gauge and the module bars expose their values to assistive technology through
  `role="img"` with a full sentence `aria-label`, and `role="progressbar"` with `aria-valuetext`.
- Filter result counts and role changes are announced through an `aria-live="polite"` region.
- Every text/background pair in both themes was measured: the lowest is **5.63:1** (muted "hidden"
  text on the highlighted RBAC row in light mode) against WCAG 2.1 AA's 4.5:1 requirement for
  normal text, and most pairs sit between 6:1 and 15:1. The focus ring measures 5.45:1 against the
  page background, where 3:1 is the requirement for non-text contrast.

## Themes and layout

The page follows `prefers-color-scheme`, with a full light and dark palette defined as CSS custom
properties. Layout is responsive: the dashboard, registry, and admin grids collapse to a single
column on narrow viewports, and every wide element (tables, the Kanban board) scrolls inside its own
container so the page body never scrolls horizontally.

## Regenerating it

The data block is a copy of three of the files in `data/seed/`. If the seed changes, replace the
three array literals at the top of the `<script>` block (`REGISTRY`, `ASSIGNMENTS`, `USERS`) with
the new contents. Nothing else needs to change: every figure on the page recomputes from those
arrays. `npm run validate -- prototype` compares the embedded copies with the files value-for-value
and fails on any drift, so the two cannot silently diverge.

`system-state.seed.json` is deliberately **not** embedded: it is flow coordination state, not
anything these four screens render.
