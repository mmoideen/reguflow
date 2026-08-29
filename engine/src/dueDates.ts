/**
 * Due-date colour banding for the Kanban board and the document cards
 * (PRD 3.2.2).
 *
 * Two rules in the contract exist specifically to stop the board lying:
 *
 * - Bands are evaluated against the *start of the current day* in the
 *   configured zone. A document due today is on the board all day, whatever
 *   the clock says. Comparing raw instants would paint a card due today at
 *   23:00 red from 00:00 onwards.
 * - Documents already in a ready status get the `complete` band and are never
 *   flagged overdue, so a submitted document does not turn the board red
 *   because its original due date has passed.
 *
 * "Due within 48h" is not re-derived here: `dueDateBands.dueSoonMaxDays` in the
 * contract states the bound as a number, and this module reads it. The band
 * conditions in the contract are prose; that number is the rule.
 */
import { dueDateBandColour, dueDateBands, timeZone as contractTimeZone } from './contract.js';
import type { CompleteBandLabel, DocumentStatus, DueDateBandLabel } from './contract.js';
import { wholeDaysBetween } from './dates.js';
import type { RegistryDocument } from './types.js';

/** The `complete` pseudo-band plus the three real bands. */
export type DueDateLabel = DueDateBandLabel | CompleteBandLabel;

/** How a document's due date should be presented. */
export interface DueDateClassification {
  readonly label: DueDateLabel;
  readonly colour: string;
  /**
   * Whole calendar days from today to the due date in the configured zone.
   * Negative when the due date has passed. Still reported for documents in a
   * ready status, where it is informational rather than a colour driver.
   */
  readonly daysUntilDue: number;
  /** Whole days past due, or 0 when not overdue. */
  readonly daysOverdue: number;
  readonly overdue: boolean;
  /** True when the document is in one of the contract's excluded statuses. */
  readonly complete: boolean;
}

/** True when the status bypasses banding entirely. */
export function isExcludedFromBanding(status: DocumentStatus): boolean {
  return dueDateBands.excludedStatuses.includes(status);
}

/**
 * Classifies one document's due date as of `now`.
 *
 * @param doc  the registry row
 * @param now  the evaluation instant
 * @param zone override for the evaluation timezone; defaults to the contract's
 */
export function classifyDueDate(
  doc: RegistryDocument,
  now: Date,
  zone: string = contractTimeZone,
): DueDateClassification {
  const daysUntilDue = wholeDaysBetween(now, doc.dueDate, zone);

  if (isExcludedFromBanding(doc.status)) {
    return {
      label: dueDateBands.excludedStatusLabel,
      colour: dueDateBands.excludedStatusColour,
      daysUntilDue,
      daysOverdue: 0,
      overdue: false,
      complete: true,
    };
  }

  let label: DueDateBandLabel;
  if (daysUntilDue < 0) {
    label = 'overdue';
  } else if (daysUntilDue <= dueDateBands.dueSoonMaxDays) {
    label = 'dueSoon';
  } else {
    label = 'onTrack';
  }

  return {
    label,
    colour: dueDateBandColour(label),
    daysUntilDue,
    daysOverdue: daysUntilDue < 0 ? -daysUntilDue : 0,
    overdue: label === 'overdue',
    complete: false,
  };
}

/** Convenience predicate over `classifyDueDate`. */
export function isOverdue(doc: RegistryDocument, now: Date, zone: string = contractTimeZone): boolean {
  return classifyDueDate(doc, now, zone).overdue;
}
