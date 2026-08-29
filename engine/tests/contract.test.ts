/**
 * The contract loader. These tests are the drift alarm: if the JSON and the
 * engine's type unions ever disagree, importing the engine throws and every
 * other suite in the package fails with it.
 *
 * Expectations here are LITERALS, not values re-read from the file under test.
 * A test that compares the loader's output to the same JSON the loader parsed
 * proves only that JSON.parse is deterministic: it passes with zero
 * transitions, zero escalation tiers, or a segregation-of-duties guard quietly
 * deleted. The transition table in particular is the system's authorisation
 * model, so it is written out here in full. Changing it means changing it in
 * two places on purpose, which is the point.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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
} from '../src/contract.js';
import type { GuardName, RoleKey } from '../src/contract.js';

describe('contract location and identity', () => {
  it('resolves the repository contract', () => {
    expect(contractPath.endsWith('contracts/reguflow.contract.json')).toBe(true);
  });

  it('is the 2.0.0 contract', () => {
    expect(contractVersion).toBe('2.0.0');
  });
});

describe('choice sets are read from the JSON and pinned here', () => {
  it('matches DocumentRegistry.Status exactly, in order', () => {
    expect(documentStatuses).toEqual(['Draft', 'In Review', 'QC Pending', 'Approved', 'Submitted', 'Rejected']);
  });

  it('matches DocumentRegistry.eCTDModule exactly, in order', () => {
    expect(ectdModules).toEqual(['Module 1', 'Module 2', 'Module 3', 'Module 4', 'Module 5']);
  });

  it('matches ReviewAssignments.ReviewStatus and ReviewOutcome exactly', () => {
    expect(reviewStatuses).toEqual(['Pending', 'In Progress', 'Complete', 'Overdue']);
    expect(reviewOutcomes).toEqual(['Approved', 'Rejected']);
  });

  it('matches all thirteen AuditLog.Action choices, in order', () => {
    expect(auditActions).toEqual([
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
    ]);
    expect(auditActions).toHaveLength(13);
  });

  it('matches the five declared role keys, in order', () => {
    expect(roleKeys).toEqual([
      'RegulatoryDirectors',
      'RegulatoryAssociates',
      'DocumentReviewers',
      'Executives',
      'ITAdmins',
    ]);
  });

  it('reads column limits from the JSON', () => {
    expect(auditValueMaxLength).toBe(255);
    expect(documentIdMaxLength).toBe(16);
    expect(auditDocumentIdTextMaxLength).toBe(16);
  });
});

describe('naming conventions', () => {
  it('compiles both ID regexes from the contract', () => {
    expect(naming.documentIdFormat).toBe('REG-YYYY-NNNN');
    expect(naming.assignmentIdFormat).toBe('RA-YYYY-NNNN');
    expect(naming.documentIdRegex.test('REG-2026-0001')).toBe(true);
    expect(naming.assignmentIdRegex.test('RA-2026-0001')).toBe(true);
    expect(naming.documentIdRegex.test('RA-2026-0001')).toBe(false);
  });
});

/**
 * The whole authorisation model, written out. Order is the contract's order;
 * `toEqual` on the mapped array therefore pins the table, the roles and the
 * guards together. Dropping `reviewApproved` from QC Pending -> Approved - the
 * final segregation-of-duties sign-off - fails right here.
 */
