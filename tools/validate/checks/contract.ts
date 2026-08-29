/**
 * Check 1 - the contract must be internally consistent.
 *
 * Nothing here compares the contract to another artifact. These are the rules
 * the contract has to satisfy on its own before it is worth propagating: valid
 * and unique SharePoint internal names, lookups that SharePoint would actually
 * accept, a status machine with no dead guards and no unreachable states, gauge
 * zones that tile 0..100, and escalation tiers that ascend.
 */
import type { Collector } from '../framework.js';
import type { RepoContext } from '../context.js';
import {
  KNOWN_SCREENS,
  PERMISSION_LEVELS,
  RESERVED_INTERNAL_NAMES,
  RESERVED_LIBRARY_ONLY_NAMES,
} from '../contract-types.js';

const CONTRACT_FILE = 'contracts/reguflow.contract.json';
const INTERNAL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;
const MAX_INTERNAL_NAME_LENGTH = 32;
/** SharePoint hard limit on indexed columns per list. */
const MAX_INDEXES_PER_LIST = 20;

/**
 * The status a document sits in while the approval flow owns it.
 *
 * Pinned as a literal, not read from the contract: the point of the check below
 * is that `approvalFlow.onApprove.setStatus` must be somewhere the approval is
 * actually allowed to move the document to. Deriving the source status from the
 * same block would make "Approved" a legal answer, which is precisely the
 * mutation (skip QC entirely) that has to fail.
 */
const APPROVAL_SOURCE_STATUS = 'In Review';

/** Recipients an escalation tier may name. */
const KNOWN_ESCALATION_RECIPIENTS: readonly string[] = [
  'owner',
  'ownerManager',
  'regulatoryDirector',
  'regulatoryChannel',
  'itAdmin',
];

/** Delivery channels an escalation tier may name. */
const KNOWN_ESCALATION_CHANNELS: readonly string[] = [
  'teamsAdaptiveCard',
  'teamsChannelPost',
  'email',
];

/** Person renderings the audit trail may use. `displayName` is not one of them. */
const ALLOWED_PERSON_RENDERINGS: readonly string[] = ['upn'];

/** The only write ordering the approval flow may declare. */
const REQUIRED_WRITE_ORDER = 'assignmentBeforeRegistry';

/** Dead-man's-switch mechanisms this repository knows how to implement. */
const KNOWN_DEAD_MANS_SWITCH_MECHANISMS: readonly string[] = ['heartbeat', 'runHistory'];

/** Shortest acceptable prose for a guard definition. Anything less is a stub. */
const MIN_GUARD_PROSE_LENGTH = 24;

export const id = 'contract';
export const title = 'Contract self-consistency';

export function run(ctx: RepoContext, out: Collector): void {
  const contract = ctx.contract;
  const listKeys = new Set(ctx.allLists().map((entry) => entry.list.key));
  const roleKeys = new Set(contract.roles.map((role) => role.key));

  checkColumns(ctx, out, listKeys);
  checkStatusMachine(ctx, out, roleKeys);
  checkGaugeZones(ctx, out);
  checkEscalationTiers(ctx, out);
  checkRoles(ctx, out, listKeys);
  checkVersion(ctx, out);
  checkApprovalFlow(ctx, out);
  checkReadyStatusAlignment(ctx, out);
  checkDueDateBands(ctx, out);
  checkAuditing(ctx, out);
  checkDeadMansSwitch(ctx, out, roleKeys);
  checkLimitsAndRetention(ctx, out);
}

function checkColumns(ctx: RepoContext, out: Collector, listKeys: Set<string>): void {
  for (const { list, isLibrary } of ctx.allLists()) {
    const seen = new Map<string, number>();
    let indexed = 0;
    const reserved = isLibrary
      ? [...RESERVED_INTERNAL_NAMES, ...RESERVED_LIBRARY_ONLY_NAMES]
      : RESERVED_INTERNAL_NAMES;

    for (const column of list.columns) {
      const where = { file: CONTRACT_FILE, location: `${list.key}.${column.name}` };

      const previous = seen.get(column.name);
      if (previous !== undefined) {
        out.error('contract.column.duplicateName', `Internal name "${column.name}" is declared twice in list "${list.key}".`, {
          ...where,
          expected: 'one declaration per internal name',
          actual: `declared at index ${previous} and ${list.columns.indexOf(column)}`,
        });
      }
      seen.set(column.name, list.columns.indexOf(column));

      if (!INTERNAL_NAME_PATTERN.test(column.name)) {
        out.error('contract.column.invalidName', `Internal name "${column.name}" is not a valid SharePoint internal name.`, {
          ...where,
          expected: 'alphanumeric, starting with a letter',
          actual: column.name,
        });
      }
      if (column.name.length > MAX_INTERNAL_NAME_LENGTH) {
        out.error('contract.column.nameTooLong', `Internal name "${column.name}" exceeds the SharePoint length limit.`, {
          ...where,
          expected: `<= ${MAX_INTERNAL_NAME_LENGTH} characters`,
          actual: `${column.name.length} characters`,
        });
      }
      if (reserved.includes(column.name)) {
        out.error('contract.column.reservedName', `Internal name "${column.name}" is reserved by SharePoint${isLibrary ? ' on a document library' : ''}.`, {
          ...where,
          expected: `not one of ${reserved.join(', ')}`,
          actual: column.name,
        });
      }

      if (column.indexed === true) indexed += 1;

      if (column.type === 'Lookup') checkLookup(ctx, out, list.key, column.name, listKeys);
    }

    if (indexed > MAX_INDEXES_PER_LIST) {
      out.error('contract.list.tooManyIndexes', `List "${list.key}" declares more indexed columns than SharePoint allows.`, {
        file: CONTRACT_FILE,
        location: list.key,
        expected: `<= ${MAX_INDEXES_PER_LIST} indexed columns`,
        actual: `${indexed}`,
      });
    }
  }
}

