/**
 * Shared builders for the engine tests.
 *
 * `nyTime` uses the engine's own `zonedTimeToInstant`; `dates.test.ts` pins
 * that function against hand-computed UTC literals so this convenience cannot
 * hide a timezone bug from the rest of the suite.
 */
import { zonedTimeToInstant } from '../src/dates.js';
import type { Person, RegistryDocument, ReviewAssignment } from '../src/types.js';

/** An instant expressed as a wall-clock reading in America/New_York. */
export function nyTime(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date {
  return zonedTimeToInstant(year, month, day, hour, minute, second, 'America/New_York');
}

export function person(upn: string, displayName: string | null = null): Person {
  return { upn, displayName };
}

export const alice = person('alice@contoso.com', 'Alice Associate');
export const bob = person('bob@contoso.com', 'Bob Reviewer');
export const dana = person('dana@contoso.com', 'Dana Director');
export const mallory = person('mallory@contoso.com', 'Mallory Manager');

/** A Draft document with every guard-relevant field already satisfied. */
export function makeDocument(overrides: Partial<RegistryDocument> = {}): RegistryDocument {
  const base: RegistryDocument = {
    documentId: 'REG-2026-0001',
    documentName: 'Clinical Overview',
    module: 'Module 2',
    section: '2.5',
    owner: alice,
    status: 'Draft',
    dueDate: nyTime(2026, 6, 1),
    reviewer: bob,
    reviewDueDate: nyTime(2026, 5, 25),
    approvalDate: null,
    docVersion: 'v1.0',
    comments: null,
    sharePointDocumentLink: 'https://contoso.sharepoint.com/eCTDDocuments/overview.docx',
    submissionTargetDate: null,
    escalationLevel: 0,
    lastReminderSent: null,
  };
  return { ...base, ...overrides };
}

/** A completed, approved review assignment for `documentId`. */
export function makeAssignment(overrides: Partial<ReviewAssignment> = {}): ReviewAssignment {
  const base: ReviewAssignment = {
    assignmentId: 'RA-2026-0001',
    registryDocumentId: 'REG-2026-0001',
    reviewer: bob,
    assignedDate: nyTime(2026, 5, 1),
    dueDate: nyTime(2026, 5, 25),
    reviewStatus: 'Complete',
    reviewOutcome: 'Approved',
    reviewerComments: 'Looks good.',
    completedDate: nyTime(2026, 5, 20, 14, 30),
  };
  return { ...base, ...overrides };
}

/** Builds `count` documents in one module, the first `ready` of them Approved. */
export function makeModuleDocuments(
  module: RegistryDocument['module'],
  count: number,
  ready: number,
  overrides: Partial<RegistryDocument> = {},
): RegistryDocument[] {
  const documents: RegistryDocument[] = [];
  for (let index = 0; index < count; index += 1) {
    documents.push(
      makeDocument({
        documentId: `REG-2026-${String(index + 1).padStart(4, '0')}`,
        module,
        status: index < ready ? 'Approved' : 'Draft',
        ...overrides,
      }),
    );
  }
  return documents;
}
