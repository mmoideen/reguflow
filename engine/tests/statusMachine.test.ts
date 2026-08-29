/**
 * The status machine: the full transition table, role authorisation, every
 * guard in both states, and the field mutations a transition implies.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractPath, documentStatuses, roleKeys, statusMachine } from '../src/contract.js';
import type { DocumentStatus, GuardName, RoleKey } from '../src/contract.js';
import {
  TransitionNotAllowedError,
  allowedTransitionsFrom,
  applyTransition,
  canTransition,
  evaluateGuard,
  mostRecentAssignment,
  transitionMutations,
} from '../src/statusMachine.js';
import type { TransitionContext } from '../src/statusMachine.js';
import { alice, bob, makeAssignment, makeDocument, nyTime, person } from './fixtures.js';
import type { RegistryDocument, ReviewAssignment } from '../src/types.js';

const NOW = nyTime(2026, 5, 20, 9, 0);

/** A context in which every guard passes. */
function compliantContext(overrides: Partial<TransitionContext> = {}): TransitionContext {
  return {
    now: NOW,
    assignments: [makeAssignment()],
    reviewerComments: 'Section 2.5 needs a revised benefit-risk statement.',
    ...overrides,
  };
}

/** A document in `from` whose fields satisfy every guard. */
function compliantDocument(from: DocumentStatus): RegistryDocument {
  return makeDocument({
    status: from,
    reviewDueDate: nyTime(2026, 5, 25),
    approvalDate: from === 'Approved' || from === 'Submitted' ? nyTime(2026, 5, 10) : null,
    escalationLevel: 2,
  });
}

const declaredPairs = new Set(statusMachine.transitions.map((rule) => `${rule.from}->${rule.to}`));

describe('the declared transition table', () => {
  it('allows every declared transition for every role the contract lists', () => {
    for (const rule of statusMachine.transitions) {
      const doc = compliantDocument(rule.from);
      for (const role of rule.allowedRoles) {
        const result = canTransition(rule.from, rule.to, role, doc, compliantContext());
        expect(
          result,
          `${rule.from} -> ${rule.to} as ${role}: ${result.reason ?? ''}`,
        ).toEqual({ allowed: true });
      }
    }
  });

  it('denies every declared transition for every role the contract omits', () => {
    for (const rule of statusMachine.transitions) {
      const doc = compliantDocument(rule.from);
      const deniedRoles = roleKeys.filter((role) => !rule.allowedRoles.includes(role));
      expect(deniedRoles.length).toBeGreaterThan(0);
      for (const role of deniedRoles) {
        const result = canTransition(rule.from, rule.to, role, doc, compliantContext());
        expect(result.allowed, `${rule.from} -> ${rule.to} as ${role}`).toBe(false);
        expect(result.code).toBe('ROLE_NOT_ALLOWED');
      }
    }
  });

  it('denies every pair the contract does not declare, for every role', () => {
    let checked = 0;
    for (const from of documentStatuses) {
      for (const to of documentStatuses) {
        if (declaredPairs.has(`${from}->${to}`)) continue;
        const doc = compliantDocument(from);
        for (const role of roleKeys) {
          const result = canTransition(from, to, role, doc, compliantContext());
          expect(result.allowed, `${from} -> ${to} as ${role}`).toBe(false);
          expect(result.code).toBe('UNKNOWN_TRANSITION');
          checked += 1;
        }
      }
    }
    // 6 statuses squared, minus the 9 declared edges, times 5 roles.
    expect(checked).toBe((documentStatuses.length * documentStatuses.length - statusMachine.transitions.length) * roleKeys.length);
  });

  it('treats a no-op as an unknown transition rather than a silent success', () => {
    for (const status of documentStatuses) {
      const result = canTransition(status, status, 'ITAdmins', compliantDocument(status), compliantContext());
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('UNKNOWN_TRANSITION');
      expect(result.reason).toMatch(/unchanged/);
    }
  });

  it('says so when the source status is terminal', () => {
    const result = canTransition('Submitted', 'Draft', 'ITAdmins', compliantDocument('Submitted'), compliantContext());
    expect(result.reason).toMatch(/terminal/);
  });

  it('enforces segregation of duties: associates cannot approve', () => {
    const doc = compliantDocument('QC Pending');
    const associate = canTransition('QC Pending', 'Approved', 'RegulatoryAssociates', doc, compliantContext());
    expect(associate.allowed).toBe(false);
    expect(associate.code).toBe('ROLE_NOT_ALLOWED');
    expect(canTransition('QC Pending', 'Approved', 'RegulatoryDirectors', doc, compliantContext()).allowed).toBe(true);
  });

  it('lists the outbound transitions for a status', () => {
    expect(allowedTransitionsFrom('In Review')).toEqual(['QC Pending', 'Rejected', 'Draft']);
    expect(allowedTransitionsFrom('Submitted')).toEqual([]);
  });
});

