/**
 * The public barrel. `tools/validate` and the Power Platform build steps import
 * from here, so a missing export is a breaking change even when every module
 * still works in isolation.
 */
import { describe, expect, it } from 'vitest';
import * as engine from '../src/index.js';

const EXPECTED_EXPORTS = [
  // contract
  'ContractError',
  'auditActions',
  'auditDocumentIdTextMaxLength',
  'auditValueMaxLength',
  'auditing',
  'contractPath',
  'contractVersion',
  'documentIdMaxLength',
  'documentStatuses',
  'dueDateBandColour',
  'dueDateBands',
  'ectdModules',
  'escalation',
  'findTransition',
  'isAuditAction',
  'isDocumentStatus',
  'isECTDModule',
  'isEscalationResetStatus',
  'isReadyStatus',
  'isReviewStatus',
  'isRoleKey',
  'isTerminalStatus',
  'naming',
  'readinessScoring',
  'reviewOutcomes',
  'reviewStatuses',
  'roleKeys',
  'statusMachine',
  'systemState',
  'timeZone',
  // types
  'fixedClock',
  'isPersonEmpty',
  'personKey',
  'renderPerson',
  'samePerson',
  'systemClock',
  // dates
  'defaultTimeZone',
  'formatDayInZone',
  'hoursOverdue',
  'isSameDayInZone',
  'startOfDayInZone',
  'startOfNextDayInZone',
  'toIsoUtc',
  'wholeDaysBetween',
  'zoneOffsetMs',
  'zonedParts',
  'zonedTimeToInstant',
  // documentId
  'IdSequenceExhaustedError',
  'InvalidIdError',
  'formatId',
  'isValidAssignmentId',
  'isValidDocumentId',
  'isValidId',
  'nextAssignmentId',
  'nextDocumentId',
  'nextId',
  'parseId',
  'parseIdOrThrow',
  // statusMachine
  'TransitionNotAllowedError',
  'allowedTransitionsFrom',
  'applyTransition',
  'canTransition',
  'evaluateGuard',
  'mostRecentAssignment',
  'transitionMutations',
  // readiness
  'computeReadiness',
  'gaugeZoneFor',
  'roundHalfUp',
  // dueDates
  'classifyDueDate',
  'isExcludedFromBanding',
  'isOverdue',
  // escalation
  'applyReminderWriteBacks',
  'computeEscalationTier',
  'isExcludedFromEscalation',
  'planDailyReminders',
  'resolveTierRecipients',
  'shouldNotify',
  'tierByLevel',
  // auditDiff
  'actionForTrackedField',
  'diffDeletion',
  'diffDocument',
  'documentCreatedEntry',
  'truncateAuditValue',
  // moduleCompletion
  'evaluateAllModules',
  'evaluateModuleCompletion',
] as const;

describe('the public barrel', () => {
  it('exports everything the consumers rely on', () => {
    for (const name of EXPECTED_EXPORTS) {
      expect(engine, `missing export: ${name}`).toHaveProperty(name);
    }
  });

  it('exports nothing beyond the documented surface', () => {
    expect(Object.keys(engine).sort()).toEqual([...EXPECTED_EXPORTS].sort());
  });

  it('is usable end to end through the barrel alone', () => {
    const now = engine.fixedClock(new Date('2026-06-10T12:00:00Z')).now();
    const document: engine.RegistryDocument = {
      documentId: engine.nextDocumentId([], 2026),
      documentName: 'Quality Overall Summary',
      module: 'Module 2',
      section: '2.3',
      owner: { upn: 'alice@contoso.com', displayName: 'Alice' },
      status: 'Draft',
      dueDate: new Date('2026-06-01T04:00:00Z'),
      reviewer: null,
      reviewDueDate: null,
      approvalDate: null,
      docVersion: 'v1.0',
      comments: null,
      sharePointDocumentLink: 'https://contoso.sharepoint.com/doc.docx',
      submissionTargetDate: null,
      escalationLevel: 0,
      lastReminderSent: null,
    };

    expect(document.documentId).toBe('REG-2026-0001');
    expect(engine.classifyDueDate(document, now).label).toBe('overdue');
    expect(engine.computeEscalationTier(document, now)).toBe(3);
    expect(engine.computeReadiness([document], { now }).overall.percent).toBe(0);
    expect(engine.evaluateModuleCompletion([document], 'Module 2', false).shouldPost).toBe(false);
    expect(engine.canTransition('Draft', 'In Review', 'RegulatoryAssociates', document, { now }).allowed).toBe(false);
  });
});
