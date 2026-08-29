# ReguFlow - Power Apps canvas source

Canvas app source for the ReguFlow regulatory submission readiness tracker, in the
`pac canvas` unpacked layout so it can be reviewed as text and packed into an
`.msapp`.

Everything here is derived from **`contracts/reguflow.contract.json`** (contract
version `2.0.0`). Column internal names, the status machine and its guards, the
readiness scoring rules, the due-date bands, the role-to-screen map, the
role-to-list permission map, the delegation limits and the performance targets
all come from that file. If the contract changes, this source changes with it.

---

## 1. File map

```
src/powerapps/
  README.md                              this file
  Source/
    App.fx.yaml                          named formulas, user-defined functions, OnStart, OnError
    Properties.json                      app settings that survive re-import - notably DataLimit
    ConnectionReferences.json            SharePoint, Office 365 Users, Office 365 Groups
    Themes.json                          design tokens (documentation; App.fx.yaml is authoritative)
    DataSources/
      DocumentRegistry.json              contract list: Document Registry
      ReviewAssignments.json             contract list: Review Assignments
      AuditLog.json                      contract list: Audit Log
      eCTDDocuments.json                 contract library: eCTD Documents
      Office365Users.json                connector data source
      Office365Groups.json               connector data source
    Src/
      Dashboard.fx.yaml                  readiness scorecard + Entra role resolution
      Registry.fx.yaml                   registry gallery, detail/edit panel, create form
      Review.fx.yaml                     Kanban review board
      Admin.fx.yaml                      audit log viewer, CSV export, configuration
      Components/
        ScorecardLoader.fx.yaml          THE registry projection + its 30s refresh, hosted per screen
        ReadinessGauge.fx.yaml           SVG donut in an htmlViewer
        ModuleProgressBars.fx.yaml       five bars, animated, N/A for empty modules
        DocumentCard.fx.yaml             board card
        StatusBadge.fx.yaml              reusable status pill
```

Each screen carries its own navigation rail. Canvas apps have no master page
or shared layout, and a component cannot host a `Navigate()` that targets
screens it does not know about, so a four-button rail is repeated per screen
with each button gated by `RoleCanSeeScreen()`.

---

## 2. Packing

```bash
pac canvas pack --sources src/powerapps/Source --msapp ReguFlow.msapp
```

Two things to know before that command will succeed on a clean clone.

**a. `pac canvas pack` needs a `CanvasManifest.json` and an `Entropy/`
directory** that only `pac canvas unpack` can produce. They carry the app id,
the document version and the studio's checksum state; writing them by hand
would be fabrication, so they are not in this repo. Bootstrap them once:

```bash
# 1. Create an empty canvas app in the target environment and download it.
pac canvas download --name ReguFlow --file /tmp/ReguFlow-empty.msapp

# 2. Unpack it to get CanvasManifest.json, Entropy/ and the pac-native folder shape.
pac canvas unpack --msapp /tmp/ReguFlow-empty.msapp --sources /tmp/reguflow-src

# 3. Copy the generated scaffolding next to this source, then overlay this source.
cp /tmp/reguflow-src/CanvasManifest.json src/powerapps/Source/
cp -R /tmp/reguflow-src/Entropy          src/powerapps/Source/
cp -R src/powerapps/Source/Src           /tmp/reguflow-src/

# 4. Pack.
pac canvas pack --sources src/powerapps/Source --msapp ReguFlow.msapp
```

**b. Two file locations differ from raw `pac canvas unpack` output**, because the
repository layout is fixed by the project structure:

| This repo | `pac canvas unpack` emits | Fix before packing |
|---|---|---|
| `Source/App.fx.yaml` | `Source/Src/App.fx.yaml` | `cp Source/App.fx.yaml Source/Src/App.fx.yaml` |
| `Source/ConnectionReferences.json` | `Source/Connections/Connections.json` | `mkdir -p Source/Connections && cp Source/ConnectionReferences.json Source/Connections/Connections.json` |

Both are copies, not moves: the files stay where the repository expects them so
that reviews and diffs keep working.

**c. `pac canvas unpack` REGENERATES `Properties.json`.** It writes the app id,
the document version and the studio's layout properties into it. After a round
trip, re-apply `DataLimit` / `DefaultConnectedDataSourceMaxGetCount` = 2000 and
keep everything else the studio wrote. Read the next section before you decide
that number does not matter.

### The data row limit is a checked-in value, not a studio preference

`Source/Properties.json` exists for one reason.

The readiness scorecard projects the **whole** Document Registry through a
non-delegable `ForAll`, because SharePoint cannot delegate `CountRows()` and a
readiness figure needs an exact count. The number of rows that projection can
ever see is the app's **Data row limit for non-delegable queries**. That
setting:

* defaults to **500**, which is exactly `contract.limits.expectedDocumentCount`
  - so it starts truncating on the day the registry reaches its planned size;
