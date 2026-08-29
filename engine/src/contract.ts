/**
 * Runtime loader and type-narrower for `contracts/reguflow.contract.json`.
 *
 * The contract is the single source of truth for ReguFlow. Nothing in this
 * package re-states a contract value as a behavioural constant: thresholds,
 * gauge zones, transitions, guards, escalation tiers, regexes, timezone and
 * field limits are all read from the JSON at import time.
 *
 * The one unavoidable exception is the set of *choice names*. TypeScript
 * cannot derive a string-literal union from a JSON file (JSON imports widen
 * to `string[]`), so each union is anchored to a `const` tuple below. Those
 * tuples are never used as runtime values - the runtime arrays come from the
 * JSON - and every tuple is checked for exact set-equality against the
 * contract while this module is being imported. If the contract adds, removes
 * or renames a choice, importing the engine throws `ContractError` and the
 * whole test suite fails. Drift is therefore impossible to ship.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Thrown when the contract is missing, unparseable, or structurally invalid. */
export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

/* -------------------------------------------------------------------------- */
/* Locating and parsing the contract                                          */
/* -------------------------------------------------------------------------- */

const CONTRACT_RELATIVE_PATH = join('contracts', 'reguflow.contract.json');

/**
 * Walks up from this module towards the repository root looking for
 * `contracts/reguflow.contract.json`, so the engine resolves the contract
 * identically whether it runs from `engine/src`, from a `dist` build, or from
 * a test runner with a different cwd. `REGUFLOW_CONTRACT_PATH` overrides the
 * search (used by tools that validate an alternative contract revision).
 */
function locateContract(): string {
  const override = process.env['REGUFLOW_CONTRACT_PATH'];
  if (override !== undefined && override.trim() !== '') {
    if (!existsSync(override)) {
      throw new ContractError(`REGUFLOW_CONTRACT_PATH points at a file that does not exist: ${override}`);
    }
    return override;
  }
  const start = dirname(fileURLToPath(import.meta.url));
  let dir = start;
  for (;;) {
    const candidate = join(dir, CONTRACT_RELATIVE_PATH);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ContractError(`Could not locate ${CONTRACT_RELATIVE_PATH} in any ancestor of ${start}.`);
}

/** Absolute path of the contract this process loaded. */
export const contractPath: string = locateContract();

function parseContract(path: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error: unknown) {
    throw new ContractError(`Could not read the contract at ${path}: ${String(error)}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    throw new ContractError(`The contract at ${path} is not valid JSON: ${String(error)}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Structural readers                                                         */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ContractError(`${path} must be an object.`);
  return value;
}

function readArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new ContractError(`${path} must be an array.`);
  return value;
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new ContractError(`${path} must be a string.`);
  return value;
}

function readNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ContractError(`${path} must be a finite number.`);
  }
  return value;
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new ContractError(`${path} must be a boolean.`);
  return value;
}

function readStringArray(value: unknown, path: string): readonly string[] {
  return readArray(value, path).map((entry, index) => readString(entry, `${path}[${index}]`));
}

function field(record: Record<string, unknown>, key: string, path: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    throw new ContractError(`${path}.${key} is missing.`);
  }
  return record[key];
}