/**
 * Every guard, on every transition that declares it, made independently
 * observable: one case per (transition, guard) pair in which THAT guard is the
 * one that fails. Without these, deleting a guard from a transition changes no
 * test outcome, because a fixture that satisfies every guard cannot tell the
 * difference between a guard that passed and a guard that was never run.
 *
 * The pairs are written out as literals. The final test checks the contract
 * declares no (transition, guard) pair that is missing from this list, so a
 * guard added to the table without a failure case here fails the suite.
 */
describe('each guard is independently observable on each transition', () => {
  interface GuardCase {
    readonly from: DocumentStatus;
    readonly to: DocumentStatus;
    readonly role: RoleKey;
    readonly guard: GuardName;
    /** How the world has to be broken for exactly this guard to fail. */
    readonly breakage: string;
    readonly document: RegistryDocument;
    readonly context: TransitionContext;
  }

  const GUARD_CASES: readonly GuardCase[] = [
    {
      from: 'Draft',
      to: 'In Review',
      role: 'RegulatoryAssociates',
      guard: 'reviewerAssigned',
      breakage: 'no reviewer',
      document: makeDocument({ status: 'Draft', reviewer: null }),
      context: compliantContext(),
    },
    {
      from: 'Draft',
      to: 'In Review',
      role: 'RegulatoryAssociates',
      guard: 'reviewerIsNotOwner',
      breakage: 'the author is the reviewer',
      document: makeDocument({
        status: 'Draft',
        owner: person('Alice@Contoso.com', 'Alice Associate'),
        reviewer: person('alice@contoso.com', 'Alice Associate'),
      }),
      context: compliantContext(),
    },
    {
      from: 'Draft',
      to: 'In Review',
      role: 'RegulatoryAssociates',
      guard: 'reviewDueDatePresent',
      breakage: 'no review due date',
      document: makeDocument({ status: 'Draft', reviewDueDate: null }),
      context: compliantContext(),
    },
    {
      from: 'Draft',
      to: 'In Review',
      role: 'RegulatoryAssociates',
      guard: 'documentLinkPresent',
      breakage: 'no document link',
      document: makeDocument({ status: 'Draft', sharePointDocumentLink: '' }),
      context: compliantContext(),
    },
    {
      from: 'In Review',
      to: 'QC Pending',
      role: 'DocumentReviewers',
      guard: 'reviewApproved',
      breakage: 'the review was rejected',
      document: makeDocument({ status: 'In Review' }),
      context: compliantContext({ assignments: [makeAssignment({ reviewOutcome: 'Rejected' })] }),
    },
    {
      from: 'In Review',
      to: 'Rejected',
      role: 'DocumentReviewers',
      guard: 'reviewerCommentsPresent',
      breakage: 'no comments with this rejection',
      document: makeDocument({ status: 'In Review' }),
      context: compliantContext({ reviewerComments: null }),
    },
    {
      from: 'QC Pending',
      to: 'Approved',
      role: 'RegulatoryDirectors',
      guard: 'reviewApproved',
      breakage: 'no completed review to sign off',
      document: makeDocument({ status: 'QC Pending' }),
      context: compliantContext({ assignments: [] }),
    },
    {
      from: 'QC Pending',
      to: 'Rejected',
      role: 'RegulatoryDirectors',
      guard: 'reviewerCommentsPresent',
      breakage: 'no comments with this rejection',
      document: makeDocument({ status: 'QC Pending' }),
      context: compliantContext({ reviewerComments: '   ' }),
    },
  ];

  it.each(GUARD_CASES)('denies $from -> $to for $role when $breakage', (guardCase) => {
    const result = canTransition(
      guardCase.from,
      guardCase.to,
      guardCase.role,
      guardCase.document,
      guardCase.context,
    );
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('GUARD_FAILED');
    expect(result.failedGuard).toBe(guardCase.guard);
    // The same edge, same role, with the breakage repaired, is allowed - so the
    // denial above is attributable to this guard and nothing else.
    const repaired = canTransition(
      guardCase.from,
      guardCase.to,
      guardCase.role,
      compliantDocument(guardCase.from),
      compliantContext(),
    );
    expect(repaired, repaired.reason ?? '').toEqual({ allowed: true });
  });

  it('has a failure case for every guard the contract attaches to a transition', () => {
    const declared = statusMachine.transitions.flatMap((rule) =>
      rule.guards.map((guard) => `${rule.from}->${rule.to}:${guard}`),
    );
    const covered = GUARD_CASES.map((entry) => `${entry.from}->${entry.to}:${entry.guard}`);
    expect([...covered].sort()).toEqual([...declared].sort());
  });
});

