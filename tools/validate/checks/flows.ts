/**
 * Check 3 - Power Automate / Logic Apps definitions vs the contract.
 *
 * A flow that writes `item/Verson` or filters on a column that does not exist
 * fails at runtime, in production, in a scheduled run nobody is watching. The
 * same is true of a `runAfter` that names a sibling that was renamed, a
 * connection reference that was never declared, and an approval timeout that
 * quietly stopped matching the contract's 72 hours.
 */
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';
import {
  IANA_TO_WINDOWS_TIMEZONE,
  SHAREPOINT_SYSTEM_FIELDS,
  USER_CONTROLLED_REGISTRY_COLUMNS,
} from '../contract-types.js';
import type { ContractList } from '../contract-types.js';

const FLOW_DIR = 'src/flows/';
const CONNECTIONS_FILE = 'src/flows/connections.reference.json';
const CARDS_DIR = 'src/flows/adaptive-cards/';
/** Highest AdaptiveCard schema version Microsoft Teams renders. */
const MAX_TEAMS_CARD_VERSION = 1.5;

/** Choice columns whose literal values a flow may assign; checked against the contract. */
const CHOICE_COLUMNS: readonly string[] = ['Status', 'ReviewStatus', 'ReviewOutcome', 'Action', 'eCTDModule'];

const README_FILE = 'src/flows/README.md';
const APPROVAL_FLOW_FILE = 'src/flows/DocumentApproval.flow.json';
const AUDIT_FLOW_FILE = 'src/flows/AuditLogger.flow.json';
const REMINDER_FLOW_FILE = 'src/flows/DailyReminder.flow.json';
const MONITOR_FLOW_FILE = 'src/flows/FlowHealthMonitor.flow.json';
const ENGINE_TYPES_FILE = 'engine/src/types.ts';
/** The DailyReminder action that turns overdue hours into a contract tier. */
const TIER_ACTION = 'Compute_escalation_tier';

/**
 * V-3. The flows this system is made of, by name.
 *
 * `flowFiles.length === 0` was the only floor, so deleting three of six flows
 * produced zero findings: the loop simply ran three times and everything it
 * printed was true of the three that were left. A count is not a set.
 *
 * Adding a flow is legitimate - D-16 requires a delete-triggered one - but it
 * has to be a decision: an extra flow is accepted only when the flows README
 * documents it, so a stray file cannot arrive unnoticed either.
 */
const EXPECTED_FLOWS: readonly string[] = [
  'AuditLogger.flow.json',
  'DailyReminder.flow.json',
  'DocumentApproval.flow.json',
  // D-16. Regulatory Associates hold Contribute, which in SharePoint includes
  // delete, and deleting a document takes it out of the readiness denominator -
  // which RAISES the score - with no trace anywhere. Required by name, not
  // merely tolerated: it passed only because the README happened to mention it,
  // which is the same vacuous pass this set exists to close.
  'DocumentDeleted.flow.json',
  'Escalation.flow.json',
  'FlowHealthMonitor.flow.json',
  'ModuleCompletion.flow.json',
];

/** Adaptive card templates the flows send. Same reasoning as EXPECTED_FLOWS. */
const EXPECTED_CARDS: readonly string[] = [
  'escalation-card.json',
  'module-celebration-card.json',
  'reminder-card.json',
  'review-request-card.json',
];

/** Connector connection names whose calls leave the tenant boundary or reach a person. */
const NOTIFYING_CONNECTIONS: readonly string[] = [
  'shared_teams',
  'shared_office365',
  'shared_office365users',
  'shared_approvals',
];

/**
 * Request-body keys and column names that carry text a person typed.
 *
 * The contract column names are the canonical list; the camelCase forms are the
 * request-payload spellings the flows use for the same values.
 */
const INJECTION_SOURCE_TOKENS: readonly string[] = [
  ...USER_CONTROLLED_REGISTRY_COLUMNS.map((column) => column.toLowerCase()),
  'documentlink',
  'documenttitle',
  'reviewercomment',
];

/** An action or expression that neutralises text before it reaches a renderer. */
const ENCODING_PATTERN = /encode|escape|sanitis|sanitiz|htmlencode|markdownsafe/i;

/** Expression functions that are themselves an encoding step. */
const ENCODING_FUNCTIONS: readonly string[] = ['encodeUriComponent(', 'uriComponent(', 'xpath('];

/** Suffixes this repository uses to name the neutralised variant of a value. */
const ENCODED_VARIANT_SUFFIXES: readonly string[] = ['markdown', 'encoded', 'escaped', 'safe', 'html', 'plain'];

/** Header names that carry the caller identity a Request trigger can authorise on. */
const CALLER_CLAIM_PATTERN = /x-ms-client-principal|x-ms-client-principal-name|x-ms-client-principal-id/i;

export const id = 'flows';
export const title = 'Power Automate flows vs contract';

interface FlowAction {
  readonly name: string;
  readonly node: Record<string, unknown>;
  /** Names of the actions in the same `actions` object. */
  readonly siblings: readonly string[];
  readonly path: string;
  /** Name of the enclosing scope/condition action, or null at the top level. */
  readonly parent: string | null;
}

export function run(ctx: RepoContext, out: Collector): void {
  const connectionsDeclared = loadDeclaredConnections(ctx, out);
  const flowFiles = ctx.glob(FLOW_DIR, '.flow.json');
  checkExpectedFlowSet(ctx, out, flowFiles);

  let actions = 0;
  let sharePointCalls = 0;
  let columnRefs = 0;
  for (const file of flowFiles) {
    const counts = checkFlow(ctx, out, file, connectionsDeclared);
    actions += counts.actions;
    sharePointCalls += counts.sharePointCalls;
    columnRefs += counts.columnRefs;
  }
  out.note(`${flowFiles.length} flows, ${actions} actions, ${sharePointCalls} SharePoint connector calls, ${columnRefs} column references checked.`);

  checkAdaptiveCards(ctx, out, flowFiles);
  checkDeletionAudit(ctx, out, flowFiles);
  checkEngineRenderPerson(ctx, out);
  checkAuditedFields(ctx, out);
  checkApprovalWriteOrder(ctx, out);
  checkHeartbeat(ctx, out);
  checkEscalationThresholds(ctx, out);
}

/**
 * `escalation.tiers[].overdueHoursAtLeast`, in the flow that actually escalates.
 *
 * The canvas app's tier table and the prototype's are both pinned, so changing a
 * threshold in the contract failed those two checks - while DailyReminder, the
 * only artifact that decides when a director or a manager is really notified,
 * carried the old hours as literals in `Compute_escalation_tier` and reported
 * nothing. An unrecognisable expression is an error rather than a skip: a check
 * that switches itself off when the formula is rewritten pins nothing.
 */
function checkEscalationThresholds(ctx: RepoContext, out: Collector): void {
  const tiers = [...ctx.contract.escalation.tiers].sort((a, b) => a.overdueHoursAtLeast - b.overdueHoursAtLeast);
  if (tiers.length === 0) return;
  const where: FindingDetail = { file: REMINDER_FLOW_FILE, location: `actions.${TIER_ACTION}` };
  const expected = tiers.map((tier) => ({ level: tier.level, hours: tier.overdueHoursAtLeast }));

  if (!ctx.exists(REMINDER_FLOW_FILE)) return; // checkExpectedFlowSet reports the missing flow.
  let flow: Record<string, unknown>;
  try {
    flow = ctx.readJson<Record<string, unknown>>(REMINDER_FLOW_FILE);
  } catch {
    return; // checkFlow reports the parse failure.
  }
  const properties = record(flow['properties']) ?? flow;
  const definition = record(properties['definition']);
  const action = collectActions(record(definition?.['actions']) ?? {}, 'actions').find((candidate) => candidate.name === TIER_ACTION);
  if (action === undefined) {
    out.error('flows.escalationTiers.actionMissing', `DailyReminder has no "${TIER_ACTION}" action, so the escalation tier it sends on is computed somewhere this validator cannot compare with the contract.`, {
      ...where,
      expected: `an action named ${TIER_ACTION}`,
      actual: '(absent)',
    });
    return;
  }

  const expression = typeof action.node['inputs'] === 'string' ? action.node['inputs'] : '';
  const actual: { level: number; hours: number }[] = [];
  for (const match of expression.matchAll(/greaterOrEquals\(\s*outputs\('[^']*'\)\s*,\s*(\d+)\s*\)\s*,\s*(\d+)/g)) {
    actual.push({ level: Number(match[2]), hours: Number(match[1]) });
  }
  // The innermost `else` of the nested if() is the tier an item that is overdue
  // by less than every threshold still gets - the contract's lowest tier.
  const fallback = /,\s*(\d+)\s*\)+\s*$/.exec(expression.trim())?.[1];
  if (actual.length === 0 || fallback === undefined) {
    out.error('flows.escalationTiers.unreadable', `"${TIER_ACTION}" is not the nested greaterOrEquals(...) if() this check knows how to read, so the thresholds it escalates on are no longer compared with escalation.tiers. Update the parser in tools/validate/checks/flows.ts rather than leaving the tiers unpinned.`, {
      ...where,
      expected: 'if(greaterOrEquals(outputs(...), <hours>), <level>, ...)',
      actual: expression || '(inputs is not an expression string)',
    });
    return;
  }
  actual.push({ level: Number(fallback), hours: 0 });
  actual.sort((a, b) => a.hours - b.hours);

  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    out.error('flows.escalationTiers.mismatch', 'The escalation thresholds DailyReminder sends on do not match the contract, so the flow escalates at a different number of overdue hours from every other artifact.', {
      ...where,
      expected: JSON.stringify(expected),
      actual: JSON.stringify(actual),
    });
    return;
  }
  out.note(`escalation tiers: ${expected.map((tier) => `L${tier.level}@${tier.hours}h`).join(', ')} pinned in DailyReminder.`);
}

