/**
 * Public surface of the ReguFlow rules engine.
 *
 * Everything the Power Platform artifacts must agree with is exported here.
 * `tools/validate` and the tests import from this barrel; nothing else should
 * need to reach into individual modules.
 */

export {
  ContractError,
  auditActions,
  auditDocumentIdTextMaxLength,
  auditValueMaxLength,
  auditing,
  contractPath,
  contractVersion,
  documentIdMaxLength,
  documentStatuses,
  dueDateBandColour,
  dueDateBands,
  ectdModules,
  escalation,
  findTransition,
  isAuditAction,
  isDocumentStatus,
  isECTDModule,
  isEscalationResetStatus,
  isReadyStatus,
  isReviewStatus,
  isRoleKey,
  isTerminalStatus,
  naming,
  readinessScoring,
  reviewOutcomes,
  reviewStatuses,
  roleKeys,
  statusMachine,
  systemState,
  timeZone,
} from './contract.js';
export type {
  AssignmentRankingContract,
  AuditAction,
  AuditingContract,
  CompleteBandLabel,
  CriticalPathAlertRule,
  DeadMansSwitchContract,
  DeadMansSwitchMechanism,
  DocumentStatus,
  DueDateBand,
  DueDateBandLabel,
  DueDateBandsContract,
  ECTDModule,
  EscalationContract,
  EscalationTier,
  GaugeZone,
  GaugeZoneLabel,
  GuardName,
  ListContract,
  NamingConventions,
  PersonRendering,
  ReadinessScoringContract,
  RecipientToken,
  ReviewOutcome,
  ReviewStatus,
  RoleKey,
  StatusMachineContract,
  TrackedColumn,
  TrackedFieldRule,
  TransitionRule,
} from './contract.js';

export { fixedClock, isPersonEmpty, personKey, renderPerson, samePerson, systemClock } from './types.js';
export type { AuditEntry, Clock, Person, RegistryDocument, ReviewAssignment } from './types.js';

export {
  defaultTimeZone,
  formatDayInZone,
  hoursOverdue,
  isSameDayInZone,
  startOfDayInZone,
  startOfNextDayInZone,
  toIsoUtc,
  wholeDaysBetween,
  zoneOffsetMs,
  zonedParts,
  zonedTimeToInstant,
} from './dates.js';
export type { ZonedParts } from './dates.js';

export {
  IdSequenceExhaustedError,
  InvalidIdError,
  formatId,
  isValidAssignmentId,
  isValidDocumentId,
  isValidId,
  nextAssignmentId,
  nextDocumentId,
  nextId,
  parseId,
  parseIdOrThrow,
} from './documentId.js';
export type { IdKind, ParsedId } from './documentId.js';

export {
  TransitionNotAllowedError,
  allowedTransitionsFrom,
  applyTransition,
  canTransition,
  evaluateGuard,
  mostRecentAssignment,
  transitionMutations,
} from './statusMachine.js';
export type {
  AppliedTransition,
  DenialCode,
  DocumentMutation,
  TransitionContext,
  TransitionResult,
} from './statusMachine.js';

export { computeReadiness, gaugeZoneFor, roundHalfUp } from './readiness.js';
export type {
  CriticalPathAlert,
  ModuleReadiness,
  OverdueDocument,
  ReadinessBreakdown,
  ReadinessOptions,
  ReadinessReport,
} from './readiness.js';

export { classifyDueDate, isExcludedFromBanding, isOverdue } from './dueDates.js';
export type { DueDateClassification, DueDateLabel } from './dueDates.js';

export {
  applyReminderWriteBacks,
  computeEscalationTier,
  isExcludedFromEscalation,
  planDailyReminders,
  resolveTierRecipients,
  shouldNotify,
  tierByLevel,
} from './escalation.js';
export type {
  DailyReminderPlan,
  Directory,
  EscalationWriteBack,
  OwnerNotificationPlan,
  ReminderItem,
  ReminderOptions,
  SkipReason,
  SkippedDocument,
} from './escalation.js';

export {
  actionForTrackedField,
  diffDeletion,
  diffDocument,
  documentCreatedEntry,
  truncateAuditValue,
} from './auditDiff.js';
export type { AuditDiffOptions, TrackedField } from './auditDiff.js';

export { evaluateAllModules, evaluateModuleCompletion } from './moduleCompletion.js';
export type { ModuleCompletionReason, ModuleCompletionResult } from './moduleCompletion.js';