function checkLookup(
  ctx: RepoContext,
  out: Collector,
  listKey: string,
  columnName: string,
  listKeys: Set<string>,
): void {
  const list = ctx.listByKey(listKey);
  const column = list === undefined ? undefined : ctx.columnOf(list, columnName);
  if (column === undefined) return;
  const where = { file: CONTRACT_FILE, location: `${listKey}.${columnName}` };

  const targetKey = column.lookupList;
  if (targetKey === undefined) {
    out.error('contract.lookup.missingList', `Lookup column "${columnName}" does not declare a lookupList.`, where);
    return;
  }
  if (!listKeys.has(targetKey)) {
    out.error('contract.lookup.unknownList', `Lookup column "${columnName}" targets list "${targetKey}", which is not a contract list or library key.`, {
      ...where,
      expected: `one of ${[...listKeys].join(', ')}`,
      actual: targetKey,
    });
    return;
  }

  const targetList = ctx.listByKey(targetKey);
  const fieldName = column.lookupField;
  if (targetList === undefined || fieldName === undefined) {
    out.error('contract.lookup.missingField', `Lookup column "${columnName}" does not declare a lookupField.`, where);
    return;
  }
  const targetColumn = ctx.columnOf(targetList, fieldName);
  if (targetColumn === undefined) {
    out.error('contract.lookup.unknownField', `Lookup column "${columnName}" targets "${targetKey}.${fieldName}", which is not a column on that list.`, {
      ...where,
      expected: `a column of ${targetKey}`,
      actual: fieldName,
    });
    return;
  }
  if (targetColumn.indexed !== true) {
    out.error('contract.lookup.targetNotIndexed', `Lookup target "${targetKey}.${fieldName}" must be indexed - SharePoint requires an indexed, unique target column for a lookup.`, {
      ...where,
      expected: `${targetKey}.${fieldName}.indexed = true`,
      actual: `${targetColumn.indexed ?? false}`,
    });
  }
  if (targetColumn.enforceUniqueValues !== true) {
    out.error('contract.lookup.targetNotUnique', `Lookup target "${targetKey}.${fieldName}" must enforce unique values - SharePoint requires it for a lookup target.`, {
      ...where,
      expected: `${targetKey}.${fieldName}.enforceUniqueValues = true`,
      actual: `${targetColumn.enforceUniqueValues ?? false}`,
    });
  }
}

function statusChoices(ctx: RepoContext): readonly string[] {
  const registry = ctx.listByKey('DocumentRegistry');
  const status = registry === undefined ? undefined : ctx.columnOf(registry, 'Status');
  return status?.choices ?? [];
}

function checkStatusMachine(ctx: RepoContext, out: Collector, roleKeys: Set<string>): void {
  const machine = ctx.contract.statusMachine;
  const statuses = statusChoices(ctx);
  const where = { file: CONTRACT_FILE, location: 'statusMachine' };

  if (statuses.length === 0) {
    out.error('contract.statusMachine.noChoices', 'DocumentRegistry.Status declares no choices, so the status machine cannot be validated.', where);
    return;
  }
  const valid = new Set(statuses);

  const assertStatus = (value: string, label: string): void => {
    if (!valid.has(value)) {
      out.error('contract.statusMachine.unknownStatus', `${label} refers to "${value}", which is not a DocumentRegistry.Status choice.`, {
        ...where,
        location: `statusMachine.${label}`,
        expected: `one of ${statuses.join(' | ')}`,
        actual: value,
      });
    }
  };

  assertStatus(machine.initial, 'initial');
  for (const terminal of machine.terminal) assertStatus(terminal, 'terminal');
  for (const ready of machine.readyStatuses) assertStatus(ready, 'readyStatuses');

  const guardsUsed = new Set<string>();
  const outgoing = new Map<string, string[]>();
  for (const status of statuses) outgoing.set(status, []);

  for (const [index, transition] of machine.transitions.entries()) {
    const location = `statusMachine.transitions[${index}] (${transition.from} -> ${transition.to})`;
    assertStatus(transition.from, `transitions[${index}].from`);
    assertStatus(transition.to, `transitions[${index}].to`);
    if (valid.has(transition.from)) outgoing.get(transition.from)?.push(transition.to);

    for (const role of transition.allowedRoles) {
      if (!roleKeys.has(role)) {
        out.error('contract.statusMachine.unknownRole', `Transition allows role "${role}", which is not a contract role key.`, {
          ...where,
          location,
          expected: `one of ${[...roleKeys].join(', ')}`,
          actual: role,
        });
      }
    }
    for (const guard of transition.guards) {
      guardsUsed.add(guard);
      if (!(guard in machine.guardDefinitions)) {
        out.error('contract.statusMachine.unknownGuard', `Transition names guard "${guard}", which has no entry in guardDefinitions.`, {
          ...where,
          location,
          expected: `one of ${Object.keys(machine.guardDefinitions).join(', ')}`,
          actual: guard,
        });
      }
    }
  }

  for (const guard of Object.keys(machine.guardDefinitions)) {
    if (!guardsUsed.has(guard)) {
      out.error('contract.statusMachine.deadGuard', `Guard "${guard}" is defined but no transition references it.`, {
        ...where,
        location: `statusMachine.guardDefinitions.${guard}`,
        expected: 'referenced by at least one transition',
        actual: 'unreferenced (dead)',
      });
    }
  }

  // Reachability from the initial status.
  const reached = new Set<string>([machine.initial]);
  const queue = [machine.initial];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const next of outgoing.get(current) ?? []) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }
  const terminal = new Set(machine.terminal);
  for (const status of statuses) {
    if (!reached.has(status) && !terminal.has(status)) {
      out.error('contract.statusMachine.unreachable', `Status "${status}" is not reachable from the initial status "${machine.initial}".`, {
        ...where,
        location: `statusMachine (status ${status})`,
        expected: `reachable from ${machine.initial}`,
        actual: 'unreachable',
      });
    }
    const exits = outgoing.get(status) ?? [];
    if (exits.length === 0 && !terminal.has(status)) {
      out.error('contract.statusMachine.deadEnd', `Status "${status}" has no outgoing transition but is not declared terminal.`, {
        ...where,
        location: `statusMachine (status ${status})`,
        expected: `either an outgoing transition or membership of terminal [${machine.terminal.join(', ')}]`,
        actual: 'no outgoing transitions, not terminal',
      });
    }
  }
  out.note(`status machine: ${statuses.length} statuses, ${machine.transitions.length} transitions, ${Object.keys(machine.guardDefinitions).length} guards, all reachable from "${machine.initial}".`);
}

