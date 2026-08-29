/**
 * A structural view of `contracts/reguflow.contract.json`.
 *
 * The engine has its own narrowed, validated view of the same file
 * (`engine/src/contract.ts`). This one is deliberately raw and permissive: the
 * validator's job includes catching a contract that is internally wrong, so it
 * must be able to load a contract the engine would refuse.
 */

export interface ContractColumn {
  readonly name: string;
  readonly displayName: string;
  readonly type: string;
  readonly required?: boolean;
  readonly indexed?: boolean;
  readonly enforceUniqueValues?: boolean;
  readonly maxLength?: number;
  readonly numLines?: number;
  readonly choices?: readonly string[];
  readonly defaultValue?: string | number;
  readonly displayFormat?: string;
  readonly format?: string;
  readonly userSelectionMode?: string;
  readonly lookupList?: string;
  readonly lookupField?: string;
  readonly relationshipDeleteBehavior?: string;
  readonly richText?: boolean;
  readonly appendOnly?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly notes?: string;
}

export interface ContractList {
  readonly key: string;
  readonly title: string;
  readonly url: string;
  readonly templateType: number;
  readonly description?: string;
  readonly enableVersioning?: boolean;
  readonly majorVersionLimit?: number;
  readonly enableMinorVersions?: boolean;
  readonly columns: readonly ContractColumn[];
}

export interface ContractRole {
  readonly key: string;
  readonly entraGroup: string;
  readonly sharePointGroup: string;
  readonly listPermissions: Readonly<Record<string, string>>;
  readonly screens: readonly string[];
  readonly notes?: string;
}

export interface ContractTransition {
  readonly from: string;
  readonly to: string;
  readonly allowedRoles: readonly string[];
  readonly guards: readonly string[];
  readonly notes?: string;
}

export interface ContractAssignmentRanking {
  readonly description?: string;
  readonly rule?: string;
  readonly rationale?: string;
}

export interface ContractStatusMachine {
  readonly initial: string;
  readonly terminal: readonly string[];
  readonly readyStatuses: readonly string[];
  readonly transitions: readonly ContractTransition[];
  readonly guardDefinitions: Readonly<Record<string, string>>;
  /** v2.0.0: statuses on which `EscalationLevel` returns to 0. */
  readonly escalationResetStatuses?: readonly string[];
  readonly escalationResetNote?: string;
  /** v2.0.0: how "the most recent Review Assignment" is chosen. */
  readonly assignmentRanking?: ContractAssignmentRanking;
}

export interface ContractGaugeZone {
  readonly label: string;
  readonly minInclusive: number;
  readonly maxExclusive?: number;
  readonly maxInclusive?: number;
}

export interface ContractReadiness {
  readonly readyStatuses: readonly string[];
  readonly emptyModuleBehaviour: string;
  readonly roundingMode: string;
  readonly precision: number;
  readonly gaugeZones: readonly ContractGaugeZone[];
  readonly criticalPathAlert: {
    readonly moduleReadinessBelowPercent: number;
    readonly daysToSubmissionTargetBelow: number;
    readonly requiresBothConditions: boolean;
    readonly excludesEmptyModules: boolean;
  };
  readonly topOverdueCount: number;
}

export interface ContractDueDateBands {
  readonly bands: readonly { readonly label: string; readonly colour: string; readonly condition: string }[];
  readonly excludedStatuses: readonly string[];
  readonly excludedStatusLabel: string;
  readonly excludedStatusColour: string;
  /** v2.0.0: the "48h" of the dueSoon band as an explicit whole-day count. */
  readonly dueSoonMaxDays?: number;
  readonly dueSoonMaxDaysNote?: string;
}

export interface ContractEscalationTier {
  readonly level: number;
  readonly name: string;
  readonly overdueHoursAtLeast: number;
  readonly recipients: readonly string[];
  readonly channels: readonly string[];
}

export interface ContractDeadMansSwitch {
  readonly consecutiveFailureThreshold: number;
  readonly notify: string;
  readonly notes?: string;
  /** v2.0.0: `heartbeat` (a SystemState row) or `runHistory`. */
  readonly mechanism?: string;
  readonly heartbeatKey?: string;
  readonly staleAfterHours?: number;
}

export interface ContractEscalation {
  readonly timezone: string;
  readonly scheduleCron: string;
  readonly scheduleNote?: string;
  readonly tiers: readonly ContractEscalationTier[];
  readonly excludedStatuses: readonly string[];
  readonly deadMansSwitch: ContractDeadMansSwitch;
  /** v2.0.0: mirrors statusMachine.escalationResetStatuses. */
  readonly resetOnStatuses?: readonly string[];
}

/** v2.0.0 `auditing` block: what the Audit Logger records and how. */
export interface ContractAuditing {
  readonly description?: string;
  readonly trackedFields: readonly { readonly column: string; readonly action: string }[];
  /** `upn` or `displayName`. The contract requires `upn`. */
  readonly personRendering: string;
  readonly personRenderingNote?: string;
  readonly valueMaxLength: number;
  readonly recordDeletions: boolean;
  readonly deletionNote?: string;
}

