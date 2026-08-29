/**
 * Check 5 - seed data vs the contract.
 *
 * The seed is what the prototype renders, what Import-SampleData.ps1 pushes
 * into SharePoint and what the engine agreement check below scores. If it
 * carries a status that is not a choice, an owner who is not a user, or an
 * ApprovalDate on a document that was never approved, every downstream number
 * is quietly wrong.
 */
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';
import type { ContractColumn, ContractList } from '../contract-types.js';

const SEED_DIR = 'data/seed/';
const REGISTRY_FILE = 'data/seed/document-registry.seed.json';
const ASSIGNMENTS_FILE = 'data/seed/review-assignments.seed.json';
const USERS_FILE = 'data/seed/users.seed.json';
const SYSTEM_STATE_FILE = 'data/seed/system-state.seed.json';

/**
 * The seed files this repository ships, by name.
 *
 * Same failure mode as the flow and adaptive-card sets: a check that iterates
 * whatever it happens to find validates nothing when a file arrives that it was
 * never told about. `system-state.seed.json` was exactly that - it backed a new
 * contract list and was compared against nothing at all.
 */
const EXPECTED_SEED_FILES: readonly string[] = [
  'document-registry.seed.json',
  'review-assignments.seed.json',
  'system-state.seed.json',
  'users.seed.json',
];

/** SystemState keys the flows coordinate on, and what each namespace means. */
const MODULE_MARKER_PREFIX = 'ModuleCompletionPosted|';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

interface SeedUser {
  readonly displayName?: string;
  readonly UPN?: string;
  readonly jobTitle?: string;
  readonly department?: string;
  readonly roleKey?: string;
  readonly managerUpn?: string | null;
}

const USER_KEYS = ['displayName', 'UPN', 'jobTitle', 'department', 'roleKey', 'managerUpn'];

export const id = 'seed';
export const title = 'Seed data vs contract';

export function run(ctx: RepoContext, out: Collector): void {
  checkSeedInventory(ctx, out);
  const registry = loadRows(ctx, out, REGISTRY_FILE);
  const assignments = loadRows(ctx, out, ASSIGNMENTS_FILE);
  const users = loadRows(ctx, out, USERS_FILE) as SeedUser[];

  const registryList = ctx.listByKey('DocumentRegistry');
  const assignmentsList = ctx.listByKey('ReviewAssignments');
  if (registryList === undefined || assignmentsList === undefined) {
    out.error('seed.contractLists', 'DocumentRegistry / ReviewAssignments are not both in the contract; seed data cannot be validated.', { file: REGISTRY_FILE });
    return;
  }

  const documentIds = checkRows(ctx, out, REGISTRY_FILE, registryList, registry, 'DocumentID', ctx.contract.namingConventions.documentIdRegex);
  checkRows(ctx, out, ASSIGNMENTS_FILE, assignmentsList, assignments, 'AssignmentID', ctx.contract.namingConventions.assignmentIdRegex);

  const upns = checkUsers(ctx, out, users);
  checkCrossReferences(out, registry, assignments, documentIds, upns);
  checkSemantics(ctx, out, registry, assignments);
  checkPersonShadowColumns(ctx, out, registry);
  const stateRows = checkSystemState(ctx, out);
  checkScale(ctx, out, registry);

  out.note(`seed: ${registry.length} registry documents, ${assignments.length} review assignments, ${users.length} users, ${stateRows} system state rows.`);
}

/** The expected-set floor. A seed file nobody knows about validates nothing. */
function checkSeedInventory(ctx: RepoContext, out: Collector): void {
  const present = new Set(
    ctx.files.filter((file) => file.startsWith(SEED_DIR) && file.endsWith('.seed.json')).map((file) => file.slice(SEED_DIR.length)),
  );
  for (const name of EXPECTED_SEED_FILES) {
    if (present.has(name)) continue;
    out.error('seed.inventory.missing', `Seed file "${name}" is missing. Everything downstream of it - the prototype, Import-SampleData.ps1 and the engine agreement check - loses its data with no other signal.`, {
      file: `${SEED_DIR}${name}`,
      expected: 'the seed file to exist',
      actual: `${SEED_DIR} contains ${[...present].join(', ') || '(nothing)'}`,
    });
  }
  for (const name of present) {
    if (EXPECTED_SEED_FILES.includes(name)) continue;
    out.error('seed.inventory.extra', `"${name}" is a seed file this validator does not know about, so nothing checks it against the contract. Add it to EXPECTED_SEED_FILES in tools/validate/checks/seed.ts together with the rules for its list.`, {
      file: `${SEED_DIR}${name}`,
      actual: name,
    });
  }
}