const EXPECTED_TRANSITIONS: readonly {
  readonly from: string;
  readonly to: string;
  readonly allowedRoles: readonly RoleKey[];
  readonly guards: readonly GuardName[];
}[] = [
  {
    from: 'Draft',
    to: 'In Review',
    allowedRoles: ['RegulatoryDirectors', 'RegulatoryAssociates', 'ITAdmins'],
    guards: ['reviewerAssigned', 'reviewerIsNotOwner', 'reviewDueDatePresent', 'documentLinkPresent'],
  },
  {
    from: 'In Review',
    to: 'QC Pending',
    allowedRoles: ['DocumentReviewers', 'RegulatoryDirectors', 'ITAdmins'],
    guards: ['reviewApproved'],
  },
  {
    from: 'In Review',
    to: 'Rejected',
    allowedRoles: ['DocumentReviewers', 'RegulatoryDirectors', 'ITAdmins'],
    guards: ['reviewerCommentsPresent'],
  },
  {
    from: 'In Review',
    to: 'Draft',
    allowedRoles: ['RegulatoryDirectors', 'ITAdmins'],
    guards: [],
  },
  {
    from: 'QC Pending',
    to: 'Approved',
    allowedRoles: ['RegulatoryDirectors', 'ITAdmins'],
    guards: ['reviewApproved'],
  },
  {
    from: 'QC Pending',
    to: 'Rejected',
    allowedRoles: ['RegulatoryDirectors', 'ITAdmins'],
    guards: ['reviewerCommentsPresent'],
  },
  {
    from: 'Rejected',
    to: 'Draft',
    allowedRoles: ['RegulatoryDirectors', 'RegulatoryAssociates', 'ITAdmins'],
    guards: [],
  },
  {
    from: 'Approved',
    to: 'Submitted',
    allowedRoles: ['RegulatoryDirectors', 'ITAdmins'],
    guards: [],
  },
  {
    from: 'Approved',
    to: 'Draft',
    allowedRoles: ['RegulatoryDirectors', 'ITAdmins'],
    guards: [],
  },
];

describe('status machine', () => {
  it('declares exactly nine transitions', () => {
    expect(statusMachine.transitions).toHaveLength(9);
  });

  it('pins every transition: from, to, allowed roles and guards', () => {
    expect(
      statusMachine.transitions.map((transition) => ({
        from: transition.from,
        to: transition.to,
        allowedRoles: [...transition.allowedRoles],
        guards: [...transition.guards],
      })),
    ).toEqual(
      EXPECTED_TRANSITIONS.map((transition) => ({
        from: transition.from,
        to: transition.to,
        allowedRoles: [...transition.allowedRoles],
        guards: [...transition.guards],
      })),
    );
  });

  it('keeps the final sign-off behind reviewApproved and the directors', () => {
    // Spelled out separately from the table because this is the control that
    // stops an associate approving the document they wrote.
    const finalSignOff = findTransition('QC Pending', 'Approved');
    expect(finalSignOff?.guards).toEqual(['reviewApproved']);
    expect(finalSignOff?.allowedRoles).toEqual(['RegulatoryDirectors', 'ITAdmins']);
    expect(finalSignOff?.allowedRoles).not.toContain('RegulatoryAssociates');
  });

  it('guards the entry into review with segregation of duties', () => {
    expect(findTransition('Draft', 'In Review')?.guards).toContain('reviewerIsNotOwner');
  });

  it('declares Draft as initial and Submitted as the only terminal status', () => {
    expect(statusMachine.initial).toBe('Draft');
    expect(statusMachine.terminal).toEqual(['Submitted']);
    expect(isTerminalStatus('Submitted')).toBe(true);
    expect(isTerminalStatus('Approved')).toBe(false);
  });

  it('treats Approved and Submitted as ready', () => {
    expect(statusMachine.readyStatuses).toEqual(['Approved', 'Submitted']);
    expect(isReadyStatus('Approved')).toBe(true);
    expect(isReadyStatus('Submitted')).toBe(true);
    expect(isReadyStatus('QC Pending')).toBe(false);
  });

  it('resets the escalation level on every ready status, not only the terminal one', () => {
    expect(statusMachine.escalationResetStatuses).toEqual(['Approved', 'Submitted']);
    expect(isEscalationResetStatus('Approved')).toBe(true);
    expect(isEscalationResetStatus('Submitted')).toBe(true);
    for (const status of ['Draft', 'In Review', 'QC Pending', 'Rejected'] as const) {
      expect(isEscalationResetStatus(status)).toBe(false);
    }
  });

  it('declares exactly the six guards the engine implements', () => {
    expect(Object.keys(statusMachine.guardDefinitions).sort()).toEqual([
      'documentLinkPresent',
      'reviewApproved',
      'reviewDueDatePresent',
      'reviewerAssigned',
      'reviewerCommentsPresent',
      'reviewerIsNotOwner',
    ]);
  });

  it('forbids inherited comments and self-review in the guard definitions', () => {
    expect(statusMachine.guardDefinitions.reviewerCommentsPresent).toMatch(/THIS rejection/);
    expect(statusMachine.guardDefinitions.reviewerCommentsPresent).toMatch(/inherited from an earlier review cycle/);
    expect(statusMachine.guardDefinitions.reviewerIsNotOwner).toMatch(
      /must not be the same person as the Owner/,
    );
  });

  it('forbids ranking review assignments by due date', () => {
    expect(statusMachine.assignmentRanking.rule).toMatch(/Never rank by DueDate/);
    expect(statusMachine.assignmentRanking.rule).toMatch(/CompletedDate descending/);
    expect(statusMachine.assignmentRanking.rationale.length).toBeGreaterThan(0);
  });

  it('finds a declared transition and misses an undeclared one', () => {
    expect(findTransition('Draft', 'In Review')).toBeDefined();
    expect(findTransition('Draft', 'Approved')).toBeUndefined();
  });
});