export interface Contract {
  readonly contractVersion: string;
  readonly namingConventions: {
    readonly documentIdFormat: string;
    readonly documentIdRegex: string;
    readonly assignmentIdFormat: string;
    readonly assignmentIdRegex: string;
  };
  readonly lists: readonly ContractList[];
  readonly libraries: readonly ContractList[];
  readonly roles: readonly ContractRole[];
  readonly statusMachine: ContractStatusMachine;
  readonly readinessScoring: ContractReadiness;
  readonly dueDateBands: ContractDueDateBands;
  readonly escalation: ContractEscalation;
  readonly approvalFlow: {
    readonly timeoutHours: number;
    readonly timeoutIso8601: string;
    readonly onTimeout: string;
    readonly onApprove: { readonly setStatus: string; readonly notify: readonly string[] };
    readonly onReject: { readonly setStatus: string; readonly appendComments: boolean; readonly notify: readonly string[] };
    /** v2.0.0: `assignmentBeforeRegistry`. */
    readonly writeOrder?: string;
    readonly writeOrderNote?: string;
  };
  readonly teams: {
    readonly regulatoryChannelName: string;
    readonly appName: string;
    readonly appShortDescription: string;
    readonly manifestVersion: string;
  };
  readonly performanceTargets: Readonly<Record<string, number>>;
  readonly limits: {
    readonly sharePointViewThreshold: number;
    readonly powerAppsDelegationLimit: number;
    readonly expectedDocumentCount: number;
  };
  readonly retention: { readonly auditLogYears: number; readonly documentLibraryMajorVersions: number };
  /** v2.0.0. Optional in the type so the validator can still load a v1 contract and say so. */
  readonly auditing?: ContractAuditing;
}

/* -------------------------------------------------------------------------- */
/* Pinned vocabularies                                                        */
/*                                                                            */
/* Everything below is a LITERAL, deliberately not derived from the contract.  */
/* A check that reads its expectations out of the values it is checking proves */
/* nothing; these are the fixed points the contract itself is measured against.*/
/* -------------------------------------------------------------------------- */

/** The only permission levels a contract role may request on a container. */
export const PERMISSION_LEVELS: readonly string[] = [
  'FullControl',
  'Design',
  'Edit',
  'Contribute',
  'ContributeOwnItemsOnly',
  'Read',
  'None',
];

/**
 * Permission levels that allow the holder to change or destroy an existing row.
 *
 * `ContributeOwnItemsOnly` is in this set on purpose: it is a clone of
 * Contribute, and on a list whose rows are all created by the service account
 * the "own items" restriction protects nothing. Anything here on the Audit Log
 * breaks NFR 8.1.
 */
export const WRITE_CAPABLE_PERMISSIONS: readonly string[] = [
  'FullControl',
  'Design',
  'Edit',
  'Contribute',
  'ContributeOwnItemsOnly',
];

/** The single role permitted to hold write access to the append-only Audit Log. */
export const AUDIT_LOG_WRITE_ROLE = 'ITAdmins';

/** Contract list key of the append-only compliance record. */
export const AUDIT_LOG_LIST_KEY = 'AuditLog';

/**
 * Registry columns whose contents an ordinary user types.
 *
 * Any of these reaching an HTML mail body or an Adaptive Card TextBlock without
 * an encoding step is a stored-injection sink: the author of the document
 * controls what the director's mail client renders.
 */
export const USER_CONTROLLED_REGISTRY_COLUMNS: readonly string[] = [
  'DocumentName',
  'Comments',
  'ReviewerComments',
  'SharePointDocumentLink',
  'Section',
  'DocumentID',
];

/**
 * The four screens the app is allowed to expose. Not derived from
 * `roles[].screens` on purpose: deriving the allowed set from the values being
 * checked would make the check vacuous. Kept in step with the Power Apps
 * `Src/*.fx.yaml` screen files and the prototype's tab list.
 */
export const KNOWN_SCREENS: readonly string[] = ['Dashboard', 'Registry', 'Review', 'Admin'];

/**
 * Internal names SharePoint reserves. Creating a custom column with one of
 * these either fails outright or silently binds to the built-in field.
 */
export const RESERVED_INTERNAL_NAMES: readonly string[] = [
  'Version',
  'Title',
  'Created',
  'Modified',
  'Author',
  'Editor',
  'ID',
  'GUID',
  'Order',
  'Attachments',
];

/** Additionally reserved on a document library. */
export const RESERVED_LIBRARY_ONLY_NAMES: readonly string[] = ['Status'];

/** SharePoint's own fields, which artifacts may reference without declaring them. */
export const SHAREPOINT_SYSTEM_FIELDS: readonly string[] = [
  'ID',
  'Id',
  'Title',
  'Created',
  'Modified',
  'Author',
  'Editor',
  'GUID',
  'ContentType',
  'ContentTypeId',
  'Attachments',
  'FileLeafRef',
  'FileRef',
  'FileDirRef',
  'DocIcon',
  'LinkFilename',
  'LinkTitle',
  'ItemInternalId',
  'OData__UIVersionString',
  '_UIVersionString',
];

/** Maps the contract's IANA timezone onto the Windows id Power Automate wants. */
export const IANA_TO_WINDOWS_TIMEZONE: Readonly<Record<string, string>> = {
  'America/New_York': 'Eastern Standard Time',
  'America/Chicago': 'Central Standard Time',
  'America/Denver': 'Mountain Standard Time',
  'America/Los_Angeles': 'Pacific Standard Time',
  'Europe/London': 'GMT Standard Time',
  UTC: 'UTC',
};