* lives in Settings > General, where nothing in a code review can see it;
* was, until now, carried by no file in this repository, so importing the app
  into a new environment silently reset it.

`ForAll` returns rows in ID order, so the documents dropped by that cap are the
**newest**, which are also the **least complete**. A truncated scorecard is
therefore biased **upward** - it reports a programme as readier than it is, in
the one direction nobody thinks to double-check.

`Properties.json` pins the value at `contract.limits.powerAppsDelegationLimit`
= 2000 so it survives a re-import, and states both names: `DataLimit` is the
human-facing one, `DefaultConnectedDataSourceMaxGetCount` is the property the
packed `.msapp` actually carries. Keep them equal.

**Pinning the number is not the safety net.** The app detects truncation
empirically - see section 4 - so the banner fires whatever the limit turns out
to be. `Properties.json` makes the intended value durable; the probe makes the
app honest when it is not.

### Binding the data sources

`DataSources/*.json` and `ConnectionReferences.json` contain `${...}` bindings
where a value is genuinely environment-specific (site URL, list GUIDs,
connection ids). These are deployment inputs, not stand-ins for missing work -
a list GUID does not exist until the list is provisioned. Substitute them
against the target environment before packing, for example:

```bash
export SHAREPOINT_SITE_URL="https://<tenant>.sharepoint.com/sites/ReguFlow"
export DOCUMENT_REGISTRY_LIST_GUID="<guid>"
# ...and the rest
envsubst < DataSources/DocumentRegistry.json > /tmp/DocumentRegistry.json
```

The list GUIDs are emitted by the PnP provisioning step in `infra/sharepoint`.

### Required app settings

Set these in **Settings** before the app will build or behave as designed.

| Setting | Value | Why |
|---|---|---|
| Named formulas | On | `App.fx.yaml` `Formulas:` holds `nfTransitions`, `nfRoleGroups`, `nfRoleListPermissions`, the palette and the contract constants. |
| User-defined functions | On | The status-machine guard, the readiness maths, the role-permission tests and the colour maps are UDFs. |
| Data row limit for non-delegable queries | 2000 | `contract.limits.powerAppsDelegationLimit`, and carried in `Source/Properties.json` so it survives re-import. See above. |
| Delayed load | On | Keeps first paint inside `contract.performanceTargets.appLoadSeconds` = 3. |

---

## 3. Connections

| Connector | Tier | Used for |
|---|---|---|
| SharePoint | Standard | Document Registry, Review Assignments, Audit Log (read only), eCTD Documents |
| Office 365 Users | Standard | `SearchUser` for the Owner / Reviewer people pickers; `ManagerV2` for the tier 3 escalation preview (PRD 5.1) |
| Office 365 Groups | Standard | Entra group membership for role resolution (PRD 3.1) |

Office 365 Groups is a third connection beyond the SharePoint + Office 365 Users
pair. It is not optional: a canvas app cannot read group membership through the
Office 365 Users connector, and role resolution is a functional requirement. The
caveat that comes with it is in section 5.

No premium connector is used, so the app runs on seeded M365 licences for
reviewers and executives (PRD section 9, cost control).

---

## 4. Delegation strategy

`contract.limits`: SharePoint view threshold 5000, Power Apps delegation limit
2000, expected document count ~500. A non-delegable predicate does not fail
loudly - it silently evaluates over the first N rows only, which for a readiness
scorecard means quietly reporting the wrong number. The rules below are applied
throughout, and every query in the source carries a `// DELEGATION:` comment
explaining which operator is being relied on and why it is safe.

**Allowed server-side, and used:**

| Operator | Columns | Notes |
|---|---|---|
| `>` `<` | `ID` | The paging cursor. SharePoint always indexes `ID`. Registry and Review page upward; Admin pages **downward** - see below. |
| `=` | `eCTDModule.Value`, `Status.Value`, `Action.Value` | Single-select Choice, all indexed. |
| `=` | `OwnerEmailText`, `ReviewerEmailText` | Indexed Text shadows of the Person columns. See below. |
| `>=` `<` | `DueDate`, `EventTimestamp` | Indexed DateTime. |
| `StartsWith` | `DocumentID`, `DocumentName`, `DocumentIDText` | Text. `DocumentID` and `AuditLog.DocumentIDText` are indexed; `DocumentName` is not - see the caveat below. |
| `Sort` | `ID`, `DocumentID` | Both indexed. `DocumentID` is fixed-width and zero-padded, so its lexicographic order **is** its numeric order. |

**Never used against a data source:**

- `Search()` - not delegable for SharePoint.
- `in` - not delegable for SharePoint. Pipe-delimited `Find()` is used instead
  where a membership test is needed over an in-memory contract table.
- `CountRows()` - not delegable for SharePoint. Used only over collections.
- `Sort` on an unindexed column.
- Any predicate on a Person or Lookup column - see below.

### Person columns: the indexed Text shadows