function checkGaugeZones(ctx: RepoContext, out: Collector): void {
  const zones = ctx.contract.readinessScoring.gaugeZones;
  const where = { file: CONTRACT_FILE, location: 'readinessScoring.gaugeZones' };
  if (zones.length === 0) {
    out.error('contract.gauge.empty', 'readinessScoring.gaugeZones is empty; nothing covers 0..100.', where);
    return;
  }

  const sorted = [...zones].sort((a, b) => a.minInclusive - b.minInclusive);
  const first = sorted[0];
  if (first === undefined) return;
  if (first.minInclusive !== 0) {
    out.error('contract.gauge.startGap', 'The gauge zones do not start at 0.', {
      ...where,
      expected: 'lowest zone minInclusive = 0',
      actual: `${first.minInclusive}`,
    });
  }

  let cursor = first.minInclusive;
  for (const zone of sorted) {
    if (zone.minInclusive > cursor) {
      out.error('contract.gauge.gap', `Gap between ${cursor} and ${zone.minInclusive} in the gauge zone table.`, {
        ...where,
        location: `readinessScoring.gaugeZones (${zone.label})`,
        expected: `a zone starting at ${cursor}`,
        actual: `next zone "${zone.label}" starts at ${zone.minInclusive}`,
      });
    } else if (zone.minInclusive < cursor) {
      out.error('contract.gauge.overlap', `Zone "${zone.label}" starts at ${zone.minInclusive}, overlapping the previous zone which runs to ${cursor}.`, {
        ...where,
        location: `readinessScoring.gaugeZones (${zone.label})`,
        expected: `zone start = ${cursor}`,
        actual: `${zone.minInclusive}`,
      });
    }

    const exclusive = zone.maxExclusive;
    const inclusive = zone.maxInclusive;
    if (exclusive === undefined && inclusive === undefined) {
      out.error('contract.gauge.openEnded', `Zone "${zone.label}" declares neither maxExclusive nor maxInclusive.`, { ...where, location: zone.label });
      return;
    }
    if (exclusive !== undefined && inclusive !== undefined) {
      out.error('contract.gauge.doubleBound', `Zone "${zone.label}" declares both maxExclusive and maxInclusive.`, { ...where, location: zone.label });
    }
    cursor = exclusive ?? (inclusive ?? cursor);
  }

  const last = sorted[sorted.length - 1];
  const top = last?.maxInclusive ?? last?.maxExclusive;
  if (top !== 100) {
    out.error('contract.gauge.endGap', 'The gauge zones do not cover up to 100.', {
      ...where,
      expected: 'highest zone ends at 100',
      actual: `${top ?? '(absent)'}`,
    });
  }
  if (last?.maxInclusive === undefined) {
    out.error('contract.gauge.topExclusive', 'The top gauge zone uses maxExclusive, so exactly 100% falls in no zone.', {
      ...where,
      expected: 'top zone declares maxInclusive: 100',
      actual: `maxExclusive: ${String(last?.maxExclusive)}`,
    });
  }
}

function checkEscalationTiers(ctx: RepoContext, out: Collector): void {
  const tiers = ctx.contract.escalation.tiers;
  const where = { file: CONTRACT_FILE, location: 'escalation.tiers' };
  for (let i = 1; i < tiers.length; i += 1) {
    const previous = tiers[i - 1];
    const current = tiers[i];
    if (previous === undefined || current === undefined) continue;
    if (current.level <= previous.level) {
      out.error('contract.escalation.levelsNotAscending', `Escalation tier levels must be strictly ascending.`, {
        ...where,
        location: `escalation.tiers[${i}] (${current.name})`,
        expected: `level > ${previous.level}`,
        actual: `${current.level}`,
      });
    }
    if (current.overdueHoursAtLeast <= previous.overdueHoursAtLeast) {
      out.error('contract.escalation.thresholdsNotAscending', `Escalation tier overdueHoursAtLeast thresholds must be strictly ascending, otherwise a lower tier can never be selected.`, {
        ...where,
        location: `escalation.tiers[${i}] (${current.name})`,
        expected: `overdueHoursAtLeast > ${previous.overdueHoursAtLeast}`,
        actual: `${current.overdueHoursAtLeast}`,
      });
    }
  }
}

function checkRoles(ctx: RepoContext, out: Collector, listKeys: Set<string>): void {
  for (const role of ctx.contract.roles) {
    const where = { file: CONTRACT_FILE, location: `roles.${role.key}` };
    for (const [key, level] of Object.entries(role.listPermissions)) {
      if (!listKeys.has(key)) {
        out.error('contract.role.unknownList', `Role "${role.key}" declares a permission for "${key}", which is not a contract list or library key.`, {
          ...where,
          expected: `one of ${[...listKeys].join(', ')}`,
          actual: key,
        });
      }
      // A level outside this vocabulary is not a weaker grant, it is an
      // unhandled one: Set-ReguFlowPermissions.ps1 throws on it at deploy time,
      // long after the review that should have caught it.
      if (!PERMISSION_LEVELS.includes(level)) {
        out.error('contract.role.unknownPermissionLevel', `Role "${role.key}" requests permission level "${level}" on "${key}", which no deployment script knows how to grant.`, {
          ...where,
          location: `roles.${role.key}.listPermissions.${key}`,
          expected: PERMISSION_LEVELS.join(' | '),
          actual: level,
        });
      }
    }
    for (const key of listKeys) {
      if (!(key in role.listPermissions)) {
        out.error('contract.role.missingList', `Role "${role.key}" declares no permission for list "${key}"; every role must state a level (including "None") for every list.`, {
          ...where,
          expected: `a listPermissions entry for ${key}`,
          actual: '(absent)',
        });
      }
    }
    for (const screen of role.screens) {
      if (!KNOWN_SCREENS.includes(screen)) {
        out.error('contract.role.unknownScreen', `Role "${role.key}" grants screen "${screen}", which is not one of the app's screens.`, {
          ...where,
          expected: `one of ${KNOWN_SCREENS.join(', ')}`,
          actual: screen,
        });
      }
    }
  }
}