function optionalField(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/* -------------------------------------------------------------------------- */
/* Choice tuples: the only literals in the package, all runtime-verified       */
/* -------------------------------------------------------------------------- */

const DOCUMENT_STATUS_NAMES = ['Draft', 'In Review', 'QC Pending', 'Approved', 'Submitted', 'Rejected'] as const;
const ECTD_MODULE_NAMES = ['Module 1', 'Module 2', 'Module 3', 'Module 4', 'Module 5'] as const;
const REVIEW_STATUS_NAMES = ['Pending', 'In Progress', 'Complete', 'Overdue'] as const;
const REVIEW_OUTCOME_NAMES = ['Approved', 'Rejected'] as const;
const AUDIT_ACTION_NAMES = [
  'StatusChange',
  'OwnerChange',
  'ReviewerChange',
  'DueDateChange',
  'ModuleChange',
  'DocumentLinkChange',
  'ApprovalDateChange',
  'CommentsChange',
  'DocumentUpload',
  'DocumentCreated',
  'DocumentDeleted',
  'ReviewSubmitted',
  'EscalationSent',
] as const;
const ROLE_KEY_NAMES = [
  'RegulatoryDirectors',
  'RegulatoryAssociates',
  'DocumentReviewers',
  'Executives',
  'ITAdmins',
] as const;
const GUARD_NAMES = [
  'reviewerAssigned',
  'reviewerIsNotOwner',
  'reviewDueDatePresent',
  'documentLinkPresent',
  'reviewApproved',
  'reviewerCommentsPresent',
] as const;
const GAUGE_ZONE_LABEL_NAMES = ['red', 'yellow', 'green'] as const;
const DUE_DATE_BAND_LABEL_NAMES = ['overdue', 'dueSoon', 'onTrack'] as const;
const COMPLETE_BAND_LABEL_NAMES = ['complete'] as const;
const RECIPIENT_TOKEN_NAMES = ['owner', 'regulatoryDirector', 'ownerManager'] as const;
const TRACKED_COLUMN_NAMES = [
  'Status',
  'Owner',
  'Reviewer',
  'DueDate',
  'eCTDModule',
  'SharePointDocumentLink',
  'ApprovalDate',
  'Comments',
] as const;
const PERSON_RENDERING_NAMES = ['upn'] as const;
const DEAD_MANS_SWITCH_MECHANISM_NAMES = ['heartbeat'] as const;

/** `Status` choice on the Document Registry list. */
export type DocumentStatus = (typeof DOCUMENT_STATUS_NAMES)[number];
/** `eCTDModule` choice on the Document Registry list. */
export type ECTDModule = (typeof ECTD_MODULE_NAMES)[number];
/** `ReviewStatus` choice on the Review Assignments list. */
export type ReviewStatus = (typeof REVIEW_STATUS_NAMES)[number];
/** `ReviewOutcome` choice on the Review Assignments list. */
export type ReviewOutcome = (typeof REVIEW_OUTCOME_NAMES)[number];
/** `Action` choice on the Audit Log list. */
export type AuditAction = (typeof AUDIT_ACTION_NAMES)[number];
/** Key of a role defined in the contract's `roles` array. */
export type RoleKey = (typeof ROLE_KEY_NAMES)[number];
/** Name of a transition guard defined in `statusMachine.guardDefinitions`. */
export type GuardName = (typeof GUARD_NAMES)[number];
/** Label of a readiness gauge zone. */
export type GaugeZoneLabel = (typeof GAUGE_ZONE_LABEL_NAMES)[number];
/** Label of a due-date band. The `complete` label is separate; see `dueDateBands`. */
export type DueDateBandLabel = (typeof DUE_DATE_BAND_LABEL_NAMES)[number];
/** Label applied to documents whose status excludes them from banding. */
export type CompleteBandLabel = (typeof COMPLETE_BAND_LABEL_NAMES)[number];
/** Recipient token used by the escalation tiers. */
export type RecipientToken = (typeof RECIPIENT_TOKEN_NAMES)[number];
/** A Document Registry column the Audit Log tracks, per `auditing.trackedFields`. */
export type TrackedColumn = (typeof TRACKED_COLUMN_NAMES)[number];
/** How a person value is written into the Audit Log. */
export type PersonRendering = (typeof PERSON_RENDERING_NAMES)[number];
/** How the dead man's switch detects a stopped flow. */
export type DeadMansSwitchMechanism = (typeof DEAD_MANS_SWITCH_MECHANISM_NAMES)[number];

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/**
 * Asserts that the contract's values and the local tuple describe exactly the
 * same set, then re-types the *contract's* array, preserving its order.
 */
function narrowExact<T extends string>(actual: readonly string[], allowed: readonly T[], what: string): readonly T[] {
  const actualKeys = sortedUnique(actual);
  const allowedKeys = sortedUnique(allowed);
  if (actualKeys.length !== actual.length) {
    throw new ContractError(`${what} contains duplicate values: ${actual.join(', ')}`);
  }
  if (actualKeys.join(' ') !== allowedKeys.join(' ')) {
    const missing = allowedKeys.filter((key) => !actualKeys.includes(key));
    const extra = actualKeys.filter((key) => !allowedKeys.includes(key));
    throw new ContractError(
      `${what} has drifted from the engine. ` +
        `Missing from the contract: [${missing.join(', ')}]. Unknown to the engine: [${extra.join(', ')}]. ` +
        `Update engine/src/contract.ts and the affected rules together.`,
    );
  }
  return actual as readonly T[];
}

/** Narrows one value against a known-good set, throwing if it is not a member. */
function narrowOne<T extends string>(value: string, allowed: readonly T[], what: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ContractError(`${what}: "${value}" is not one of [${allowed.join(', ')}].`);
  }
  return value as T;
}

/* -------------------------------------------------------------------------- */
/* Shapes exposed to the rest of the engine                                   */
/* -------------------------------------------------------------------------- */

export interface NamingConventions {
  readonly documentIdFormat: string;
  readonly documentIdRegex: RegExp;
  readonly assignmentIdFormat: string;
  readonly assignmentIdRegex: RegExp;
}

export interface TransitionRule {
  readonly from: DocumentStatus;
  readonly to: DocumentStatus;
  readonly allowedRoles: readonly RoleKey[];
  readonly guards: readonly GuardName[];
  readonly notes: string | null;
}

/**
 * How `mostRecentAssignment` must order review assignments. The prose is the
 * contract's; `statusMachine.ts` holds the executable form.
 */
export interface AssignmentRankingContract {
  readonly description: string;
  readonly rule: string;
  readonly rationale: string;
}

export interface StatusMachineContract {
  readonly initial: DocumentStatus;
  readonly terminal: readonly DocumentStatus[];
  readonly readyStatuses: readonly DocumentStatus[];
  readonly transitions: readonly TransitionRule[];
  readonly guardDefinitions: Readonly<Record<GuardName, string>>;
  /** Statuses on which `EscalationLevel` returns to 0. */
  readonly escalationResetStatuses: readonly DocumentStatus[];
  readonly assignmentRanking: AssignmentRankingContract;
}

export interface GaugeZone {
  readonly label: GaugeZoneLabel;
  readonly minInclusive: number;
  readonly maxExclusive: number | null;
  readonly maxInclusive: number | null;
}

export interface CriticalPathAlertRule {
  readonly moduleReadinessBelowPercent: number;
  readonly daysToSubmissionTargetBelow: number;
  readonly requiresBothConditions: boolean;
  readonly excludesEmptyModules: boolean;
}

export interface ReadinessScoringContract {
  readonly readyStatuses: readonly DocumentStatus[];
  readonly emptyModuleBehaviour: string;
  readonly roundingMode: string;
  readonly precision: number;
  readonly gaugeZones: readonly GaugeZone[];
  readonly criticalPathAlert: CriticalPathAlertRule;
  readonly topOverdueCount: number;
}