SharePoint delegates **no operator at all** on a Person column. Contract v2.0.0
therefore adds three indexed Text shadows that the flows maintain on every
write, and the app filters on those:

| Shadow | Shadows | Used by | What it fixes |
|---|---|---|---|
| `DocumentRegistry.OwnerEmailText` | `Owner` | `Registry.fx.yaml`, `btnRegistryLoadMore` | "My documents" used to fetch a page by ID and then discard other people's rows **client-side**, so an owner whose documents sat past the cursor got an empty-looking filter. |
| `DocumentRegistry.ReviewerEmailText` | `Reviewer` | `Review.fx.yaml`, `btnBoardLoadMore` | The board is a Document Reviewer's **only** screen. Client-side scoping meant a reviewer holding documents 380-450 opened the board, saw an empty Kanban, and had to press "Load next 100" four times - fifty times at 5000 documents - with nothing on screen explaining why it was empty. |
| `AuditLog.DocumentIDText` | `RegistryDocumentID` (Lookup) | `Admin.fx.yaml`, `btnAuditLoadMore` | A Lookup resolves its display value by join, so a deleted registry row turned seven years of audit entries into "-". The Text column also makes "what happened to REG-YYYY-NNNN" a delegable `StartsWith`. |

**The app reads these columns and never writes them.** The contract makes the
flows the single writer, which means a reviewer assigned seconds ago appears on
their board after the next Audit Logger cycle. The Person column is
authoritative immediately; the shadow is a filter index that catches up. Both
call sites say so in a comment, and the Registry save button says so on screen.

**Unavoidably client-side, and declared as such at the point of use:**

| Filter | Where | Why |
|---|---|---|
| Actor | `Admin.fx.yaml`, `galAudit.Items` | `ActorUser` is a Person column and has no Text shadow in the contract. Applied over the rows the delegated query already narrowed by action, document and timestamp. |
| Open-only toggle | `Registry.fx.yaml`, `galRegistry.Items` | A display refinement over the page already fetched, not a query. |
| Reviewer (repeat) | `Review.fx.yaml`, `galKanbanCards.Items` | Defence in depth over a page the server already scoped. |
| Scorecard counts | `Components/ScorecardLoader.fx.yaml` | Readiness needs an exact count over the whole registry and SharePoint cannot delegate `CountRows`, so the registry is projected once and counted in memory. |

**Optional filters are written as explicit query variants**, not as
`IsBlank(var) || Col = var`. A predicate that mixes a column comparison with a
variable-only comparison is not reliably folded into the OData query, and the
fallback is silent client-side evaluation - exactly the failure mode this
strategy exists to avoid. Module, status and owner are three optional
predicates, so `btnRegistryLoadMore` spells out **eight** `Filter()` variants;
module and reviewer scope give `btnBoardLoadMore` **four**. That verbosity is
the price of never having to guess whether a query folded.

**Paging.** No gallery is bound straight to a list. Each screen has one hidden
"load a page" button holding the single definition of its query; it fetches
`FirstN(Sort(Filter(source, ID <cursor predicate>, ...), ID), 100)`, appends to
a collection and advances the cursor. Filter changes reset the cursor and
re-`Select()` the same button, so the query text exists once per screen. Page
size is `contract.performanceTargets.galleryPageSize` = 100.

**The audit log pages backwards.** Registry and Review walk `ID > cursor`
upward, because a document is a document whichever end you start from. The
audit log is different: it only ever grows, and every question anyone asks of
it starts from *now*. Paging upward from 0 made page 1 the oldest hundred rows
the list has ever held - on day 400 of a system writing ~100 rows a day, four
hundred presses of "Load next 100" to reach this morning, a CSV export
containing the oldest hundred rows, and an actor dropdown built from people who
were active a year ago. `Admin.fx.yaml` therefore seeds its cursor from
`Max(ID) + 1` (`btnAuditSeedCursor`), pages `ID < cursor` with
`Sort(..., ID, SortOrder.Descending)`, walks the cursor down with
`Min(page, ID)`, and opens on a rolling **30 day** window
(`nfAuditDefaultWindowDays`). The gallery and the CSV export both sort by `ID`
descending, so the display order and the paging order are the same thing.

### Truncation is detected empirically, never against a constant

The old test was `CountRows(colRegistryRaw) >= nfDelegationLimit`, where
`nfDelegationLimit` is the **contract constant** 2000. The actual cap is the
app's data row limit setting, which defaults to 500. `500 >= 2000` is false, so
on any re-import the banner could not fire at all and the scorecard was
computed - silently, upward-biased - over a truncated set.

`ScorecardLoader` now asks the server for **one row beyond the last row it
received**:

```
Set(
    varScorecardTruncated,
    !IsEmpty(FirstN(Filter(DocumentRegistry, ID > Coalesce(Max(colRegistryRaw, ID), 0)), 1))
);
```

