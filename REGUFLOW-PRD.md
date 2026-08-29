# Product Requirements Document: ReguFlow

## 1. Product Overview

### 1.1 Purpose

ReguFlow is a regulatory submission readiness tracker built on the Microsoft Power Platform (SharePoint, Power Apps, Power Automate) and delivered through Microsoft Teams. It addresses the exact pain point Contoso Therapeutics will face as its new Senior Director of Regulatory Affairs steps into the role: tracking the completeness of hundreds of documents across FDA eCTD modules, assigning ownership, routing documents for review, and generating a real-time readiness scorecard for leadership. ReguFlow replaces the current state of scattered spreadsheets, email reminders, and status meetings with a structured, automated, and auditable workflow. It is intentionally lightweight and fast to deploy, designed to go from zero to production in under two weeks while still demonstrating production discipline: versioned schemas, role-based access, automated alerting, and a complete audit trail.

### 1.2 Core Objectives

1. Provide a single structured repository for all eCTD submission documents, organized by module, with clear ownership, status, and review history.
2. Automate the reminder and escalation workflow so that overdue documents are surfaced to regulatory leadership without manual tracking.
3. Generate a real-time readiness scorecard showing module-level and overall submission completeness, accessible to regulatory staff and executives.
4. Enforce role-based access so that document reviewers see only the documents assigned to them, and executives see only the scorecard.
5. Deliver all of this inside Microsoft Teams and SharePoint, requiring no new infrastructure, no new vendor, and no training outside Contoso Therapeutics' existing M365 ecosystem.

### 1.3 Target Users

| Role | Description | Primary Needs |
|------|-------------|---------------|
| Regulatory Affairs Director | The new senior hire owning the submission strategy | Full visibility into all modules, ability to reassign owners, and escalation control |
| Regulatory Associate | Staff preparing and QCing individual documents | A clear task list, document upload workflow, and review feedback loop |
| Document Reviewer | Cross-functional reviewers (CMC, clinical, nonclinical) | A queue of documents pending review with due dates and review instructions |
| Executive | C-suite and program leadership | A single-page scorecard showing submission readiness without document-level detail |
| IT Administrator | The person managing permissions and automation | Access to audit logs, workflow health, and user provisioning |

---

## 2. Technical Architecture

### 2.1 Stack Overview

| Layer | Technology | Purpose |
|-------|------------|---------|
| Document Storage | SharePoint Online document library | Version-controlled document storage with metadata |
| Structured Data | SharePoint Lists (custom lists) | Document registry, review assignments, and audit log |
| Application Layer | Power Apps (Canvas app) | User interface for document management and scorecard |
| Workflow Engine | Power Automate | Reminders, escalations, approvals, and Teams notifications |
| Collaboration | Microsoft Teams | Bot notifications, tab embedding, and channel alerts |
| Reporting | Power BI (optional, lightweight) | Historical trends and executive dashboards |
| Identity | Microsoft Entra ID | SSO, role-based list permissions, and app role claims |

### 2.2 High-Level Architecture

```
Microsoft Teams
    |
    |-- ReguFlow Tab (Power Apps Canvas)
    |-- Teams Bot (Power Automate Adaptive Cards)
    v
Power Apps (Canvas)
    |
    |-- Document Upload Form
    |-- Review Assignment Board
    |-- Readiness Scorecard
    |-- Audit Log Viewer
    v
SharePoint Online
    |
    |-- Document Library: eCTD Documents (with metadata)
    |-- List: Document Registry (metadata, status, owner)
    |-- List: Review Assignments (reviewer, due date, feedback)
    |-- List: Audit Log (who, what, when)
    v
Power Automate
    |
    |-- Daily Reminder Flow
    |-- Escalation Flow (overdue > 48h)
    |-- Approval Flow (document QC -> review -> final)
    |-- Completion Celebration Flow (module hits 100%)
```

### 2.3 Critical Architecture Decisions

**Decision 1: SharePoint Lists as the system of record, not a separate database.**
All structured data lives in SharePoint Lists. This eliminates the need for Azure SQL, Cosmos DB, or any external data store. It means that Contoso Therapeutics' existing SharePoint administrators can manage backups, permissions, and retention without learning a new system. The trade-off is that SharePoint Lists have query limitations (5000 items per view, throttled at 5000 for complex filters). Given that a single eCTD submission contains roughly 200--500 documents, this limit is not a concern for Contoso Therapeutics' current scale.