describe('readiness scoring', () => {
  it('agrees with the status machine on the ready set', () => {
    expect([...readinessScoring.readyStatuses].sort()).toEqual(['Approved', 'Submitted']);
  });

  it('declares half-up rounding at zero decimals and notApplicable empty modules', () => {
    expect(readinessScoring.roundingMode).toBe('roundHalfUp');
    expect(readinessScoring.precision).toBe(0);
    expect(readinessScoring.emptyModuleBehaviour).toBe('notApplicable');
  });

  it('spans the whole 0-100 range with its gauge zones', () => {
    expect(readinessScoring.gaugeZones.map((zone) => zone.label)).toEqual(['red', 'yellow', 'green']);
    expect(readinessScoring.gaugeZones.map((zone) => zone.minInclusive)).toEqual([0, 50, 80]);
    expect(readinessScoring.gaugeZones.map((zone) => zone.maxExclusive)).toEqual([50, 80, null]);
    expect(readinessScoring.gaugeZones.map((zone) => zone.maxInclusive)).toEqual([null, null, 100]);
  });

  it('requires both critical-path conditions and excludes empty modules', () => {
    expect(readinessScoring.criticalPathAlert.requiresBothConditions).toBe(true);
    expect(readinessScoring.criticalPathAlert.excludesEmptyModules).toBe(true);
    expect(readinessScoring.criticalPathAlert.moduleReadinessBelowPercent).toBe(50);
    expect(readinessScoring.criticalPathAlert.daysToSubmissionTargetBelow).toBe(30);
  });

  it('shows the top five overdue documents', () => {
    expect(readinessScoring.topOverdueCount).toBe(5);
  });
});

describe('due date bands', () => {
  it('exposes all three bands with their colours', () => {
    expect(dueDateBands.bands.map((band) => band.label)).toEqual(['overdue', 'dueSoon', 'onTrack']);
    expect(dueDateBandColour('overdue')).toBe('red');
    expect(dueDateBandColour('dueSoon')).toBe('yellow');
    expect(dueDateBandColour('onTrack')).toBe('green');
  });

  it('states the dueSoon bound as a number rather than leaving it in prose', () => {
    expect(dueDateBands.dueSoonMaxDays).toBe(2);
  });

  it('excludes the ready statuses and labels them complete', () => {
    expect(dueDateBands.excludedStatuses).toEqual(['Approved', 'Submitted']);
    expect(dueDateBands.excludedStatusLabel).toBe('complete');
    expect(dueDateBands.excludedStatusColour).toBe('green');
  });
});