export interface DueDateBand {
  readonly label: DueDateBandLabel;
  readonly colour: string;
}

export interface DueDateBandsContract {
  readonly bands: readonly DueDateBand[];
  readonly excludedStatuses: readonly DocumentStatus[];
  readonly excludedStatusLabel: CompleteBandLabel;
  readonly excludedStatusColour: string;
  /**
   * Upper bound, in whole days, of the `dueSoon` band. The contract states this
   * as an explicit number so no implementation has to re-derive "48h" from the
   * prose in `bands[].condition`.
   */
  readonly dueSoonMaxDays: number;
}

export interface EscalationTier {
  readonly level: number;
  readonly name: string;
  readonly overdueHoursAtLeast: number;
  readonly recipients: readonly RecipientToken[];
  readonly channels: readonly string[];
}

/** The external monitor that notices the reminder flow has stopped running. */
export interface DeadMansSwitchContract {
  readonly mechanism: DeadMansSwitchMechanism;
  readonly heartbeatKey: string;
  readonly staleAfterHours: number;
  readonly consecutiveFailureThreshold: number;
  readonly notify: string;
}

export interface EscalationContract {
  readonly timezone: string;
  readonly tiers: readonly EscalationTier[];
  readonly excludedStatuses: readonly DocumentStatus[];
  /** Statuses that close the current overdue episode and reset the level. */
  readonly resetOnStatuses: readonly DocumentStatus[];
  readonly deadMansSwitch: DeadMansSwitchContract;
}

/** One `auditing.trackedFields` pair: a registry column and the Action it emits. */
export interface TrackedFieldRule {
  readonly column: TrackedColumn;
  readonly action: AuditAction;
}

/** The `auditing` block: what the Audit Logger records and how. */
export interface AuditingContract {
  /** Column-to-Action pairs, in contract order; that order is the emit order. */
  readonly trackedFields: readonly TrackedFieldRule[];
  readonly personRendering: PersonRendering;
  /** Maximum length of an `OldValue` / `NewValue` write. */
  readonly valueMaxLength: number;
  /** When true, deleting a registry row must emit a `DocumentDeleted` entry. */
  readonly recordDeletions: boolean;
}