**Decision 2: Power Apps Canvas app over model-driven app.**
A Canvas app is chosen because it allows pixel-precise UI design, custom components (like the readiness scorecard gauge), and responsive layouts that work on desktop and tablet. A model-driven app would be faster to build but would look generic and lack the polish expected for an executive-facing tool. The trade-off is slightly more development time (2--3 days vs. 1 day), which is acceptable given the two-week timeline.

**Decision 3: Approval workflow via Power Automate, not custom code.**
Power Automate's built-in approval actions provide native Teams notifications, email fallbacks, delegation, and timeout handling. Building a custom approval engine would add a week of development and introduce failure modes that Power Automate already handles. The trade-off is less flexibility in approval logic, but the standard linear flow (QC -> Regulatory Review -> Final Sign-Off) maps cleanly to Power Automate's sequential approval pattern.

**Decision 4: Document metadata is the source of truth for readiness scoring.**
The readiness scorecard is computed from SharePoint List columns, not from scanning the document library. When a user marks a document as "Approved" in the Document Registry list, the scorecard updates immediately. This decouples the readiness metric from the physical document state and allows for documents that are approved in principle but still undergoing final formatting.

---

## 3. Functional Requirements

### 3.1 Identity, Multi-Tenancy, and RBAC

**Role Definitions (SharePoint Permissions + Entra Groups):**

| Entra Group | SharePoint List Permissions | Power Apps Access |
|-------------|------------------------------|-------------------|
| `Regulatory-Directors` | Full Control on all lists | Full app access including admin screens |
| `Regulatory-Associates` | Contribute on Document Registry and Review Assignments; Read on Audit Log | Standard user access |
| `Document-Reviewers` | Contribute on Review Assignments (only rows where `ReviewerEmail = [Me]`); Read on Document Registry | Reviewer queue only |
| `Executives` | Read on Document Registry; Read on Audit Log | Scorecard view only (no document detail) |
| `IT-Admins` | Full Control on all lists | Full app access including configuration screens |

**Provisioning Flow:**
1. IT admin adds users to Entra security groups.
2. SharePoint list permissions are inherited from group membership.
3. Power Apps uses the `User().Email` function to look up the user's group membership and conditionally show/hide screens.

### 3.2 Core Domain Features

**Feature 3.2.1: Document Registry**
- A SharePoint List with columns: DocumentID, DocumentName, eCTDModule, Section, Owner, Status, DueDate, Reviewer, ReviewDueDate, ApprovalDate, Version, Comments, SharePointDocumentLink.
- Status values: Draft, In Review, QC Pending, Approved, Submitted, Rejected.
- Owners and reviewers are assigned from a dropdown of Contoso Therapeutics users (pulled from Entra).
- Documents are linked to files in the SharePoint document library via a lookup column.

**Feature 3.2.2: Review Assignment Board**
- A Kanban-style board in Power Apps showing documents by status.
- Users can drag documents between statuses (with validation: cannot move to "Approved" without reviewer sign-off).
- Filterable by module, owner, reviewer, and due date range.
- Color coding: green (on track), yellow (due within 48h), red (overdue).

**Feature 3.2.3: Readiness Scorecard**
- A single-screen view showing:
  - Overall readiness: percentage of all documents marked "Approved" or "Submitted".
  - Module-level breakdown: 5 progress bars (Module 1 through Module 5) with document counts.
  - Critical path alerts: modules with < 50% readiness and < 30 days to submission target.
  - Top 5 overdue documents table.
- Updated in real time (Power Apps automatically refreshes gallery data every 30 seconds).

**Feature 3.2.4: Automated Reminder and Escalation**
- Daily Power Automate flow runs at 8:00 AM ET.
- Sends a Teams adaptive card to each user with documents due today or overdue.
- If a document is overdue by > 48 hours, the flow escalates: sends a Teams message to the Regulatory Director and posts in the Regulatory Affairs channel.
- If a document is overdue by > 7 days, the flow sends an email to the document owner, their manager (looked up from Entra), and the Regulatory Director.

**Feature 3.2.5: Module Completion Celebration**
- When all documents in a module are marked "Approved" or "Submitted", a Power Automate flow posts a congratulatory message in the Regulatory Affairs Teams channel.
- Message includes the module name, completion date, and a shout-out to the owners.
- This is a morale feature, but it reinforces the visibility of progress.

