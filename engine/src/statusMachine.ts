/**
 * The document status machine.
 *
 * The transition table and the guard list per transition come straight from
 * `statusMachine` in the contract. This module contributes exactly one thing
 * the contract cannot express: the *executable* meaning of each guard, written
 * once here so that the Power Fx `OnSelect` formulas and the Power Automate
 * conditions have something to be checked against.
 *
 * Denial reasons are deliberately distinguishable. "You are not allowed to make
 * this change" and "this change is not allowed yet" are different problems with
 * different fixes, and a reviewer staring at a greyed-out button needs to know
 * which one they are looking at.
 */
import {
  findTransition,
  isEscalationResetStatus,
  isReadyStatus,
  isTerminalStatus,
  statusMachine,
  timeZone as contractTimeZone,
} from './contract.js';
import type { DocumentStatus, GuardName, RoleKey } from './contract.js';
import { startOfDayInZone } from './dates.js';
import { isPersonEmpty, samePerson } from './types.js';
import type { RegistryDocument, ReviewAssignment } from './types.js';

/** Why a transition was denied. */
export type DenialCode =
  /** No such edge exists in the contract's transition table. */
  | 'UNKNOWN_TRANSITION'
  /** The edge exists but the acting role is not in `allowedRoles`. */
  | 'ROLE_NOT_ALLOWED'
  /** The edge exists and the role may use it, but a guard did not pass. */
  | 'GUARD_FAILED';

/** Outcome of a `canTransition` check. */
export interface TransitionResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly code?: DenialCode;
  /** Set only when `code` is `GUARD_FAILED`. */
  readonly failedGuard?: GuardName;
}

/** Everything a guard may need that does not live on the document itself. */
export interface TransitionContext {
  /** Evaluation instant. Required: `reviewDueDatePresent` compares against today. */
  readonly now: Date;
  /** Review assignments for this document. Used by `reviewApproved`. */
  readonly assignments?: readonly ReviewAssignment[] | undefined;
  /**
   * Comments supplied with THIS action, used by `reviewerCommentsPresent`.
   * There is deliberately no fallback to the stored assignment: see the guard.
   */
  readonly reviewerComments?: string | null | undefined;
  readonly timeZone?: string | undefined;
}

/** Field changes a transition implies, limited to fields that actually change. */
export interface DocumentMutation {
  readonly status: DocumentStatus;
  readonly approvalDate?: Date | null;
  readonly escalationLevel?: number;
}

/** Result of applying a transition. */
export interface AppliedTransition {
  readonly mutations: DocumentMutation;
  readonly next: RegistryDocument;
}

/** Thrown by `applyTransition` when the transition is not permitted. */
export class TransitionNotAllowedError extends Error {
  readonly code: DenialCode;
  readonly failedGuard: GuardName | null;
  constructor(result: TransitionResult) {
    super(result.reason ?? 'Transition denied.');
    this.name = 'TransitionNotAllowedError';
    this.code = result.code ?? 'UNKNOWN_TRANSITION';
    this.failedGuard = result.failedGuard ?? null;
  }
}

/* -------------------------------------------------------------------------- */
/* Guards                                                                     */
/* -------------------------------------------------------------------------- */

interface GuardOutcome {
  readonly passed: boolean;
  /** Added to the contract's guard description to say what specifically failed. */
  readonly detail?: string;
}

type GuardImplementation = (doc: RegistryDocument, context: TransitionContext) => GuardOutcome;

const pass: GuardOutcome = { passed: true };

function fail(detail: string): GuardOutcome {
  return { passed: false, detail };
}

/**
 * Picks the review assignment that decides `reviewApproved`.
 *
 * The order is the contract's `statusMachine.assignmentRanking`:
 *
 * 1. Completed assignments (`ReviewStatus = Complete`) rank above open ones.
 * 2. Completed assignments then rank by `CompletedDate`, latest first.
 * 3. Open assignments rank by `AssignedDate`, latest first.
 * 4. `DueDate` is never a ranking key.
 *
 * Rule 4 is the one that matters. `DueDate` is a *future* date, so mixing it
 * into the same comparison as `CompletedDate` compares two incommensurable
 * clocks: a still-pending assignment created today with a deadline three weeks
 * out would outrank a review that actually completed this morning, and the
 * director's legitimate sign-off would be blocked by evidence that does not
 * exist yet.
 *
 * A missing date inside a group sorts oldest, so a completed assignment with no
 * `CompletedDate` never displaces one that has a real completion instant. The
 * assignment ID breaks any remaining tie, so the result never depends on the
 * order the rows arrived in.
 */