describe('denial reasons are distinguishable', () => {
  const doc = makeDocument({ status: 'Draft', reviewer: null });

  it('separates a role denial from a guard failure', () => {
    // Same document, same edge: only the role differs.
    const roleDenial = canTransition('Draft', 'In Review', 'Executives', doc, compliantContext());
    const guardDenial = canTransition('Draft', 'In Review', 'ITAdmins', doc, compliantContext());

    expect(roleDenial.code).toBe('ROLE_NOT_ALLOWED');
    expect(roleDenial.failedGuard).toBeUndefined();
    expect(roleDenial.reason).toMatch(/Executives/);

    expect(guardDenial.code).toBe('GUARD_FAILED');
    expect(guardDenial.failedGuard).toBe('reviewerAssigned');
    expect(guardDenial.reason).toMatch(/Reviewer/);

    expect(roleDenial.reason).not.toBe(guardDenial.reason);
  });

  it('checks authorisation before data preconditions', () => {
    // An unauthorised role on a document that also fails a guard is told about
    // the authorisation problem, which is the one they cannot fix by editing.
    const result = canTransition('Draft', 'In Review', 'Executives', doc, compliantContext());
    expect(result.code).toBe('ROLE_NOT_ALLOWED');
  });

  it('reports the first failing guard in contract order', () => {
    const broken = makeDocument({ status: 'Draft', reviewer: null, reviewDueDate: null, sharePointDocumentLink: '' });
    const result = canTransition('Draft', 'In Review', 'ITAdmins', broken, compliantContext());
    expect(result.failedGuard).toBe('reviewerAssigned');
  });

  it('quotes the contract guard definition verbatim in the reason', () => {
    // Asserted as a literal, not as `guardDefinitions.reviewerAssigned`:
    // comparing the reason to the string the reason was built from passes
    // however the contract is reworded, which makes rewording invisible.
    const result = canTransition('Draft', 'In Review', 'ITAdmins', doc, compliantContext());
    expect(result.reason).toContain('The Reviewer field must be non-empty.');
    expect(result.reason).toContain('Guard "reviewerAssigned" failed.');
    expect(result.reason).toContain('Reviewer is empty.');
  });
});