**Feature 3.2.6: Audit Log**
- Every status change, owner reassignment, and review action is logged to the Audit Log list.
- Columns: Timestamp, User, Action, DocumentID, OldValue, NewValue, IPAddress (from Power Apps).
- The Audit Log is read-only for all users except IT Admins.
- Exportable to Excel for compliance review.

### 3.3 Background Workflows

**Workflow 3.3.1: Daily Reminder Flow**
- Trigger: Scheduled, daily at 8:00 AM ET.
- Actions: Get items from Document Registry where DueDate <= Today and Status != "Approved".
- Group by owner email.
- Send Teams adaptive card to each owner with their pending items.
- If any item is overdue > 48h, trigger Escalation sub-flow.

**Workflow 3.3.2: Document Approval Flow**
- Trigger: When a document status is changed to "In Review" in the Document Registry.
- Actions: Start an approval action assigned to the Reviewer.
- Reviewer receives a Teams adaptive card with document link, review instructions, and Approve/Reject buttons.
- On Approve: update status to "QC Pending", notify owner.
- On Reject: update status to "Rejected", append reviewer comments to the Comments field, notify owner.
- Timeout: if no response in 72 hours, auto-escalate to Regulatory Director.

**Workflow 3.3.3: Module Completion Check**
- Trigger: When any document status is updated.
- Actions: Count documents in the same module where Status != "Approved" and Status != "Submitted".
- If count == 0, post celebration message in Teams channel.

**Workflow 3.3.4: Audit Log Writer**
- Trigger: When any item in Document Registry is modified.
- Actions: Compare old and new values for key columns (Status, Owner, Reviewer, DueDate).
- If changed, append a row to the Audit Log list.

---

## 4. Database Schema

### 4.1 SharePoint Lists

**List: Document Registry**

| Column | Type | Required | Notes |
|--------|------|----------|-------|
| DocumentID | Single line of text | Yes | Auto-generated format: REG-YYYY-NNNN |
| DocumentName | Single line of text | Yes | User-friendly name |
| eCTDModule | Choice | Yes | Module 1, Module 2, Module 3, Module 4, Module 5 |
| Section | Single line of text | No | e.g., "2.7.3", "3.2.P.1" |
| Owner | Person | Yes | Entra user lookup |
| Status | Choice | Yes | Draft, In Review, QC Pending, Approved, Submitted, Rejected |
| DueDate | Date | Yes | Target completion date |
| Reviewer | Person | No | Entra user lookup |
| ReviewDueDate | Date | No | Target review completion date |
| ApprovalDate | Date | No | Auto-set when status changes to Approved |
| Version | Single line of text | No | Document version (e.g., "v2.1") |
| Comments | Multiple lines of text | No | Threaded comments (append-only) |
| SharePointDocumentLink | Hyperlink | Yes | Link to file in document library |
| Created | Date | Auto | SharePoint default |
| Modified | Date | Auto | SharePoint default |

**List: Review Assignments**

| Column | Type | Required | Notes |
|--------|------|----------|-------|
| AssignmentID | Single line of text | Yes | Auto-generated |
| DocumentID | Lookup | Yes | References Document Registry |
| Reviewer | Person | Yes | Entra user lookup |
| AssignedDate | Date | Auto | Date of assignment |
| DueDate | Date | Yes | Review deadline |
| ReviewStatus | Choice | Yes | Pending, In Progress, Complete, Overdue |
| ReviewerComments | Multiple lines of text | No | Feedback from reviewer |
| CompletedDate | Date | No | Date of completion |

**List: Audit Log**

| Column | Type | Required | Notes |
|--------|------|----------|-------|
| Timestamp | Date | Auto | SharePoint default |
| User | Person | Yes | Who made the change |
| Action | Choice | Yes | StatusChange, OwnerChange, ReviewerChange, DueDateChange, DocumentUpload |
| DocumentID | Lookup | Yes | References Document Registry |
| OldValue | Single line of text | No | Previous value |
| NewValue | Single line of text | No | New value |
| IPAddress | Single line of text | No | Captured from Power Apps |

### 4.2 SharePoint Document Library

**Library: eCTD Documents**