/**
 * D-13. The indexed Text shadows exist so person filtering can be delegated.
 * A shadow that disagrees with its Person column is worse than no shadow: the
 * delegable query returns a different set from the one the app displays.
 */
function checkPersonShadowColumns(ctx: RepoContext, out: Collector, registry: readonly Record<string, unknown>[]): void {
  const list = ctx.listByKey('DocumentRegistry');
  if (list === undefined) return;
  const pairs: [string, string][] = [];
  for (const column of list.columns) {
    if (column.type !== 'User') continue;
    const shadow = `${column.name}EmailText`;
    if (ctx.columnOf(list, shadow) !== undefined) pairs.push([column.name, shadow]);
  }
  if (pairs.length === 0) return;

  for (const [index, row] of registry.entries()) {
    const identity = String(row['DocumentID'] ?? `row ${index}`);
    const where: FindingDetail = { file: REGISTRY_FILE, location: identity };
    for (const [person, shadow] of pairs) {
      const personValue = row[person];
      const shadowValue = row[shadow];
      const personSet = typeof personValue === 'string' && personValue.length > 0;
      const shadowSet = typeof shadowValue === 'string' && shadowValue.length > 0;

      if (personSet && !shadowSet) {
        out.error('seed.shadowMissing', `${person} is set but ${shadow} is empty. The delegable filter reads the shadow, so this document is invisible to every server-side "my documents" query.`, {
          ...where,
          expected: String(personValue),
          actual: '(empty)',
        });
        continue;
      }
      if (!personSet && shadowSet) {
        out.error('seed.shadowOrphaned', `${shadow} carries a value but ${person} is empty. A delegable query would return this document for somebody the registry does not record as its ${person.toLowerCase()}.`, {
          ...where,
          expected: '(empty)',
          actual: String(shadowValue),
        });
        continue;
      }
      if (!personSet || !shadowSet) continue;
      // Entra UPNs are case insensitive; the comparison must be too, or the
      // seed enforces a distinction SharePoint does not make.
      if (String(personValue).toLowerCase() !== String(shadowValue).toLowerCase()) {
        out.error('seed.shadowMismatch', `${shadow} does not match ${person}. The app filters on the shadow and displays the Person column, so the two would show different owners for the same row.`, {
          ...where,
          expected: String(personValue),
          actual: String(shadowValue),
        });
      }
    }
  }
}

/**
 * The SystemState seed. It is small, but it is the only place the heartbeat key
 * and the module-completion markers are written down as data, so a typo here is
 * a dead man's switch that watches a row nothing writes.
 */
function checkSystemState(ctx: RepoContext, out: Collector): number {
  const list = ctx.listByKey('SystemState');
  if (list === undefined) {
    out.error('seed.systemState.noList', 'The contract declares no SystemState list, so the system-state seed has nothing to be validated against.', { file: SYSTEM_STATE_FILE });
    return 0;
  }
  const rows = loadRows(ctx, out, SYSTEM_STATE_FILE);
  if (rows.length === 0) return 0;

  checkRows(ctx, out, SYSTEM_STATE_FILE, list, rows, 'StateKey', '^.+$');

  const registry = ctx.listByKey('DocumentRegistry');
  const modules = registry === undefined ? [] : (ctx.columnOf(registry, 'eCTDModule')?.choices ?? []);
  const heartbeatKey = ctx.contract.escalation.deadMansSwitch?.heartbeatKey;

  let heartbeats = 0;
  for (const [index, row] of rows.entries()) {
    const key = row['StateKey'];
    const where: FindingDetail = { file: SYSTEM_STATE_FILE, location: `${String(key ?? `row ${index}`)} (index ${index})` };
    if (typeof key !== 'string') continue;

    if (key === heartbeatKey) {
      heartbeats += 1;
      continue;
    }
    if (key.startsWith(MODULE_MARKER_PREFIX)) {
      const module = key.slice(MODULE_MARKER_PREFIX.length);
      if (modules.length > 0 && !modules.includes(module)) {
        out.error('seed.systemState.unknownModule', `Module completion marker "${key}" names "${module}", which is not an eCTDModule choice. The marker would never match a real module, so the celebration would post again on every approval.`, {
          ...where,
          expected: modules.join(' | '),
          actual: module,
        });
      }
      continue;
    }
    out.error('seed.systemState.unknownKey', `StateKey "${key}" is in neither namespace this system uses. SystemState is flow coordination state, not a general key/value store: an unrecognised key is either a typo in a key a flow reads, or state nothing cleans up.`, {
      ...where,
      expected: `"${String(heartbeatKey)}" or "${MODULE_MARKER_PREFIX}<eCTD module>"`,
      actual: key,
    });
  }

  if (typeof heartbeatKey === 'string' && heartbeats === 0) {
    out.error('seed.systemState.noHeartbeat', `The system-state seed carries no "${heartbeatKey}" row. A freshly seeded environment therefore looks to FlowHealthMonitor exactly like one where the reminder flow has stopped.`, {
      file: SYSTEM_STATE_FILE,
      expected: heartbeatKey,
      actual: `keys present: ${rows.map((row) => String(row['StateKey'] ?? '?')).join(', ')}`,
    });
  }
  return rows.length;
}