describe('guards, exercised independently', () => {
  const guardsUnderTest: readonly GuardName[] = [
    'reviewerAssigned',
    'reviewerIsNotOwner',
    'reviewDueDatePresent',
    'documentLinkPresent',
    'reviewApproved',
    'reviewerCommentsPresent',
  ];

  it('covers every guard the contract defines', () => {
    expect([...guardsUnderTest].sort()).toEqual(Object.keys(statusMachine.guardDefinitions).sort());
  });

  describe('reviewerAssigned', () => {
    it('passes with a reviewer', () => {
      expect(evaluateGuard('reviewerAssigned', makeDocument(), compliantContext()).allowed).toBe(true);
    });
    it('fails with no reviewer', () => {
      expect(evaluateGuard('reviewerAssigned', makeDocument({ reviewer: null }), compliantContext()).allowed).toBe(false);
    });
    it('fails with a blank reviewer UPN', () => {
      const doc = makeDocument({ reviewer: { upn: '   ', displayName: 'Ghost' } });
      expect(evaluateGuard('reviewerAssigned', doc, compliantContext()).allowed).toBe(false);
    });
  });

  describe('reviewerIsNotOwner', () => {
    it('passes when the reviewer and the owner are different people', () => {
      const doc = makeDocument({ owner: alice, reviewer: bob });
      expect(evaluateGuard('reviewerIsNotOwner', doc, compliantContext()).allowed).toBe(true);
    });

    it('fails when one person is both owner and reviewer', () => {
      const doc = makeDocument({ owner: alice, reviewer: alice });
      const result = evaluateGuard('reviewerIsNotOwner', doc, compliantContext());
      expect(result.allowed).toBe(false);
      expect(result.failedGuard).toBe('reviewerIsNotOwner');
      expect(result.reason).toContain('alice@contoso.com');
    });

    it('fails when the two UPNs differ only in case', () => {
      // Entra UPNs are case-insensitive. A case-sensitive comparison here would
      // let an author review their own document by capitalising one letter.
      const doc = makeDocument({
        owner: person('Alice@Contoso.com', 'Alice Associate'),
        reviewer: person('alice@contoso.com', 'Alice Associate'),
      });
      expect(evaluateGuard('reviewerIsNotOwner', doc, compliantContext()).allowed).toBe(false);
    });

    it('fails when the two UPNs differ only in surrounding whitespace', () => {
      const doc = makeDocument({ owner: person('alice@contoso.com'), reviewer: person('  alice@contoso.com ') });
      expect(evaluateGuard('reviewerIsNotOwner', doc, compliantContext()).allowed).toBe(false);
    });

    it('passes when there is no owner to conflict with', () => {
      const doc = makeDocument({ owner: null, reviewer: bob });
      expect(evaluateGuard('reviewerIsNotOwner', doc, compliantContext()).allowed).toBe(true);
    });

    it('leaves the empty-reviewer case to reviewerAssigned', () => {
      // Both empty would compare equal; that must not be reported as a
      // self-review, or the operator is told to fix the wrong field.
      const doc = makeDocument({ owner: null, reviewer: null });
      expect(evaluateGuard('reviewerIsNotOwner', doc, compliantContext()).allowed).toBe(true);
      expect(evaluateGuard('reviewerAssigned', doc, compliantContext()).allowed).toBe(false);
    });
  });

  describe('reviewDueDatePresent', () => {
    it('passes for a future review due date', () => {
      const doc = makeDocument({ reviewDueDate: nyTime(2026, 5, 25) });
      expect(evaluateGuard('reviewDueDatePresent', doc, compliantContext()).allowed).toBe(true);
    });
    it('passes when the review is due today, whatever the time of day', () => {
      const doc = makeDocument({ reviewDueDate: nyTime(2026, 5, 20, 0, 0) });
      expect(evaluateGuard('reviewDueDatePresent', doc, compliantContext({ now: nyTime(2026, 5, 20, 23, 59) })).allowed).toBe(true);
    });
    it('fails when it is empty', () => {
      const doc = makeDocument({ reviewDueDate: null });
      expect(evaluateGuard('reviewDueDatePresent', doc, compliantContext()).allowed).toBe(false);
    });
    it('fails when it is in the past', () => {
      const doc = makeDocument({ reviewDueDate: nyTime(2026, 5, 19, 23, 59) });
      const result = evaluateGuard('reviewDueDatePresent', doc, compliantContext());
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/past/);
    });
    it('fails on an invalid date', () => {
      const doc = makeDocument({ reviewDueDate: new Date(Number.NaN) });
      expect(evaluateGuard('reviewDueDatePresent', doc, compliantContext()).allowed).toBe(false);
    });
  });

  describe('documentLinkPresent', () => {
    /** Exactly the schemes the contract's guard definition names. */
    const ACCEPTED_SCHEMES = ['http', 'https', 'ms-word', 'ms-excel', 'ms-powerpoint'] as const;

    it.each([
      'https://contoso.sharepoint.com/eCTDDocuments/overview.docx',
      'http://contoso.sharepoint.com/eCTDDocuments/overview.docx',
      // The Office protocol-handler form real SharePoint hands out for
      // "Open in Word". Rejecting it fails a document whose link is correct.
      'ms-word:ofe|u|https://contoso.sharepoint.com/eCTDDocuments/overview.docx',
      'ms-excel:ofe|u|https://contoso.sharepoint.com/eCTDDocuments/data.xlsx',
      'ms-powerpoint:ofe|u|https://contoso.sharepoint.com/eCTDDocuments/deck.pptx',
      'https://contoso.sharepoint.com/eCTDDocuments/a%20file.docx?web=1',
    ])('passes for %s', (link) => {
      const doc = makeDocument({ sharePointDocumentLink: link });
      const result = evaluateGuard('documentLinkPresent', doc, compliantContext());
      expect(result.allowed, result.reason ?? '').toBe(true);
    });

    it.each([
      null,
      '',
      '   ',
      'not a url',
      '/Lists/DocumentRegistry/1',
      '//contoso.sharepoint.com/eCTDDocuments/overview.docx',
      'ftp://files.example/doc.docx',
      'file:///C:/local/copy.docx',
      'javascript:alert(1)',
      'ms-onenote:https://contoso.sharepoint.com/notes',
    ])('fails for %p', (link) => {
      const doc = makeDocument({ sharePointDocumentLink: link });
      expect(evaluateGuard('documentLinkPresent', doc, compliantContext()).allowed).toBe(false);
    });

    it('accepts exactly the schemes the contract names, no more', () => {
      // The engine holds the executable list; this ties it to the contract text
      // so neither can be widened alone.
      const definition = statusMachine.guardDefinitions.documentLinkPresent;
      for (const scheme of ACCEPTED_SCHEMES) {
        expect(definition, `contract does not name ${scheme}`).toContain(scheme);
      }
      const rejected = evaluateGuard(
        'documentLinkPresent',
        makeDocument({ sharePointDocumentLink: 'ms-visio:ofe|u|https://contoso.sharepoint.com/d.vsdx' }),
        compliantContext(),
      );
      expect(rejected.allowed).toBe(false);
      expect(rejected.reason).toContain('ms-word, ms-excel, ms-powerpoint');
      expect(definition).not.toContain('ms-visio');
    });
  });

  describe('reviewApproved', () => {
    it('passes when the latest assignment is Complete and Approved', () => {
      expect(evaluateGuard('reviewApproved', makeDocument(), compliantContext()).allowed).toBe(true);
    });
    it('fails when there is no assignment at all', () => {
      const result = evaluateGuard('reviewApproved', makeDocument(), compliantContext({ assignments: [] }));
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/No review assignment/);
    });
    it('fails when the assignment is not Complete', () => {
      const context = compliantContext({ assignments: [makeAssignment({ reviewStatus: 'In Progress' })] });
      expect(evaluateGuard('reviewApproved', makeDocument(), context).allowed).toBe(false);
    });
    it('fails when the outcome is Rejected', () => {
      const context = compliantContext({ assignments: [makeAssignment({ reviewOutcome: 'Rejected' })] });
      expect(evaluateGuard('reviewApproved', makeDocument(), context).allowed).toBe(false);
    });
    it('fails when Complete carries no outcome at all', () => {
      const context = compliantContext({ assignments: [makeAssignment({ reviewOutcome: null })] });
      expect(evaluateGuard('reviewApproved', makeDocument(), context).allowed).toBe(false);
    });
    it('uses only the most recent assignment, not any historical approval', () => {
      const context = compliantContext({
        assignments: [
          makeAssignment({ assignmentId: 'RA-2026-0001', completedDate: nyTime(2026, 4, 1), reviewOutcome: 'Approved' }),
          makeAssignment({ assignmentId: 'RA-2026-0002', completedDate: nyTime(2026, 5, 1), reviewOutcome: 'Rejected' }),
        ],
      });
      expect(evaluateGuard('reviewApproved', makeDocument(), context).allowed).toBe(false);
    });
    it('ignores assignments belonging to other documents', () => {
      const context = compliantContext({
        assignments: [makeAssignment({ registryDocumentId: 'REG-2026-9998' })],
      });
      expect(evaluateGuard('reviewApproved', makeDocument(), context).allowed).toBe(false);
    });
  });

  describe('reviewerCommentsPresent', () => {
    it('passes with comments supplied on the action', () => {
      expect(evaluateGuard('reviewerCommentsPresent', makeDocument(), compliantContext()).allowed).toBe(true);
    });

    it('refuses comments inherited from an earlier review cycle', () => {
      // The stored assignment is the round that APPROVED the document. Letting
      // it stand as the justification for a rejection would put an approving
      // comment in the record as the reason for rejecting - the exact opposite
      // of what happened, in a record that has to hold up for seven years.
      const context = compliantContext({
        reviewerComments: null,
        assignments: [makeAssignment({ reviewOutcome: 'Approved', reviewerComments: 'No findings. Approved.' })],
      });
      const result = evaluateGuard('reviewerCommentsPresent', makeDocument(), context);
      expect(result.allowed).toBe(false);
      expect(result.failedGuard).toBe('reviewerCommentsPresent');
      expect(result.reason).toContain('No reviewer comments were supplied with this rejection.');
    });

    it('refuses even a rejecting comment from an earlier cycle', () => {
      const context = compliantContext({
        reviewerComments: undefined,
        assignments: [makeAssignment({ reviewOutcome: 'Rejected', reviewerComments: 'Rework 3.2.P.1.' })],
      });
      expect(evaluateGuard('reviewerCommentsPresent', makeDocument(), context).allowed).toBe(false);
    });

    it('fails when no comments exist anywhere', () => {
      const context = compliantContext({ reviewerComments: null, assignments: [makeAssignment({ reviewerComments: null })] });
      expect(evaluateGuard('reviewerCommentsPresent', makeDocument(), context).allowed).toBe(false);
    });

    it('rejects whitespace as comments', () => {
      const context = compliantContext({ reviewerComments: '   ', assignments: [makeAssignment({ reviewerComments: '\n\t' })] });
      expect(evaluateGuard('reviewerCommentsPresent', makeDocument(), context).allowed).toBe(false);
    });

    it('ignores the assignments entirely', () => {
      // Same comments, no assignments at all: the outcome must not change.
      const withAssignments = evaluateGuard(
        'reviewerCommentsPresent',
        makeDocument(),
        compliantContext({ reviewerComments: 'Section 2.5 lacks a benefit-risk statement.' }),
      );
      const withoutAssignments = evaluateGuard(
        'reviewerCommentsPresent',
        makeDocument(),
        compliantContext({ reviewerComments: 'Section 2.5 lacks a benefit-risk statement.', assignments: [] }),
      );
      expect(withAssignments.allowed).toBe(true);
      expect(withoutAssignments.allowed).toBe(true);
    });
  });
});