/* ------------------------------------------------ v2.0.0 self-consistency */

function checkVersion(ctx: RepoContext, out: Collector): void {
  const where = { file: CONTRACT_FILE, location: 'contractVersion' };
  const version = ctx.contract.contractVersion;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    out.error('contract.version.format', 'contractVersion is not a semantic version, so no artifact can pin itself to it.', {
      ...where,
      expected: 'MAJOR.MINOR.PATCH',
      actual: String(version ?? '(absent)'),
    });
  }
  out.note(`contract version ${String(version)}.`);
}

/** Hours encoded by an ISO-8601 duration, or null when it is not a plain duration. */
function isoDurationHours(value: string): number | null {
  const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (match === null) return null;
  if (match[1] === undefined && match[2] === undefined && match[3] === undefined && match[4] === undefined) return null;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  return days * 24 + hours + minutes / 60 + seconds / 3600;
}

/**
 * B-2. `timeoutHours` is what the documentation and the app show a human;
 * `timeoutIso8601` is what Logic Apps actually waits. Nothing but this check
 * stops the two drifting, and the flow check compares the flow to the ISO form
 * only - so a wrong `timeoutHours` would propagate into the docs unopposed.
 */
function checkApprovalFlow(ctx: RepoContext, out: Collector): void {
  const approval = ctx.contract.approvalFlow;
  const where = { file: CONTRACT_FILE, location: 'approvalFlow' };

  const iso = approval.timeoutIso8601;
  const declaredHours = approval.timeoutHours;
  const isoHours = typeof iso === 'string' ? isoDurationHours(iso) : null;
  if (isoHours === null) {
    out.error('contract.approval.timeoutIsoUnparseable', 'approvalFlow.timeoutIso8601 is not a duration this repository can compare with timeoutHours.', {
      ...where,
      location: 'approvalFlow.timeoutIso8601',
      expected: 'an ISO-8601 duration such as PT72H',
      actual: String(iso ?? '(absent)'),
    });
  } else if (isoHours !== declaredHours) {
    out.error('contract.approval.timeoutMismatch', 'approvalFlow.timeoutHours and approvalFlow.timeoutIso8601 describe different timeouts. The flow implements the ISO form and every document and screen implements the hours, so the two silently disagree about when a review expires.', {
      ...where,
      location: 'approvalFlow.timeoutHours / .timeoutIso8601',
      expected: `${declaredHours} hours on both sides`,
      actual: `timeoutHours=${declaredHours}, timeoutIso8601=${iso} (${isoHours} hours)`,
    });
  }

  if (!Number.isFinite(declaredHours) || declaredHours <= 0) {
    out.error('contract.approval.timeoutRange', 'approvalFlow.timeoutHours must be a positive number of hours.', {
      ...where,
      location: 'approvalFlow.timeoutHours',
      expected: '> 0',
      actual: String(declaredHours),
    });
  }

  // onApprove / onReject must name statuses the approval is actually allowed to
  // move an In Review document to.
  const legalTargets = ctx.contract.statusMachine.transitions
    .filter((transition) => transition.from === APPROVAL_SOURCE_STATUS)
    .map((transition) => transition.to);
  const targetSet = new Set(legalTargets);

  const setStatuses: readonly (readonly [string, string | undefined])[] = [
    ['onApprove.setStatus', approval.onApprove?.setStatus],
    ['onReject.setStatus', approval.onReject?.setStatus],
  ];
  for (const [key, target] of setStatuses) {
    if (typeof target !== 'string' || target.length === 0) {
      out.error('contract.approval.setStatusMissing', `approvalFlow.${key} is absent; the approval flow would have no status to write.`, {
        ...where,
        location: `approvalFlow.${key}`,
      });
      continue;
    }
    if (!targetSet.has(target)) {
      out.error('contract.approval.setStatusIllegal', `approvalFlow.${key} is "${target}", which is not a legal target of a "${APPROVAL_SOURCE_STATUS}" transition. The approval flow would write a status the status machine forbids - moving straight to a ready status here skips the QC step and the director sign-off that is the segregation-of-duties control.`, {
        ...where,
        location: `approvalFlow.${key}`,
        expected: `one of ${legalTargets.join(' | ')}`,
        actual: target,
      });
    }
  }

  const approveTarget = approval.onApprove?.setStatus;
  if (typeof approveTarget === 'string' && ctx.contract.statusMachine.readyStatuses.includes(approveTarget)) {
    out.error('contract.approval.approveSkipsSignOff', `approvalFlow.onApprove.setStatus is "${approveTarget}", a ready status. A reviewer's approval would put the document straight into the readiness numerator with no separate sign-off.`, {
      ...where,
      location: 'approvalFlow.onApprove.setStatus',
      expected: `a non-ready status (ready statuses are ${ctx.contract.statusMachine.readyStatuses.join(', ')})`,
      actual: approveTarget,
    });
  }

  const writeOrder = approval.writeOrder;
  if (writeOrder === undefined) {
    out.error('contract.approval.writeOrderMissing', 'approvalFlow.writeOrder is absent. Without it nothing pins the order of the two writes the approval makes, and the flow can be left writing the registry status before the assignment outcome - which strands a document at QC Pending with no approval evidence when the second write is throttled.', {
      ...where,
      location: 'approvalFlow.writeOrder',
      expected: REQUIRED_WRITE_ORDER,
      actual: '(absent)',
    });
  } else if (writeOrder !== REQUIRED_WRITE_ORDER) {
    out.error('contract.approval.writeOrderIllegal', `approvalFlow.writeOrder is "${writeOrder}". The reviewApproved guard reads the Review Assignment, so the assignment outcome must be durable before the registry status moves.`, {
      ...where,
      location: 'approvalFlow.writeOrder',
      expected: REQUIRED_WRITE_ORDER,
      actual: writeOrder,
    });
  }
}

