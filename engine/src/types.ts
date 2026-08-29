/**
 * Domain types for the ReguFlow rules engine.
 *
 * These are the in-memory shapes the rules operate on. They deliberately mirror
 * the SharePoint columns declared in the contract, with three conventions:
 *
 * 1. Optional SharePoint columns are modelled as `T | null`, never as optional
 *    properties. A missing value and an absent property are the same thing in
 *    SharePoint, and `exactOptionalPropertyTypes` makes the distinction painful
 *    for no benefit.
 * 2. Person columns are `Person | null`, and every rendering of a person uses
 *    its UPN, matching what Power Automate writes into the Audit Log.
 * 3. Nothing in the engine reads the ambient clock. Anything time-dependent
 *    takes an explicit `now: Date` or a `Clock`.
 */
import type { AuditAction, DocumentStatus, ECTDModule, ReviewOutcome, ReviewStatus, RoleKey } from './contract.js';

export type { AuditAction, DocumentStatus, ECTDModule, ReviewOutcome, ReviewStatus, RoleKey };

/**
 * An Entra user as the engine sees one. `upn` is the user principal name and is
 * the only field the engine ever compares or renders; `displayName` exists for
 * notification copy.
 */
export interface Person {
  readonly upn: string;
  readonly displayName: string | null;
}

/** One row of the Document Registry list. */
export interface RegistryDocument {
  readonly documentId: string;
  readonly documentName: string;
  readonly module: ECTDModule;
  readonly section: string | null;
  readonly owner: Person | null;
  readonly status: DocumentStatus;
  /** DateOnly column. Only the calendar day in the configured zone is meaningful. */
  readonly dueDate: Date;
  readonly reviewer: Person | null;
  /** DateOnly column. */
  readonly reviewDueDate: Date | null;
  /** DateOnly column. Set on entering Approved, cleared on leaving a ready status. */
  readonly approvalDate: Date | null;
  readonly docVersion: string | null;
  readonly comments: string | null;
  readonly sharePointDocumentLink: string | null;
  /** Per-document override of the programme submission target. */
  readonly submissionTargetDate: Date | null;
  /** Highest escalation tier already notified for the current overdue episode. */
  readonly escalationLevel: number;
  readonly lastReminderSent: Date | null;
}

/** One row of the Review Assignments list. */
export interface ReviewAssignment {
  readonly assignmentId: string;
  /** Lookup on DocumentRegistry.DocumentID. */
  readonly registryDocumentId: string;
  readonly reviewer: Person;
  readonly assignedDate: Date | null;
  readonly dueDate: Date;
  readonly reviewStatus: ReviewStatus;
  readonly reviewOutcome: ReviewOutcome | null;
  readonly reviewerComments: string | null;
  readonly completedDate: Date | null;
}

/** One row of the append-only Audit Log list. */
export interface AuditEntry {
  /** ISO-8601 instant in UTC, e.g. `2026-03-08T13:00:00.000Z`. */
  readonly eventTimestamp: string;
  readonly actorUser: Person;
  readonly action: AuditAction;
  /** Lookup on DocumentRegistry.DocumentID. */
  readonly registryDocumentId: string;
  /**
   * Plain-text copy of the document ID. A SharePoint lookup renders blank once
   * its target row is gone, so the deletion entry - the one an auditor most
   * needs to read - would otherwise be the one entry unable to name its
   * document.
   */
  readonly documentIdText: string;
  readonly oldValue: string;
  readonly newValue: string;
  readonly clientIpAddress: string | null;
}

/**
 * The only source of "now" in the engine. Production wires this to
 * `systemClock`; tests wire it to `fixedClock(...)`. No module calls
 * `Date.now()` or `new Date()` with no arguments.
 */
export interface Clock {
  now(): Date;
}

/** A clock backed by the host machine. The single sanctioned use of `Date.now()`. */
export const systemClock: Clock = {
  now(): Date {
    return new Date(Date.now());
  },
};

/** A clock frozen at a fixed instant. */
export function fixedClock(instant: Date): Clock {
  const frozen = new Date(instant.getTime());
  if (Number.isNaN(frozen.getTime())) {
    throw new TypeError('fixedClock requires a valid Date.');
  }
  return {
    now(): Date {
      return new Date(frozen.getTime());
    },
  };
}

/** Renders a person as the UPN string the Audit Log stores. Empty for `null`. */
export function renderPerson(person: Person | null): string {
  if (person === null) return '';
  return person.upn;
}

/**
 * The identity key for a person: the UPN, trimmed and case-folded.
 *
 * Entra user principal names are case-insensitive, so `Alice@contoso.com`
 * and `alice@contoso.com` are one person. Comparing them as raw strings
 * splits that person into two owners, two escalation episodes and two entries
 * in a celebration shout-out. Every comparison, dedupe and grouping in the
 * engine goes through this one function, so the rule is defined once.
 */
export function personKey(person: Person | null): string {
  return renderPerson(person).trim().toLowerCase();
}

/** True when a person reference is absent or has a blank UPN. */
export function isPersonEmpty(person: Person | null): boolean {
  return personKey(person) === '';
}

/**
 * Compares two person references by UPN, case-insensitively, treating blank and
 * `null` as equal.
 */
export function samePerson(a: Person | null, b: Person | null): boolean {
  return personKey(a) === personKey(b);
}