describe('mostRecentAssignment ranks by the contract rule', () => {
  /** A still-open assignment: Pending, never completed. */
  function openAssignment(overrides: Parameters<typeof makeAssignment>[0] = {}): ReviewAssignment {
    return makeAssignment({
      reviewStatus: 'Pending',
      reviewOutcome: null,
      completedDate: null,
      reviewerComments: null,
      ...overrides,
    });
  }

  it('returns null when there are none', () => {
    expect(mostRecentAssignment('REG-2026-0001', [])).toBeNull();
    expect(mostRecentAssignment('REG-2026-0001', undefined)).toBeNull();
  });

  it('ranks completed assignments by completion date, latest first', () => {
    const older = makeAssignment({ assignmentId: 'RA-2026-0001', completedDate: nyTime(2026, 4, 1) });
    const newer = makeAssignment({ assignmentId: 'RA-2026-0002', completedDate: nyTime(2026, 5, 1) });
    expect(mostRecentAssignment('REG-2026-0001', [newer, older])?.assignmentId).toBe('RA-2026-0002');
    expect(mostRecentAssignment('REG-2026-0001', [older, newer])?.assignmentId).toBe('RA-2026-0002');
  });

  it('ranks a completed assignment above an open one, whatever their dates', () => {
    const completedToday = makeAssignment({
      assignmentId: 'RA-2026-0001',
      completedDate: nyTime(2026, 5, 20),
      assignedDate: nyTime(2026, 5, 1),
    });
    const openedLater = openAssignment({ assignmentId: 'RA-2026-0002', assignedDate: nyTime(2026, 5, 25) });
    expect(mostRecentAssignment('REG-2026-0001', [completedToday, openedLater])?.assignmentId).toBe('RA-2026-0001');
    expect(mostRecentAssignment('REG-2026-0001', [openedLater, completedToday])?.assignmentId).toBe('RA-2026-0001');
  });

  it('never ranks by due date, so a future deadline cannot outrank a finished review', () => {
    // The regression this rule exists for: a pending assignment whose only
    // recent date is a deadline six months out. Ranked on `dueDate` it wins,
    // `reviewApproved` then reads a review that has not happened, and the
    // director cannot sign off a document that was in fact approved today.
    const approvedToday = makeAssignment({
      assignmentId: 'RA-2026-0001',
      reviewStatus: 'Complete',
      reviewOutcome: 'Approved',
      assignedDate: nyTime(2026, 5, 1),
      completedDate: nyTime(2026, 5, 20),
      dueDate: nyTime(2026, 5, 25),
    });
    const strayFutureDated = openAssignment({
      assignmentId: 'RA-2026-0002',
      assignedDate: nyTime(2026, 5, 2),
      dueDate: nyTime(2026, 12, 31),
    });
    const assignments = [approvedToday, strayFutureDated];
    expect(mostRecentAssignment('REG-2026-0001', assignments)?.assignmentId).toBe('RA-2026-0001');
    // ...and the sign-off it was blocking now goes through.
    const doc = makeDocument({ status: 'QC Pending' });
    expect(evaluateGuard('reviewApproved', doc, compliantContext({ assignments })).allowed).toBe(true);
    expect(canTransition('QC Pending', 'Approved', 'RegulatoryDirectors', doc, compliantContext({ assignments })).allowed).toBe(
      true,
    );
  });

  it('ranks open assignments by assigned date, latest first', () => {
    const earlier = openAssignment({ assignmentId: 'RA-2026-0001', assignedDate: nyTime(2026, 5, 1) });
    const later = openAssignment({ assignmentId: 'RA-2026-0002', assignedDate: nyTime(2026, 5, 10) });
    expect(mostRecentAssignment('REG-2026-0001', [earlier, later])?.assignmentId).toBe('RA-2026-0002');
    expect(mostRecentAssignment('REG-2026-0001', [later, earlier])?.assignmentId).toBe('RA-2026-0002');
  });

  it('treats a completed assignment with no completion date as the oldest of its group', () => {
    const dated = makeAssignment({ assignmentId: 'RA-2026-0001', completedDate: nyTime(2026, 1, 1) });
    const undated = makeAssignment({ assignmentId: 'RA-2026-0009', completedDate: null });
    expect(mostRecentAssignment('REG-2026-0001', [undated, dated])?.assignmentId).toBe('RA-2026-0001');
    // Still ahead of anything merely open, though.
    const stillOpen = openAssignment({ assignmentId: 'RA-2026-0010', assignedDate: nyTime(2026, 6, 1) });
    expect(mostRecentAssignment('REG-2026-0001', [undated, stillOpen])?.assignmentId).toBe('RA-2026-0009');
  });

  it('treats In Progress and Overdue as open, not complete', () => {
    for (const reviewStatus of ['In Progress', 'Overdue', 'Pending'] as const) {
      const open = openAssignment({ assignmentId: 'RA-2026-0002', reviewStatus, assignedDate: nyTime(2026, 6, 1) });
      const complete = makeAssignment({ assignmentId: 'RA-2026-0001', completedDate: nyTime(2026, 1, 1) });
      expect(mostRecentAssignment('REG-2026-0001', [open, complete])?.assignmentId, reviewStatus).toBe('RA-2026-0001');
    }
  });

  it('breaks ties deterministically on assignment ID', () => {
    const a = makeAssignment({ assignmentId: 'RA-2026-0001', completedDate: nyTime(2026, 5, 1) });
    const b = makeAssignment({ assignmentId: 'RA-2026-0002', completedDate: nyTime(2026, 5, 1) });
    expect(mostRecentAssignment('REG-2026-0001', [a, b])?.assignmentId).toBe('RA-2026-0002');
    expect(mostRecentAssignment('REG-2026-0001', [b, a])?.assignmentId).toBe('RA-2026-0002');
  });

  it('ignores assignments belonging to other documents', () => {
    const mine = makeAssignment({ assignmentId: 'RA-2026-0001', completedDate: nyTime(2026, 1, 1) });
    const theirs = makeAssignment({
      assignmentId: 'RA-2026-0002',
      registryDocumentId: 'REG-2026-9998',
      completedDate: nyTime(2026, 6, 1),
    });
    expect(mostRecentAssignment('REG-2026-0001', [mine, theirs])?.assignmentId).toBe('RA-2026-0001');
    expect(mostRecentAssignment('REG-2026-9998', [mine, theirs])?.assignmentId).toBe('RA-2026-0002');
  });
});