/**
 * Every block that carries its own copy of the ready-status set has to agree
 * with `statusMachine.readyStatuses`. Each one drives a different artifact, so a
 * divergence is invisible until two of them disagree in production.
 */
function checkReadyStatusAlignment(ctx: RepoContext, out: Collector): void {
  const machine = ctx.contract.statusMachine;
  const ready = machine.readyStatuses;
  const where = { file: CONTRACT_FILE, location: 'statusMachine.readyStatuses' };

  // Restatements of the same set. Anything other than equality here means two
  // artifacts disagree about which documents are done.
  const copies: readonly (readonly [string, readonly string[] | undefined])[] = [
    ['readinessScoring.readyStatuses', ctx.contract.readinessScoring.readyStatuses],
    ['statusMachine.escalationResetStatuses', machine.escalationResetStatuses],
    ['escalation.resetOnStatuses', ctx.contract.escalation.resetOnStatuses],
  ];

  /**
   * Exclusion sets are a different relation: they say what is never chased.
   * They may legitimately exclude MORE than the ready set - a policy could stop
   * reminding about Rejected documents too - but never less. Dropping "Approved"
   * from escalation.excludedStatuses makes the system chase approved documents
   * with reminders and escalations forever, and nothing else would notice.
   */
  const exclusions: readonly (readonly [string, readonly string[] | undefined])[] = [
    ['dueDateBands.excludedStatuses', ctx.contract.dueDateBands.excludedStatuses],
    ['escalation.excludedStatuses', ctx.contract.escalation.excludedStatuses],
  ];

  for (const [label, value] of exclusions) {
    if (value === undefined) {
      out.error('contract.readyStatuses.missingCopy', `${label} is absent, so nothing stops a document that is already done being chased.`, {
        ...where,
        location: label,
        expected: `a superset of ${ready.join(', ')}`,
        actual: '(absent)',
      });
      continue;
    }
    const missing = ready.filter((status) => !value.includes(status));
    if (missing.length === 0) continue;
    out.error('contract.readyStatuses.notExcluded', `${label} does not exclude ${missing.join(' or ')}, which readyStatuses declares done. A document that counts as ready would still be reminded about and escalated - forever, because nothing ever moves it on.`, {
      ...where,
      location: label,
      expected: `every ready status excluded (${ready.join(', ')})`,
      actual: value.join(', ') || '(empty)',
    });
  }

  for (const [label, value] of copies) {
    if (value === undefined) {
      out.error('contract.readyStatuses.missingCopy', `${label} is absent. Every artifact that has to know which statuses count as "done" reads one of these lists; an absent one becomes an implementation's private guess.`, {
        ...where,
        location: label,
        expected: ready.join(', '),
        actual: '(absent)',
      });
      continue;
    }
    const actual = [...value].sort().join(', ');
    const expected = [...ready].sort().join(', ');
    if (actual !== expected) {
      out.error('contract.readyStatuses.divergent', `${label} does not match statusMachine.readyStatuses.`, {
        ...where,
        location: label,
        expected,
        actual: actual || '(empty)',
      });
    }
  }

  // The terminal set must be a strict subset of the ready set: a terminal
  // status that is not "ready" would be excluded from the readiness numerator
  // while having nowhere left to go.
  for (const terminal of machine.terminal) {
    if (!ready.includes(terminal)) {
      out.error('contract.readyStatuses.terminalNotReady', `Terminal status "${terminal}" is not a ready status.`, {
        ...where,
        location: 'statusMachine.terminal',
        expected: `a member of readyStatuses (${ready.join(', ')})`,
        actual: terminal,
      });
    }
  }
  if (machine.terminal.length >= ready.length) {
    out.error('contract.readyStatuses.resetTooNarrow', 'Every ready status is terminal, so EscalationLevel would only ever reset at the very end of the lifecycle. A document that was overdue, got approved and was reopened would keep its tier and skip the owner reminder on its next overdue episode.', {
      ...where,
      expected: `readyStatuses to be a strict superset of terminal [${machine.terminal.join(', ')}]`,
      actual: `readyStatuses [${ready.join(', ')}]`,
    });
  }

  const ranking = machine.assignmentRanking;
  if (ranking === undefined) {
    out.error('contract.assignmentRanking.missing', 'statusMachine.assignmentRanking is absent, so "the most recent Review Assignment" that the reviewApproved and reviewerCommentsPresent guards depend on is undefined.', {
      ...where,
      location: 'statusMachine.assignmentRanking',
    });
  } else {
    for (const key of ['description', 'rule', 'rationale'] as const) {
      const value = ranking[key];
      if (typeof value !== 'string' || value.trim().length < MIN_GUARD_PROSE_LENGTH) {
        out.error('contract.assignmentRanking.prose', `statusMachine.assignmentRanking.${key} is missing or too short to state the rule.`, {
          ...where,
          location: `statusMachine.assignmentRanking.${key}`,
          expected: `at least ${MIN_GUARD_PROSE_LENGTH} characters`,
          actual: typeof value === 'string' ? `${value.trim().length} characters` : '(absent)',
        });
      }
    }
  }
}

/**
 * B-3. `dueSoonMaxDays` exists so no implementation has to re-derive "48h" from
 * the band prose. That only helps if the numeric and the prose still agree.
 */