/** The identifying shape of a SharePoint list the engine needs to know about. */
export interface ListContract {
  readonly key: string;
  readonly title: string;
  readonly url: string;
  readonly columnNames: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

const root = readRecord(parseContract(contractPath), 'contract');

/** `contractVersion` of the loaded file. */
export const contractVersion: string = readString(
  field(root, 'contractVersion', 'contract'),
  'contract.contractVersion',
);

function findList(listKey: string): Record<string, unknown> {
  const lists = readArray(field(root, 'lists', 'contract'), 'contract.lists');
  for (const [index, entry] of lists.entries()) {
    const list = readRecord(entry, `contract.lists[${index}]`);
    if (readString(field(list, 'key', `contract.lists[${index}]`), `contract.lists[${index}].key`) === listKey) {
      return list;
    }
  }
  throw new ContractError(`contract has no list with key ${listKey}.`);
}

function columnNamesOf(listKey: string): readonly string[] {
  const list = findList(listKey);
  const columns = readArray(field(list, 'columns', `contract.lists.${listKey}`), `contract.lists.${listKey}.columns`);
  return columns.map((entry, index) =>
    readString(
      field(readRecord(entry, `contract.lists.${listKey}.columns[${index}]`), 'name', `contract.lists.${listKey}.columns[${index}]`),
      `contract.lists.${listKey}.columns[${index}].name`,
    ),
  );
}

function findColumn(listKey: string, columnName: string): Record<string, unknown> {
  const lists = readArray(field(root, 'lists', 'contract'), 'contract.lists');
  for (const [index, entry] of lists.entries()) {
    const list = readRecord(entry, `contract.lists[${index}]`);
    if (readString(field(list, 'key', `contract.lists[${index}]`), `contract.lists[${index}].key`) !== listKey) continue;
    const columns = readArray(field(list, 'columns', `contract.lists.${listKey}`), `contract.lists.${listKey}.columns`);
    for (const [columnIndex, columnEntry] of columns.entries()) {
      const column = readRecord(columnEntry, `contract.lists.${listKey}.columns[${columnIndex}]`);
      const name = readString(
        field(column, 'name', `contract.lists.${listKey}.columns[${columnIndex}]`),
        `contract.lists.${listKey}.columns[${columnIndex}].name`,
      );
      if (name === columnName) return column;
    }
    throw new ContractError(`contract.lists.${listKey} has no column named ${columnName}.`);
  }
  throw new ContractError(`contract has no list with key ${listKey}.`);
}

function columnChoices(listKey: string, columnName: string): readonly string[] {
  const column = findColumn(listKey, columnName);
  return readStringArray(
    field(column, 'choices', `contract.lists.${listKey}.${columnName}`),
    `contract.lists.${listKey}.${columnName}.choices`,
  );
}

function columnMaxLength(listKey: string, columnName: string): number {
  const column = findColumn(listKey, columnName);
  return readNumber(
    field(column, 'maxLength', `contract.lists.${listKey}.${columnName}`),
    `contract.lists.${listKey}.${columnName}.maxLength`,
  );
}

/** Ordered `Status` choices, exactly as the contract lists them. */
export const documentStatuses: readonly DocumentStatus[] = narrowExact(
  columnChoices('DocumentRegistry', 'Status'),
  DOCUMENT_STATUS_NAMES,
  'DocumentRegistry.Status.choices',
);

/** Ordered `eCTDModule` choices. */
export const ectdModules: readonly ECTDModule[] = narrowExact(
  columnChoices('DocumentRegistry', 'eCTDModule'),
  ECTD_MODULE_NAMES,
  'DocumentRegistry.eCTDModule.choices',
);

/** Ordered `ReviewStatus` choices. */
export const reviewStatuses: readonly ReviewStatus[] = narrowExact(
  columnChoices('ReviewAssignments', 'ReviewStatus'),
  REVIEW_STATUS_NAMES,
  'ReviewAssignments.ReviewStatus.choices',
);

/** Ordered `ReviewOutcome` choices. */
export const reviewOutcomes: readonly ReviewOutcome[] = narrowExact(
  columnChoices('ReviewAssignments', 'ReviewOutcome'),
  REVIEW_OUTCOME_NAMES,
  'ReviewAssignments.ReviewOutcome.choices',
);

/** Ordered `Action` choices on the Audit Log. */
export const auditActions: readonly AuditAction[] = narrowExact(
  columnChoices('AuditLog', 'Action'),
  AUDIT_ACTION_NAMES,
  'AuditLog.Action.choices',
);

/**
 * The document library declares the same eCTD module choices as the registry.
 * If the two ever diverge, readiness scoring and file metadata stop agreeing,
 * so the mismatch is fatal here rather than silently ignored.
 */
(function assertLibraryModulesAgree(): void {
  const libraries = readArray(field(root, 'libraries', 'contract'), 'contract.libraries');
  for (const [index, entry] of libraries.entries()) {
    const library = readRecord(entry, `contract.libraries[${index}]`);
    const key = readString(
      field(library, 'key', `contract.libraries[${index}]`),
      `contract.libraries[${index}].key`,
    );
    if (key !== 'eCTDDocuments') continue;
    const columns = readArray(
      field(library, 'columns', 'contract.libraries.eCTDDocuments'),
      'contract.libraries.eCTDDocuments.columns',
    );
    for (const [columnIndex, columnEntry] of columns.entries()) {
      const path = `contract.libraries.eCTDDocuments.columns[${columnIndex}]`;
      const column = readRecord(columnEntry, path);
      if (readString(field(column, 'name', path), `${path}.name`) !== 'eCTDModule') continue;
      narrowExact(
        readStringArray(field(column, 'choices', path), `${path}.choices`),
        ECTD_MODULE_NAMES,
        'libraries.eCTDDocuments.eCTDModule.choices',
      );
      return;
    }
  }
  throw new ContractError('contract.libraries.eCTDDocuments.eCTDModule is missing.');
})();

/** Keys of every role defined by the contract, in contract order. */
export const roleKeys: readonly RoleKey[] = narrowExact(
  readArray(field(root, 'roles', 'contract'), 'contract.roles').map((entry, index) =>
    readString(
      field(readRecord(entry, `contract.roles[${index}]`), 'key', `contract.roles[${index}]`),
      `contract.roles[${index}].key`,
    ),
  ),
  ROLE_KEY_NAMES,
  'contract.roles[].key',
);

/**
 * The `auditing` block. `trackedFields` is the single declaration of which
 * registry columns produce audit entries and which `Action` each one writes;
 * `auditDiff.ts` implements exactly this list and nothing else.
 */
export const auditing: AuditingContract = (function readAuditing(): AuditingContract {
  const record = readRecord(field(root, 'auditing', 'contract'), 'contract.auditing');
  const path = 'contract.auditing.trackedFields';
  const trackedFields = readArray(field(record, 'trackedFields', 'contract.auditing'), path).map(
    (entry, index): TrackedFieldRule => {
      const rulePath = `${path}[${index}]`;
      const rule = readRecord(entry, rulePath);
      const column = narrowOne(
        readString(field(rule, 'column', rulePath), `${rulePath}.column`),
        TRACKED_COLUMN_NAMES,
        `${rulePath}.column`,
      );
      // A tracked column that is not on the list cannot be diffed at all.
      findColumn('DocumentRegistry', column);
      return {
        column,
        action: narrowOne(
          readString(field(rule, 'action', rulePath), `${rulePath}.action`),
          auditActions,
          `${rulePath}.action`,
        ),
      };
    },
  );
  narrowExact(
    trackedFields.map((rule) => rule.column),
    TRACKED_COLUMN_NAMES,
    `${path}[].column`,
  );
  const actions = trackedFields.map((rule) => rule.action);
  if (new Set(actions).size !== actions.length) {
    throw new ContractError(`${path} reuses one Action for two columns: [${actions.join(', ')}].`);
  }

  const valueMaxLength = readNumber(
    field(record, 'valueMaxLength', 'contract.auditing'),
    'contract.auditing.valueMaxLength',
  );
  if (!Number.isInteger(valueMaxLength) || valueMaxLength <= 0) {
    throw new ContractError(
      `contract.auditing.valueMaxLength must be a positive integer, got ${valueMaxLength}.`,
    );
  }
  // The same limit is stated twice: once as the behavioural rule, once as the
  // SharePoint column width. A write that fits one and not the other is lost.
  for (const columnName of ['OldValue', 'NewValue'] as const) {
    const declared = columnMaxLength('AuditLog', columnName);
    if (declared !== valueMaxLength) {
      throw new ContractError(
        `AuditLog.${columnName}.maxLength (${declared}) must agree with ` +
          `contract.auditing.valueMaxLength (${valueMaxLength}).`,
      );
    }
  }

  return {
    trackedFields,
    personRendering: narrowOne(
      readString(field(record, 'personRendering', 'contract.auditing'), 'contract.auditing.personRendering'),
      PERSON_RENDERING_NAMES,
      'contract.auditing.personRendering',
    ),
    valueMaxLength,
    recordDeletions: readBoolean(
      field(record, 'recordDeletions', 'contract.auditing'),
      'contract.auditing.recordDeletions',
    ),
  };
})();

/** Maximum length of the Audit Log `OldValue` / `NewValue` columns. */
export const auditValueMaxLength: number = auditing.valueMaxLength;

/** Maximum length of the Audit Log `DocumentIDText` column. */
export const auditDocumentIdTextMaxLength: number = columnMaxLength('AuditLog', 'DocumentIDText');

/** The SystemState list, which carries the reminder flow's heartbeat row. */
export const systemState: ListContract = (function readSystemState(): ListContract {
  const list = findList('SystemState');
  return {
    key: 'SystemState',
    title: readString(field(list, 'title', 'contract.lists.SystemState'), 'contract.lists.SystemState.title'),
    url: readString(field(list, 'url', 'contract.lists.SystemState'), 'contract.lists.SystemState.url'),
    columnNames: columnNamesOf('SystemState'),
  };
})();

/** Maximum length of the `DocumentID` column. */
export const documentIdMaxLength: number = columnMaxLength('DocumentRegistry', 'DocumentID');

/** ID formats and their anchored regexes. */
export const naming: NamingConventions = (function readNaming(): NamingConventions {
  const record = readRecord(field(root, 'namingConventions', 'contract'), 'contract.namingConventions');
  const compile = (key: string): RegExp => {
    const source = readString(field(record, key, 'contract.namingConventions'), `contract.namingConventions.${key}`);
    try {
      return new RegExp(source);
    } catch (error: unknown) {
      throw new ContractError(
        `contract.namingConventions.${key} is not a valid regular expression: ${String(error)}`,
      );
    }
  };
  return {
    documentIdFormat: readString(
      field(record, 'documentIdFormat', 'contract.namingConventions'),
      'contract.namingConventions.documentIdFormat',
    ),
    documentIdRegex: compile('documentIdRegex'),
    assignmentIdFormat: readString(
      field(record, 'assignmentIdFormat', 'contract.namingConventions'),
      'contract.namingConventions.assignmentIdFormat',
    ),
    assignmentIdRegex: compile('assignmentIdRegex'),
  };
})();

/** The status machine: initial status, terminal/ready sets, transitions and guards. */
export const statusMachine: StatusMachineContract = (function readStatusMachine(): StatusMachineContract {
  const record = readRecord(field(root, 'statusMachine', 'contract'), 'contract.statusMachine');
  const initial = narrowOne(
    readString(field(record, 'initial', 'contract.statusMachine'), 'contract.statusMachine.initial'),
    documentStatuses,
    'contract.statusMachine.initial',
  );
  const terminal = readStringArray(
    field(record, 'terminal', 'contract.statusMachine'),
    'contract.statusMachine.terminal',
  ).map((value) => narrowOne(value, documentStatuses, 'contract.statusMachine.terminal'));
  const readyStatuses = readStringArray(
    field(record, 'readyStatuses', 'contract.statusMachine'),
    'contract.statusMachine.readyStatuses',
  ).map((value) => narrowOne(value, documentStatuses, 'contract.statusMachine.readyStatuses'));

  const guardRecord = readRecord(
    field(record, 'guardDefinitions', 'contract.statusMachine'),
    'contract.statusMachine.guardDefinitions',
  );
  const guardNames = narrowExact(Object.keys(guardRecord), GUARD_NAMES, 'contract.statusMachine.guardDefinitions keys');
  const guardDefinitions = Object.fromEntries(
    guardNames.map((name) => [name, readString(guardRecord[name], `contract.statusMachine.guardDefinitions.${name}`)]),
  ) as Record<GuardName, string>;

  const transitions = readArray(
    field(record, 'transitions', 'contract.statusMachine'),
    'contract.statusMachine.transitions',
  ).map((entry, index): TransitionRule => {
    const path = `contract.statusMachine.transitions[${index}]`;
    const transition = readRecord(entry, path);
    const notes = optionalField(transition, 'notes');
    return {
      from: narrowOne(readString(field(transition, 'from', path), `${path}.from`), documentStatuses, `${path}.from`),
      to: narrowOne(readString(field(transition, 'to', path), `${path}.to`), documentStatuses, `${path}.to`),
      allowedRoles: readStringArray(field(transition, 'allowedRoles', path), `${path}.allowedRoles`).map((value) =>
        narrowOne(value, roleKeys, `${path}.allowedRoles`),
      ),
      guards: readStringArray(field(transition, 'guards', path), `${path}.guards`).map((value) =>
        narrowOne(value, guardNames, `${path}.guards`),
      ),
      notes: notes === undefined ? null : readString(notes, `${path}.notes`),
    };
  });

  const seen = new Set<string>();
  for (const transition of transitions) {
    const key = `${transition.from} -> ${transition.to}`;
    if (seen.has(key)) {
      throw new ContractError(`contract.statusMachine.transitions declares "${key}" more than once.`);
    }
    seen.add(key);
    if (transition.from === transition.to) {
      throw new ContractError(
        `contract.statusMachine.transitions declares a self-transition on "${transition.from}".`,
      );
    }
    if (transition.allowedRoles.length === 0) {
      throw new ContractError(`contract.statusMachine.transitions "${key}" has no allowed roles.`);
    }
  }

  const escalationResetStatuses = readStringArray(
    field(record, 'escalationResetStatuses', 'contract.statusMachine'),
    'contract.statusMachine.escalationResetStatuses',
  ).map((value) => narrowOne(value, documentStatuses, 'contract.statusMachine.escalationResetStatuses'));
  if (escalationResetStatuses.length === 0) {
    throw new ContractError('contract.statusMachine.escalationResetStatuses must not be empty.');
  }

  const rankingPath = 'contract.statusMachine.assignmentRanking';
  const rankingRecord = readRecord(field(record, 'assignmentRanking', 'contract.statusMachine'), rankingPath);
  const assignmentRanking: AssignmentRankingContract = {
    description: readString(field(rankingRecord, 'description', rankingPath), `${rankingPath}.description`),
    rule: readString(field(rankingRecord, 'rule', rankingPath), `${rankingPath}.rule`),
    rationale: readString(field(rankingRecord, 'rationale', rankingPath), `${rankingPath}.rationale`),
  };

  return {
    initial,
    terminal,
    readyStatuses,
    transitions,
    guardDefinitions,
    escalationResetStatuses,
    assignmentRanking,
  };
})();

/** Readiness scoring rules: ready statuses, rounding, gauge zones, alerts. */
export const readinessScoring: ReadinessScoringContract = (function readReadinessScoring(): ReadinessScoringContract {
  const record = readRecord(field(root, 'readinessScoring', 'contract'), 'contract.readinessScoring');
  const readyStatuses = readStringArray(
    field(record, 'readyStatuses', 'contract.readinessScoring'),
    'contract.readinessScoring.readyStatuses',
  ).map((value) => narrowOne(value, documentStatuses, 'contract.readinessScoring.readyStatuses'));

  // The contract states the ready set twice. If the two ever disagree, the
  // scorecard and the status machine would silently mean different things.
  const scoringKeys = sortedUnique(readyStatuses).join(',');
  const machineKeys = sortedUnique(statusMachine.readyStatuses).join(',');
  if (scoringKeys !== machineKeys) {
    throw new ContractError(
      `contract.readinessScoring.readyStatuses [${scoringKeys}] disagrees with ` +
        `contract.statusMachine.readyStatuses [${machineKeys}].`,
    );
  }

  const emptyModuleBehaviour = readString(
    field(record, 'emptyModuleBehaviour', 'contract.readinessScoring'),
    'contract.readinessScoring.emptyModuleBehaviour',
  );
  if (emptyModuleBehaviour !== 'notApplicable') {
    throw new ContractError(
      `contract.readinessScoring.emptyModuleBehaviour is "${emptyModuleBehaviour}"; ` +
        `the engine only implements "notApplicable".`,
    );
  }

  const roundingMode = readString(
    field(record, 'roundingMode', 'contract.readinessScoring'),
    'contract.readinessScoring.roundingMode',
  );
  if (roundingMode !== 'roundHalfUp') {
    throw new ContractError(
      `contract.readinessScoring.roundingMode is "${roundingMode}"; the engine only implements "roundHalfUp".`,
    );
  }

  const precision = readNumber(
    field(record, 'precision', 'contract.readinessScoring'),
    'contract.readinessScoring.precision',
  );
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw new ContractError(
      `contract.readinessScoring.precision must be an integer between 0 and 6, got ${precision}.`,
    );
  }

  const gaugeZones = readArray(
    field(record, 'gaugeZones', 'contract.readinessScoring'),
    'contract.readinessScoring.gaugeZones',
  ).map((entry, index): GaugeZone => {
    const path = `contract.readinessScoring.gaugeZones[${index}]`;
    const zone = readRecord(entry, path);
    const maxExclusive = optionalField(zone, 'maxExclusive');
    const maxInclusive = optionalField(zone, 'maxInclusive');
    if ((maxExclusive === undefined) === (maxInclusive === undefined)) {
      throw new ContractError(`${path} must declare exactly one of maxExclusive / maxInclusive.`);
    }
    return {
      label: narrowOne(
        readString(field(zone, 'label', path), `${path}.label`),
        GAUGE_ZONE_LABEL_NAMES,
        `${path}.label`,
      ),
      minInclusive: readNumber(field(zone, 'minInclusive', path), `${path}.minInclusive`),
      maxExclusive: maxExclusive === undefined ? null : readNumber(maxExclusive, `${path}.maxExclusive`),
      maxInclusive: maxInclusive === undefined ? null : readNumber(maxInclusive, `${path}.maxInclusive`),
    };
  });
  narrowExact(
    gaugeZones.map((zone) => zone.label),
    GAUGE_ZONE_LABEL_NAMES,
    'contract.readinessScoring.gaugeZones[].label',
  );

  const alertRecord = readRecord(
    field(record, 'criticalPathAlert', 'contract.readinessScoring'),
    'contract.readinessScoring.criticalPathAlert',
  );
  const alertPath = 'contract.readinessScoring.criticalPathAlert';
  const criticalPathAlert: CriticalPathAlertRule = {
    moduleReadinessBelowPercent: readNumber(
      field(alertRecord, 'moduleReadinessBelowPercent', alertPath),
      `${alertPath}.moduleReadinessBelowPercent`,
    ),
    daysToSubmissionTargetBelow: readNumber(
      field(alertRecord, 'daysToSubmissionTargetBelow', alertPath),
      `${alertPath}.daysToSubmissionTargetBelow`,
    ),
    requiresBothConditions: readBoolean(
      field(alertRecord, 'requiresBothConditions', alertPath),
      `${alertPath}.requiresBothConditions`,
    ),
    excludesEmptyModules: readBoolean(
      field(alertRecord, 'excludesEmptyModules', alertPath),
      `${alertPath}.excludesEmptyModules`,
    ),
  };

  const topOverdueCount = readNumber(
    field(record, 'topOverdueCount', 'contract.readinessScoring'),
    'contract.readinessScoring.topOverdueCount',
  );
  if (!Number.isInteger(topOverdueCount) || topOverdueCount < 0) {
    throw new ContractError(
      `contract.readinessScoring.topOverdueCount must be a non-negative integer, got ${topOverdueCount}.`,
    );
  }

  return {
    readyStatuses,
    emptyModuleBehaviour,
    roundingMode,
    precision,
    gaugeZones,
    criticalPathAlert,
    topOverdueCount,
  };
})();