describe('transitionMutations and applyTransition', () => {
  it('sets ApprovalDate to the start of the local day when entering Approved', () => {
    const doc = compliantDocument('QC Pending');
    const applied = applyTransition(doc, 'Approved', 'RegulatoryDirectors', compliantContext());
    expect(applied.mutations.status).toBe('Approved');
    expect(applied.mutations.approvalDate?.toISOString()).toBe(nyTime(2026, 5, 20).toISOString());
    expect(applied.next.approvalDate?.toISOString()).toBe(nyTime(2026, 5, 20).toISOString());
  });

  it('resets EscalationLevel to 0 on reaching a ready status', () => {
    const doc = compliantDocument('QC Pending');
    expect(doc.escalationLevel).toBe(2);
    const applied = applyTransition(doc, 'Approved', 'ITAdmins', compliantContext());
    expect(applied.mutations.escalationLevel).toBe(0);
    expect(applied.next.escalationLevel).toBe(0);
  });

  it('resets EscalationLevel on reaching the terminal status and keeps ApprovalDate', () => {
    const doc = compliantDocument('Approved');
    const applied = applyTransition(doc, 'Submitted', 'RegulatoryDirectors', compliantContext());
    expect(applied.mutations.escalationLevel).toBe(0);
    expect(applied.mutations.approvalDate).toBeUndefined();
    expect(applied.next.approvalDate?.toISOString()).toBe(nyTime(2026, 5, 10).toISOString());
  });

  it('clears ApprovalDate when a document leaves a ready status', () => {
    const doc = compliantDocument('Approved');
    const applied = applyTransition(doc, 'Draft', 'RegulatoryDirectors', compliantContext());
    expect(applied.mutations.approvalDate).toBeNull();
    expect(applied.next.approvalDate).toBeNull();
    // Draft is neither ready nor terminal, so the escalation level is untouched.
    expect(applied.mutations.escalationLevel).toBeUndefined();
    expect(applied.next.escalationLevel).toBe(2);
  });

  it('resets EscalationLevel on exactly the contract reset statuses and no others', () => {
    // Resetting only on the terminal status would leave a document that was
    // once overdue carrying its tier through approval and reopening, so its
    // next overdue episode would skip the owner reminder entirely and open at
    // the director.
    const resets: Partial<Record<DocumentStatus, boolean>> = {};
    for (const to of documentStatuses) {
      const doc = makeDocument({ status: to === 'Draft' ? 'In Review' : 'Draft', escalationLevel: 2 });
      resets[to] = transitionMutations(doc, to, compliantContext()).escalationLevel === 0;
    }
    expect(resets).toEqual({
      Draft: false,
      'In Review': false,
      'QC Pending': false,
      Approved: true,
      Submitted: true,
      Rejected: false,
    });
  });

  it('emits only the status when nothing else changes', () => {
    const doc = makeDocument({ status: 'In Review', escalationLevel: 0, approvalDate: null });
    expect(transitionMutations(doc, 'Draft', compliantContext())).toEqual({ status: 'Draft' });
  });

  it('does not re-emit an escalation reset that is already 0', () => {
    const doc = makeDocument({ status: 'QC Pending', escalationLevel: 0 });
    const mutations = transitionMutations(doc, 'Approved', compliantContext());
    expect(mutations.escalationLevel).toBeUndefined();
    expect(mutations.approvalDate).toBeDefined();
  });

  it('does not re-emit an ApprovalDate that is already correct', () => {
    const doc = makeDocument({ status: 'QC Pending', approvalDate: nyTime(2026, 5, 20) });
    expect(transitionMutations(doc, 'Approved', compliantContext()).approvalDate).toBeUndefined();
  });

  it('leaves the source document untouched', () => {
    const doc = compliantDocument('QC Pending');
    applyTransition(doc, 'Approved', 'ITAdmins', compliantContext());
    expect(doc.status).toBe('QC Pending');
    expect(doc.approvalDate).toBeNull();
    expect(doc.escalationLevel).toBe(2);
  });

  it('refuses to apply a transition that canTransition denies', () => {
    const doc = makeDocument({ status: 'Draft', reviewer: null });
    expect(() => applyTransition(doc, 'In Review', 'ITAdmins', compliantContext())).toThrow(TransitionNotAllowedError);
    try {
      applyTransition(doc, 'In Review', 'ITAdmins', compliantContext());
      expect.unreachable('applyTransition should have thrown');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(TransitionNotAllowedError);
      const failure = error as TransitionNotAllowedError;
      expect(failure.code).toBe('GUARD_FAILED');
      expect(failure.failedGuard).toBe('reviewerAssigned');
    }
  });

  it('carries the denial code through for a role denial', () => {
    const doc = compliantDocument('QC Pending');
    try {
      applyTransition(doc, 'Approved', 'RegulatoryAssociates', compliantContext());
      expect.unreachable('applyTransition should have thrown');
    } catch (error: unknown) {
      const failure = error as TransitionNotAllowedError;
      expect(failure.code).toBe('ROLE_NOT_ALLOWED');
      expect(failure.failedGuard).toBeNull();
    }
  });

  it('walks the full rework loop', () => {
    const context = compliantContext();
    const draft = makeDocument({ status: 'Draft', owner: alice, escalationLevel: 3 });
    const inReview = applyTransition(draft, 'In Review', 'RegulatoryAssociates', context).next;
    expect(inReview.status).toBe('In Review');

    const rejected = applyTransition(inReview, 'Rejected', 'DocumentReviewers', context).next;
    expect(rejected.status).toBe('Rejected');
    expect(rejected.escalationLevel).toBe(3);

    const reworked = applyTransition(rejected, 'Draft', 'RegulatoryAssociates', context).next;
    const reReviewed = applyTransition(reworked, 'In Review', 'RegulatoryAssociates', context).next;
    const qc = applyTransition(reReviewed, 'QC Pending', 'DocumentReviewers', context).next;
    const approved = applyTransition(qc, 'Approved', 'RegulatoryDirectors', context).next;
    expect(approved.escalationLevel).toBe(0);
    expect(approved.approvalDate).not.toBeNull();

    const submitted = applyTransition(approved, 'Submitted', 'RegulatoryDirectors', context).next;
    expect(submitted.status).toBe('Submitted');
    expect(allowedTransitionsFrom(submitted.status)).toEqual([]);
  });

  it('honours a timezone override when stamping ApprovalDate', () => {
    const doc = makeDocument({ status: 'QC Pending' });
    const utcContext = compliantContext({ now: new Date('2026-05-21T02:00:00Z'), timeZone: 'UTC' });
    const nyContext = compliantContext({ now: new Date('2026-05-21T02:00:00Z') });
    // 02:00Z on 21 May is still 20 May in New York.
    expect(transitionMutations(doc, 'Approved', utcContext).approvalDate?.toISOString()).toBe('2026-05-21T00:00:00.000Z');
    expect(transitionMutations(doc, 'Approved', nyContext).approvalDate?.toISOString()).toBe(nyTime(2026, 5, 20).toISOString());
  });
});