export function mostRecentAssignment(
  documentId: string,
  assignments: readonly ReviewAssignment[] | undefined,
): ReviewAssignment | null {
  if (assignments === undefined) return null;

  /** 1 for a completed review, 0 for one still open. */
  const completeness = (assignment: ReviewAssignment): number =>
    assignment.reviewStatus === 'Complete' ? 1 : 0;

  /** The clock that applies within a group; never the due date. */
  const clock = (assignment: ReviewAssignment): number => {
    const date = assignment.reviewStatus === 'Complete' ? assignment.completedDate : assignment.assignedDate;
    if (date === null || Number.isNaN(date.getTime())) return Number.NEGATIVE_INFINITY;
    return date.getTime();
  };

  const outranks = (candidate: ReviewAssignment, incumbent: ReviewAssignment): boolean => {
    const candidateGroup = completeness(candidate);
    const incumbentGroup = completeness(incumbent);
    if (candidateGroup !== incumbentGroup) return candidateGroup > incumbentGroup;
    const candidateClock = clock(candidate);
    const incumbentClock = clock(incumbent);
    if (candidateClock !== incumbentClock) return candidateClock > incumbentClock;
    return candidate.assignmentId > incumbent.assignmentId;
  };

  let best: ReviewAssignment | null = null;
  for (const candidate of assignments) {
    if (candidate.registryDocumentId !== documentId) continue;
    if (best === null || outranks(candidate, best)) best = candidate;
  }
  return best;
}