`Filter` on `ID` is delegable and `FirstN(..., 1)` makes it a single-row probe,
so it costs one cheap request. Because it compares against what actually came
back rather than against what we hoped would come back, it is correct whatever
the real cap is - 500, 2000, or a number someone changes in the studio next
year.

The same probe runs against **Review Assignments**, which previously had no
truncation check of any kind. That one is not cosmetic: once completed
assignments pass the cap, `LatestReviewApproved` silently becomes false for
every document above it, and the `reviewApproved` guard starts blocking
legitimate sign-offs with a message that says the review was never approved.
Both conditions raise a banner on the Dashboard, a warning line on Registry and
Review, and cause the Admin bulk write to **refuse to run**.

**Caveat, `DocumentName`.** It is not indexed in the contract, so `StartsWith`
on it delegates but does not protect against the 5000-item list view threshold.
At the expected ~500 documents this is fine. Before the registry approaches
5000 items, index `DocumentName` or drop it from the search predicate.

**Time zones.** SharePoint stores DateOnly columns at midnight UTC, and Power
Apps converts to local on read. Comparing `DueDate < Today()` in a
negative-UTC-offset tenant marks everything due today as overdue. Two helpers
fix this in one place: `SpDay()` converts a value read from SharePoint back to
the calendar day it was meant to be, and `ToUtcInstant()` converts a local
calendar day into the UTC instant SharePoint stores, for use inside delegated
filters. `varTodayDay` and `varTodayUtc` are set from them in `OnStart` **and
re-seeded on every scorecard refresh** - see section 6, "The cached day is a
cache".

---

## 5. How role resolution works

`varUserRole` holds one of the five `contract.roles` keys and is resolved once
per session.

1. `App.OnStart` sets `varUserRole` to `nfFallbackRole` = `"Executives"`, the
   least-privileged contract role (read on Document Registry, one screen, no
   write anywhere). **The app never defaults to an admin role**, and it starts
   least-privileged rather than ending there: everything is gated before the
   probe runs, and access is only ever widened by an explicit match.
2. `tmrBootstrap` on the Dashboard - after first paint, so it costs nothing
   against the 3 second load target - calls `Office365Groups.ListGroups()` once
   and resolves each `contract.roles[].entraGroup` display name to a group id.
   Groups that do not resolve are dropped, so `ListGroupMembers` is never called
   with a blank id.
3. For each resolved group it calls `Office365Groups.ListGroupMembers(id)` and
   tests the signed-in user's `mail` / `userPrincipalName` against
   `Lower(User().Email)`.
4. The most privileged matching role wins, ranked
   `ITAdmins > RegulatoryDirectors > RegulatoryAssociates > DocumentReviewers >
   Executives`. That ranking only ever chooses between groups the user is
   *actually in*; it never grants one.
5. Anything that goes wrong - connector error, missing group, no match - leaves
   the fallback role in place. Both connector calls are wrapped in `IfError`.
6. `varShowDocumentDetail` is derived from the resolved role
   (`RoleSeesDocumentDetail`) and decides whether document-level fields are
   projected into this user's client at all. See section 6.

### Known limitation: group type

The Office 365 Groups connector covers Microsoft 365 (unified) groups. If
`Regulatory-Directors` and friends are provisioned as pure Entra *security*
groups, `ListGroups()` will not return them and every user will land on the
fallback role.

### Known limitation: `ListGroupMembers` returns ONE page

There is no paging parameter on the connector action and no way to follow
`@odata.nextLink` from Power Fx, so a member who sits past the page boundary of
a large group simply is not in the response.

That used to be **indistinguishable from "not a member"**: the user was quietly
demoted to the Executives fallback and lost Registry and Review, with no error
and nothing on screen to suggest anything had gone wrong. The app now records
`PageWasFull` - a response of exactly `nfGroupMemberPageSize` (100) rows means
there may be members it never saw - and if a group **more privileged than the
one it settled on** came back full without a match, the Dashboard says so:

> We could not confirm your ReguFlow role: at least one role group is larger
> than one page of members... Ask an administrator to confirm your group
> membership - do not assume this is your real access level.

A full page on a group the user already outranks changes nothing and raises no
alarm.

**The supported fix is to stop asking this connector.** A Power Automate flow
calling Microsoft Graph **`/me/memberOf`** returns every group the caller
belongs to in one authenticated, fully paged request
(`GET https://graph.microsoft.com/v1.0/me/memberOf?$select=id,displayName`,
following `@odata.nextLink` until it is absent), and it works for pure Entra
security groups too - so it closes **both** limitations in this section at
once. The flow returns the role key; the rest of the app is unaffected either
way, because it only ever reads `varUserRole`. Until that flow exists, the
banner is the honest answer.

**And the important part:** role resolution drives *navigation*, not
*authorisation*. See the next section.

---

## 6. Known canvas limitations

These are real platform constraints, worked around rather than papered over.