describe('role coverage', () => {
  it('gives Executives no transition anywhere in the machine', () => {
    const executive: RoleKey = 'Executives';
    for (const rule of statusMachine.transitions) {
      expect(rule.allowedRoles).not.toContain(executive);
    }
  });

  it('gives ITAdmins every transition', () => {
    for (const rule of statusMachine.transitions) {
      expect(rule.allowedRoles).toContain('ITAdmins');
    }
  });
});

describe('the escalation reset set is the contract\'s, not the ready set', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'reguflow-reset-'));

  afterEach(() => {
    delete process.env['REGUFLOW_CONTRACT_PATH'];
    vi.resetModules();
  });

  it('resets only where escalationResetStatuses says, even when that differs from ready', async () => {
    // Under the shipped contract the reset set and the ready set happen to be
    // the same two statuses, so "reset on ready" and "reset on the declared
    // reset set" are indistinguishable. They are different rules, and the
    // engine must implement the declared one.
    const mutated = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      statusMachine: { escalationResetStatuses: string[] };
      escalation: { resetOnStatuses: string[] };
    };
    mutated.statusMachine.escalationResetStatuses = ['Submitted'];
    mutated.escalation.resetOnStatuses = ['Submitted'];
    const path = join(scratch, 'contract-reset-submitted.json');
    writeFileSync(path, JSON.stringify(mutated), 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();

    const machine = await import('../src/statusMachine.js');
    const context = compliantContext();
    const qcPending = makeDocument({ status: 'QC Pending', escalationLevel: 2 });
    const approved = makeDocument({ status: 'Approved', escalationLevel: 2, approvalDate: nyTime(2026, 5, 10) });
    // Approved is still a ready status, but it is no longer a reset status.
    expect(machine.transitionMutations(qcPending, 'Approved', context).escalationLevel).toBeUndefined();
    expect(machine.transitionMutations(approved, 'Submitted', context).escalationLevel).toBe(0);
  });

  it('resets on Approved under the shipped contract', () => {
    const doc = makeDocument({ status: 'QC Pending', escalationLevel: 2 });
    expect(transitionMutations(doc, 'Approved', compliantContext()).escalationLevel).toBe(0);
  });
});