/** Due-date band labels, colours and the statuses that bypass banding. */
export const dueDateBands: DueDateBandsContract = (function readDueDateBands(): DueDateBandsContract {
  const record = readRecord(field(root, 'dueDateBands', 'contract'), 'contract.dueDateBands');
  const bands = readArray(field(record, 'bands', 'contract.dueDateBands'), 'contract.dueDateBands.bands').map(
    (entry, index): DueDateBand => {
      const path = `contract.dueDateBands.bands[${index}]`;
      const band = readRecord(entry, path);
      return {
        label: narrowOne(
          readString(field(band, 'label', path), `${path}.label`),
          DUE_DATE_BAND_LABEL_NAMES,
          `${path}.label`,
        ),
        colour: readString(field(band, 'colour', path), `${path}.colour`),
      };
    },
  );
  narrowExact(
    bands.map((band) => band.label),
    DUE_DATE_BAND_LABEL_NAMES,
    'contract.dueDateBands.bands[].label',
  );
  const dueSoonMaxDays = readNumber(
    field(record, 'dueSoonMaxDays', 'contract.dueDateBands'),
    'contract.dueDateBands.dueSoonMaxDays',
  );
  if (!Number.isInteger(dueSoonMaxDays) || dueSoonMaxDays < 0) {
    throw new ContractError(
      `contract.dueDateBands.dueSoonMaxDays must be a non-negative integer, got ${dueSoonMaxDays}.`,
    );
  }

  return {
    bands,
    dueSoonMaxDays,
    excludedStatuses: readStringArray(
      field(record, 'excludedStatuses', 'contract.dueDateBands'),
      'contract.dueDateBands.excludedStatuses',
    ).map((value) => narrowOne(value, documentStatuses, 'contract.dueDateBands.excludedStatuses')),
    excludedStatusLabel: narrowOne(
      readString(field(record, 'excludedStatusLabel', 'contract.dueDateBands'), 'contract.dueDateBands.excludedStatusLabel'),
      COMPLETE_BAND_LABEL_NAMES,
      'contract.dueDateBands.excludedStatusLabel',
    ),
    excludedStatusColour: readString(
      field(record, 'excludedStatusColour', 'contract.dueDateBands'),
      'contract.dueDateBands.excludedStatusColour',
    ),
  };
})();