/**
 * V-3. The expected set of flows, by name.
 */
function checkExpectedFlowSet(ctx: RepoContext, out: Collector, flowFiles: readonly string[]): void {
  const present = new Set(flowFiles.map((file) => file.slice(FLOW_DIR.length)));
  for (const name of EXPECTED_FLOWS) {
    if (present.has(name)) continue;
    out.error('flows.missing', `Flow "${name}" is missing. Every check this validator makes about it stops being made, and the behaviour it implements simply does not happen in the deployed system.`, {
      file: `${FLOW_DIR}${name}`,
      expected: 'the flow definition to exist',
      actual: `${FLOW_DIR} contains ${[...present].join(', ') || '(nothing)'}`,
    });
  }

  // An extra flow is allowed - D-16 requires one - but it has to be written
  // down somewhere a human reads, or a stray definition ships unnoticed.
  const readme = ctx.exists(README_FILE) ? ctx.read(README_FILE) : '';
  for (const name of present) {
    if (EXPECTED_FLOWS.includes(name)) continue;
    if (readme.includes(name)) continue;
    out.error('flows.undocumented', `"${name}" is a flow definition that is neither in this validator's expected set nor documented in ${README_FILE}. Add it to the README's flow table, and to EXPECTED_FLOWS in tools/validate/checks/flows.ts if it is now part of the core set.`, {
      file: `${FLOW_DIR}${name}`,
      actual: name,
    });
  }
  out.note(`flow inventory: ${present.size} definition(s), ${EXPECTED_FLOWS.length} required by name.`);
}

interface FlowCounts {
  readonly actions: number;
  readonly sharePointCalls: number;
  readonly columnRefs: number;
}

function loadDeclaredConnections(ctx: RepoContext, out: Collector): Set<string> {
  if (!ctx.exists(CONNECTIONS_FILE)) {
    out.error('flows.connections.missing', 'connections.reference.json is missing.', { file: CONNECTIONS_FILE });
    return new Set();
  }
  try {
    const parsed = ctx.readJson<{ connectionReferences?: Record<string, unknown> }>(CONNECTIONS_FILE);
    return new Set(Object.keys(parsed.connectionReferences ?? {}));
  } catch (error: unknown) {
    out.error('flows.connections.parse', `connections.reference.json does not parse: ${String(error)}`, { file: CONNECTIONS_FILE });
    return new Set();
  }
}

const EMPTY_COUNTS: FlowCounts = { actions: 0, sharePointCalls: 0, columnRefs: 0 };

function checkFlow(ctx: RepoContext, out: Collector, file: string, declaredGlobally: Set<string>): FlowCounts {
  let flow: Record<string, unknown>;
  try {
    flow = ctx.readJson<Record<string, unknown>>(file);
  } catch (error: unknown) {
    out.error('flows.parse', `Flow does not parse as JSON: ${String(error)}`, { file });
    return EMPTY_COUNTS;
  }

  const properties = record(flow['properties']) ?? flow;
  const definition = record(properties['definition']);
  if (definition === undefined) {
    out.error('flows.noDefinition', 'Flow has no properties.definition block.', { file });
    return EMPTY_COUNTS;
  }
  const flowConnections = new Set(Object.keys(record(properties['connectionReferences']) ?? {}));
  const parameters = record(definition['parameters']) ?? {};

  const actions = collectActions(record(definition['actions']) ?? {}, 'actions');
  const triggers = record(definition['triggers']) ?? {};

  checkDuplicateNames(out, file, actions);
  checkRunAfter(out, file, actions);
  checkConnections(out, file, [...actions.map((action) => action.node), ...Object.values(triggers)], flowConnections, declaredGlobally);
  const sharePoint = checkSharePointReferences(ctx, out, file, actions, parameters);
  checkRecurrence(ctx, out, file, triggers);
  checkApprovalTimeout(ctx, out, file, actions, parameters);
  checkTriggerAuthorisation(out, file, triggers, actions, properties);
  checkInjectionSinks(out, file, actions);
  checkPersonRendering(ctx, out, file, actions, parameters);
  checkQueryLimits(ctx, out, file, actions);
  return { actions: actions.length, ...sharePoint };
}

/* ------------------------------------------------------------- traversal */

function collectActions(container: Record<string, unknown>, path: string, parent: string | null = null): FlowAction[] {
  const siblings = Object.keys(container);
  const found: FlowAction[] = [];
  for (const [name, raw] of Object.entries(container)) {
    const node = record(raw);
    if (node === undefined) continue;
    found.push({ name, node, siblings, path: `${path}.${name}`, parent });
    for (const [childPath, child] of childActionContainers(node, `${path}.${name}`)) {
      found.push(...collectActions(child, childPath, name));
    }
  }
  return found;
}

/* ------------------------------------------------------- ordering analysis */

/**
 * The chain of enclosing scopes for an action, innermost first.
 *
 * Two actions in different scopes are ordered by the order of the scopes that
 * contain them, so "does A happen after B" has to be asked at every level.
 */
function scopeChain(action: FlowAction, byName: Map<string, FlowAction>): string[] {
  const chain: string[] = [action.name];
  let cursor: string | null = action.parent;
  const guard = new Set<string>([action.name]);
  while (cursor !== null && !guard.has(cursor)) {
    guard.add(cursor);
    chain.push(cursor);
    cursor = byName.get(cursor)?.parent ?? null;
  }
  return chain;
}

/** Every action that must complete before `name` starts, within its own scope. */
function runAfterClosure(name: string, byName: Map<string, FlowAction>): Set<string> {
  const seen = new Set<string>();
  const queue = [name];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;
    const runAfter = record(byName.get(current)?.node['runAfter']);
    for (const dependency of Object.keys(runAfter ?? {})) {
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      queue.push(dependency);
    }
  }
  return seen;
}

/** True when `later` cannot start until `earlier` has finished. */
function happensAfter(later: FlowAction, earlier: FlowAction, byName: Map<string, FlowAction>): boolean {
  const earlierChain = new Set(scopeChain(earlier, byName));
  for (const step of scopeChain(later, byName)) {
    for (const ancestor of runAfterClosure(step, byName)) {
      if (earlierChain.has(ancestor)) return true;
    }
  }
  return false;
}

function childActionContainers(node: Record<string, unknown>, path: string): [string, Record<string, unknown>][] {
  const found: [string, Record<string, unknown>][] = [];
  const push = (key: string, value: unknown): void => {
    const nested = record(value);
    if (nested !== undefined) found.push([`${path}.${key}`, nested]);
  };
  push('actions', node['actions']);
  const elseBranch = record(node['else']);
  if (elseBranch !== undefined) push('else.actions', elseBranch['actions']);
  const cases = record(node['cases']);
  if (cases !== undefined) {
    for (const [caseName, caseNode] of Object.entries(cases)) {
      const inner = record(caseNode);
      if (inner !== undefined) push(`cases.${caseName}.actions`, inner['actions']);
    }
  }
  const defaultCase = record(node['default']);
  if (defaultCase !== undefined) push('default.actions', defaultCase['actions']);
  return found;
}

/* --------------------------------------------------------------- checks */

function checkDuplicateNames(out: Collector, file: string, actions: readonly FlowAction[]): void {
  const seen = new Map<string, string>();
  for (const action of actions) {
    const previous = seen.get(action.name);
    if (previous !== undefined) {
      out.error('flows.duplicateAction', `Action name "${action.name}" is used twice; Logic Apps requires action names to be unique across a whole definition.`, {
        file,
        location: action.path,
        expected: 'a unique action name',
        actual: `also declared at ${previous}`,
      });
    } else {
      seen.set(action.name, action.path);
    }
  }
}

function checkRunAfter(out: Collector, file: string, actions: readonly FlowAction[]): void {
  for (const action of actions) {
    const runAfter = record(action.node['runAfter']);
    if (runAfter === undefined) {
      out.error('flows.runAfter.missing', `Action "${action.name}" declares no runAfter; Logic Apps requires one on every action (use {} for the first action in a scope).`, {
        file,
        location: action.path,
      });
      continue;
    }
    for (const dependency of Object.keys(runAfter)) {
      if (!action.siblings.includes(dependency)) {
        out.error('flows.runAfter.unresolved', `Action "${action.name}" runs after "${dependency}", which is not a sibling action in the same scope.`, {
          file,
          location: action.path,
          expected: `one of ${action.siblings.join(', ')}`,
          actual: dependency,
        });
      }
      if (dependency === action.name) {
        out.error('flows.runAfter.self', `Action "${action.name}" runs after itself.`, { file, location: action.path });
      }
    }
  }
}