| Column | Type | Required | Notes |
|--------|------|----------|-------|
| DocumentName | Single line of text | Yes | File name |
| eCTDModule | Choice | Yes | Module 1--5 |
| DocumentType | Choice | Yes | Protocol, Report, Summary, Correspondence, Other |
| Version | Single line of text | No | Document version |
| Owner | Person | Yes | Entra user lookup |
| Status | Choice | Yes | Draft, Final, Superseded |
| Content Type | Default | Auto | Document |

---

## 5. API and Server Actions

### 5.1 Power Apps Connectors

| Connector | Action | Purpose |
|-----------|--------|---------|
| SharePoint | GetItems, Patch, CreateItem | CRUD on Document Registry, Review Assignments, Audit Log |
| SharePoint | GetFileContent, CreateFile | Document upload and download |
| Office 365 Users | GetManager(V2) | Manager lookup for escalation |
| Office 365 Outlook | SendEmailV2 | Escalation emails |
| Microsoft Teams | PostAdaptiveCardInChatOrChannel | Notifications and approvals |
| Power BI | GetDatasets | Optional: embed readiness trend chart |

### 5.2 Power Automate Flow Endpoints

| Flow | Trigger | Frequency |
|------|---------|-----------|
| Daily Reminders | Scheduled | Daily 8:00 AM ET |
| Document Approval | SharePoint item modified | Event-driven |
| Module Completion | SharePoint item modified | Event-driven |
| Audit Logger | SharePoint item modified | Event-driven |
| Escalation | Called by Daily Reminders | As needed |

---

## 6. User Interface

### 6.1 Layout Structure

**Power Apps Canvas App (4 Screens):**

1. **Dashboard Screen:** Readiness scorecard, top overdue items, and quick-action buttons.
2. **Registry Screen:** Document registry gallery with search, filter, and status update.
3. **Review Screen:** Kanban board for reviewers and regulatory staff.
4. **Admin Screen:** Audit log viewer, user management, and configuration (IT Admin and Regulatory Director only).

**Teams Integration:**
- ReguFlow is available as a Teams personal app and as a tab in the Regulatory Affairs channel.
- Teams bot sends adaptive cards for approvals, reminders, and escalations.

### 6.2 Key Components

**Component: ReadinessGauge**
- Circular gauge showing overall submission readiness (0--100%).
- Color zones: red (0--49%), yellow (50--79%), green (80--100%).
- Clicking the gauge navigates to the Registry screen filtered by non-approved documents.

**Component: ModuleProgressBars**
- 5 horizontal progress bars, one per eCTD module.
- Each bar shows count of approved / total documents.
- Bars animate on load for visual impact.

**Component: DocumentCard**
- Card showing document name, module, owner avatar, status badge, and due date.
- Status badge color: gray (Draft), blue (In Review), orange (QC Pending), green (Approved), purple (Submitted), red (Rejected).
- Tap to open detail panel with full metadata, document link, and comment thread.

**Component: ReviewQueueCard**
- Adaptive card in Teams showing document to review, due date, and Approve/Reject buttons.
- Includes direct link to the document in SharePoint.

### 6.3 Performance Targets

| Metric | Target | Measurement |
|--------|--------|-------------|
| App load time | < 3 seconds | Power Apps monitor |
| Status update latency | < 2 seconds | User perception + SharePoint sync |
| Teams notification delivery | < 1 minute | Power Automate run history |
| Document registry search | < 1 second | Power Apps gallery filter |
| Audit log query | < 3 seconds | SharePoint list view |

---

## 7. Implementation Phases

### Phase 1: Foundation (Days 1--3)

1. Create SharePoint site (or reuse existing Regulatory Affairs site).
2. Create Document Registry, Review Assignments, and Audit Log lists with all columns.
3. Create eCTD Documents library with metadata columns.
4. Set up Entra security groups and SharePoint permissions.

**Deliverable:** SharePoint infrastructure ready with sample data.

### Phase 2: Power Apps Build (Days 4--7)

1. Build the Canvas app: 4 screens, navigation, and data connections.
2. Implement the Document Registry gallery with search and filter.
3. Build the Review Kanban board with drag-and-drop status updates.
4. Build the Readiness Scorecard with gauge and progress bars.
5. Implement role-based screen visibility.

**Deliverable:** Functional Power Apps with all screens and data binding.

### Phase 3: Power Automate Workflows (Days 8--10)

1. Build the Daily Reminder flow.
2. Build the Document Approval flow with Teams adaptive cards.
3. Build the Module Completion celebration flow.
4. Build the Audit Logger flow.
5. Test all flows with synthetic data.