describe('escalation', () => {
  it('loads exactly three tiers, ordered by level, with increasing thresholds', () => {
    expect(escalation.tiers).toHaveLength(3);
    expect(escalation.tiers.map((tier) => tier.level)).toEqual([1, 2, 3]);
    expect(escalation.tiers.map((tier) => tier.name)).toEqual([
      'OwnerReminder',
      'DirectorEscalation',
      'ManagerEscalation',
    ]);
    expect(escalation.tiers.map((tier) => tier.overdueHoursAtLeast)).toEqual([0, 48, 168]);
  });

  it('pins each tier to its recipients and channels', () => {
    expect(escalation.tiers.map((tier) => [...tier.recipients])).toEqual([
      ['owner'],
      ['owner', 'regulatoryDirector'],
      ['owner', 'ownerManager', 'regulatoryDirector'],
    ]);
    expect(escalation.tiers.map((tier) => [...tier.channels])).toEqual([
      ['teamsAdaptiveCard'],
      ['teamsAdaptiveCard', 'teamsChannelPost'],
      ['teamsAdaptiveCard', 'email'],
    ]);
  });

  it('resets on the same statuses the status machine resets on', () => {
    expect(escalation.resetOnStatuses).toEqual(['Approved', 'Submitted']);
    expect([...escalation.excludedStatuses]).toEqual(['Approved', 'Submitted']);
  });

  it('watches itself with a heartbeat, not by polling a premium connector', () => {
    expect(escalation.deadMansSwitch.mechanism).toBe('heartbeat');
    expect(escalation.deadMansSwitch.heartbeatKey).toBe('Heartbeat|DailyReminder');
    expect(escalation.deadMansSwitch.staleAfterHours).toBe(72);
    expect(escalation.deadMansSwitch.consecutiveFailureThreshold).toBe(3);
    expect(escalation.deadMansSwitch.notify).toBe('ITAdmins');
  });

  it('drives the engine-wide timezone', () => {
    expect(timeZone).toBe('America/New_York');
    expect(escalation.timezone).toBe('America/New_York');
  });
});

describe('auditing', () => {
  it('tracks exactly eight column-to-action pairs, in emit order', () => {
    expect(auditing.trackedFields.map((rule) => [rule.column, rule.action])).toEqual([
      ['Status', 'StatusChange'],
      ['Owner', 'OwnerChange'],
      ['Reviewer', 'ReviewerChange'],
      ['DueDate', 'DueDateChange'],
      ['eCTDModule', 'ModuleChange'],
      ['SharePointDocumentLink', 'DocumentLinkChange'],
      ['ApprovalDate', 'ApprovalDateChange'],
      ['Comments', 'CommentsChange'],
    ]);
    expect(auditing.trackedFields).toHaveLength(8);
  });

  it('records people as UPNs, caps values at 255, and records deletions', () => {
    expect(auditing.personRendering).toBe('upn');
    expect(auditing.valueMaxLength).toBe(255);
    expect(auditing.recordDeletions).toBe(true);
  });
});

describe('the SystemState list', () => {
  it('exposes the key/value list the heartbeat lives in', () => {
    expect(systemState.key).toBe('SystemState');
    expect(systemState.title).toBe('ReguFlow System State');
    expect(systemState.url).toBe('Lists/SystemState');
    expect(systemState.columnNames).toEqual(['StateKey', 'StateValue', 'UpdatedAt', 'UpdatedBy']);
  });
});

/**
 * The drift alarm. These tests load a *mutated copy* of the contract through
 * `REGUFLOW_CONTRACT_PATH` and assert that importing the engine fails loudly.
 * Without them, "derive from the JSON so drift is impossible" is a claim
 * nobody has checked.
 */