function checkConnections(
  out: Collector,
  file: string,
  nodes: readonly unknown[],
  flowConnections: Set<string>,
  declaredGlobally: Set<string>,
): void {
  const used = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    const node = record(value);
    if (node === undefined) return;
    const host = record(node['host']);
    const connectionName = host?.['connectionName'];
    if (typeof connectionName === 'string') used.add(connectionName);
    for (const child of Object.values(node)) visit(child);
  };
  for (const node of nodes) visit(node);

  for (const name of used) {
    if (!flowConnections.has(name)) {
      out.error('flows.connection.undeclared', `Connection "${name}" is used but not declared in this flow's properties.connectionReferences.`, {
        file,
        expected: `a connectionReferences entry for ${name}`,
        actual: `declared: ${[...flowConnections].join(', ') || '(none)'}`,
      });
    }
    if (!declaredGlobally.has(name)) {
      out.error('flows.connection.unknown', `Connection "${name}" is not declared in connections.reference.json.`, {
        file,
        expected: `a connectionReferences entry in ${CONNECTIONS_FILE}`,
        actual: `known: ${[...declaredGlobally].join(', ') || '(none)'}`,
      });
    }
  }
  for (const name of flowConnections) {
    if (!used.has(name)) {
      out.warn('flows.connection.unused', `Connection "${name}" is declared but never used by any action or trigger.`, { file });
    }
  }
}

function checkSharePointReferences(
  ctx: RepoContext,
  out: Collector,
  file: string,
  actions: readonly FlowAction[],
  parameters: Record<string, unknown>,
): { sharePointCalls: number; columnRefs: number } {
  let sharePointCalls = 0;
  let columnRefs = 0;
  for (const action of actions) {
    const inputs = record(action.node['inputs']);
    const host = record(inputs?.['host']);
    if (host?.['connectionName'] !== 'shared_sharepointonline') continue;
    sharePointCalls += 1;

    const params = record(inputs?.['parameters']);
    if (params === undefined) continue;

    const tableRaw = params['table'];
    const table = typeof tableRaw === 'string' ? resolveParameter(tableRaw, parameters) : undefined;
    const list = table === undefined ? undefined : ctx.listByTitle(table);
    const where: FindingDetail = { file, location: action.path };

    if (table !== undefined && list === undefined) {
      out.error('flows.sharepoint.unknownList', `Action "${action.name}" addresses SharePoint list "${table}", which is not a contract list or library.`, {
        ...where,
        expected: ctx.allLists().map((entry) => entry.list.title).join(' | '),
        actual: table,
      });
      continue;
    }
    if (list === undefined) continue;

    for (const [key, value] of Object.entries(params)) {
      if (key.startsWith('item/')) {
        const token = key.slice('item/'.length);
        columnRefs += 1;
        checkColumnToken(ctx, out, list, token, `${action.name}: write body key "${key}"`, where);
        checkChoiceLiteral(ctx, out, list, token, value, `${action.name}: write body "${key}"`, where);
      } else if (key === '$filter' || key === '$orderby' || key === '$select') {
        if (typeof value !== 'string') continue;
        for (const token of odataFieldTokens(key, value)) {
          columnRefs += 1;
          checkColumnToken(ctx, out, list, token, `${action.name}: ${key} field "${token}"`, where);
        }
        for (const [column, literal] of odataChoiceLiterals(value)) {
          checkChoiceLiteral(ctx, out, list, column, literal, `${action.name}: ${key} literal`, where);
        }
      }
    }
  }
  return { sharePointCalls, columnRefs };
}

/**
 * Strips the decorations the SharePoint connector adds to an internal name:
 * `/Value` and `#Odata...` on Choice, `Claims`/`Email`/`DisplayName` on Person,
 * and the `Id` suffix on Lookup and Person.
 */
function baseColumnName(token: string): string {
  let name = token.split('/')[0] ?? token;
  name = name.split('#')[0] ?? name;
  for (const suffix of ['Claims', 'DisplayName', 'Email', 'Picture', 'Department', 'JobTitle', 'Id']) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      return name.slice(0, name.length - suffix.length);
    }
  }
  return name;
}

function checkColumnToken(
  ctx: RepoContext,
  out: Collector,
  list: ContractList,
  token: string,
  what: string,
  where: FindingDetail,
): void {
  const raw = token.split('/')[0] ?? token;
  if (SHAREPOINT_SYSTEM_FIELDS.includes(raw)) return;
  const name = baseColumnName(token);
  if (SHAREPOINT_SYSTEM_FIELDS.includes(name)) return;
  if (ctx.columnOf(list, raw) !== undefined) return;
  if (ctx.columnOf(list, name) !== undefined) return;
  out.error('flows.sharepoint.unknownColumn', `${what} is not a column of "${list.title}".`, {
    ...where,
    expected: `one of ${list.columns.map((column) => column.name).join(', ')}`,
    actual: `${token} (base name "${name}")`,
  });
}

function checkChoiceLiteral(
  ctx: RepoContext,
  out: Collector,
  list: ContractList,
  token: string,
  value: unknown,
  what: string,
  where: FindingDetail,
): void {
  const name = baseColumnName(token);
  if (!CHOICE_COLUMNS.includes(name)) return;
  const column = ctx.columnOf(list, name);
  const choices = column?.choices;
  if (choices === undefined) return;
  if (typeof value !== 'string') return;
  // Only literals - anything containing an expression is resolved at runtime.
  if (value.includes('@{') || value.startsWith('@')) return;
  if (value.trim() === '') return;
  if (!choices.includes(value)) {
    out.error('flows.sharepoint.badChoice', `${what} assigns "${value}" to ${list.key}.${name}, which is not a legal choice.`, {
      ...where,
      expected: choices.join(' | '),
      actual: value,
    });
  }
}