function isNonEmpty(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * The URL schemes `documentLinkPresent` accepts, which is exactly the set the
 * contract's guard definition names: http and https for a browser link, and the
 * three Office protocol-handler schemes SharePoint hands out for "open in
 * client". `ms-word:ofe|u|https://...` is what a real SharePoint "Open in Word"
 * link looks like; rejecting it would fail a document whose link is correct.
 * `contract.test.ts` checks every scheme here is named in the contract text.
 */
const ALLOWED_LINK_PROTOCOLS: readonly string[] = [
  'http:',
  'https:',
  'ms-word:',
  'ms-excel:',
  'ms-powerpoint:',
];

/** The scheme names as the contract writes them, for error messages. */
const ALLOWED_LINK_SCHEMES: readonly string[] = ALLOWED_LINK_PROTOCOLS.map((protocol) =>
  protocol.slice(0, -1),
);

const guardImplementations: Readonly<Record<GuardName, GuardImplementation>> = {
  reviewerAssigned: (doc) =>
    isPersonEmpty(doc.reviewer) ? fail('Reviewer is empty.') : pass,

  reviewerIsNotOwner: (doc) => {
    // Nothing to conflict with: `reviewerAssigned` owns the empty cases, and an
    // ownerless document has no self-review to prevent.
    if (isPersonEmpty(doc.reviewer) || isPersonEmpty(doc.owner)) return pass;
    // Entra UPNs are case-insensitive, so Alice@x reviewing alice@x's document
    // is one person reviewing their own work. A case-sensitive comparison here
    // would let an author sign off their own document by changing the capital.
    if (samePerson(doc.reviewer, doc.owner)) {
      return fail(`Reviewer and Owner are both "${doc.reviewer?.upn ?? ''}".`);
    }
    return pass;
  },

  reviewDueDatePresent: (doc, context) => {
    if (doc.reviewDueDate === null) return fail('ReviewDueDate is empty.');
    if (Number.isNaN(doc.reviewDueDate.getTime())) return fail('ReviewDueDate is not a valid date.');
    const zone = context.timeZone ?? contractTimeZone;
    const reviewDay = startOfDayInZone(doc.reviewDueDate, zone).getTime();
    const today = startOfDayInZone(context.now, zone).getTime();
    if (reviewDay < today) return fail('ReviewDueDate is in the past.');
    return pass;
  },

  documentLinkPresent: (doc) => {
    if (!isNonEmpty(doc.sharePointDocumentLink)) return fail('SharePointDocumentLink is empty.');
    let parsed: URL;
    try {
      parsed = new URL(doc.sharePointDocumentLink.trim());
    } catch {
      return fail(`SharePointDocumentLink ("${doc.sharePointDocumentLink}") is not a URL.`);
    }
    if (!ALLOWED_LINK_PROTOCOLS.includes(parsed.protocol)) {
      return fail(
        `SharePointDocumentLink uses the "${parsed.protocol}" scheme; ` +
          `expected one of ${ALLOWED_LINK_SCHEMES.join(', ')}.`,
      );
    }
    return pass;
  },

  reviewApproved: (doc, context) => {
    const latest = mostRecentAssignment(doc.documentId, context.assignments);
    if (latest === null) return fail('No review assignment exists for this document.');
    if (latest.reviewStatus !== 'Complete') {
      return fail(`The most recent review assignment (${latest.assignmentId}) is "${latest.reviewStatus}", not "Complete".`);
    }
    if (latest.reviewOutcome !== 'Approved') {
      return fail(
        `The most recent review assignment (${latest.assignmentId}) has outcome ` +
          `"${latest.reviewOutcome ?? 'none'}", not "Approved".`,
      );
    }
    return pass;
  },

  reviewerCommentsPresent: (_doc, context) => {
    // Only the comments supplied with THIS rejection count. Falling back to the
    // stored assignment lets the previous cycle's comment justify this
    // rejection - and since the previous cycle is usually the one that
    // *approved* the document, the record would show a rejection whose stated
    // reason is an approval. A rejection with no reason is not a rejection an
    // auditor can act on seven years later.
    if (isNonEmpty(context.reviewerComments)) return pass;
    return fail('No reviewer comments were supplied with this rejection.');
  },
};

/** Evaluates one guard in isolation. Exported so each guard can be tested alone. */
export function evaluateGuard(
  guard: GuardName,
  doc: RegistryDocument,
  context: TransitionContext,
): TransitionResult {
  const implementation = guardImplementations[guard];
  const outcome = implementation(doc, context);
  if (outcome.passed) return { allowed: true };
  return {
    allowed: false,
    code: 'GUARD_FAILED',
    failedGuard: guard,
    reason: `Guard "${guard}" failed. ${statusMachine.guardDefinitions[guard]} ${outcome.detail ?? ''}`.trim(),
  };
}

/* -------------------------------------------------------------------------- */
/* Transitions                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Decides whether `role` may move `doc` from `from` to `to`.
 *
 * Checks run in the order role-independent structure, then authorisation, then
 * data preconditions, so the reason returned is always the most fundamental
 * problem rather than whichever check happened to run first.
 */
export function canTransition(
  from: DocumentStatus,
  to: DocumentStatus,
  role: RoleKey,
  doc: RegistryDocument,
  context: TransitionContext,
): TransitionResult {
  if (from === to) {
    return {
      allowed: false,
      code: 'UNKNOWN_TRANSITION',
      reason: `"${from}" to "${to}" is not a transition: the status is unchanged.`,
    };
  }
  const rule = findTransition(from, to);
  if (rule === undefined) {
    return {
      allowed: false,
      code: 'UNKNOWN_TRANSITION',
      reason:
        `"${from}" to "${to}" is not a declared transition.` +
        (isTerminalStatus(from) ? ` "${from}" is a terminal status.` : ''),
    };
  }
  if (!rule.allowedRoles.includes(role)) {
    return {
      allowed: false,
      code: 'ROLE_NOT_ALLOWED',
      reason:
        `Role "${role}" may not move a document from "${from}" to "${to}". ` +
        `Allowed roles: ${rule.allowedRoles.join(', ')}.`,
    };
  }
  for (const guard of rule.guards) {
    const outcome = evaluateGuard(guard, doc, context);
    if (!outcome.allowed) return outcome;
  }
  return { allowed: true };
}

/**
 * The field changes a transition implies, independent of whether it is allowed.
 * Only fields whose value actually changes are present in the result.
 */
export function transitionMutations(
  doc: RegistryDocument,
  to: DocumentStatus,
  context: TransitionContext,
): DocumentMutation {
  const zone = context.timeZone ?? contractTimeZone;
  const from = doc.status;
  let approvalDate: Date | null | undefined;

  if (to === 'Approved') {
    // ApprovalDate is a DateOnly column; store the start of the local day.
    approvalDate = startOfDayInZone(context.now, zone);
  } else if (isReadyStatus(from) && !isReadyStatus(to)) {
    // Leaving a ready status invalidates the approval that got it there.
    approvalDate = null;
  }

  // Reaching one of the contract's `escalationResetStatuses` closes the current
  // overdue episode, so the next one starts from tier 0 rather than resuming
  // where it left off. Resetting only on the terminal status would leave a
  // document that was once overdue carrying its tier through approval and
  // reopening, so its next overdue episode would skip the owner reminder and
  // open straight at the director.
  const escalationLevel = isEscalationResetStatus(to) ? 0 : undefined;

  const mutations: {
    status: DocumentStatus;
    approvalDate?: Date | null;
    escalationLevel?: number;
  } = { status: to };

  if (approvalDate !== undefined) {
    const current = doc.approvalDate;
    const changed =
      approvalDate === null ? current !== null : current === null || current.getTime() !== approvalDate.getTime();
    if (changed) mutations.approvalDate = approvalDate;
  }
  if (escalationLevel !== undefined && doc.escalationLevel !== escalationLevel) {
    mutations.escalationLevel = escalationLevel;
  }
  return mutations;
}

/**
 * Validates the transition and returns both the mutations and the resulting
 * document. Throws `TransitionNotAllowedError` when `canTransition` denies it,
 * so no caller can apply a transition it did not check.
 */
export function applyTransition(
  doc: RegistryDocument,
  to: DocumentStatus,
  role: RoleKey,
  context: TransitionContext,
): AppliedTransition {
  const check = canTransition(doc.status, to, role, doc, context);
  if (!check.allowed) throw new TransitionNotAllowedError(check);
  const mutations = transitionMutations(doc, to, context);
  const next: RegistryDocument = {
    ...doc,
    status: mutations.status,
    approvalDate: 'approvalDate' in mutations ? (mutations.approvalDate ?? null) : doc.approvalDate,
    escalationLevel: mutations.escalationLevel ?? doc.escalationLevel,
  };
  return { mutations, next };
}

/** Every transition the contract declares out of `from`. */
export function allowedTransitionsFrom(from: DocumentStatus): readonly DocumentStatus[] {
  return statusMachine.transitions.filter((rule) => rule.from === from).map((rule) => rule.to);
}