**Deliverable:** All flows running and tested.

### Phase 4: Teams Integration and Hardening (Days 11--14)

1. Package the app for Teams (manifest + icons).
2. Deploy as Teams personal app and channel tab.
3. Configure Teams bot for adaptive card delivery.
4. Run security review: permissions, guest access, audit logging.
5. Create runbook and train Regulatory Director.

**Deliverable:** Production-ready ReguFlow in Teams with documentation.

---

## 8. Non-Functional Requirements

### 8.1 Security

- All SharePoint lists have item-level permissions enforced via Power Apps, not relying solely on list-level permissions.
- The Audit Log list is write-only via Power Automate; no user has direct edit access.
- Guest access is disabled on the SharePoint site.
- All Power Automate flows run under a service account with least-privilege access.

### 8.2 Scalability

- SharePoint Lists handle up to 30 million items but throttle views at 5000. Given Contoso Therapeutics' scale (< 1000 documents per submission), this is not a constraint.
- If document volume grows beyond 5000, implement indexed columns and filtered views.

### 8.3 Availability

- SharePoint Online SLA: 99.9%.
- Power Apps and Power Automate SLA: 99.9%.
- No single point of failure; if a flow fails, manual status updates in SharePoint still work.

### 8.4 Observability

- Power Automate run history provides execution logs for all flows.
- Power Apps monitor captures load times, errors, and user actions.
- SharePoint audit log (native) captures list and library access.

### 8.5 Compliance

- Audit log retained for 7 years (aligned with clinical record retention).
- SharePoint versioning enabled on the eCTD Documents library (major versions retained for 500 iterations).
- No patient data is stored; only regulatory document metadata.

---

## 9. Optimization Recommendations

**SharePoint performance:**
- Index the `Status`, `DueDate`, and `eCTDModule` columns on the Document Registry list to keep gallery load times under 1 second.
- Use Power Apps `Concurrent()` function to load multiple data sources in parallel.

**Power Apps performance:**
- Limit the Document Registry gallery to 100 items with a "Load more" button rather than loading the entire list.
- Use collections for static data (like the eCTD module list) to reduce data source calls.

**Workflow reliability:**
- Add a "dead man's switch" to the Daily Reminder flow: if the flow fails 3 consecutive days, send an email to IT admin.
- Use Scope actions in Power Automate to catch and log errors without failing the entire flow.

**Cost control:**
- Power Apps per-user plan is required for the Regulatory Director and associates (~$20/user/month).
- Document reviewers and executives can use the seeded Power Apps license if Contoso Therapeutics has M365 E3/E5.
- No additional Azure resources are needed; total monthly cost is <$100 for licenses.

---

## 10. Success Metrics

| Metric | Baseline | Target (60 days) |
|--------|----------|------------------|
| Document tracking method | Spreadsheets and email | 100% in ReguFlow |
| Mean time to find document status | 15+ minutes (email/Slack) | < 30 seconds |
| Overdue document escalation lag | Days (manual) | < 48 hours (automated) |
| Submission readiness visibility | Weekly status meeting | Real-time scorecard |
| User adoption (regulatory staff) | 0 | 100% of regulatory team |
| Monthly platform cost | N/A | < $100 |

---

## 11. Open Questions and Risks

1. **Open: Does Contoso Therapeutics have a structured eCTD module breakdown already?** If not, the initial list of documents and modules must be created with the Regulatory Director's input. The PRD assumes a standard CTD structure but Contoso Therapeutics may have custom sections.
2. **Open: Who are the document reviewers?** The approval flow requires knowing which roles (CMC, clinical, nonclinical) review which modules. This mapping must be defined during onboarding.
3. **Risk: Power Apps licensing confusion.** Contoso Therapeutics may not have Power Apps per-user licenses. If only seeded licenses (M365) are available, the app will work but Premium connectors (like certain SharePoint actions) may require per-app passes. License audit is a Day 1 prerequisite.
4. **Risk: SharePoint list view threshold.** If the Document Registry grows beyond 5000 items without indexed columns, views will break. The PRD assumes < 1000 items in Phase 1; indexing must be applied before scaling.
5. **Open: Will Contoso Therapeutics want to integrate with an eTMF system (Veeva, Phlexglobal)?** If yes, this is a Phase 2 expansion requiring API connectors. The current PRD assumes manual document upload to SharePoint.