function checkDueDateBands(ctx: RepoContext, out: Collector): void {
  const bands = ctx.contract.dueDateBands;
  const where = { file: CONTRACT_FILE, location: 'dueDateBands' };
  const maxDays = bands.dueSoonMaxDays;

  if (maxDays === undefined) {
    out.error('contract.dueDateBands.maxDaysMissing', 'dueDateBands.dueSoonMaxDays is absent, so every implementation has to re-derive the "due within 48h" window from prose.', {
      ...where,
      location: 'dueDateBands.dueSoonMaxDays',
    });
    return;
  }
  if (!Number.isInteger(maxDays) || maxDays < 0) {
    out.error('contract.dueDateBands.maxDaysRange', 'dueDateBands.dueSoonMaxDays must be a whole, non-negative number of days.', {
      ...where,
      location: 'dueDateBands.dueSoonMaxDays',
      expected: 'a non-negative integer',
      actual: String(maxDays),
    });
    return;
  }

  const dueSoon = bands.bands.find((band) => band.label === 'dueSoon');
  if (dueSoon === undefined) {
    out.error('contract.dueDateBands.noDueSoon', 'dueDateBands declares no "dueSoon" band, but dueSoonMaxDays describes one.', where);
    return;
  }

  // The condition strings are documentation. The engine reads the numeric. Both
  // describe the same boundary, so documentation that contradicts it is worse
  // than none - a reader reasons from prose that the code does not implement.
  // Every band that mentions a day count has to mention THIS one.
  for (const band of bands.bands) {
    const days = [...band.condition.matchAll(/(\d+)\s*days?/g)].map((match) => Number(match[1]));
    if (days.length === 0) continue;
    const wrong = days.filter((value) => value !== maxDays);
    if (wrong.length === 0) continue;
    out.error('contract.dueDateBands.maxDaysProse', `The "${band.label}" band condition names ${wrong.join(' and ')} day(s) while dueSoonMaxDays is ${maxDays}. The prose and the number every implementation actually reads disagree about where the boundary is.`, {
      ...where,
      location: `dueDateBands.bands[${band.label}].condition`,
      expected: `${maxDays} days`,
      actual: band.condition,
    });
  }
}

/**
 * The `auditing` block is new in v2.0.0 and is read by the engine, the Audit
 * Logger flow and this validator. Everything it names has to exist.
 */
function checkAuditing(ctx: RepoContext, out: Collector): void {
  const where = { file: CONTRACT_FILE, location: 'auditing' };
  const auditing = ctx.contract.auditing;
  if (auditing === undefined) {
    out.error('contract.auditing.missing', 'The contract declares no `auditing` block, so nothing pins which fields the audit trail records, how people are rendered in it, or whether deletions are captured.', where);
    return;
  }

  const registry = ctx.listByKey('DocumentRegistry');
  const auditLog = ctx.listByKey('AuditLog');
  const actionChoices = auditLog === undefined ? [] : (ctx.columnOf(auditLog, 'Action')?.choices ?? []);

  const tracked = auditing.trackedFields ?? [];
  if (tracked.length === 0) {
    out.error('contract.auditing.noTrackedFields', 'auditing.trackedFields is empty; the audit trail would record nothing.', { ...where, location: 'auditing.trackedFields' });
  }
  const seenColumns = new Set<string>();
  const seenActions = new Set<string>();
  for (const [index, entry] of tracked.entries()) {
    const at = { ...where, location: `auditing.trackedFields[${index}] (${entry.column})` };
    if (seenColumns.has(entry.column)) {
      out.error('contract.auditing.duplicateColumn', `auditing.trackedFields records "${entry.column}" twice, which would write two audit rows for one change.`, at);
    }
    seenColumns.add(entry.column);
    if (seenActions.has(entry.action)) {
      out.error('contract.auditing.duplicateAction', `auditing.trackedFields uses Action "${entry.action}" for more than one column, so an audit row would not say which field changed.`, at);
    }
    seenActions.add(entry.action);

    if (registry !== undefined && ctx.columnOf(registry, entry.column) === undefined) {
      out.error('contract.auditing.unknownColumn', `auditing.trackedFields names "${entry.column}", which is not a DocumentRegistry column.`, {
        ...at,
        expected: `one of ${registry.columns.map((column) => column.name).join(', ')}`,
        actual: entry.column,
      });
    }
    if (actionChoices.length > 0 && !actionChoices.includes(entry.action)) {
      out.error('contract.auditing.unknownAction', `auditing.trackedFields uses Action "${entry.action}", which is not an AuditLog.Action choice; SharePoint would reject the write.`, {
        ...at,
        expected: actionChoices.join(' | '),
        actual: entry.action,
      });
    }
  }

  if (!ALLOWED_PERSON_RENDERINGS.includes(auditing.personRendering)) {
    out.error('contract.auditing.personRendering', `auditing.personRendering is "${String(auditing.personRendering)}". A display name is neither unique nor stable, so a seven-year record keyed on one cannot identify who acted.`, {
      ...where,
      location: 'auditing.personRendering',
      expected: ALLOWED_PERSON_RENDERINGS.join(' | '),
      actual: String(auditing.personRendering),
    });
  }

  // valueMaxLength has to be the SharePoint MaxLength of the columns it guards,
  // or the flow truncates to the wrong width and SharePoint rejects the write.
  if (auditLog !== undefined) {
    for (const columnName of ['OldValue', 'NewValue']) {
      const column = ctx.columnOf(auditLog, columnName);
      if (column === undefined) continue;
      if (column.maxLength !== auditing.valueMaxLength) {
        out.error('contract.auditing.valueMaxLength', `auditing.valueMaxLength does not match AuditLog.${columnName}.maxLength; the flow truncates to one number and SharePoint enforces the other.`, {
          ...where,
          location: 'auditing.valueMaxLength',
          expected: String(column.maxLength),
          actual: String(auditing.valueMaxLength),
        });
      }
    }
    const documentIdText = ctx.columnOf(auditLog, 'DocumentIDText');
    if (documentIdText === undefined) {
      out.error('contract.auditing.noDocumentIdText', 'AuditLog declares no DocumentIDText column. A Lookup resolves its display value by join, so deleting a registry row leaves seven years of audit entries pointing at nothing.', {
        ...where,
        location: 'AuditLog.DocumentIDText',
      });
    } else if (documentIdText.required !== true || documentIdText.indexed !== true) {
      out.error('contract.auditing.documentIdTextWeak', 'AuditLog.DocumentIDText must be required and indexed: optional means rows can be written without it, unindexed means the audit screen cannot filter by document past the view threshold.', {
        ...where,
        location: 'AuditLog.DocumentIDText',
        expected: 'required: true, indexed: true',
        actual: `required: ${String(documentIdText.required ?? false)}, indexed: ${String(documentIdText.indexed ?? false)}`,
      });
    }
  }

  if (auditing.recordDeletions === true && actionChoices.length > 0 && !actionChoices.includes('DocumentDeleted')) {
    out.error('contract.auditing.noDeletionAction', 'auditing.recordDeletions is true but AuditLog.Action has no "DocumentDeleted" choice, so a deletion could not be recorded.', {
      ...where,
      location: 'auditing.recordDeletions',
      expected: 'a DocumentDeleted choice on AuditLog.Action',
      actual: actionChoices.join(' | '),
    });
  }

  out.note(`auditing: ${tracked.length} tracked field(s), personRendering=${String(auditing.personRendering)}, valueMaxLength=${String(auditing.valueMaxLength)}, recordDeletions=${String(auditing.recordDeletions)}.`);
}