/** Escalation timezone, tiers ordered by level, and excluded statuses. */
export const escalation: EscalationContract = (function readEscalation(): EscalationContract {
  const record = readRecord(field(root, 'escalation', 'contract'), 'contract.escalation');
  const timezone = readString(field(record, 'timezone', 'contract.escalation'), 'contract.escalation.timezone');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new ContractError(
      `contract.escalation.timezone "${timezone}" is not an IANA time zone this runtime recognises.`,
    );
  }

  const tiers = readArray(field(record, 'tiers', 'contract.escalation'), 'contract.escalation.tiers')
    .map((entry, index): EscalationTier => {
      const path = `contract.escalation.tiers[${index}]`;
      const tier = readRecord(entry, path);
      const level = readNumber(field(tier, 'level', path), `${path}.level`);
      if (!Number.isInteger(level) || level < 1) {
        throw new ContractError(`${path}.level must be an integer >= 1, got ${level}.`);
      }
      return {
        level,
        name: readString(field(tier, 'name', path), `${path}.name`),
        overdueHoursAtLeast: readNumber(field(tier, 'overdueHoursAtLeast', path), `${path}.overdueHoursAtLeast`),
        recipients: readStringArray(field(tier, 'recipients', path), `${path}.recipients`).map((value) =>
          narrowOne(value, RECIPIENT_TOKEN_NAMES, `${path}.recipients`),
        ),
        channels: readStringArray(field(tier, 'channels', path), `${path}.channels`),
      };
    })
    .sort((a, b) => a.level - b.level);

  if (tiers.length === 0) {
    throw new ContractError('contract.escalation.tiers must not be empty.');
  }
  tiers.forEach((tier, index) => {
    if (tier.level !== index + 1) {
      throw new ContractError(
        `contract.escalation.tiers levels must be 1..n with no gaps; found level ${tier.level} at position ${index}.`,
      );
    }
    const previous = index === 0 ? undefined : tiers[index - 1];
    if (previous !== undefined && tier.overdueHoursAtLeast <= previous.overdueHoursAtLeast) {
      throw new ContractError(
        `contract.escalation.tiers must have strictly increasing overdueHoursAtLeast; level ${tier.level} ` +
          `(${tier.overdueHoursAtLeast}h) does not exceed level ${previous.level} (${previous.overdueHoursAtLeast}h).`,
      );
    }
  });

  const resetOnStatuses = readStringArray(
    field(record, 'resetOnStatuses', 'contract.escalation'),
    'contract.escalation.resetOnStatuses',
  ).map((value) => narrowOne(value, documentStatuses, 'contract.escalation.resetOnStatuses'));

  // The reset set is stated twice: once where the status machine performs it,
  // once where the reminder flow relies on it. Disagreement would mean a
  // document keeps a tier the status machine believes it cleared.
  const machineKeys = sortedUnique(statusMachine.escalationResetStatuses).join(',');
  const escalationKeys = sortedUnique(resetOnStatuses).join(',');
  if (machineKeys !== escalationKeys) {
    throw new ContractError(
      `contract.escalation.resetOnStatuses [${escalationKeys}] disagrees with ` +
        `contract.statusMachine.escalationResetStatuses [${machineKeys}].`,
    );
  }

  const switchPath = 'contract.escalation.deadMansSwitch';
  const switchRecord = readRecord(field(record, 'deadMansSwitch', 'contract.escalation'), switchPath);
  const staleAfterHours = readNumber(
    field(switchRecord, 'staleAfterHours', switchPath),
    `${switchPath}.staleAfterHours`,
  );
  if (staleAfterHours <= 0) {
    throw new ContractError(`${switchPath}.staleAfterHours must be positive, got ${staleAfterHours}.`);
  }
  const deadMansSwitch: DeadMansSwitchContract = {
    mechanism: narrowOne(
      readString(field(switchRecord, 'mechanism', switchPath), `${switchPath}.mechanism`),
      DEAD_MANS_SWITCH_MECHANISM_NAMES,
      `${switchPath}.mechanism`,
    ),
    heartbeatKey: readString(field(switchRecord, 'heartbeatKey', switchPath), `${switchPath}.heartbeatKey`),
    staleAfterHours,
    consecutiveFailureThreshold: readNumber(
      field(switchRecord, 'consecutiveFailureThreshold', switchPath),
      `${switchPath}.consecutiveFailureThreshold`,
    ),
    notify: readString(field(switchRecord, 'notify', switchPath), `${switchPath}.notify`),
  };

  return {
    timezone,
    tiers,
    excludedStatuses: readStringArray(
      field(record, 'excludedStatuses', 'contract.escalation'),
      'contract.escalation.excludedStatuses',
    ).map((value) => narrowOne(value, documentStatuses, 'contract.escalation.excludedStatuses')),
    resetOnStatuses,
    deadMansSwitch,
  };
})();