**No native drag and drop.** Power Apps canvas exposes no pointer-move event, no
drop target and no gallery reorder gesture. There is no supported way to build a
drag-to-column Kanban. `Review.fx.yaml` therefore uses an explicit two-step
move: select a card, then pick a target status from the move panel. The panel
lists only transitions that exist in `contract.statusMachine.transitions` and
that the caller's role is allowed to perform, each button is disabled while its
guards fail, the reason is shown under it, and the rule is re-evaluated at the
moment of the move.

**Screen hiding is not a security boundary.** The `.msapp` is downloaded to the
client. Every formula in it, including the role table and the screen map, is
readable, and a user can call the SharePoint connector directly with the same
credentials the app uses. `Visible`, `DisplayMode` and the `OnVisible`
redirects are defence in depth and nothing more. The enforceable boundary is
the SharePoint permission set in `contract.roles`. **If the SharePoint
permissions are wrong, none of the app-side gating matters.**

**Which is why executives are given less data, not a smaller view.** PRD 6.1
and DEVIATIONS D-04 say executives get no document-level detail. Hiding a
gallery would not achieve that, because the data would still be sitting in the
client. `ScorecardLoader` therefore **does not project** document names,
sections, owner or reviewer names, owner or reviewer emails, or document links
for a role that can reach neither the registry nor the review board
(`RoleSeesDocumentDetail`). The executive overdue card shows the module, how
many days late, and an aggregate count - and nothing that names a document or a
person. Without that gate the "top 5 overdue" card is a per-owner
missed-deadline leaderboard, which is precisely the executive visibility D-04's
rationale refuses them the audit log for.

**The Review Assignments list is not read by a role the contract denies it.**
`contract.roles.Executives.listPermissions.ReviewAssignments` is `"None"`. The
Dashboard used to read that list unconditionally, with a `Notify()` on error,
on a screen that refreshes every 30 seconds - so the one persona the scorecard
exists for got a red error toast twice a minute, forever. Both the read and its
`Refresh()` are now gated on `RoleCanReadReviewAssignments()`, which is
transcribed from `contract.roles[].listPermissions`, so the expected 403 is
never provoked in the first place.

**No behaviour-returning user-defined functions.** Power Fx UDFs return values,
not behaviour, so shared *actions* cannot be functions. Shared actions are
hidden worker buttons that other controls `Select()`
(`btnRegistryLoadMore`, `btnBoardLoadMore`, `btnAuditLoadMore`,
`btnAuditSeedCursor`, `btnComputeNextDocId`, `btnCreateAttempt`,
`btnBuildEscPreview`). Shared *rules* are UDFs, and live in exactly one place.

**A shared action that several screens need is a component, not a button on one
of them.** `colScorecard` is not Dashboard furniture: Registry and Review read
`LatestReviewApproved` out of it to evaluate the contract's `reviewApproved`
guard, and Admin reads it for the escalation preview and the submission-target
scope. Loading it from a hidden button on the Dashboard meant Document
Reviewers - who are *forwarded off* the Dashboard as soon as their role
resolves and never go back - evaluated whatever review state happened to exist
at bootstrap for the rest of their session. `Components/ScorecardLoader.fx.yaml`
holds the projection, its truncation probes and its 30 second refresh timer;
every screen hosts one instance with `AccessAppScope: =true`. Only the visible
screen's timers tick, so the refresh follows the user.

**The cached day is a cache.** `varToday` / `varTodayDay` / `varTodayUtc` are
set in `OnStart` and **re-seeded at the top of every scorecard refresh**. They
drive display and query bounds only. Nothing writes them into a record:
`ApprovalDate` is stamped with `DayOnly(Now())` evaluated at the moment of the
`Patch`. A Teams-embedded session lives for days, and a director approving on
Monday with a tab open since Friday must not stamp Friday into a regulated
record.

**Append-only text: write the entry, not the thread.** SharePoint keeps the
history of an append-only note column in item version history; the REST value
the connector returns is the current text, not the version chain. It is
tempting to read that value, concatenate the new entry and write the result
back - and wrong twice over. It is a read-modify-write with no ETag, so two
people appending between the same read and write lose one of the two comments
outright; and because an append-only column **appends whatever it is handed**,
re-sending the unchanged history added a new item version duplicating the whole
thread on every status change. All three call sites (`btnApplyStatus` and
`btnAppendComment` in `Registry.fx.yaml`, and the board move in
`Review.fx.yaml`) now write **only the new entry**, and **omit the `Comments`
key entirely** when there is no note - which is why each of the two status
writes is spelled out twice rather than switching a single record's field
between a value and itself. SharePoint does the concatenation, atomically, on
the server. List versioning must be on, or SharePoint silently degrades
append-only to overwrite - the contract sets `enableVersioning: true` on
Document Registry for exactly this reason.