/**
 * B-3. The dead man's switch is the only thing that notices the reminder flow
 * stopped. Its own configuration therefore has to be checkable.
 */
function checkDeadMansSwitch(ctx: RepoContext, out: Collector, roleKeys: Set<string>): void {
  const escalation = ctx.contract.escalation;
  const switchConfig = escalation.deadMansSwitch;
  const where = { file: CONTRACT_FILE, location: 'escalation.deadMansSwitch' };

  if (switchConfig === undefined) {
    out.error('contract.deadMansSwitch.missing', 'escalation.deadMansSwitch is absent; nothing defines when a silent reminder flow becomes an alert.', where);
    return;
  }

  const threshold = switchConfig.consecutiveFailureThreshold;
  if (!Number.isInteger(threshold) || threshold < 1) {
    out.error('contract.deadMansSwitch.threshold', 'escalation.deadMansSwitch.consecutiveFailureThreshold must be a whole number of runs, at least 1.', {
      ...where,
      location: 'escalation.deadMansSwitch.consecutiveFailureThreshold',
      expected: '>= 1',
      actual: String(threshold),
    });
  }

  if (!roleKeys.has(switchConfig.notify)) {
    out.error('contract.deadMansSwitch.notify', `escalation.deadMansSwitch.notify names "${String(switchConfig.notify)}", which is not a contract role key, so the alert has no recipient.`, {
      ...where,
      location: 'escalation.deadMansSwitch.notify',
      expected: `one of ${[...roleKeys].join(', ')}`,
      actual: String(switchConfig.notify),
    });
  }

  const mechanism = switchConfig.mechanism;
  if (mechanism === undefined) {
    out.error('contract.deadMansSwitch.mechanismMissing', 'escalation.deadMansSwitch.mechanism is absent; the monitor and the reminder flow cannot agree on what "alive" means.', {
      ...where,
      location: 'escalation.deadMansSwitch.mechanism',
      expected: KNOWN_DEAD_MANS_SWITCH_MECHANISMS.join(' | '),
      actual: '(absent)',
    });
  } else if (!KNOWN_DEAD_MANS_SWITCH_MECHANISMS.includes(mechanism)) {
    out.error('contract.deadMansSwitch.mechanismUnknown', `escalation.deadMansSwitch.mechanism is "${mechanism}", which this repository has no implementation for.`, {
      ...where,
      location: 'escalation.deadMansSwitch.mechanism',
      expected: KNOWN_DEAD_MANS_SWITCH_MECHANISMS.join(' | '),
      actual: mechanism,
    });
  }

  const stale = switchConfig.staleAfterHours;
  if (stale === undefined) {
    out.error('contract.deadMansSwitch.staleMissing', 'escalation.deadMansSwitch.staleAfterHours is absent, so the monitor has no threshold to compare the heartbeat against.', {
      ...where,
      location: 'escalation.deadMansSwitch.staleAfterHours',
    });
  } else if (!Number.isFinite(stale) || stale <= 24) {
    // The reminder runs daily. A window of 24 hours or less alerts on a normal
    // gap between two healthy runs, which trains everybody to ignore it.
    out.error('contract.deadMansSwitch.staleRange', 'escalation.deadMansSwitch.staleAfterHours must exceed the 24-hour gap between two healthy daily runs, or the monitor alerts on a working system.', {
      ...where,
      location: 'escalation.deadMansSwitch.staleAfterHours',
      expected: '> 24',
      actual: String(stale),
    });
  } else if (Number.isInteger(threshold) && threshold >= 1 && stale < threshold * 24) {
    out.error('contract.deadMansSwitch.staleVsThreshold', `staleAfterHours (${stale}) is shorter than the ${threshold} consecutive missed daily runs the threshold requires (${threshold * 24}h), so the two rules disagree about when to alert.`, {
      ...where,
      expected: `>= ${threshold * 24}`,
      actual: String(stale),
    });
  }

  if (mechanism === 'heartbeat') {
    const key = switchConfig.heartbeatKey;
    const systemState = ctx.listByKey('SystemState');
    if (typeof key !== 'string' || key.trim().length === 0) {
      out.error('contract.deadMansSwitch.heartbeatKey', 'A heartbeat mechanism needs escalation.deadMansSwitch.heartbeatKey so the writer and the reader address the same row.', {
        ...where,
        location: 'escalation.deadMansSwitch.heartbeatKey',
      });
    } else if (systemState === undefined) {
      out.error('contract.deadMansSwitch.noSystemState', 'The dead man’s switch stores its heartbeat in a SystemState row, but the contract declares no SystemState list.', {
        ...where,
        location: 'lists.SystemState',
      });
    } else {
      const stateKey = ctx.columnOf(systemState, 'StateKey');
      if (stateKey === undefined) {
        out.error('contract.deadMansSwitch.noStateKey', 'SystemState declares no StateKey column, so the heartbeat row cannot be addressed.', { ...where, location: 'SystemState.StateKey' });
      } else {
        if (stateKey.enforceUniqueValues !== true) {
          out.error('contract.deadMansSwitch.stateKeyNotUnique', 'SystemState.StateKey must enforce unique values; without it the heartbeat write appends a new row every run instead of updating one.', {
            ...where,
            location: 'SystemState.StateKey',
            expected: 'enforceUniqueValues: true',
            actual: String(stateKey.enforceUniqueValues ?? false),
          });
        }
        const max = stateKey.maxLength;
        if (typeof max === 'number' && key.length > max) {
          out.error('contract.deadMansSwitch.heartbeatKeyTooLong', 'escalation.deadMansSwitch.heartbeatKey is longer than SystemState.StateKey allows.', {
            ...where,
            location: 'escalation.deadMansSwitch.heartbeatKey',
            expected: `<= ${max} characters`,
            actual: `${key.length} characters`,
          });
        }
      }
    }
  }

  // Tier vocabulary. A tier naming a recipient or channel nothing implements is
  // a promise the system does not keep.
  for (const [index, tier] of escalation.tiers.entries()) {
    const at = { file: CONTRACT_FILE, location: `escalation.tiers[${index}] (${tier.name})` };
    for (const recipient of tier.recipients) {
      if (!KNOWN_ESCALATION_RECIPIENTS.includes(recipient)) {
        out.error('contract.escalation.unknownRecipient', `Escalation tier "${tier.name}" names recipient "${recipient}", which no flow knows how to resolve.`, {
          ...at,
          expected: `one of ${KNOWN_ESCALATION_RECIPIENTS.join(', ')}`,
          actual: recipient,
        });
      }
    }
    if (tier.channels.length === 0) {
      out.error('contract.escalation.noChannel', `Escalation tier "${tier.name}" declares no delivery channel, so reaching it would notify nobody.`, at);
    }
    for (const channel of tier.channels) {
      if (!KNOWN_ESCALATION_CHANNELS.includes(channel)) {
        out.error('contract.escalation.unknownChannel', `Escalation tier "${tier.name}" names channel "${channel}", which no flow implements.`, {
          ...at,
          expected: `one of ${KNOWN_ESCALATION_CHANNELS.join(', ')}`,
          actual: channel,
        });
      }
    }
  }
}