/** Field tokens named in an OData `$filter`, `$orderby` or `$select`. */
function odataFieldTokens(kind: string, expression: string): string[] {
  // Blank out embedded flow expressions and string literals so their contents
  // are never mistaken for a field name.
  const masked = expression.replace(/@\{[^}]*\}/g, ' ').replace(/'[^']*'/g, "''");
  if (kind === '$select') {
    return masked.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  }
  if (kind === '$orderby') {
    return masked
      .split(',')
      .map((part) => part.trim().replace(/\s+(asc|desc)$/i, '').trim())
      .filter((part) => part.length > 0);
  }
  const reserved = new Set([
    'and', 'or', 'not', 'eq', 'ne', 'gt', 'ge', 'lt', 'le',
    'startswith', 'substringof', 'endswith', 'contains', 'datetime', 'true', 'false', 'null',
  ]);
  const tokens: string[] = [];
  for (const match of masked.matchAll(/[A-Za-z_][A-Za-z0-9_/#]*/g)) {
    const token = match[0];
    if (reserved.has(token.toLowerCase())) continue;
    tokens.push(token);
  }
  return tokens;
}

/** `Status ne 'Approved'` -> `['Status', 'Approved']`. */
function odataChoiceLiterals(expression: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const match of expression.matchAll(/([A-Za-z_][A-Za-z0-9_/#]*)\s+(?:eq|ne)\s+'([^']*)'/g)) {
    const column = match[1];
    const literal = match[2];
    if (column !== undefined && literal !== undefined) pairs.push([column, literal]);
  }
  return pairs;
}

function checkRecurrence(ctx: RepoContext, out: Collector, file: string, triggers: Record<string, unknown>): void {
  const cron = ctx.contract.escalation.scheduleCron;
  const parts = cron.trim().split(/\s+/);
  const expectedMinute = parts[0];
  const expectedHour = parts[1];
  const expectedZone = IANA_TO_WINDOWS_TIMEZONE[ctx.contract.escalation.timezone];

  for (const [name, raw] of Object.entries(triggers)) {
    const node = record(raw);
    if (node?.['type'] !== 'Recurrence') continue;
    const recurrence = record(node['recurrence']);
    if (recurrence === undefined) continue;
    const zone = recurrence['timeZone'];
    const where: FindingDetail = { file, location: `triggers.${name}` };

    if (expectedZone === undefined) {
      // Downgrading this to a warning disables the DST check - which is the
      // entire reason escalation.scheduleNote exists - by the simple act of
      // changing the contract timezone to something the table does not know.
      out.error('flows.recurrence.unknownZone', `The contract timezone "${ctx.contract.escalation.timezone}" has no Windows equivalent in IANA_TO_WINDOWS_TIMEZONE, so the recurrence timeZone cannot be verified and the daylight-saving drift the contract's escalation.scheduleNote warns about would go unchecked. Add the mapping to tools/validate/contract-types.ts.`, {
        ...where,
        expected: `a IANA_TO_WINDOWS_TIMEZONE entry for ${ctx.contract.escalation.timezone}`,
        actual: '(absent)',
      });
    } else if (zone !== expectedZone) {
      out.error('flows.recurrence.timeZone', `Recurrence trigger "${name}" does not use the contract timezone. A raw UTC schedule drifts by an hour across daylight saving.`, {
        ...where,
        expected: `${expectedZone} (contract escalation.timezone = ${ctx.contract.escalation.timezone})`,
        actual: String(zone ?? '(absent)'),
      });
    }

    // Only the flow whose schedule the contract pins (the daily reminder) has
    // to sit on the cron hour. Other scheduled flows deliberately offset.
    if (!/reminder/i.test(name) && !/reminder/i.test(file)) continue;
    const schedule = record(recurrence['schedule']);
    const hours = (schedule?.['hours'] ?? []) as unknown[];
    const minutes = (schedule?.['minutes'] ?? []) as unknown[];
    const actualHour = hours.map((value) => String(value)).join(',');
    const actualMinute = minutes.map((value) => String(value)).join(',');
    if (actualHour !== expectedHour) {
      out.error('flows.recurrence.hour', `Recurrence trigger "${name}" does not run at the hour the contract's escalation.scheduleCron specifies.`, {
        ...where,
        expected: `hour ${String(expectedHour)} (cron "${cron}")`,
        actual: `hour ${actualHour || '(absent)'}`,
      });
    }
    if (actualMinute !== expectedMinute) {
      out.error('flows.recurrence.minute', `Recurrence trigger "${name}" does not run at the minute the contract's escalation.scheduleCron specifies.`, {
        ...where,
        expected: `minute ${String(expectedMinute)} (cron "${cron}")`,
        actual: `minute ${actualMinute || '(absent)'}`,
      });
    }
  }
}

function checkApprovalTimeout(
  ctx: RepoContext,
  out: Collector,
  file: string,
  actions: readonly FlowAction[],
  parameters: Record<string, unknown>,
): void {
  const hasApproval = actions.some((action) => {
    const host = record(record(action.node['inputs'])?.['host']);
    return host?.['connectionName'] === 'shared_approvals';
  });
  if (!hasApproval) return;

  const expectedIso = ctx.contract.approvalFlow.timeoutIso8601;
  const expectedHours = ctx.contract.approvalFlow.timeoutHours;
  let found = 0;

  for (const action of actions) {
    const node = action.node;
    const inputs = record(node['inputs']);
    if (node['type'] === 'Wait') {
      const interval = record(inputs?.['interval']);
      if (interval === undefined) continue;
      const unit = String(interval['unit'] ?? '');
      const countRaw = interval['count'];
      const count = typeof countRaw === 'string' ? resolveParameter(countRaw, parameters) : String(countRaw ?? '');
      const iso = toIso(unit, count);
      found += 1;
      if (iso !== expectedIso) {
        out.error('flows.approval.timeout', `Approval wait "${action.name}" does not implement the contract approval timeout.`, {
          file,
          location: action.path,
          expected: `${expectedIso} (${expectedHours} hours)`,
          actual: iso ?? `count=${String(count)} unit=${unit}`,
        });
      }
    }
    const limit = record(node['limit']);
    if (limit !== undefined && typeof limit['timeout'] === 'string') {
      found += 1;
      if (limit['timeout'] !== expectedIso) {
        out.error('flows.approval.timeout', `Action "${action.name}" declares a timeout that does not match the contract approval timeout.`, {
          file,
          location: action.path,
          expected: expectedIso,
          actual: String(limit['timeout']),
        });
      }
    }
  }

  if (found === 0) {
    out.error('flows.approval.noTimeout', 'The flow starts an approval but declares no timeout; the contract requires one.', {
      file,
      expected: `a Wait or limit.timeout of ${expectedIso}`,
      actual: '(none found)',
    });
  }
}

function toIso(unit: string, count: string | undefined): string | undefined {
  if (count === undefined) return undefined;
  const value = Number(count);
  if (!Number.isFinite(value)) return undefined;
  switch (unit.toLowerCase()) {
    case 'second':
      return `PT${value}S`;
    case 'minute':
      return `PT${value}M`;
    case 'hour':
      return `PT${value}H`;
    case 'day':
      return `P${value}D`;
    default:
      return undefined;
  }
}

/** Resolves `@parameters('x')` against the definition's parameter defaults. */
function resolveParameter(expression: string, parameters: Record<string, unknown>): string {
  const match = expression.trim().match(/^@\{?parameters\('([^']+)'\)\}?$/);
  if (match === null) return expression;
  const name = match[1];
  if (name === undefined) return expression;
  const parameter = record(parameters[name]);
  const value = parameter?.['defaultValue'];
  return value === undefined || value === null ? expression : String(value);
}

function checkAdaptiveCards(ctx: RepoContext, out: Collector, flowFiles: readonly string[]): void {
  const cards = ctx.glob(CARDS_DIR, '.json');
  if (cards.length === 0) {
    // Every escalation tier in the contract declares a teamsAdaptiveCard
    // channel. No cards means those tiers notify nobody, which is a defect and
    // not a style preference.
    out.error('flows.cards.none', `No adaptive card templates were found, but ${ctx.contract.escalation.tiers.filter((tier) => tier.channels.includes('teamsAdaptiveCard')).length} escalation tier(s) declare a teamsAdaptiveCard channel.`, {
      file: CARDS_DIR,
      expected: EXPECTED_CARDS.join(', '),
      actual: '(none)',
    });
    return;
  }

  const present = new Set(cards.map((file) => file.slice(CARDS_DIR.length)));
  for (const name of EXPECTED_CARDS) {
    if (present.has(name)) continue;
    out.error('flows.cards.missing', `Adaptive card "${name}" is missing. The notification it renders has no template, and every structural assertion about it stops being made.`, {
      file: `${CARDS_DIR}${name}`,
      expected: 'the card template to exist',
      actual: `${CARDS_DIR} contains ${[...present].join(', ') || '(nothing)'}`,
    });
  }

  // A card nobody sends is dead weight that still passes every structural
  // check; a card sent by a flow that does not exist is worse.
  const flowText = flowFiles.map((file) => ctx.read(file)).join('\n');
  for (const name of present) {
    if (flowText.includes(name)) continue;
    out.error('flows.cards.unreferenced', `Adaptive card "${name}" is not named by any flow definition. Either a flow stopped sending it, or the card is a copy nothing maintains.`, {
      file: `${CARDS_DIR}${name}`,
      expected: 'a reference from at least one *.flow.json',
      actual: '(none)',
    });
  }

  for (const file of cards) {
    let card: Record<string, unknown>;
    try {
      card = ctx.readJson<Record<string, unknown>>(file);
    } catch (error: unknown) {
      out.error('flows.cards.parse', `Adaptive card does not parse as JSON: ${String(error)}`, { file });
      continue;
    }
    if (card['type'] !== 'AdaptiveCard') {
      out.error('flows.cards.type', 'Adaptive card does not declare type "AdaptiveCard".', {
        file,
        expected: 'AdaptiveCard',
        actual: String(card['type'] ?? '(absent)'),
      });
    }
    const version = card['version'];
    const numeric = Number(version);
    if (typeof version !== 'string' || !Number.isFinite(numeric)) {
      out.error('flows.cards.version', 'Adaptive card declares no parseable version.', {
        file,
        expected: `a version string <= ${MAX_TEAMS_CARD_VERSION}`,
        actual: String(version ?? '(absent)'),
      });
    } else if (numeric > MAX_TEAMS_CARD_VERSION) {
      out.error('flows.cards.versionTooHigh', 'Adaptive card version is higher than Microsoft Teams supports; the card would fail to render.', {
        file,
        expected: `<= ${MAX_TEAMS_CARD_VERSION}`,
        actual: version,
      });
    }
    if (!Array.isArray(card['body'])) {
      out.error('flows.cards.body', 'Adaptive card has no `body` array.', { file, expected: 'body: []', actual: typeof card['body'] });
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/* ==========================================================================
 * Runtime-semantics parity: the defect classes the first review did not catch.
 * ========================================================================== */

/**
 * An index of one flow, good enough to follow a value backwards.
 *
 * A sink almost never interpolates a column directly. It interpolates
 * `outputs('Compose_x')`, which interpolates `variables('y')`, which was set
 * from the trigger body. Asking "does this expression mention DocumentName"
 * of the sink alone answers no every time.
 */
interface FlowIndex {
  readonly byName: Map<string, FlowAction>;
  /** Action name -> the serialised text of its inputs. */
  readonly outputsOf: Map<string, string>;
  /** Variable name -> the serialised inputs of every action that writes it. */
  readonly variablesOf: Map<string, string>;
}

function buildIndex(actions: readonly FlowAction[]): FlowIndex {
  const byName = new Map<string, FlowAction>();
  const outputsOf = new Map<string, string>();
  const variablesOf = new Map<string, string>();

  for (const action of actions) {
    byName.set(action.name, action);
    const inputs = action.node['inputs'];
    const text = inputs === undefined ? '' : JSON.stringify(inputs);
    outputsOf.set(action.name, text);

    const type = String(action.node['type'] ?? '');
    if (!/^(InitializeVariable|SetVariable|AppendToStringVariable|AppendToArrayVariable|IncrementVariable)$/i.test(type)) continue;
    const node = record(inputs);
    const declared = Array.isArray(node?.['variables']) ? (node?.['variables'] as unknown[]) : [];
    const writes: [string, string][] = [];
    for (const entry of declared) {
      const variable = record(entry);
      const variableName = variable?.['name'];
      if (typeof variableName !== 'string') continue;
      writes.push([variableName, JSON.stringify(variable?.['value'] ?? '')]);
    }
    if (typeof node?.['name'] === 'string') {
      writes.push([node['name'], JSON.stringify(node['value'] ?? '')]);
    }
    for (const [name, value] of writes) {
      variablesOf.set(name, `${variablesOf.get(name) ?? ''} ${value}`);
    }
  }
  return { byName, outputsOf, variablesOf };
}

/** Names of the actions and variables an expression reads from. */
function referencedSources(expression: string): { actions: string[]; variables: string[] } {
  const actions: string[] = [];
  const variables: string[] = [];
  for (const match of expression.matchAll(/\b(?:outputs|body|actions)\(\s*'([^']+)'\s*\)/g)) {
    const name = match[1];
    if (name !== undefined) actions.push(name);
  }
  for (const match of expression.matchAll(/\bvariables\(\s*'([^']+)'\s*\)/g)) {
    const name = match[1];
    if (name !== undefined) variables.push(name);
  }
  return { actions, variables };
}

/** Every string value stored under `key` anywhere in a JSON value. */
function findKeyValues(node: unknown, key: string): string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    const object = record(value);
    if (object === undefined) return;
    for (const [name, child] of Object.entries(object)) {
      if (name === key && typeof child === 'string') found.push(child);
      visit(child);
    }
  };
  visit(node);
  return found;
}

/**
 * What `<source>?['prop']` actually reads.
 *
 * Resolving the whole of the producing action instead would sweep in every
 * column its projection mentions, so `length(body('Filter_items'))` would look
 * like it carried a document name. Following the single property keeps the
 * question honest: what does THIS interpolation put on screen?
 */
function resolveProperty(source: string, property: string, index: FlowIndex, depth: number, seen: Set<string>): string {
  const key = `p:${source}.${property}`;
  if (depth > 6 || seen.has(key)) return '';
  seen.add(key);
  const action = index.byName.get(source);
  if (action === undefined) return '';

  const direct = findKeyValues(action.node['inputs'], property);
  if (direct.length > 0) {
    return direct.map((value) => `${value} ${resolveExpression(value, index, depth + 1, seen)}`).join(' ');
  }
  // A Foreach or a Query does not hold the property itself; it iterates or
  // filters a collection some other action produced.
  const upstream = [
    typeof action.node['foreach'] === 'string' ? action.node['foreach'] : '',
    typeof record(action.node['inputs'])?.['from'] === 'string' ? String(record(action.node['inputs'])?.['from']) : '',
  ].join(' ');
  let text = '';
  for (const name of referencedSources(upstream).actions) {
    text += ` ${resolveProperty(name, property, index, depth + 1, seen)}`;
  }
  return text;
}

/**
 * The expression plus the values it actually reads.
 *
 * A bare `outputs('X')` is inlined only when X composes a scalar: a reference to
 * a whole record or collection cannot put user text on screen by itself, and
 * inlining it would attribute every column in the projection to this one
 * interpolation.
 */
function resolveExpression(expression: string, index: FlowIndex, depth = 0, seen = new Set<string>()): string {
  if (depth > 6) return expression;
  let text = expression;

  // 1. Property accesses: `first(body('Select_x'))?['documentName']`.
  for (const match of expression.matchAll(/\?\s*\[\s*'([^']+)'\s*\]/g)) {
    const property = match[1];
    const at = match.index;
    if (property === undefined || at === undefined) continue;
    const before = expression.slice(0, at);
    const sources = [...before.matchAll(/\b(?:outputs|body|items|actions)\(\s*'([^']+)'\s*\)/g)];
    const source = sources[sources.length - 1]?.[1];
    if (source === undefined) continue;
    text += ` /*${source}.${property}*/ ${resolveProperty(source, property, index, depth + 1, seen)}`;
  }

  // 2. Bare scalar composes.
  for (const name of referencedSources(expression).actions) {
    const key = `a:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const inputs = index.byName.get(name)?.node['inputs'];
    if (typeof inputs !== 'string') continue;
    text += ` /*${name}*/ ${resolveExpression(inputs, index, depth + 1, seen)}`;
  }

  // 3. Variables carry whatever was written into them.
  for (const name of referencedSources(expression).variables) {
    const key = `v:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const written = index.variablesOf.get(name);
    if (written === undefined) continue;
    text += ` /*${name}*/ ${resolveExpression(written, index, depth + 1, seen)}`;
  }
  return text;
}

/**
 * Does the resolution chain pass through something that neutralises the value?
 *
 * Four shapes count, and all four appear in this repository:
 *   - a platform encoder (`encodeUriComponent`);
 *   - an action or property whose name says what it is (`..._html`,
 *     `..._markdown`, `...Encoded`);
 *   - a chain of four or more nested `replace()` calls, which is what a
 *     hand-rolled Markdown escaper looks like;
 *   - for a LINK only, a `startsWith()` allowlist that degrades an unrecognised
 *     URL to a known-good one. That neutralises a link without encoding it.
 */
function passesThroughEncoder(expression: string, sources: readonly string[]): boolean {
  if (ENCODING_FUNCTIONS.some((fn) => expression.includes(fn))) return true;
  if (ENCODING_PATTERN.test(expression)) return true;

  const escapedName = new RegExp(`(?:${ENCODED_VARIANT_SUFFIXES.join('|')})$`, 'i');
  const { actions, variables } = referencedSources(expression);
  for (const name of [...actions, ...variables]) {
    if (ENCODING_PATTERN.test(name) || escapedName.test(name)) return true;
  }

  const replaceCalls = expression.match(/\breplace\s*\(/g)?.length ?? 0;
  if (replaceCalls >= 4) return true;

  const linkOnly = sources.length > 0 && sources.every((token) => token.includes('link'));
  if (linkOnly && /\bstartsWith\s*\(/.test(expression)) return true;

  return false;
}

/**
 * Which user-controlled values an expression actually renders.
 *
 * A token is not counted when the same expression also reads its escaped
 * variant - `sectionMarkdown` alongside `section` - because that is the shape of
 * `if(empty(item()?['section']), 'no section', item()?['sectionMarkdown'])`,
 * where the raw value is a predicate and the escaped one is what reaches the
 * screen. Flagging that would train people to ignore the rule.
 */
function injectionSources(expression: string): string[] {
  const lowered = expression.toLowerCase();
  const found = new Set<string>();
  for (const token of INJECTION_SOURCE_TOKENS) {
    const raw = new RegExp(`(?<![a-z0-9_])${token}(?![a-z0-9_])`);
    if (!raw.test(lowered)) continue;
    const escaped = new RegExp(`(?<![a-z0-9_])${token}(?:${ENCODED_VARIANT_SUFFIXES.join('|')})(?![a-z0-9_])`);
    if (escaped.test(lowered)) continue;
    found.add(token);
  }
  return [...found];
}

/** Every `@{...}` interpolation in a string, plus a whole-string `@...` expression. */
function interpolations(value: string): string[] {
  const found = [...value.matchAll(/@\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)]
    .map((match) => match[1] ?? '')
    .filter((entry) => entry.length > 0);
  if (found.length === 0 && value.startsWith('@') && !value.startsWith('@@')) found.push(value.slice(1));
  return found;
}

/**
 * D-16 / security H1, M7. Stored injection into a rendered surface.
 *
 * Two sinks matter. An HTML mail body renders whatever the document author typed
 * into DocumentName, and Teams renders an Adaptive Card `TextBlock.text` as
 * Markdown - so a link, an image, or a spoofed instruction in a document title
 * arrives in the director's client looking like it came from the system.
 */
function checkInjectionSinks(out: Collector, file: string, actions: readonly FlowAction[]): void {
  const index = buildIndex(actions);

  const sinks: { value: string; location: string; kind: string }[] = [];
  for (const action of actions) {
    const inputs = record(action.node['inputs']);
    const params = record(inputs?.['parameters']);
    if (params !== undefined) {
      for (const [key, value] of Object.entries(params)) {
        if (typeof value !== 'string') continue;
        if (/emailMessage\/Body$|^body$|messageBody$|\/Body$/i.test(key)) {
          sinks.push({ value, location: `${action.path} ${key}`, kind: 'an HTML mail or Teams message body' });
        }
      }
    }
    // Adaptive card bodies are built inside Compose actions; a TextBlock is
    // located by its own `type`, wherever in the tree it sits.
    collectTextBlocks(action.node['inputs'], `${action.path} inputs`, sinks);
  }

  for (const sink of sinks) {
    for (const expression of interpolations(sink.value)) {
      const resolved = resolveExpression(expression, index);
      const sources = injectionSources(resolved);
      if (sources.length === 0) continue;
      if (passesThroughEncoder(resolved, sources)) continue;
      out.error('flows.injection.unencoded', `A user-controlled value (${sources.join(', ')}) is interpolated into ${sink.kind} without passing through an encoding or escaping step. The person who names a document therefore controls what the recipient's client renders.`, {
        file,
        location: sink.location,
        expected: 'the value routed through a Compose whose name says it encodes or escapes, or through encodeUriComponent()',
        actual: expression.replace(/\s+/g, ' ').trim().slice(0, 160),
      });
    }
  }
}

function collectTextBlocks(node: unknown, path: string, sinks: { value: string; location: string; kind: string }[]): void {
  if (Array.isArray(node)) {
    for (const [index, entry] of node.entries()) collectTextBlocks(entry, `${path}[${index}]`, sinks);
    return;
  }
  const object = record(node);
  if (object === undefined) return;
  if (object['type'] === 'TextBlock' && typeof object['text'] === 'string') {
    sinks.push({ value: object['text'], location: `${path} TextBlock.text`, kind: 'an Adaptive Card TextBlock, which Teams renders as Markdown' });
  }
  // FactSet values render the same way.
  if (typeof object['value'] === 'string' && typeof object['title'] === 'string') {
    sinks.push({ value: object['value'], location: `${path} Fact.value`, kind: 'an Adaptive Card fact value, which Teams renders as Markdown' });
  }
  for (const [key, value] of Object.entries(object)) collectTextBlocks(value, `${path}.${key}`, sinks);
}

/**
 * An HTTP-triggered flow is a public endpoint until something says otherwise.
 *
 * Either the trigger declares an authentication policy, or the definition itself
 * gates every side effect behind a caller-identity check. "The SAS URL is
 * secret" is not an authorisation model: the URL travels in flow definitions,
 * run history and support tickets.
 */
function checkTriggerAuthorisation(
  out: Collector,
  file: string,
  triggers: Record<string, unknown>,
  actions: readonly FlowAction[],
  properties: Record<string, unknown>,
): void {
  const index = buildIndex(actions);

  for (const [name, raw] of Object.entries(triggers)) {
    const node = record(raw);
    if (node === undefined) continue;
    const type = String(node['type'] ?? '');
    const kind = String(node['kind'] ?? '');
    if (!/^(Request|Http)$/i.test(type) && !/^Http$/i.test(kind)) continue;

    const where: FindingDetail = { file, location: `triggers.${name}` };
    const serialised = JSON.stringify(node);

    // (a) a declared policy on the trigger or the flow.
    const hasPolicy =
      /openAuthenticationPolicies|OpenAuthenticationPolicy/.test(serialised) ||
      record(record(node['inputs'])?.['authentication']) !== undefined ||
      (typeof properties['flowTriggerAuthorizationType'] === 'string' &&
        properties['flowTriggerAuthorizationType'] !== 'Anyone');

    // (b) an explicit caller check in the definition that every side effect
    //     waits for. A gate that runs in parallel with the send is not a gate.
    const gates = actions.filter((action) => {
      const text = `${action.name} ${index.outputsOf.get(action.name) ?? ''} ${JSON.stringify(action.node['expression'] ?? '')}`;
      return CALLER_CLAIM_PATTERN.test(text);
    });
    const refusals = actions.filter((action) => String(action.node['type'] ?? '') === 'Terminate' || /unauthori[sz]ed|forbidden/i.test(action.name));
    const hasGate = gates.length > 0 && refusals.length > 0;

    if (!hasPolicy && !hasGate) {
      out.error('flows.trigger.unauthenticated', `The ${type} trigger "${name}" declares no caller authorisation. Anyone holding the endpoint URL can invoke it, and this flow sends messages and mail as the service account.`, {
        ...where,
        expected: 'an Entra authentication policy on the trigger, or a caller-identity check in the definition that every outbound action runs after',
        actual: 'neither',
      });
      continue;
    }
    if (hasPolicy) continue;

    // The gate exists. Prove nothing escapes it.
    const notifying = actions.filter((action) => {
      const host = record(record(action.node['inputs'])?.['host']);
      const connection = host?.['connectionName'];
      return typeof connection === 'string' && NOTIFYING_CONNECTIONS.includes(connection);
    });
    let ungated = 0;
    for (const action of notifying) {
      if (gates.some((gate) => happensAfter(action, gate, index.byName))) continue;
      ungated += 1;
      out.error('flows.trigger.gateBypassed', `Action "${action.name}" sends a notification but does not run after the caller-authorisation check, so an unauthorised request still reaches a person.`, {
        file,
        location: action.path,
        expected: `a runAfter chain leading back to ${gates.map((gate) => gate.name).join(' or ')}`,
        actual: 'runs independently of the caller check',
      });
    }
    if (ungated === 0) {
      out.note(`${file.slice(FLOW_DIR.length)}: ${type} trigger "${name}" gates ${notifying.length} outbound action(s) behind an explicit caller-identity check.`);
    }
  }
}

/** R-M10. A query that asks for more than a view can serve truncates silently. */
function checkQueryLimits(ctx: RepoContext, out: Collector, file: string, actions: readonly FlowAction[]): void {
  const threshold = ctx.contract.limits.sharePointViewThreshold;
  for (const action of actions) {
    const inputs = record(action.node['inputs']);
    const params = record(inputs?.['parameters']);
    const paginationPolicy = record(record(action.node['runtimeConfiguration'])?.['paginationPolicy']);
    const candidates: [string, unknown][] = [
      ['$top', params?.['$top']],
      ['minimumItemCount', paginationPolicy?.['minimumItemCount']],
    ];
    for (const [label, value] of candidates) {
      const numeric = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(numeric)) continue;
      if (numeric < threshold) continue;
      out.error('flows.query.overThreshold', `Action "${action.name}" requests ${label}=${numeric}, at or above the ${threshold}-item SharePoint threshold. Past it the query returns a truncated page with no error, so the flow acts on part of the list and reports success.`, {
        file,
        location: action.path,
        expected: `${label} < ${threshold}, with pagination or a bounded filter`,
        actual: `${label} = ${numeric}`,
      });
    }
  }
}

/* ------------------------------------------------------ cross-flow parity */

/**
 * `auditing.personRendering` - the engine side.
 *
 * The flows are compared with `renderPerson`, so if that stops returning the UPN
 * the comparison is against a moved target and every flow becomes "correct".
 */
function checkEngineRenderPerson(ctx: RepoContext, out: Collector): void {
  if (ctx.contract.auditing?.personRendering !== 'upn') return;
  if (!ctx.exists(ENGINE_TYPES_FILE)) return;
  const engine = ctx.read(ENGINE_TYPES_FILE);
  const renderPerson = /export function renderPerson[\s\S]{0,400}?\n}/.exec(engine)?.[0] ?? '';
  if (renderPerson.length === 0) {
    out.error('flows.personRendering.engineMissing', 'engine/src/types.ts no longer exports renderPerson(). The flows are checked against it, so nothing now defines how a person is recorded.', {
      file: ENGINE_TYPES_FILE,
      expected: 'export function renderPerson(...)',
      actual: '(absent)',
    });
    return;
  }
  if (!/\.upn\b/.test(renderPerson)) {
    out.error('flows.personRendering.engine', 'engine/src/types.ts renderPerson() no longer renders the UPN. The flows are checked against this function, so changing it silently moves what they are required to match.', {
      file: ENGINE_TYPES_FILE,
      expected: 'renderPerson returning person.upn',
      actual: renderPerson.replace(/\s+/g, ' ').slice(0, 160),
    });
  }
}

/**
 * `auditing.personRendering`. A person value that is PERSISTED - written into a
 * SharePoint column, above all an audit row - must be the UPN. A display name is
 * neither unique nor stable: two employees can share one, and anybody who
 * changes their name retroactively orphans their own history in a record that
 * has to stand up seven years later.
 *
 * Scoped to writes on purpose. A card that greets somebody by name is doing the
 * right thing; the defect is the value that ends up stored.
 */
function checkPersonRendering(
  ctx: RepoContext,
  out: Collector,
  file: string,
  actions: readonly FlowAction[],
  parameters: Record<string, unknown>,
): void {
  if (ctx.contract.auditing?.personRendering !== 'upn') return;
  const index = buildIndex(actions);
  const displayLike = /DisplayName|\/Title\b|LookupValue|['"]Title['"]/;
  const upnLike = /Email|Claims|UserPrincipalName|\bUPN\b|EMail/i;
  const auditTitle = ctx.listByKey('AuditLog')?.title;

  for (const action of actions) {
    const inputs = record(action.node['inputs']);
    if (record(inputs?.['host'])?.['connectionName'] !== 'shared_sharepointonline') continue;
    const params = record(inputs?.['parameters']);
    if (params === undefined) continue;
    const tableRaw = params['table'];
    const table = typeof tableRaw === 'string' ? resolveParameter(tableRaw, parameters) : undefined;
    const list = table === undefined ? undefined : ctx.listByTitle(table);

    for (const [key, value] of Object.entries(params)) {
      if (!key.startsWith('item/') || typeof value !== 'string') continue;
      // Only columns that RECORD an identity. Free prose that happens to name
      // somebody - a rejection comment, a card greeting - is not a person value,
      // and flagging it would train people to ignore the rule.
      const column = baseColumnName(key.slice('item/'.length));
      const declared = list === undefined ? undefined : ctx.columnOf(list, column);
      const recordsIdentity =
        declared?.type === 'User' ||
        column.endsWith('EmailText') ||
        (table === auditTitle && (column === 'OldValue' || column === 'NewValue'));
      if (!recordsIdentity) continue;
      const resolved = `${value} ${resolveExpression(value, index)}`;
      for (const match of resolved.matchAll(/coalesce\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
        const parts = splitArguments(match[1] ?? '');
        const firstDisplay = parts.findIndex((part) => displayLike.test(part));
        const firstUpn = parts.findIndex((part) => upnLike.test(part));
        if (firstDisplay < 0 || firstUpn < 0) continue;
        if (firstUpn < firstDisplay) continue;
        out.error('flows.personRendering.displayNameFirst', `"${action.name}" writes ${key} from a person value resolved with the display name ahead of the UPN, so the stored identity is a display name whenever one exists. contract auditing.personRendering is "upn" and engine/src/types.ts renderPerson() returns the UPN.`, {
          file,
          location: action.path,
          expected: 'the Email / Claims / UPN argument first',
          actual: match[0].replace(/\s+/g, ' ').slice(0, 200),
        });
      }
    }
  }
}

function splitArguments(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of text) {
    if (character === '(' || character === '[') depth += 1;
    if (character === ')' || character === ']') depth -= 1;
    if (character === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

/**
 * `auditing.trackedFields`. The Audit Logger has to diff exactly the eight
 * declared pairs, with the declared Action for each, and every row it writes
 * has to carry the denormalised DocumentIDText - without it, deleting a registry
 * row leaves seven years of entries pointing at nothing.
 */
function checkAuditedFields(ctx: RepoContext, out: Collector): void {
  const auditing = ctx.contract.auditing;
  if (auditing === undefined) return;
  const where: FindingDetail = { file: AUDIT_FLOW_FILE };
  if (!ctx.exists(AUDIT_FLOW_FILE)) {
    out.error('flows.audit.missing', 'AuditLogger.flow.json is missing, so nothing writes the compliance record at all.', where);
    return;
  }

  let flow: Record<string, unknown>;
  try {
    flow = ctx.readJson<Record<string, unknown>>(AUDIT_FLOW_FILE);
  } catch {
    return; // The parse failure is reported by checkFlow.
  }

  // 1. The descriptor table. Located structurally: any object carrying both a
  //    field name and an action is a tracked-field descriptor, wherever the
  //    flow keeps it.
  const descriptors = new Map<string, string>();
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const entry of node) collect(entry);
      return;
    }
    const object = record(node);
    if (object === undefined) return;
    const field = object['field'] ?? object['column'];
    const action = object['action'];
    if (typeof field === 'string' && typeof action === 'string') descriptors.set(field, action);
    for (const value of Object.values(object)) collect(value);
  };
  collect(flow);

  for (const tracked of auditing.trackedFields) {
    const found = descriptors.get(tracked.column);
    if (found === undefined) {
      out.error('flows.audit.untrackedField', `The Audit Logger does not diff "${tracked.column}", which contract auditing.trackedFields requires. Changes to it leave no trace in a record retained for ${ctx.contract.retention.auditLogYears} years.`, {
        ...where,
        location: 'the tracked-field descriptor table',
        expected: `a descriptor { field: "${tracked.column}", action: "${tracked.action}" }`,
        actual: `the flow diffs ${[...descriptors.keys()].join(', ') || '(nothing)'}`,
      });
      continue;
    }
    if (found !== tracked.action) {
      out.error('flows.audit.wrongAction', `The Audit Logger records "${tracked.column}" changes with Action "${found}"; the contract declares "${tracked.action}". The audit row would not say which field changed.`, {
        ...where,
        location: `descriptor for ${tracked.column}`,
        expected: tracked.action,
        actual: found,
      });
    }
  }
  const trackedColumns = new Set(auditing.trackedFields.map((entry) => entry.column));
  for (const field of descriptors.keys()) {
    if (trackedColumns.has(field)) continue;
    out.error('flows.audit.extraField', `The Audit Logger diffs "${field}", which contract auditing.trackedFields does not declare.`, {
      ...where,
      location: `descriptor for ${field}`,
      expected: [...trackedColumns].join(', '),
      actual: field,
    });
  }

  // 2. Every write into the Audit Log must populate the required columns.
  const auditListTitle = ctx.listByKey('AuditLog')?.title;
  const properties = record(flow['properties']) ?? flow;
  const definition = record(properties['definition']);
  if (definition === undefined || auditListTitle === undefined) return;
  const parameters = record(definition['parameters']) ?? {};
  const actions = collectActions(record(definition['actions']) ?? {}, 'actions');

  const auditLog = ctx.listByKey('AuditLog');
  const required = (auditLog?.columns ?? []).filter((column) => column.required === true).map((column) => column.name);

  let writes = 0;
  for (const action of actions) {
    const inputs = record(action.node['inputs']);
    const host = record(inputs?.['host']);
    if (host?.['connectionName'] !== 'shared_sharepointonline') continue;
    const params = record(inputs?.['parameters']);
    if (params === undefined) continue;
    const tableRaw = params['table'];
    const table = typeof tableRaw === 'string' ? resolveParameter(tableRaw, parameters) : undefined;
    if (table !== auditListTitle) continue;
    // Only creates; a read of the audit log has no item body.
    const bodyKeys = Object.keys(params).filter((key) => key.startsWith('item/'));
    if (bodyKeys.length === 0) continue;
    writes += 1;

    for (const column of required) {
      const satisfied = bodyKeys.some((key) => {
        const token = key.slice('item/'.length);
        return token === column || token.startsWith(`${column}/`) || baseColumnName(token) === column;
      });
      if (satisfied) continue;
      out.error('flows.audit.missingColumn', `The audit row written by "${action.name}" does not populate the required column "${column}". SharePoint rejects the write, and the resilience wrapper swallows the failure, so the change is simply never recorded.`, {
        ...where,
        location: action.path,
        expected: `an item/${column} entry`,
        actual: bodyKeys.join(', '),
      });
    }
  }

  if (writes === 0) {
    out.error('flows.audit.noWrites', 'The Audit Logger contains no SharePoint create against the Audit Log list, so it records nothing.', where);
  } else {
    out.note(`audit logger: ${descriptors.size} tracked field descriptor(s) against ${auditing.trackedFields.length} in the contract, ${writes} audit row write(s) checked for ${required.length} required column(s).`);
  }
}

/**
 * `approvalFlow.writeOrder`. The reviewApproved guard reads the Review
 * Assignment, so the assignment outcome has to be durable before the registry
 * status moves. Writing the status first and losing the second write to a
 * routine 429 leaves a document at QC Pending with no approval evidence: the
 * director cannot approve it, cannot reject it without comments they do not
 * have, and the flow cannot be re-triggered because its trigger requires
 * Status = In Review.
 */
function checkApprovalWriteOrder(ctx: RepoContext, out: Collector): void {
  if (ctx.contract.approvalFlow.writeOrder !== 'assignmentBeforeRegistry') return;
  const where: FindingDetail = { file: APPROVAL_FLOW_FILE };
  if (!ctx.exists(APPROVAL_FLOW_FILE)) return;

  let flow: Record<string, unknown>;
  try {
    flow = ctx.readJson<Record<string, unknown>>(APPROVAL_FLOW_FILE);
  } catch {
    return;
  }
  const properties = record(flow['properties']) ?? flow;
  const definition = record(properties['definition']);
  if (definition === undefined) return;
  const parameters = record(definition['parameters']) ?? {};
  const actions = collectActions(record(definition['actions']) ?? {}, 'actions');
  const byName = new Map(actions.map((action) => [action.name, action]));

  const registryTitle = ctx.listByKey('DocumentRegistry')?.title;
  const assignmentsTitle = ctx.listByKey('ReviewAssignments')?.title;

  /** The literal a registry write assigns to Status, when it assigns one. */
  const statusLiteral = (action: FlowAction): string | undefined => {
    const params = record(record(action.node['inputs'])?.['parameters']);
    const value = params?.['item/Status/Value'];
    if (typeof value !== 'string' || value.includes('@{') || value.startsWith('@')) return undefined;
    return value;
  };

  const writesTo = (action: FlowAction, title: string | undefined, columns: readonly string[]): boolean => {
    if (title === undefined) return false;
    const inputs = record(action.node['inputs']);
    if (record(inputs?.['host'])?.['connectionName'] !== 'shared_sharepointonline') return false;
    const params = record(inputs?.['parameters']);
    if (params === undefined) return false;
    const tableRaw = params['table'];
    const table = typeof tableRaw === 'string' ? resolveParameter(tableRaw, parameters) : undefined;
    if (table !== title) return false;
    return columns.some((column) => Object.keys(params).some((key) => key.startsWith(`item/${column}`)));
  };

  const statusWrites = actions.filter((action) => writesTo(action, registryTitle, ['Status']));
  // Specifically the OUTCOME. `Create_review_assignment` also writes
  // ReviewStatus - it sets the row to Pending - and counting that as evidence
  // made every registry write look correctly ordered, because the assignment is
  // always created first. The reviewApproved guard reads ReviewOutcome; that is
  // the write the status has to wait for.
  const outcomeWrites = actions.filter((action) => writesTo(action, assignmentsTitle, ['ReviewOutcome']));

  if (statusWrites.length === 0) {
    out.error('flows.writeOrder.noStatusWrite', 'DocumentApproval writes no registry Status, so the approval decision never reaches the document.', where);
    return;
  }
  if (outcomeWrites.length === 0) {
    out.error('flows.writeOrder.noOutcomeWrite', 'DocumentApproval records no ReviewOutcome on the Review Assignment. The reviewApproved guard reads that row, so the document can never clear QC.', where);
    return;
  }

  let ordered = 0;
  for (const statusWrite of statusWrites) {
    // Ordering is read off the runAfter graph, not off the order of keys in the
    // JSON file. Logic Apps executes a definition as a dependency graph: two
    // actions with no runAfter relation run in parallel however they are
    // written down, so position in the file says nothing about execution order.
    const before = outcomeWrites.filter((outcome) => happensAfter(statusWrite, outcome, byName));
    if (before.length > 0) {
      ordered += 1;
      continue;
    }
    out.error('flows.writeOrder.registryFirst', `"${statusWrite.name}" writes the registry Status without waiting for the Review Assignment outcome. The contract requires ${ctx.contract.approvalFlow.writeOrder}: the assignment carries the evidence the reviewApproved guard reads, so if the second write is throttled the document is stranded at QC Pending with nothing to approve it and no comments to reject it.`, {
      ...where,
      location: statusWrite.path,
      expected: `runAfter reaching one of ${outcomeWrites.map((action) => action.name).join(', ')}`,
      actual: 'the registry status is written first',
    });
  }

  // BOTH paths. The approve path is the one that stranded documents, but a
  // reject that writes Rejected with no recorded outcome leaves the same hole in
  // the other direction - and a flow that simply stopped writing one of the two
  // statuses would otherwise pass this check by having nothing to order.
  const written = new Map<string, FlowAction>();
  for (const statusWrite of statusWrites) {
    const literal = statusLiteral(statusWrite);
    if (literal !== undefined) written.set(literal, statusWrite);
  }
  const paths: readonly (readonly [string, string | undefined])[] = [
    ['onApprove', ctx.contract.approvalFlow.onApprove?.setStatus],
    ['onReject', ctx.contract.approvalFlow.onReject?.setStatus],
  ];
  for (const [label, target] of paths) {
    if (target === undefined) continue;
    const action = written.get(target);
    if (action === undefined) {
      out.error('flows.writeOrder.pathMissing', `No registry write in DocumentApproval sets Status to "${target}", which the contract's approvalFlow.${label}.setStatus requires. The ${label === 'onApprove' ? 'approve' : 'reject'} path leaves the document where it was.`, {
        ...where,
        location: `approvalFlow.${label}.setStatus`,
        expected: `an item/Status/Value of "${target}"`,
        actual: `statuses written: ${[...written.keys()].join(', ') || '(none)'}`,
      });
      continue;
    }
    if (!outcomeWrites.some((outcome) => happensAfter(action, outcome, byName))) {
      out.error('flows.writeOrder.pathUnordered', `The ${label === 'onApprove' ? 'approve' : 'reject'} path writes Status "${target}" in "${action.name}" without a runAfter dependency on any Review Assignment outcome write.`, {
        ...where,
        location: action.path,
        expected: `runAfter reaching one of ${outcomeWrites.map((entry) => entry.name).join(', ')}`,
        actual: 'no dependency on the assignment outcome',
      });
    }
  }

  if (ordered > 0) {
    out.note(`approval write order: ${ordered}/${statusWrites.length} registry status write(s) sequenced after the assignment outcome via runAfter; approve ("${String(ctx.contract.approvalFlow.onApprove?.setStatus)}") and reject ("${String(ctx.contract.approvalFlow.onReject?.setStatus)}") paths both verified.`);
  }
}

/**
 * B-3. `escalation.deadMansSwitch`. The whole point of the switch is that
 * somebody notices when the reminder stops. Its three numbers were pinned by
 * nothing, so the monitor could be watching a key nobody writes.
 */
function checkHeartbeat(ctx: RepoContext, out: Collector): void {
  const config = ctx.contract.escalation.deadMansSwitch;
  if (config === undefined || config.mechanism !== 'heartbeat') return;
  const key = config.heartbeatKey;
  if (typeof key !== 'string' || key.length === 0) return;

  const writer = { file: REMINDER_FLOW_FILE, role: 'writes the heartbeat' };
  const reader = { file: MONITOR_FLOW_FILE, role: 'reads the heartbeat' };
  for (const side of [writer, reader]) {
    if (!ctx.exists(side.file)) {
      out.error('flows.heartbeat.flowMissing', `${side.file} is missing, so nothing ${side.role} and the dead man's switch cannot work.`, { file: side.file });
      continue;
    }
    const text = ctx.read(side.file);
    if (!text.includes(key)) {
      out.error('flows.heartbeat.keyAbsent', `${side.file.slice(FLOW_DIR.length)} never names the heartbeat key "${key}", so the flow that ${side.role.replace('the heartbeat', 'it')} is addressing a different row from the contract's.`, {
        file: side.file,
        expected: key,
        actual: '(absent)',
      });
    }
  }

  if (ctx.exists(MONITOR_FLOW_FILE)) {
    const monitor = ctx.read(MONITOR_FLOW_FILE);
    const stale = config.staleAfterHours;
    const threshold = config.consecutiveFailureThreshold;
    if (stale !== undefined && !new RegExp(`(?<![0-9])${stale}(?![0-9])`).test(monitor)) {
      out.error('flows.heartbeat.staleWindow', `FlowHealthMonitor never uses the contract's staleAfterHours of ${stale}, so the window it alerts on is not the one the contract specifies.`, {
        file: MONITOR_FLOW_FILE,
        expected: String(stale),
        actual: '(the value does not appear in the definition)',
      });
    }
    if (!new RegExp(`(?<![0-9])${threshold}(?![0-9])`).test(monitor)) {
      out.error('flows.heartbeat.threshold', `FlowHealthMonitor never uses the contract's consecutiveFailureThreshold of ${threshold}.`, {
        file: MONITOR_FLOW_FILE,
        expected: String(threshold),
        actual: '(the value does not appear in the definition)',
      });
    }
  }
}

/**
 * `auditing.recordDeletions`. Regulatory Associates hold Contribute, which in
 * SharePoint includes delete. Deleting a document removes it from the readiness
 * denominator - which raises the score - and no other flow has a delete trigger,
 * so it left no trace anywhere.
 */
function checkDeletionAudit(ctx: RepoContext, out: Collector, flowFiles: readonly string[]): void {
  if (ctx.contract.auditing?.recordDeletions !== true) return;
  const registryTitle = ctx.listByKey('DocumentRegistry')?.title;
  const auditTitle = ctx.listByKey('AuditLog')?.title;

  for (const file of flowFiles) {
    let flow: Record<string, unknown>;
    try {
      flow = ctx.readJson<Record<string, unknown>>(file);
    } catch {
      continue;
    }
    const properties = record(flow['properties']) ?? flow;
    const definition = record(properties['definition']);
    if (definition === undefined) continue;
    const parameters = record(definition['parameters']) ?? {};
    const triggers = record(definition['triggers']) ?? {};

    // A delete trigger, ON THE REGISTRY. A flow named for the job is not the
    // same statement as a flow that does it.
    let deleteTrigger: string | undefined;
    for (const [name, raw] of Object.entries(triggers)) {
      const node = record(raw);
      const inputs = record(node?.['inputs']);
      const operationId = String(record(inputs?.['host'])?.['operationId'] ?? '');
      if (!/deleted/i.test(operationId)) continue;
      const tableRaw = record(inputs?.['parameters'])?.['table'];
      const table = typeof tableRaw === 'string' ? resolveParameter(tableRaw, parameters) : undefined;
      if (registryTitle !== undefined && table !== registryTitle) {
        out.error('flows.deletion.wrongList', `${file.slice(FLOW_DIR.length)} triggers on deletion from "${String(table)}" rather than "${registryTitle}", so removing a registry document is still unrecorded.`, {
          file,
          location: `triggers.${name}`,
          expected: registryTitle,
          actual: String(table ?? '(unresolved)'),
        });
        continue;
      }
      deleteTrigger = name;
      break;
    }
    if (deleteTrigger === undefined) continue;

    // And it has to write the row. The audit action is checked the same way
    // every other tracked action is: against the contract's Action choice.
    const actions = collectActions(record(definition['actions']) ?? {}, 'actions');
    let deletionRows = 0;
    for (const action of actions) {
      const inputs = record(action.node['inputs']);
      if (record(inputs?.['host'])?.['connectionName'] !== 'shared_sharepointonline') continue;
      const params = record(inputs?.['parameters']);
      if (params === undefined) continue;
      const tableRaw = params['table'];
      const table = typeof tableRaw === 'string' ? resolveParameter(tableRaw, parameters) : undefined;
      if (auditTitle !== undefined && table !== auditTitle) continue;
      const actionValue = params['item/Action/Value'];
      if (typeof actionValue === 'string' && actionValue.includes('DocumentDeleted')) deletionRows += 1;
    }

    if (deletionRows === 0) {
      out.error('flows.deletion.noAuditRow', `${file.slice(FLOW_DIR.length)} triggers on a deleted registry item but writes no Audit Log row with Action "DocumentDeleted". The deletion is detected and then discarded.`, {
        file,
        location: `triggers.${deleteTrigger}`,
        expected: 'a SharePoint create on the Audit Log with item/Action/Value = "DocumentDeleted"',
        actual: '(none)',
      });
      return;
    }

    // The lookup on that row points at an item that no longer exists. That is
    // deliberate - AuditLog.RegistryDocumentID declares
    // relationshipDeleteBehavior "None" precisely so the audit entry outlives
    // its subject - and DocumentIDText is what keeps the row self-describing.
    // Neither is a dangling reference, and neither is flagged.
    out.note(`deletion auditing: ${file.slice(FLOW_DIR.length)} triggers on a Document Registry deletion and writes ${deletionRows} DocumentDeleted audit row(s).`);
    return;
  }

  out.error('flows.deletion.noFlow', `contract auditing.recordDeletions is true, but no flow triggers on a deleted Document Registry item. A document can be removed from the readiness denominator - which raises the score - with no trace in a record retained for ${ctx.contract.retention.auditLogYears} years.`, {
    file: FLOW_DIR,
    expected: 'a flow with a SharePoint "when an item is deleted" trigger on the Document Registry, writing Action "DocumentDeleted"',
    actual: 'no delete-triggered flow',
  });
}