**CSV export is a `data:` URI, and a CSV cell can be a program.** Canvas apps
cannot write a file, so the audit export builds RFC 4180 CSV in memory and hands
it to the browser through `Download("data:text/csv;...")`. Browsers cap `data:`
navigations at a few megabytes, so a very large export should be produced by a
Power Automate flow writing into the document library instead; the export covers
the rows currently loaded and filtered. Separately: RFC 4180 quoting is **not**
enough. Excel, LibreOffice and Google Sheets all treat a cell whose first
character is `=`, `+`, `-`, `@` or a tab as a **formula** and evaluate it on
open, quotes or no quotes - so an audit row containing `=HYPERLINK(...)` becomes
code the moment a compliance reviewer opens the export. `CsvCell()` prefixes a
single quote to any such cell, which is the OWASP-recommended neutralisation:
the spreadsheet renders the literal text and evaluates nothing.

**No client IP function.** Power Apps has no first-party way to read the client
IP address. `contract.lists.AuditLog.ClientIPAddress` says the column is
best-effort and must never be relied on as a compliance control, so this app
never writes it. It is displayed in the audit viewer when a flow has populated
it from the Teams host context, and left blank otherwise.

**No arcs.** There is no arc, path or canvas primitive. `ReadinessGauge` renders
an inline SVG donut inside an `htmlViewer`, driven by the `Percentage` input.
All numbers pushed into the SVG go through `Text(x, "[$-en-US]0.00")`, because a
viewer in a comma-decimal locale would otherwise emit `50,00` into a
`stroke-dasharray` and the arc would not draw.

**`htmlViewer` cannot be selected.** It has no `OnSelect`. The gauge and the
document card both put a transparent, focusable button over the visual to carry
the hit target and raise the component's own `OnSelect` behaviour property.

**Components cannot be nested.** A canvas component cannot contain another
component, so `DocumentCard` draws its own status pill instead of embedding
`StatusBadge`. Both call `StatusFill()` / `StatusTextColor()` from
`App.fx.yaml`, so the colours cannot drift apart. Components also need **Access
app scope** enabled to see those functions and, for `ScorecardLoader`, to write
the app-scope collections; `AccessAppScope: =true` is set on all five.

**No connector call belongs in a gallery template.** A gallery `Items` formula
and every formula in its template are re-evaluated on render and on scroll. The
tier-3 escalation preview called `Office365Users.ManagerV2()` from inside its
template, so it re-fired for up to 25 rows every time the list moved.
`btnBuildEscPreview` now resolves managers **once per distinct owner** into
`colEscManagers`, and the gallery does a `LookUp()`.

**A people picker whose `Items` reads its own `SearchText` is a control
referencing itself.** The Owner and Reviewer pickers are driven by a separate
search text box instead, so no control's `Items` depends on that control.

---

## 7. Creating and editing documents

Until this pass, no screen in the app wrote `Reviewer`, `ReviewDueDate`,
`DueDate`, `Owner`, `DocumentName` or `SharePointDocumentLink`, and there was no
create form anywhere. Two things followed from that.

**`Rejected -> Draft` was a dead end.** The contract's `reviewDueDatePresent`
guard requires a Review Due Date that is not in the past. Once a review cycle's
date had passed, a document that came back through `Rejected -> Draft` could
never re-enter `In Review` through the app: the only legal next move failed a
guard nothing in the app could satisfy. Rework had to be done by editing the
SharePoint list directly, which bypasses every guard in this source.

**Nothing generated `REG-YYYY-NNNN`,** although the contract says the id is
"auto-generated by Power Apps" - so `engine/src/documentId.ts` had no consumer.

### The detail panel now has two tabs

`Registry.fx.yaml`'s detail panel splits into **Status** (the read-only summary,
the status move, the append-only comment thread) and **Details** (the editable
fields). Two tabs rather than one long panel, because the edit fields would
otherwise push the comment thread off a 640px viewport.

| Field | Editable by | Gate |
|---|---|---|
| Reviewer | Contribute + FullControl | `RoleCanEditRegistry()` |
| Review due date | Contribute + FullControl | `RoleCanEditRegistry()` |
| Due date | Contribute + FullControl | `RoleCanEditRegistry()` |
| Owner | FullControl only | `RoleCanReassignOwner()` |

Both gates are derived from `contract.roles[].listPermissions.DocumentRegistry`
(`nfRoleListPermissions`), not hard-coded against role names. Reassigning
ownership is a FullControl act: it moves accountability for a regulated
document and, through `OwnerEmailText`, moves it out of the previous owner's
queue - so Regulatory Associates, who hold Contribute, get a read-only Owner
picker.

The save button **refuses** to write a reviewer who is also the owner, quoting
the contract guard by name. `reviewerIsNotOwner` is enforced on the transition
too, but writing a self-review and only failing later, on a different screen, is
how segregation of duties gets worked around by accident.

`OwnerEmailText` and `ReviewerEmailText` are **not** written here - see section
4 - and the success toast says so.

### Creating a document

"New document" opens a create panel beside the registry, visible only to roles
with Contribute or FullControl. It collects name, module, section, owner
(defaulting to the signed-in user), due date, document link and version, and
creates the row in `Draft` - `contract.statusMachine.initial` - with escalation
level 0 and no reviewer.