/** B-3. `limits` and `retention` are read by scripts and docs but were pinned by nothing. */
function checkLimitsAndRetention(ctx: RepoContext, out: Collector): void {
  const limits = ctx.contract.limits;
  const retention = ctx.contract.retention;
  const where = { file: CONTRACT_FILE, location: 'limits' };

  for (const [key, value] of Object.entries(limits)) {
    if (typeof value !== 'number') continue;
    if (!Number.isInteger(value) || value <= 0) {
      out.error('contract.limits.range', `limits.${key} must be a positive whole number.`, {
        ...where,
        location: `limits.${key}`,
        expected: '> 0',
        actual: String(value),
      });
    }
  }

  if (limits.expectedDocumentCount >= limits.sharePointViewThreshold) {
    out.error('contract.limits.expectedOverThreshold', 'limits.expectedDocumentCount is at or above the SharePoint view threshold, so the registry crosses the 5000-item limit at the expected scale and every unindexed view breaks in normal operation.', {
      ...where,
      location: 'limits.expectedDocumentCount',
      expected: `< ${limits.sharePointViewThreshold}`,
      actual: String(limits.expectedDocumentCount),
    });
  }
  if (limits.expectedDocumentCount > limits.powerAppsDelegationLimit) {
    out.error('contract.limits.expectedOverDelegation', 'limits.expectedDocumentCount exceeds the Power Apps delegation limit, so every non-delegable query silently truncates at the expected scale and returns a number that still looks like an answer.', {
      ...where,
      location: 'limits.expectedDocumentCount',
      expected: `<= ${limits.powerAppsDelegationLimit}`,
      actual: String(limits.expectedDocumentCount),
    });
  }
  const pageSize = ctx.contract.performanceTargets['galleryPageSize'];
  if (typeof pageSize === 'number' && pageSize > limits.powerAppsDelegationLimit) {
    out.error('contract.limits.pageSizeOverDelegation', 'performanceTargets.galleryPageSize is larger than the delegation limit, so a single page cannot be fetched delegably.', {
      ...where,
      location: 'performanceTargets.galleryPageSize',
      expected: `<= ${limits.powerAppsDelegationLimit}`,
      actual: String(pageSize),
    });
  }

  if (!Number.isInteger(retention.auditLogYears) || retention.auditLogYears < 1) {
    out.error('contract.retention.auditLogYears', 'retention.auditLogYears must be a whole number of years, at least 1. It is the retention the Purview policy and the operations runbook are written against.', {
      file: CONTRACT_FILE,
      location: 'retention.auditLogYears',
      expected: '>= 1',
      actual: String(retention.auditLogYears),
    });
  }
  const library = ctx.listByKey('eCTDDocuments');
  if (library !== undefined && library.majorVersionLimit !== retention.documentLibraryMajorVersions) {
    out.error('contract.retention.libraryVersions', 'retention.documentLibraryMajorVersions and the eCTD Documents library majorVersionLimit disagree, so the provisioned library does not keep what the retention block promises.', {
      file: CONTRACT_FILE,
      location: 'retention.documentLibraryMajorVersions',
      expected: String(library.majorVersionLimit),
      actual: String(retention.documentLibraryMajorVersions),
    });
  }
}
