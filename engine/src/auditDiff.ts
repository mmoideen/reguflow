/**
 * The Audit Log writer's diff logic (PRD 3.3.4).
 *
 * Compares two versions of a registry row and emits one audit entry per changed
 * tracked field. Which fields are tracked, and which `Action` each one writes,
 * is not decided here: `auditing.trackedFields` in the contract declares all
 * eight pairs, and this module implements exactly that list. The `TrackedColumn`
 * union is anchored in `contract.ts` and verified against the JSON at import
 * time, so a column added to the contract without a renderer here is a compile
 * error, and one renamed in the contract is an import-time failure.
 *
 * Details that matter for a 7-year compliance record:
 *
 * - Empty is a value. Clearing a Reviewer is a change and is logged, with an
 *   empty `NewValue`, exactly as assigning one is.
 * - Person fields render as the UPN (`auditing.personRendering`), which is what
 *   Power Automate writes and what an auditor can resolve back to a human years
 *   later. A display name is not stable enough to be evidence.
 * - `EventTimestamp` is an explicit ISO-8601 UTC instant, because the
 *   SharePoint `Created` field records when the *flow* ran, not when the change
 *   happened, and cannot be back-dated.
 * - Every entry carries `DocumentIDText` as well as the `RegistryDocumentID`
 *   lookup. A lookup whose target row is deleted renders as blank, which would
 *   leave the deletion entry unable to name the document it is about.
 * - Values are truncated to `auditing.valueMaxLength`. SharePoint silently
 *   rejects an over-long write; truncating here keeps a partial record rather
 *   than losing the entry.
 * - Deletions are recorded when `auditing.recordDeletions` says so. Without an
 *   entry, a row can leave the readiness denominator with no trace, which both
 *   raises the score and destroys the record of why.
 */
import { auditDocumentIdTextMaxLength, auditing, timeZone as contractTimeZone } from './contract.js';
import type { AuditAction, TrackedColumn } from './contract.js';
import { formatDayInZone, toIsoUtc } from './dates.js';
import { renderPerson } from './types.js';
import type { AuditEntry, Person, RegistryDocument } from './types.js';

/** Options for `diffDocument`. */
export interface AuditDiffOptions {
  /**
   * Best-effort client IP. Power Apps has no first-party client IP function, so
   * this is blank unless the Teams host context supplied one. It is never a
   * compliance control.
   */
  readonly clientIpAddress?: string | null | undefined;
  readonly timeZone?: string | undefined;
}

/** The registry fields the Audit Log tracks. Declared by the contract. */
export type TrackedField = TrackedColumn;

type FieldRenderer = (doc: RegistryDocument, zone: string) => string;

/** Renders a DateOnly column as its calendar day in the contract zone. */
function renderDay(value: Date | null, zone: string): string {
  if (value === null) return '';
  if (Number.isNaN(value.getTime())) return '';
  // A time-of-day difference on the same calendar day is not a change.
  return formatDayInZone(value, zone);
}

/**
 * One renderer per tracked column. `Record<TrackedColumn, ...>` is what forces
 * this map to stay in step with the contract: a new tracked column will not
 * compile until it has a renderer.
 */
const RENDERERS: Readonly<Record<TrackedColumn, FieldRenderer>> = {
  Status: (doc) => doc.status,
  Owner: (doc) => renderPerson(doc.owner),
  Reviewer: (doc) => renderPerson(doc.reviewer),
  DueDate: (doc, zone) => renderDay(doc.dueDate, zone),
  eCTDModule: (doc) => doc.module,
  SharePointDocumentLink: (doc) => doc.sharePointDocumentLink ?? '',
  ApprovalDate: (doc, zone) => renderDay(doc.approvalDate, zone),
  Comments: (doc) => doc.comments ?? '',
};

/**
 * Truncates a value to the Audit Log column maximum. Uses code units, matching
 * SharePoint's own limit, and never returns more than `auditing.valueMaxLength`.
 */
export function truncateAuditValue(value: string, maxLength: number = auditing.valueMaxLength): string {
  if (maxLength < 0) throw new RangeError(`maxLength must be non-negative, got ${maxLength}.`);
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/** The `DocumentIDText` copy of the ID, trimmed to its own narrower column. */
function documentIdTextOf(documentId: string): string {
  return truncateAuditValue(documentId, auditDocumentIdTextMaxLength);
}

/**
 * One audit entry per changed tracked field, in the contract's declared order.
 *
 * Returns an empty array when nothing tracked changed, so the caller writes
 * nothing. Untracked edits (DocumentName, DocVersion, Section, EscalationLevel)
 * never produce entries; the contract's Action choices have no value for them.
 */
export function diffDocument(
  previous: RegistryDocument,
  next: RegistryDocument,
  actor: Person,
  now: Date,
  options: AuditDiffOptions = {},
): AuditEntry[] {
  const zone = options.timeZone ?? contractTimeZone;
  const eventTimestamp = toIsoUtc(now);
  const clientIpAddress = options.clientIpAddress ?? null;
  const registryDocumentId = next.documentId;
  const documentIdText = documentIdTextOf(registryDocumentId);

  const entries: AuditEntry[] = [];
  for (const tracked of auditing.trackedFields) {
    const render: FieldRenderer = RENDERERS[tracked.column];
    const oldValue = render(previous, zone);
    const newValue = render(next, zone);
    if (oldValue === newValue) continue;
    entries.push({
      eventTimestamp,
      actorUser: actor,
      action: tracked.action,
      registryDocumentId,
      documentIdText,
      oldValue: truncateAuditValue(oldValue),
      newValue: truncateAuditValue(newValue),
      clientIpAddress,
    });
  }
  return entries;
}

/** The `Action` the contract assigns to one tracked column. */
export function actionForTrackedField(column: TrackedColumn): AuditAction {
  const rule = auditing.trackedFields.find((candidate) => candidate.column === column);
  if (rule === undefined) {
    throw new RangeError(`"${column}" is not one of the contract's tracked audit fields.`);
  }
  return rule.action;
}

/** The audit entry for a newly created registry row. */
export function documentCreatedEntry(
  document: RegistryDocument,
  actor: Person,
  now: Date,
  options: AuditDiffOptions = {},
): AuditEntry {
  return {
    eventTimestamp: toIsoUtc(now),
    actorUser: actor,
    action: 'DocumentCreated',
    registryDocumentId: document.documentId,
    documentIdText: documentIdTextOf(document.documentId),
    oldValue: '',
    newValue: truncateAuditValue(document.status),
    clientIpAddress: options.clientIpAddress ?? null,
  };
}

/**
 * The audit entry for a deleted registry row, or `null` when the contract does
 * not require deletions to be recorded.
 *
 * The old value is the status the row died in, which is the fact that matters:
 * it says whether the document was still counting against readiness. The new
 * value is empty, mirroring `documentCreatedEntry` from the other end of the
 * row's life. `documentIdText` is what makes the entry legible at all once the
 * `RegistryDocumentID` lookup has nothing left to point at.
 */
export function diffDeletion(
  document: RegistryDocument,
  actor: Person,
  now: Date,
  options: AuditDiffOptions = {},
): AuditEntry | null {
  if (!auditing.recordDeletions) return null;
  return {
    eventTimestamp: toIsoUtc(now),
    actorUser: actor,
    action: 'DocumentDeleted',
    registryDocumentId: document.documentId,
    documentIdText: documentIdTextOf(document.documentId),
    oldValue: truncateAuditValue(document.status),
    newValue: '',
    clientIpAddress: options.clientIpAddress ?? null,
  };
}