**The id is generated delegably.** `btnComputeNextDocId` runs

```
First(Sort(Filter(DocumentRegistry, StartsWith(DocumentID, "REG-" & year & "-")),
           DocumentID, SortOrder.Descending)).DocumentID
```

which is `SELECT TOP 1 ... ORDER BY DocumentID DESC` on the server - both
operators delegate on the indexed `DocumentID` column, so the answer cannot be
wrong because of the data row limit. `DocumentID` is fixed-width and
zero-padded, so lexicographic order is numeric order. The last four characters
are incremented and re-padded to
`contract.namingConventions.documentIdRegex`. If the year's sequence would pass
`9999` the button disables itself and says so, rather than emitting a
five-digit id that fails the regex.

**Collisions are handled, not hoped away.** `DocumentID` enforces unique values,
so two people creating a document in the same second compute the same id and the
loser's write is rejected. `btnCreateDocument` makes up to three attempts,
each preceded by `Refresh(DocumentRegistry)` so the recompute cannot be served
from the cache that produced the collision - by then the winner's row is
visible, so the recomputed id is the next one. The write itself lives in
`btnCreateAttempt` so the record literal exists exactly once and no control
selects itself.

**Not offered here:** changing `DocumentName`, `eCTDModule` or
`SharePointDocumentLink` after creation. Those are records changes on a
regulated document, and the deliberate decision is that they go through a
records process, not a text box.

---

## 8. Where the contract shows up

| Contract | Implementation |
|---|---|
| `statusMachine.transitions` | `nfTransitions` in `App.fx.yaml` - the only copy |
| `statusMachine.guardDefinitions` | `TransitionBlockReason()`; `CanTransition()` is a wrapper. Registry and Review both call it |
| `guardDefinitions.reviewerIsNotOwner` | `TransitionBlockReason()` compares the owner and reviewer emails; `btnSaveDetails` refuses the write, and `lblEditWarning` says so while the fields are on screen |
| `guardDefinitions.reviewerCommentsPresent` | The `reviewerComments` argument is **always** the note being typed with this move (`txtStatusNote` / `txtBoardNote`). Nothing read back off the document or off an earlier assignment is ever passed, so an approving comment from a previous round cannot stand as the justification for a rejection |
| `guardDefinitions.documentLinkPresent` | `IsAllowedDocumentLink()` - non-empty **and** `http`, `https`, `ms-word`, `ms-excel` or `ms-powerpoint`. Also gates the "Open document" button and the create form |
| `statusMachine.assignmentRanking` | `ScorecardLoader`: completed assignments outrank open ones, then `CompletedDate` descending; open ones by `AssignedDate` descending. **Never** `DueDate` |
| `statusMachine.readyStatuses` | `IsReadyStatus()` |
| `statusMachine.escalationResetStatuses` | `ResetsEscalationLevel()`, called by both `EscalationLevel` writes. Named separately from `IsReadyStatus()` so the reset rule is greppable |
| `statusMachine.terminal` | `IsTerminalStatus()`. Transcribed for completeness and **deliberately not used for the escalation reset** - the comment above it says why |
| `statusMachine.initial` | The create form writes `Draft` |
| `namingConventions.documentIdFormat` / `documentIdRegex` | `btnComputeNextDocId` and `nfDocumentIdMaxSequence` |
| `readinessScoring.overallFormula` / `moduleFormula` | `ReadinessPercent()` - the only division, and it is guarded |
| `readinessScoring.emptyModuleBehaviour` | `ReadinessPercent()` returns `Blank()`; the gauge shows `N/A`, the bar shows `N/A - no documents in this module` |
| `readinessScoring.roundingMode` / `precision` | `RoundDown((ready * 100) / total + 0.5, 0)` - see the note below |
| `readinessScoring.gaugeZones` | `GaugeZone()`, `GaugeZoneColor()`, `GaugeZoneHex()` |
| `readinessScoring.criticalPathAlert` | `galCriticalPath.Items` - both conditions, empty modules excluded |
| `readinessScoring.topOverdueCount` | `nfTopOverdueCount`, used by `galTopOverdue` |
| `dueDateBands` / `dueDateBands.dueSoonMaxDays` | `DueBandLabel()` (via `nfDueSoonMaxDays`), `DueBandColor()`, `DueBandText()`; ready statuses return `complete` |
| `roles[].screens` | `nfRoleGroups.Screens`, `RoleCanSeeScreen()`, and `RoleSeesDocumentDetail()` |
| `roles[].entraGroup` | `nfRoleGroups.EntraGroup`, used by the bootstrap probe |
| `roles[].listPermissions` | `nfRoleListPermissions`, `RoleCanReadReviewAssignments()`, `RoleCanEditRegistry()`, `RoleCanReassignOwner()` |
| `escalation.tiers` | `colEscalationTiers` and the Admin escalation preview |
| `auditing.trackedFields` | The Admin action filter, and the on-screen note that the submission-target bulk write produces **no** audit rows |
| `performanceTargets.galleryPageSize` | `nfGalleryPageSize` = 100 |
| `performanceTargets.galleryRefreshSeconds` | `nfScorecardRefreshMs` = 30000, `ScorecardLoader.scRefreshTimer` |
| `limits.powerAppsDelegationLimit` | `nfDelegationLimit`, and `Source/Properties.json` `DataLimit`. **Not** the truncation test - see section 4 |
| `lists.DocumentRegistry.columns.DocVersion` | Referenced as `DocVersion` everywhere. `Version` is a reserved SharePoint field name and does not appear in this source |