/**
 * The timezone every date rule in the engine is evaluated in, sourced from
 * `escalation.timezone` (the contract's only declaration of a timezone).
 * The due-date bands, the escalation tiers and the readiness countdown must
 * all agree on where "today" starts, so they share one zone.
 */
export const timeZone: string = escalation.timezone;

/* -------------------------------------------------------------------------- */
/* Derived helpers                                                            */
/* -------------------------------------------------------------------------- */

const readyStatusSet: ReadonlySet<DocumentStatus> = new Set(statusMachine.readyStatuses);
const terminalStatusSet: ReadonlySet<DocumentStatus> = new Set(statusMachine.terminal);
const escalationResetStatusSet: ReadonlySet<DocumentStatus> = new Set(statusMachine.escalationResetStatuses);

/** True when the status counts as "ready" for readiness scoring. */
export function isReadyStatus(status: DocumentStatus): boolean {
  return readyStatusSet.has(status);
}

/** True when the status is terminal, meaning no outbound transitions are expected. */
export function isTerminalStatus(status: DocumentStatus): boolean {
  return terminalStatusSet.has(status);
}

/**
 * True when reaching this status closes the current overdue episode, so the
 * next one starts at tier 0 rather than resuming where it left off.
 */
export function isEscalationResetStatus(status: DocumentStatus): boolean {
  return escalationResetStatusSet.has(status);
}

/** Looks up the contract's colour for a due-date band label. */
export function dueDateBandColour(label: DueDateBandLabel): string {
  const band = dueDateBands.bands.find((candidate) => candidate.label === label);
  if (band === undefined) throw new ContractError(`No due-date band is defined for label "${label}".`);
  return band.colour;
}

/** Finds the transition rule for a from/to pair, or `undefined` when undeclared. */
export function findTransition(from: DocumentStatus, to: DocumentStatus): TransitionRule | undefined {
  return statusMachine.transitions.find((transition) => transition.from === from && transition.to === to);
}

export function isDocumentStatus(value: unknown): value is DocumentStatus {
  return typeof value === 'string' && (documentStatuses as readonly string[]).includes(value);
}

export function isECTDModule(value: unknown): value is ECTDModule {
  return typeof value === 'string' && (ectdModules as readonly string[]).includes(value);
}

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return typeof value === 'string' && (reviewStatuses as readonly string[]).includes(value);
}

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === 'string' && (auditActions as readonly string[]).includes(value);
}

export function isRoleKey(value: unknown): value is RoleKey {
  return typeof value === 'string' && (roleKeys as readonly string[]).includes(value);
}