/** B-3. `limits.expectedDocumentCount` describes the scale everything is sized for. */
function checkScale(ctx: RepoContext, out: Collector, registry: readonly Record<string, unknown>[]): void {
  const expected = ctx.contract.limits.expectedDocumentCount;
  if (registry.length <= expected) return;
  out.error('seed.overExpectedScale', `The registry seed carries ${registry.length} documents, above the contract's limits.expectedDocumentCount of ${expected}. Either the seed models a scale the delegation and view limits were not sized for, or the contract's expectation is stale.`, {
    file: REGISTRY_FILE,
    expected: `<= ${expected} rows`,
    actual: `${registry.length} rows`,
  });
}

function loadRows(ctx: RepoContext, out: Collector, file: string): Record<string, unknown>[] {
  if (!ctx.exists(file)) {
    out.error('seed.missing', 'Seed file is missing.', { file });
    return [];
  }
  try {
    const parsed = ctx.readJson<unknown>(file);
    if (!Array.isArray(parsed)) {
      out.error('seed.notArray', 'Seed file is not a JSON array.', { file, expected: 'array', actual: typeof parsed });
      return [];
    }
    return parsed as Record<string, unknown>[];
  } catch (error: unknown) {
    out.error('seed.parse', `Seed file does not parse: ${String(error)}`, { file });
    return [];
  }
}

function checkRows(
  ctx: RepoContext,
  out: Collector,
  file: string,
  list: ContractList,
  rows: readonly Record<string, unknown>[],
  idColumn: string,
  idRegex: string,
): Set<string> {
  const ids = new Set<string>();
  const pattern = new RegExp(idRegex);

  for (const [index, row] of rows.entries()) {
    const identity = String(row[idColumn] ?? `row ${index}`);
    const where: FindingDetail = { file, location: `${identity} (index ${index})` };

    for (const key of Object.keys(row)) {
      if (ctx.columnOf(list, key) === undefined) {
        out.error('seed.unknownColumn', `Property "${key}" is not a column of ${list.key}.`, {
          ...where,
          expected: `one of ${list.columns.map((column) => column.name).join(', ')}`,
          actual: key,
        });
      }
    }

    for (const column of list.columns) {
      const present = Object.prototype.hasOwnProperty.call(row, column.name);
      const value = row[column.name];
      const missing = !present || value === null || value === undefined || value === '';
      if (column.required === true && missing) {
        out.error('seed.requiredNull', `Required column "${column.name}" is null or absent.`, {
          ...where,
          expected: `a value for ${column.name}`,
          actual: value === undefined ? '(absent)' : String(value),
        });
        continue;
      }
      if (missing) continue;
      checkValue(out, column, value, where);
    }

    const idValue = row[idColumn];
    if (typeof idValue === 'string') {
      if (!pattern.test(idValue)) {
        out.error('seed.idFormat', `${idColumn} "${idValue}" does not match the contract naming convention.`, {
          ...where,
          expected: idRegex,
          actual: idValue,
        });
      }
      if (ids.has(idValue)) {
        out.error('seed.idDuplicate', `${idColumn} "${idValue}" is used more than once.`, { ...where, expected: 'unique', actual: idValue });
      }
      ids.add(idValue);
    }
  }
  return ids;
}