### Readiness rounding: the order of operations is load-bearing

`engine/src/readiness.ts` computes `(ready * 100) / total` and then
`Math.floor(x + 0.5)`, and its own comment says the multiply-first ordering is
deliberate: it keeps exact halves exact. The app used to compute
`Round(ready / total * 100, 0)`, which is not the same function. At 23 ready of
40, `(23*100)/40` is exactly `57.5` and rounds to **58**, while
`23/40*100` is `57.49999999999999` and rounds to **57** - a one-point
disagreement between the engine and the app at a perfectly ordinary registry
size, and the same divergence appears in 200ths and 400ths. `ReadinessPercent()`
now spells the engine's arithmetic out exactly, including the `RoundDown(x +
0.5, 0)` that is `Math.floor(x + 0.5)` for a non-negative percentage.

---

## 9. Assumptions and deliberate deviations

1. **Programme submission target.** `SubmissionTargetDate` is documented as a
   per-document override of "the configured programme target", but the contract
   defines no configuration list, and inventing one would put schema outside the
   contract. The app derives the effective programme target from the latest
   `SubmissionTargetDate` present in the registry, and the Admin screen writes a
   chosen target through to `SubmissionTargetDate` on every document in a chosen
   scope. **`SubmissionTargetDate` is not one of
   `contract.auditing.trackedFields`, so that bulk write produces no audit rows
   at all** - the on-screen note used to claim the Audit Logger recorded it, and
   now says the opposite, correctly. The confirm button states both the document
   count and the resulting flow-run volume (roughly three runs per document),
   because at ~500 documents that is ~1500 Power Automate runs against a seeded
   licence budget. The write **refuses to run** while the scorecard is
   truncated, or when the scope query returns fewer rows than the scorecard says
   the scope holds: a partial programme-wide date change announced as a complete
   one is worse than no change. It patches the records the scope query already
   returned rather than doing a `LookUp` per document inside the loop.

2. **Escalation thresholds are displayed, not edited.** `contract.escalation.tiers`
   is read by the daily reminder flow, not by the app. The Admin screen shows
   the tiers and lets an administrator change the hours used by the *preview*
   list, and says on screen that this does not reconfigure the flow.

3. **Office 365 Groups is a third connection.** The brief named SharePoint and
   Office 365 Users. Role resolution cannot be done with those two alone. It is
   Standard tier, so it costs no licence change. Section 5 covers both of its
   limitations and the Graph `/me/memberOf` replacement.

4. **The bootstrap runs on the Dashboard, not in `OnStart`.** A canvas app does
   not paint its first screen until `OnStart` returns, so "put non-blocking work
   behind `Set(varAppReady, true)`" only actually helps if that work leaves
   `OnStart` altogether. `OnStart` does local, connector-free work and returns;
   `tmrBootstrap` on the first screen resolves the Entra role 50 ms later, and
   `ScorecardLoader` on whichever screen is visible does the data work after
   that.

5. **Role starts least-privileged and is widened, never narrowed.** A
   Document Reviewer briefly sees the Dashboard shell while the probe runs.
   They cannot see data they lack SharePoint rights to, and the bootstrap
   forwards them to the Review board as soon as the role resolves.

6. **`Search()` is not offered anywhere in the UI.** Registry search is a
   prefix match on Document ID or Document Name; audit search is a prefix match
   on Document ID. A contains-match would need `Search()`, which is not
   delegable, and at 5000 items it would start returning wrong results with no
   error.

7. **`ClientIPAddress` is never written by the app.** See section 6.

8. **The person shadow columns are read, never written, by the app.** Contract
   v2.0.0 makes the flows their single writer. The cost is one flow cycle of
   staleness after an owner or reviewer change; the benefit is that there is
   exactly one writer and no way for the app and the flows to disagree about
   what the shadow says. Both call sites and the save toast state the trade.

9. **`Themes.json` is documentation.** Controls bind to the named formulas in
   `App.fx.yaml`, not to theme slots, so a missing or replaced theme cannot
   change the status badge colours or the gauge zones. `pac canvas unpack`
   regenerates `Themes.json`; re-apply these values after a round trip. The
   same is true of `Properties.json` - see section 2c.