describe('drift and structural validation', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'reguflow-contract-'));
  let fileCount = 0;

  afterEach(() => {
    delete process.env['REGUFLOW_CONTRACT_PATH'];
    vi.resetModules();
  });

  /** Writes a mutated contract and returns the error thrown when loading it. */
  async function loadMutated(mutate: (contract: Record<string, unknown>) => void): Promise<unknown> {
    const mutated = JSON.parse(readFileSync(contractPath, 'utf8')) as Record<string, unknown>;
    mutate(mutated);
    fileCount += 1;
    const path = join(scratch, `contract-${fileCount}.json`);
    writeFileSync(path, JSON.stringify(mutated), 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();
    try {
      await import('../src/contract.js');
      return null;
    } catch (error: unknown) {
      return error;
    }
  }

  function listColumn(
    contract: Record<string, unknown>,
    listKey: string,
    columnName: string,
  ): Record<string, unknown> {
    const lists = contract['lists'] as { key: string; columns: Record<string, unknown>[] }[];
    const list = lists.find((candidate) => candidate.key === listKey);
    const column = list?.columns.find((candidate) => candidate['name'] === columnName);
    expect(column).toBeDefined();
    return column as Record<string, unknown>;
  }

  function statusColumn(contract: Record<string, unknown>): Record<string, unknown> {
    return listColumn(contract, 'DocumentRegistry', 'Status');
  }

  function transitions(contract: Record<string, unknown>): Record<string, unknown>[] {
    const machine = contract['statusMachine'] as Record<string, unknown>;
    return machine['transitions'] as Record<string, unknown>[];
  }

  it('loads an unmodified copy without complaint', async () => {
    expect(await loadMutated(() => undefined)).toBeNull();
  });

  it('refuses a renamed Status choice', async () => {
    const error = await loadMutated((contract) => {
      statusColumn(contract)['choices'] = ['Drafted', 'In Review', 'QC Pending', 'Approved', 'Submitted', 'Rejected'];
    });
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/drifted/);
    expect(String(error)).toMatch(/Drafted/);
  });

  it('refuses an added Status choice', async () => {
    const error = await loadMutated((contract) => {
      const column = statusColumn(contract);
      column['choices'] = [...(column['choices'] as string[]), 'Withdrawn'];
    });
    expect(String(error)).toMatch(/Withdrawn/);
  });

  it('refuses a removed Audit Log action', async () => {
    const error = await loadMutated((contract) => {
      const column = listColumn(contract, 'AuditLog', 'Action');
      column['choices'] = (column['choices'] as string[]).filter((choice) => choice !== 'DocumentDeleted');
    });
    expect(String(error)).toMatch(/DocumentDeleted/);
  });

  it('refuses a removed eCTD module', async () => {
    const error = await loadMutated((contract) => {
      listColumn(contract, 'DocumentRegistry', 'eCTDModule')['choices'] = [
        'Module 1',
        'Module 2',
        'Module 3',
        'Module 4',
      ];
    });
    expect(String(error)).toMatch(/Module 5/);
  });

  it('refuses a ready-status set that disagrees with itself', async () => {
    const error = await loadMutated((contract) => {
      const scoring = contract['readinessScoring'] as Record<string, unknown>;
      scoring['readyStatuses'] = ['Approved'];
    });
    expect(String(error)).toMatch(/disagrees/);
  });

  it('refuses an escalation reset set that disagrees with the status machine', async () => {
    const error = await loadMutated((contract) => {
      const escalationRecord = contract['escalation'] as Record<string, unknown>;
      escalationRecord['resetOnStatuses'] = ['Submitted'];
    });
    expect(String(error)).toMatch(/disagrees/);
    expect(String(error)).toMatch(/resetOnStatuses/);
  });

  it('refuses a rounding mode the engine does not implement', async () => {
    const error = await loadMutated((contract) => {
      const scoring = contract['readinessScoring'] as Record<string, unknown>;
      scoring['roundingMode'] = 'bankers';
    });
    expect(String(error)).toMatch(/roundHalfUp/);
  });

  it('refuses an empty-module behaviour the engine does not implement', async () => {
    const error = await loadMutated((contract) => {
      const scoring = contract['readinessScoring'] as Record<string, unknown>;
      scoring['emptyModuleBehaviour'] = 'zero';
    });
    expect(String(error)).toMatch(/notApplicable/);
  });

  it('refuses a gauge zone that declares both an exclusive and an inclusive maximum', async () => {
    const error = await loadMutated((contract) => {
      const scoring = contract['readinessScoring'] as Record<string, unknown>;
      const zones = scoring['gaugeZones'] as Record<string, unknown>[];
      const first = zones[0];
      if (first !== undefined) first['maxInclusive'] = 50;
    });
    expect(String(error)).toMatch(/exactly one of maxExclusive \/ maxInclusive/);
  });

  it('refuses a gauge zone that declares neither maximum', async () => {
    const error = await loadMutated((contract) => {
      const scoring = contract['readinessScoring'] as Record<string, unknown>;
      const zones = scoring['gaugeZones'] as Record<string, unknown>[];
      const last = zones[zones.length - 1];
      if (last !== undefined) delete last['maxInclusive'];
    });
    expect(String(error)).toMatch(/exactly one of maxExclusive \/ maxInclusive/);
  });

  it('refuses a transition with no allowed roles at all', async () => {
    const error = await loadMutated((contract) => {
      const table = transitions(contract);
      const finalSignOff = table.find(
        (transition) => transition['from'] === 'QC Pending' && transition['to'] === 'Approved',
      );
      if (finalSignOff !== undefined) finalSignOff['allowedRoles'] = [];
    });
    expect(String(error)).toMatch(/has no allowed roles/);
    expect(String(error)).toMatch(/QC Pending -> Approved/);
  });

  it('refuses a transition that names an unknown role', async () => {
    const error = await loadMutated((contract) => {
      const first = transitions(contract)[0];
      if (first !== undefined) first['allowedRoles'] = ['Interns'];
    });
    expect(String(error)).toMatch(/Interns/);
  });

  it('refuses a transition that names an undefined guard', async () => {
    const error = await loadMutated((contract) => {
      const first = transitions(contract)[0];
      if (first !== undefined) first['guards'] = ['reviewerIsWellRested'];
    });
    expect(String(error)).toMatch(/reviewerIsWellRested/);
  });

  it('refuses a duplicated transition edge', async () => {
    const error = await loadMutated((contract) => {
      const table = transitions(contract);
      const first = table[0];
      if (first !== undefined) table.push({ ...first });
    });
    expect(String(error)).toMatch(/more than once/);
  });

  it('refuses a guard the engine has no implementation for', async () => {
    const error = await loadMutated((contract) => {
      const machine = contract['statusMachine'] as Record<string, unknown>;
      const guards = machine['guardDefinitions'] as Record<string, unknown>;
      delete guards['reviewerIsNotOwner'];
    });
    expect(String(error)).toMatch(/reviewerIsNotOwner/);
  });

  it('refuses an empty escalation reset set', async () => {
    const error = await loadMutated((contract) => {
      const machine = contract['statusMachine'] as Record<string, unknown>;
      machine['escalationResetStatuses'] = [];
    });
    expect(String(error)).toMatch(/escalationResetStatuses must not be empty/);
  });

  it('refuses escalation tiers whose thresholds do not increase', async () => {
    const error = await loadMutated((contract) => {
      const escalationRecord = contract['escalation'] as Record<string, unknown>;
      const tiers = escalationRecord['tiers'] as Record<string, unknown>[];
      const second = tiers[1];
      if (second !== undefined) second['overdueHoursAtLeast'] = 0;
    });
    expect(String(error)).toMatch(/strictly increasing/);
  });

  it('refuses an unknown escalation recipient token', async () => {
    const error = await loadMutated((contract) => {
      const escalationRecord = contract['escalation'] as Record<string, unknown>;
      const tiers = escalationRecord['tiers'] as Record<string, unknown>[];
      const first = tiers[0];
      if (first !== undefined) first['recipients'] = ['theWholeCompany'];
    });
    expect(String(error)).toMatch(/theWholeCompany/);
  });

  it('refuses a dead-man switch mechanism the engine cannot implement', async () => {
    const error = await loadMutated((contract) => {
      const escalationRecord = contract['escalation'] as Record<string, unknown>;
      const deadMansSwitch = escalationRecord['deadMansSwitch'] as Record<string, unknown>;
      deadMansSwitch['mechanism'] = 'pollTheManagementConnector';
    });
    expect(String(error)).toMatch(/pollTheManagementConnector/);
  });

  it('refuses an unrecognised timezone', async () => {
    const error = await loadMutated((contract) => {
      const escalationRecord = contract['escalation'] as Record<string, unknown>;
      escalationRecord['timezone'] = 'Mars/Olympus_Mons';
    });
    expect(String(error)).toMatch(/time zone/);
  });

  it('refuses a missing top-level section', async () => {
    const error = await loadMutated((contract) => {
      delete contract['dueDateBands'];
    });
    expect(String(error)).toMatch(/dueDateBands/);
  });

  it('refuses a missing auditing block', async () => {
    const error = await loadMutated((contract) => {
      delete contract['auditing'];
    });
    expect(String(error)).toMatch(/auditing/);
  });

  it('refuses a tracked field the engine cannot render', async () => {
    const error = await loadMutated((contract) => {
      const auditingRecord = contract['auditing'] as Record<string, unknown>;
      const tracked = auditingRecord['trackedFields'] as Record<string, unknown>[];
      const first = tracked[0];
      if (first !== undefined) first['column'] = 'DocVersion';
    });
    expect(String(error)).toMatch(/DocVersion/);
  });

  it('refuses a dropped tracked field', async () => {
    const error = await loadMutated((contract) => {
      const auditingRecord = contract['auditing'] as Record<string, unknown>;
      auditingRecord['trackedFields'] = (auditingRecord['trackedFields'] as Record<string, unknown>[]).filter(
        (rule) => rule['column'] !== 'ApprovalDate',
      );
    });
    expect(String(error)).toMatch(/ApprovalDate/);
    expect(String(error)).toMatch(/drifted/);
  });

  it('refuses two tracked fields sharing one Action', async () => {
    const error = await loadMutated((contract) => {
      const auditingRecord = contract['auditing'] as Record<string, unknown>;
      const tracked = auditingRecord['trackedFields'] as Record<string, unknown>[];
      const comments = tracked.find((rule) => rule['column'] === 'Comments');
      if (comments !== undefined) comments['action'] = 'StatusChange';
    });
    expect(String(error)).toMatch(/reuses one Action/);
  });

  it('refuses a person rendering the engine does not implement', async () => {
    const error = await loadMutated((contract) => {
      const auditingRecord = contract['auditing'] as Record<string, unknown>;
      auditingRecord['personRendering'] = 'displayName';
    });
    expect(String(error)).toMatch(/displayName/);
  });

  it('refuses an auditing value limit that disagrees with the column width', async () => {
    const error = await loadMutated((contract) => {
      const auditingRecord = contract['auditing'] as Record<string, unknown>;
      auditingRecord['valueMaxLength'] = 512;
    });
    expect(String(error)).toMatch(/must agree with/);
    expect(String(error)).toMatch(/512/);
  });

  it('refuses mismatched Audit Log value limits', async () => {
    const error = await loadMutated((contract) => {
      listColumn(contract, 'AuditLog', 'NewValue')['maxLength'] = 512;
    });
    expect(String(error)).toMatch(/must agree with/);
  });

  it('refuses a fractional dueSoon bound', async () => {
    const error = await loadMutated((contract) => {
      const bands = contract['dueDateBands'] as Record<string, unknown>;
      bands['dueSoonMaxDays'] = 2.5;
    });
    expect(String(error)).toMatch(/dueSoonMaxDays must be a non-negative integer/);
  });

  it('refuses a contract missing the SystemState list', async () => {
    const error = await loadMutated((contract) => {
      contract['lists'] = (contract['lists'] as { key: string }[]).filter((list) => list.key !== 'SystemState');
    });
    expect(String(error)).toMatch(/SystemState/);
  });

  it('refuses a contract file that is not JSON', async () => {
    fileCount += 1;
    const path = join(scratch, `broken-${fileCount}.json`);
    writeFileSync(path, '{ not json', 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();
    await expect(import('../src/contract.js')).rejects.toThrow(/not valid JSON/);
  });

  it('refuses a contract path that does not exist', async () => {
    process.env['REGUFLOW_CONTRACT_PATH'] = join(scratch, 'absent.json');
    vi.resetModules();
    await expect(import('../src/contract.js')).rejects.toThrow(/does not exist/);
  });
});

describe('type guards', () => {
  it('accepts contract members and rejects anything else', () => {
    expect(isDocumentStatus('Draft')).toBe(true);
    expect(isDocumentStatus('draft')).toBe(false);
    expect(isDocumentStatus(null)).toBe(false);
    expect(isECTDModule('Module 5')).toBe(true);
    expect(isECTDModule('Module 6')).toBe(false);
    expect(isReviewStatus('Overdue')).toBe(true);
    expect(isReviewStatus('Complete ')).toBe(false);
    expect(isAuditAction('EscalationSent')).toBe(true);
    expect(isAuditAction('DocumentDeleted')).toBe(true);
    expect(isAuditAction('Escalation')).toBe(false);
    expect(isRoleKey('ITAdmins')).toBe(true);
    expect(isRoleKey('Admins')).toBe(false);
  });
});