function checkValue(out: Collector, column: ContractColumn, value: unknown, where: FindingDetail): void {
  const label = column.name;
  switch (column.type) {
    case 'Choice': {
      const choices = column.choices ?? [];
      if (typeof value !== 'string' || !choices.includes(value)) {
        out.error('seed.badChoice', `${label} carries "${String(value)}", which is not a legal choice.`, {
          ...where,
          expected: choices.join(' | '),
          actual: String(value),
        });
      }
      break;
    }
    case 'DateTime': {
      const format = column.displayFormat ?? 'DateOnly';
      if (typeof value !== 'string') {
        out.error('seed.badDate', `${label} is not a string.`, { ...where, expected: format, actual: String(value) });
        break;
      }
      if (format === 'DateOnly' && !DATE_ONLY.test(value)) {
        out.error('seed.badDate', `${label} is a DateOnly column but is not written as YYYY-MM-DD.`, { ...where, expected: 'YYYY-MM-DD', actual: value });
      }
      if (format === 'DateTime' && !ISO_INSTANT.test(value)) {
        out.error('seed.badDate', `${label} is a DateTime column but is not a full ISO-8601 instant.`, { ...where, expected: 'YYYY-MM-DDTHH:MM:SSZ', actual: value });
      }
      if (Number.isNaN(Date.parse(value))) {
        out.error('seed.badDate', `${label} does not parse as a date.`, { ...where, actual: value });
      }
      break;
    }
    case 'Number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        out.error('seed.badNumber', `${label} is not a finite number.`, { ...where, actual: String(value) });
        break;
      }
      if (column.minimum !== undefined && value < column.minimum) {
        out.error('seed.numberRange', `${label} is below the contract minimum.`, { ...where, expected: `>= ${column.minimum}`, actual: String(value) });
      }
      if (column.maximum !== undefined && value > column.maximum) {
        out.error('seed.numberRange', `${label} is above the contract maximum.`, { ...where, expected: `<= ${column.maximum}`, actual: String(value) });
      }
      break;
    }
    case 'Text': {
      if (typeof value !== 'string') {
        out.error('seed.badText', `${label} is not a string.`, { ...where, actual: String(value) });
        break;
      }
      if (column.maxLength !== undefined && value.length > column.maxLength) {
        out.error('seed.textTooLong', `${label} exceeds the contract MaxLength.`, { ...where, expected: `<= ${column.maxLength} characters`, actual: `${value.length} characters` });
      }
      break;
    }
    case 'URL': {
      if (typeof value !== 'string' || !/^https?:\/\//.test(value)) {
        out.error('seed.badUrl', `${label} is not an absolute http(s) URL.`, { ...where, actual: String(value) });
      }
      break;
    }
    default:
      break;
  }
}

function checkUsers(ctx: RepoContext, out: Collector, users: readonly SeedUser[]): Set<string> {
  const roleKeys = new Set(ctx.contract.roles.map((role) => role.key));
  const upns = new Set<string>();
  const managers = new Map<string, string | null>();

  for (const [index, user] of users.entries()) {
    const upn = user.UPN ?? `row ${index}`;
    const where: FindingDetail = { file: USERS_FILE, location: `${upn} (index ${index})` };
    for (const key of Object.keys(user)) {
      if (!USER_KEYS.includes(key)) {
        out.error('seed.users.unknownKey', `Property "${key}" is not part of the user seed schema.`, { ...where, expected: USER_KEYS.join(', '), actual: key });
      }
    }
    for (const key of ['displayName', 'UPN', 'roleKey'] as const) {
      if (user[key] === undefined || user[key] === null || user[key] === '') {
        out.error('seed.users.required', `User is missing required field "${key}".`, where);
      }
    }
    const roleKey = user.roleKey;
    if (roleKey !== undefined && !roleKeys.has(roleKey)) {
      out.error('seed.users.roleKey', `User declares roleKey "${roleKey}", which is not a contract role key.`, {
        ...where,
        expected: [...roleKeys].join(', '),
        actual: roleKey,
      });
    }
    if (user.UPN !== undefined) {
      if (upns.has(user.UPN)) {
        out.error('seed.users.duplicateUpn', `UPN "${user.UPN}" appears more than once.`, where);
      }
      upns.add(user.UPN);
      managers.set(user.UPN, user.managerUpn ?? null);
    }
  }

  for (const [upn, manager] of managers) {
    if (manager === null) continue;
    if (!upns.has(manager)) {
      out.error('seed.users.unknownManager', `managerUpn "${manager}" does not resolve to a user in the seed.`, {
        file: USERS_FILE,
        location: upn,
        expected: 'a UPN present in users.seed.json',
        actual: manager,
      });
      continue;
    }
    // Cycle detection by walking the chain.
    const path = [upn];
    let cursor: string | null = manager;
    while (cursor !== null) {
      if (path.includes(cursor)) {
        out.error('seed.users.managerCycle', 'The manager graph contains a cycle; the tier 3 escalation lookup would not terminate.', {
          file: USERS_FILE,
          location: upn,
          expected: 'an acyclic manager chain',
          actual: [...path, cursor].join(' -> '),
        });
        break;
      }
      path.push(cursor);
      cursor = managers.get(cursor) ?? null;
    }
  }
  return upns;
}

function checkCrossReferences(
  out: Collector,
  registry: readonly Record<string, unknown>[],
  assignments: readonly Record<string, unknown>[],
  documentIds: Set<string>,
  upns: Set<string>,
): void {
  for (const [index, assignment] of assignments.entries()) {
    const identity = String(assignment['AssignmentID'] ?? `row ${index}`);
    const where: FindingDetail = { file: ASSIGNMENTS_FILE, location: identity };
    const documentId = assignment['RegistryDocumentID'];
    if (typeof documentId === 'string' && !documentIds.has(documentId)) {
      out.error('seed.dangling', `RegistryDocumentID "${documentId}" does not resolve to a document in the registry seed.`, {
        ...where,
        expected: 'a DocumentID present in document-registry.seed.json',
        actual: documentId,
      });
    }
    checkPerson(out, assignment['Reviewer'], upns, 'Reviewer', where);
  }
  for (const [index, document] of registry.entries()) {
    const identity = String(document['DocumentID'] ?? `row ${index}`);
    const where: FindingDetail = { file: REGISTRY_FILE, location: identity };
    checkPerson(out, document['Owner'], upns, 'Owner', where);
    checkPerson(out, document['Reviewer'], upns, 'Reviewer', where);
  }
}

function checkPerson(out: Collector, value: unknown, upns: Set<string>, label: string, where: FindingDetail): void {
  if (value === null || value === undefined || value === '') return;
  if (typeof value !== 'string') {
    out.error('seed.person', `${label} is not a UPN string.`, { ...where, actual: String(value) });
    return;
  }
  if (!upns.has(value)) {
    out.error('seed.unknownUser', `${label} "${value}" does not resolve to a user in users.seed.json.`, {
      ...where,
      expected: 'a UPN present in users.seed.json',
      actual: value,
    });
  }
}

function checkSemantics(
  ctx: RepoContext,
  out: Collector,
  registry: readonly Record<string, unknown>[],
  assignments: readonly Record<string, unknown>[],
): void {
  const ready = new Set(ctx.contract.statusMachine.readyStatuses);

  for (const [index, document] of registry.entries()) {
    const identity = String(document['DocumentID'] ?? `row ${index}`);
    const where: FindingDetail = { file: REGISTRY_FILE, location: identity };
    const status = String(document['Status'] ?? '');
    const approvalDate = document['ApprovalDate'];
    const isReady = ready.has(status);
    const hasApprovalDate = approvalDate !== null && approvalDate !== undefined && approvalDate !== '';

    if (isReady && !hasApprovalDate) {
      out.error('seed.approvalDate', `Status "${status}" is a ready status but ApprovalDate is empty. ApprovalDate must be set if and only if the status is ready.`, {
        ...where,
        expected: 'a non-null ApprovalDate',
        actual: 'null',
      });
    }
    if (!isReady && hasApprovalDate) {
      out.error('seed.approvalDate', `Status "${status}" is not a ready status but ApprovalDate is set. It must be cleared when a document leaves an approved state.`, {
        ...where,
        expected: 'null ApprovalDate',
        actual: String(approvalDate),
      });
    }

    const escalationLevel = document['EscalationLevel'];
    if (isReady && typeof escalationLevel === 'number' && escalationLevel !== 0) {
      out.error('seed.escalationLevel', `Document is in ready status "${status}" but EscalationLevel is ${escalationLevel}; the contract resets it to 0 on reaching a ready status.`, {
        ...where,
        expected: '0',
        actual: String(escalationLevel),
      });
    }
  }

  for (const [index, assignment] of assignments.entries()) {
    const identity = String(assignment['AssignmentID'] ?? `row ${index}`);
    const where: FindingDetail = { file: ASSIGNMENTS_FILE, location: identity };
    const reviewStatus = String(assignment['ReviewStatus'] ?? '');
    const outcome = assignment['ReviewOutcome'];
    const hasOutcome = outcome !== null && outcome !== undefined && outcome !== '';
    if (reviewStatus === 'Complete' && !hasOutcome) {
      out.error('seed.reviewOutcome', 'ReviewStatus is Complete but ReviewOutcome is empty; a completed review must record whether it approved or rejected.', {
        ...where,
        expected: 'Approved | Rejected',
        actual: 'null',
      });
    }
    if (reviewStatus !== 'Complete' && hasOutcome) {
      out.error('seed.reviewOutcome', `ReviewStatus is "${reviewStatus}" but ReviewOutcome is set; the outcome is only meaningful once the review is Complete.`, {
        ...where,
        expected: 'null',
        actual: String(outcome),
      });
    }
  }
}
