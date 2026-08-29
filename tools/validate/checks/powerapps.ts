/**
 * Check 4 - the Power Apps canvas source vs the contract.
 *
 * The canvas app is the one artifact that transcribes the whole rule set by
 * hand: the transition table, the role -> screen map, the gauge zones and the
 * escalation tiers all exist a second time in Power Fx. That is the highest
 * drift risk in the repo, so all four are compared as sets, not spot-checked.
 *
 * `DataSources/*.json` and `ConnectionReferences.json` carry `${VAR}` bindings
 * on purpose (site URL, list GUIDs, connection ids are environment-specific).
 * Those are treated as valid values, never as unfinished placeholders.
 */
import { isScalar, parseDocument, visit } from 'yaml';
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';
import type { ContractList } from '../contract-types.js';
import { SHAREPOINT_SYSTEM_FIELDS } from '../contract-types.js';
import { findCalls, lineAt, maskNonCode, recordKeys, splitTopLevel } from '../powerfx.js';

const SOURCE_DIR = 'src/powerapps/Source/';
const APP_FILE = 'src/powerapps/Source/App.fx.yaml';

/** Power Fx names for the SharePoint data sources, mapped to contract list keys. */
const DATA_SOURCE_TO_LIST: Readonly<Record<string, string>> = {
  DocumentRegistry: 'DocumentRegistry',
  ReviewAssignments: 'ReviewAssignments',
  AuditLog: 'AuditLog',
  eCTDDocuments: 'eCTDDocuments',
};

/** Sub-accessors Power Apps exposes on a column value, not columns themselves. */
const COLUMN_SUB_ACCESSORS = new Set([
  'Value', 'DisplayName', 'Email', 'Claims', 'Picture', 'Department', 'JobTitle',
  'Id', 'Address', 'Link', 'Text',
]);

export const id = 'powerapps';
export const title = 'Power Apps canvas source vs contract';

interface SourceFile {
  readonly path: string;
  readonly text: string;
  /**
   * Same length as `text`, with everything that is not an executable Power Fx
   * formula blanked out - YAML structure, YAML comments, Power Fx `//` and
   * `/* *\/` comments, and the bodies of string literals. Offsets are
   * preserved, so a match index still maps to the right line of the original.
   */
  readonly code: string;
  /** As `code`, but with string literal bodies left intact. */
  readonly formulaText: string;
  readonly strings: readonly { readonly value: string; readonly index: number }[];
}

export function run(ctx: RepoContext, out: Collector): void {
  const files = parseAll(ctx, out);
  if (files.length === 0) return;

  checkColumnReferences(ctx, out, files);
  checkDocVersionUsage(ctx, out, files);
  checkStringLiterals(ctx, out, files);
  checkDelegation(out, files);
  checkPersonColumnDelegation(ctx, out, files);
  checkDataSourceMetadata(ctx, out);

  const app = files.find((file) => file.path === APP_FILE);
  if (app === undefined) {
    out.error('powerapps.appMissing', 'App.fx.yaml is missing; the transition table, role map, gauge zones and tier table live there.', { file: APP_FILE });
    return;
  }
  checkTransitionTable(ctx, out, app);
  checkRoleScreenMap(ctx, out, app);
  checkGaugeZones(ctx, out, app);
  checkEscalationTiers(ctx, out, app);
  checkNamedConstants(ctx, out, app);
  checkStatusPredicates(ctx, out, app);
  checkEscalationReset(ctx, out, app, files);
  checkReadinessRounding(ctx, out, app);
}

function parseAll(ctx: RepoContext, out: Collector): SourceFile[] {
  const paths = ctx.glob(SOURCE_DIR, '.fx.yaml');
  if (paths.length === 0) {
    out.error('powerapps.noSource', 'No .fx.yaml files were found under the Power Apps source directory.', { file: SOURCE_DIR });
    return [];
  }
  const files: SourceFile[] = [];
  for (const path of paths) {
    const text = ctx.read(path);
    let formulasOnly: string;
    try {
      formulasOnly = keepOnlyFormulas(text);
    } catch (error: unknown) {
      out.error('powerapps.yaml', `Power Fx YAML does not parse: ${String(error)}`, { file: path });
      continue;
    }
    const masked = maskNonCode(formulasOnly);
    const withStrings = maskNonCode(formulasOnly, { keepStrings: true });
    files.push({ path, text, code: masked.code, formulaText: withStrings.code, strings: masked.strings });
  }
  return files;
}

/**
 * Blanks everything that is not the body of a Power Fx formula.
 *
 * A canvas `.fx.yaml` is YAML whose scalar values happen to be formulas, always
 * introduced by `=`. Scanning the raw file cannot tell a formula from a
 * `Description:` scalar full of English prose, which is how "passed in so the
 * band arithmetic..." gets mistaken for the non-delegable `in` operator. The
 * YAML document model knows exactly where each formula starts and ends, so the
 * scan is restricted to those ranges.
 */
function keepOnlyFormulas(text: string): string {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    throw new Error(first === undefined ? 'unknown YAML error' : first.message);
  }
  const out: string[] = text.split('').map((character) => (character === '\n' ? '\n' : ' '));
  visit(doc, {
    Scalar(_key, node) {
      if (!isScalar(node)) return;
      const value = node.value;
      const range = node.range;
      if (typeof value !== 'string' || range === undefined || range === null) return;
      if (!value.trimStart().startsWith('=')) return;
      const [start, end] = range;
      for (let i = start; i < end && i < text.length; i += 1) {
        out[i] = text[i] ?? ' ';
      }
    },
  });
  return out.join('');
}

/* -------------------------------------------------- column reference audit */

function checkColumnReferences(ctx: RepoContext, out: Collector, files: readonly SourceFile[]): void {
  let checked = 0;
  for (const file of files) {
    const bindings = collectAliasBindings(file.code);
    const aliasNames = new Set(bindings.map((binding) => binding.alias));

    // 1. Aliased record access: `ForAll(DocumentRegistry As d, ... d.Status ...)`.
    for (const alias of aliasNames) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(alias)}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g');
      for (const match of file.code.matchAll(pattern)) {
        const column = match[1];
        const at = match.index;
        if (column === undefined || at === undefined) continue;
        const binding = bindingInScope(bindings, alias, at);
        if (binding?.listKey == null) continue;
        const list = ctx.listByKey(binding.listKey);
        if (list === undefined) continue;
        checked += 1;
        assertColumn(ctx, out, list, column, `${alias}.${column}`, file, at);
      }
    }

    // 2. Direct access: `DocumentRegistry.Status`.
    for (const [dataSource, listKey] of Object.entries(DATA_SOURCE_TO_LIST)) {
      const list = ctx.listByKey(listKey);
      if (list === undefined) continue;
      const pattern = new RegExp(`(?<![A-Za-z0-9_.])${dataSource}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'g');
      for (const match of file.code.matchAll(pattern)) {
        const column = match[1];
        if (column === undefined) continue;
        checked += 1;
        assertColumn(ctx, out, list, column, `${dataSource}.${column}`, file, match.index ?? 0);
      }
    }

    // 3. Record literals written back through Patch/Collect into a data source.
    for (const call of findCalls(file.code, ['Patch', 'Collect', 'Update', 'UpdateIf'])) {
      const first = call.argList[0]?.trim();
      if (first === undefined) continue;
      const listKey = DATA_SOURCE_TO_LIST[first];
      const list = listKey === undefined ? undefined : ctx.listByKey(listKey);
      if (list === undefined) continue;
      for (const argument of call.argList.slice(1)) {
        for (const key of recordKeys(argument)) {
          checked += 1;
          assertColumn(ctx, out, list, key, `${call.name}(${first}, ... { ${key}: ... })`, file, call.index);
        }
      }
    }

    // 4. Bare predicates inside a delegated query over a data source.
    for (const call of findCalls(file.code, ['Filter', 'LookUp', 'Sort', 'SortByColumns', 'Search'])) {
      const first = call.argList[0]?.trim();
      if (first === undefined) continue;
      const listKey = DATA_SOURCE_TO_LIST[first];
      const list = listKey === undefined ? undefined : ctx.listByKey(listKey);
      if (list === undefined) continue;
      for (const argument of call.argList.slice(1)) {
        for (const column of predicateColumns(argument)) {
          checked += 1;
          assertColumn(ctx, out, list, column, `${call.name}(${first}, ... ${column} ...)`, file, call.index);
        }
      }
    }
  }
  out.note(`checked ${checked} SharePoint column references across ${files.length} .fx.yaml files.`);
}

interface AliasBinding {
  readonly alias: string;
  readonly index: number;
  /** Contract list key, or null when the alias was bound to something else. */
  readonly listKey: string | null;
}

/**
 * Every `... As <alias>` binding in the file, in source order.
 *
 * Bindings are positional rather than global because the same alias is reused
 * for different things in one screen: `ForAll(DocumentRegistry As d, ...)` binds
 * `d` to the registry, and thirty lines later `ForAll(colRegistryRaw As d, ...)`
 * rebinds the same name to a local collection. A reference is resolved against
 * the nearest binding that precedes it, so the second `d.StatusName` is
 * correctly understood as a collection field and not a missing SharePoint
 * column.
 *
 * `As gallery.galleryHorizontal` is a control type declaration, not a record
 * alias, so a dotted name is never treated as a binding.
 */
function collectAliasBindings(code: string): AliasBinding[] {
  const bindings: AliasBinding[] = [];
  for (const match of code.matchAll(/\bAs\s+([A-Za-z_][A-Za-z0-9_]*)(?!\s*[.:])/g)) {
    const alias = match[1];
    const at = match.index;
    if (alias === undefined || at === undefined) continue;
    bindings.push({ alias, index: at, listKey: sourceBoundTo(code, at) });
  }
  return bindings;
}

/**
 * The contract list an `As` at `index` aliases, or null.
 *
 * Resolved from the expression IMMEDIATELY to the left of the `As`, never from a
 * lookback window. A window search matches on substrings, so
 * `ForAll(colRegistryRaw As d, ... colReviewAssignments ...)` bound `d` to
 * ReviewAssignments - because the collection name contains the data source name
 * - and then reported every genuine registry field on `d` as a missing column.
 */
function sourceBoundTo(code: string, index: number): string | null {
  const before = code.slice(0, index).replace(/\s+$/, '');

  // `DocumentRegistry As d`
  const identifier = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(before);
  const name = identifier?.[1];
  if (name !== undefined) return DATA_SOURCE_TO_LIST[name] ?? null;

  // `Filter(DocumentRegistry, ...) As d` - step back over the call and read the
  // first argument of the function that produced the value.
  if (!before.endsWith(')')) return null;
  let depth = 0;
  let open = -1;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const c = before[i];
    if (c === ')' || c === ']' || c === '}') depth += 1;
    else if (c === '(' || c === '[' || c === '{') {
      depth -= 1;
      if (depth === 0) {
        open = i;
        break;
      }
    }
  }
  if (open < 0) return null;
  const args = before.slice(open + 1, before.length - 1);
  const firstArgument = splitTopLevel(args)[0]?.trim() ?? '';
  const head = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(firstArgument)?.[1];
  if (head === undefined) return null;
  return DATA_SOURCE_TO_LIST[head] ?? null;
}

/** The binding for `alias` that is in scope at `index`, if any. */
function bindingInScope(bindings: readonly AliasBinding[], alias: string, index: number): AliasBinding | undefined {
  let found: AliasBinding | undefined;
  for (const binding of bindings) {
    if (binding.index >= index) break;
    if (binding.alias === alias) found = binding;
  }
  return found;
}

/** Identifiers used as columns inside a query predicate. */
function predicateColumns(argument: string): string[] {
  const found: string[] = [];
  const text = argument.trim();
  // `Column = x`, `Column.Value = x`, `Column >= x`
  for (const match of text.matchAll(/(?<![A-Za-z0-9_.])([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z]+)?\s*(?:=|<>|<=|>=|<|>)(?!=)/g)) {
    const name = match[1];
    if (name !== undefined) found.push(name);
  }
  // `StartsWith(Column, x)` / `EndsWith(Column, x)`
  for (const match of text.matchAll(/\b(?:StartsWith|EndsWith)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,/g)) {
    const name = match[1];
    if (name !== undefined) found.push(name);
  }
  return found.filter((name) => !/^(var|col|nf|ctl|txt|drp|gal|btn|lbl|cmp|tmr|chk|ico|rec|Self|Parent|This)/.test(name));
}

function assertColumn(
  ctx: RepoContext,
  out: Collector,
  list: ContractList,
  name: string,
  rendered: string,
  file: SourceFile,
  index: number,
): void {
  if (COLUMN_SUB_ACCESSORS.has(name)) return;
  if (SHAREPOINT_SYSTEM_FIELDS.includes(name)) return;
  if (ctx.columnOf(list, name) !== undefined) return;
  out.error('powerapps.unknownColumn', `"${rendered}" is not a column of ${list.key}.`, {
    file: file.path,
    location: `line ${lineAt(file.text, index)}`,
    expected: `one of ${list.columns.map((column) => column.name).join(', ')}`,
    actual: name,
  });
}

function checkDocVersionUsage(ctx: RepoContext, out: Collector, files: readonly SourceFile[]): void {
  const anyDocVersion = files.some((file) => file.code.includes('DocVersion'));
  if (!anyDocVersion) {
    out.error('powerapps.docVersionMissing', 'The app never references DocVersion. The registry column is DocVersion (display name "Version"); an app that reads "Version" reads the SharePoint system field instead.', {
      file: SOURCE_DIR,
      expected: 'at least one DocVersion reference',
      actual: '(none)',
    });
  }
  const registry = ctx.listByKey('DocumentRegistry');
  if (registry === undefined) return;
  for (const file of files) {
    for (const match of file.code.matchAll(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\.Version(?![A-Za-z0-9_])/g)) {
      const owner = match[1] ?? '';
      if (owner === 'Doc' || owner.startsWith('Contract')) continue;
      out.error('powerapps.bareVersion', `"${owner}.Version" references a bare "Version" column. SharePoint reserves that name; the contract column is DocVersion.`, {
        file: file.path,
        location: `line ${lineAt(file.text, match.index ?? 0)}`,
        expected: `${owner}.DocVersion`,
        actual: `${owner}.Version`,
      });
    }
    for (const match of file.code.matchAll(/(?<![A-Za-z0-9_])Version\s*:/g)) {
      out.error('powerapps.bareVersion', 'A record literal writes a "Version" field. SharePoint reserves that internal name; the contract column is DocVersion.', {
        file: file.path,
        location: `line ${lineAt(file.text, match.index ?? 0)}`,
        expected: 'DocVersion:',
        actual: 'Version:',
      });
    }
  }
}

/* ------------------------------------------------------- literal spelling */

function checkStringLiterals(ctx: RepoContext, out: Collector, files: readonly SourceFile[]): void {
  const registry = ctx.listByKey('DocumentRegistry');
  const statuses = registry === undefined ? [] : (ctx.columnOf(registry, 'Status')?.choices ?? []);
  const modules = registry === undefined ? [] : (ctx.columnOf(registry, 'eCTDModule')?.choices ?? []);
  const roles = ctx.contract.roles.map((role) => role.key);

  const vocabularies: { readonly label: string; readonly values: readonly string[] }[] = [
    { label: 'DocumentRegistry.Status choice', values: statuses },
    { label: 'eCTD module', values: modules },
    { label: 'contract role key', values: roles },
  ];

  /**
   * Strings the contract itself declares. A literal that exactly matches one of
   * these is correct by definition, even when it normalises onto a value from a
   * different vocabulary - `"Regulatory-Directors"` is the Entra group name, not
   * a misspelt `RegulatoryDirectors` role key.
   */
  const contractVocabulary = new Set<string>([
    ...statuses,
    ...modules,
    ...roles,
    ...ctx.contract.roles.flatMap((role) => [role.entraGroup, role.sharePointGroup, ...role.screens]),
    ...Object.keys(ctx.contract.statusMachine.guardDefinitions),
    ...ctx.contract.escalation.tiers.map((tier) => tier.name),
    ...ctx.contract.readinessScoring.gaugeZones.map((zone) => zone.label),
    ...ctx.contract.dueDateBands.bands.map((band) => band.label),
    ctx.contract.dueDateBands.excludedStatusLabel,
    ctx.contract.readinessScoring.emptyModuleBehaviour,
  ]);

  let literals = 0;
  for (const file of files) {
    for (const literal of file.strings) {
      if (contractVocabulary.has(literal.value)) continue;
      for (const vocabulary of vocabularies) {
        if (vocabulary.values.includes(literal.value)) continue;
        const normalised = normalise(literal.value);
        const match = vocabulary.values.find((value) => normalise(value) === normalised);
        if (match === undefined) continue;
        out.error('powerapps.literalTypo', `String literal "${literal.value}" differs from the ${vocabulary.label} "${match}" only by case or spacing; Power Fx comparisons against it will never match.`, {
          file: file.path,
          location: `line ${lineAt(file.text, literal.index)}`,
          expected: match,
          actual: literal.value,
        });
      }
      literals += 1;
      // A literal shaped like a module that is not one.
      if (/^Module\s*\d+$/i.test(literal.value) && !modules.includes(literal.value)) {
        out.error('powerapps.literalModule', `String literal "${literal.value}" looks like an eCTD module but is not one of the contract's choices.`, {
          file: file.path,
          location: `line ${lineAt(file.text, literal.index)}`,
          expected: modules.join(' | '),
          actual: literal.value,
        });
      }
    }
  }
  out.note(`checked ${literals} non-contract string literal(s) across ${files.length} .fx.yaml file(s) for near-miss spellings.`);
}

function normalise(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, '');
}

/* ---------------------------------------------------------- delegation */

function checkDelegation(out: Collector, files: readonly SourceFile[]): void {
  const dataSources = Object.keys(DATA_SOURCE_TO_LIST);
  for (const file of files) {
    for (const call of findCalls(file.code, ['Search'])) {
      out.error('powerapps.nonDelegable', 'Search() is not delegable for SharePoint; it silently truncates at the delegation limit and would under-report readiness.', {
        file: file.path,
        location: `line ${lineAt(file.text, call.index)}`,
        expected: 'StartsWith() on an indexed Text column',
        actual: `Search(${call.argList[0]?.trim() ?? ''}, ...)`,
      });
    }
    for (const call of findCalls(file.code, ['CountRows'])) {
      const first = call.argList[0]?.trim() ?? '';
      if (!dataSources.includes(first)) continue;
      out.error('powerapps.nonDelegable', `CountRows() applied directly to the data source "${first}" is not delegable for SharePoint.`, {
        file: file.path,
        location: `line ${lineAt(file.text, call.index)}`,
        expected: 'CountRows over a locally collected result',
        actual: `CountRows(${first})`,
      });
    }
    for (const match of file.code.matchAll(/(?<![A-Za-z0-9_])in(?![A-Za-z0-9_])/g)) {
      out.error('powerapps.nonDelegable', 'The `in` membership operator is not delegable for SharePoint.', {
        file: file.path,
        location: `line ${lineAt(file.text, match.index ?? 0)}`,
        expected: 'an explicit "=" comparison, or a locally collected set',
        actual: file.text.slice(Math.max(0, (match.index ?? 0) - 40), (match.index ?? 0) + 40).replace(/\s+/g, ' ').trim(),
      });
    }
  }
}

/* --------------------------------------------- transcribed contract tables */

function blockAfter(code: string, marker: string): string | undefined {
  const open = code.indexOf(marker);
  if (open < 0) return undefined;
  let depth = 0;
  for (let i = open + 'Table'.length; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(open, i + 1);
    }
  }
  return undefined;
}

/** Reads `{ Key: value, ... }` records out of a Power Fx `Table(...)` literal. */
function tableRecords(table: string): Record<string, string>[] {
  const inner = table.slice(table.indexOf('(') + 1, table.lastIndexOf(')'));
  const records: Record<string, string>[] = [];
  for (const part of splitTopLevel(inner)) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('{')) continue;
    const fields: Record<string, string> = {};
    const body = trimmed.slice(1, trimmed.lastIndexOf('}'));
    for (const assignment of splitTopLevel(body)) {
      const colon = assignment.indexOf(':');
      if (colon < 0) continue;
      const key = assignment.slice(0, colon).trim();
      const raw = assignment.slice(colon + 1).trim();
      fields[key] = raw;
    }
    records.push(fields);
  }
  return records;
}

/**
 * The transcribed tables are read from `formulaText`: formula bodies with their
 * string literals intact but every comment stripped, so a commented-out table
 * can never be mistaken for the live one. The marker itself is a YAML key, which
 * `formulaText` blanks, so the marker is located in the raw text and the search
 * continues from that offset.
 */
function rawTableFor(app: SourceFile, marker: string): string | undefined {
  const at = app.text.indexOf(marker);
  if (at < 0) return undefined;
  return blockAfter(app.formulaText.slice(at), 'Table(');
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

function pipeList(value: string): string[] {
  return unquote(value).split('|').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function checkTransitionTable(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const where: FindingDetail = { file: app.path, location: 'App.Formulas.nfTransitions' };
  const found = rawTableFor(app, 'nfTransitions:');
  if (found === undefined) {
    out.error('powerapps.transitions.missing', 'App.fx.yaml declares no nfTransitions table; the app has no transcription of the contract status machine.', where);
    return;
  }
  const records = tableRecords(found);
  const actual = new Map<string, { roles: string[]; guards: string[] }>();
  for (const item of records) {
    const from = unquote(item['FromStatus'] ?? '');
    const to = unquote(item['ToStatus'] ?? '');
    actual.set(`${from} -> ${to}`, {
      roles: pipeList(item['AllowedRoles'] ?? ''),
      guards: pipeList(item['Guards'] ?? ''),
    });
  }

  const expectedKeys = new Set<string>();
  for (const transition of ctx.contract.statusMachine.transitions) {
    const key = `${transition.from} -> ${transition.to}`;
    expectedKeys.add(key);
    const entry = actual.get(key);
    if (entry === undefined) {
      out.error('powerapps.transitions.missingRow', `The Power Fx transition table is missing the contract transition ${key}.`, {
        ...where,
        expected: key,
        actual: `table has: ${[...actual.keys()].join('; ')}`,
      });
      continue;
    }
    compareSets(out, 'powerapps.transitions.roles', `${key}: allowedRoles`, transition.allowedRoles, entry.roles, where);
    compareSets(out, 'powerapps.transitions.guards', `${key}: guards`, transition.guards, entry.guards, where);
  }
  for (const key of actual.keys()) {
    if (!expectedKeys.has(key)) {
      out.error('powerapps.transitions.extraRow', `The Power Fx transition table declares ${key}, which is not a contract transition.`, {
        ...where,
        expected: `one of ${[...expectedKeys].join('; ')}`,
        actual: key,
      });
    }
  }
  out.note(`transition table: ${actual.size} rows transcribed, ${expectedKeys.size} in the contract.`);
}

function checkRoleScreenMap(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const where: FindingDetail = { file: app.path, location: 'App.Formulas.nfRoleGroups' };
  const found = rawTableFor(app, 'nfRoleGroups:');
  if (found === undefined) {
    out.error('powerapps.roles.missing', 'App.fx.yaml declares no nfRoleGroups table; the app has no transcription of the role -> screen map.', where);
    return;
  }
  const records = tableRecords(found);
  const actual = new Map<string, { screens: string[]; entraGroup: string }>();
  for (const item of records) {
    actual.set(unquote(item['RoleKey'] ?? ''), {
      screens: pipeList(item['Screens'] ?? ''),
      entraGroup: unquote(item['EntraGroup'] ?? ''),
    });
  }
  for (const role of ctx.contract.roles) {
    const entry = actual.get(role.key);
    if (entry === undefined) {
      out.error('powerapps.roles.missingRow', `The Power Fx role table is missing contract role "${role.key}".`, {
        ...where,
        expected: role.key,
        actual: `table has: ${[...actual.keys()].join(', ')}`,
      });
      continue;
    }
    compareSets(out, 'powerapps.roles.screens', `${role.key}: screens`, role.screens, entry.screens, where);
    out.expectEqual('powerapps.roles.entraGroup', `${role.key}: EntraGroup`, role.entraGroup, entry.entraGroup, where);
  }
  const contractRoles = new Set(ctx.contract.roles.map((role) => role.key));
  for (const key of actual.keys()) {
    if (!contractRoles.has(key)) {
      out.error('powerapps.roles.extraRow', `The Power Fx role table declares role "${key}", which is not a contract role.`, { ...where, actual: key });
    }
  }
}

function checkGaugeZones(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const where: FindingDetail = { file: app.path, location: 'App.Formulas.GaugeZone' };
  const at = app.text.indexOf('"GaugeZone(pct: Number): Text"');
  if (at < 0) {
    out.error('powerapps.gauge.missing', 'App.fx.yaml declares no GaugeZone() function.', where);
    return;
  }
  const body = app.text.slice(at, at + 600);
  const thresholds: { label: string; bound: number }[] = [];
  for (const match of body.matchAll(/pct\s*<\s*(\d+(?:\.\d+)?)\s*,\s*"([A-Za-z]+)"/g)) {
    const bound = Number(match[1]);
    const label = match[2];
    if (label !== undefined && Number.isFinite(bound)) thresholds.push({ label, bound });
  }
  const zones = ctx.contract.readinessScoring.gaugeZones;
  const expected = zones.filter((zone) => zone.maxExclusive !== undefined).map((zone) => ({ label: zone.label, bound: zone.maxExclusive ?? 0 }));
  if (JSON.stringify(thresholds) !== JSON.stringify(expected)) {
    out.error('powerapps.gauge.bounds', 'The GaugeZone() thresholds do not match the contract gauge zones.', {
      ...where,
      expected: expected.map((zone) => `pct < ${zone.bound} -> "${zone.label}"`).join(', '),
      actual: thresholds.map((zone) => `pct < ${zone.bound} -> "${zone.label}"`).join(', ') || '(none found)',
    });
  }
  const topZone = zones[zones.length - 1];
  if (topZone !== undefined && !body.includes(`"${topZone.label}"`)) {
    out.error('powerapps.gauge.topZone', `GaugeZone() never returns the contract's top zone "${topZone.label}".`, { ...where, expected: topZone.label });
  }
}

function checkEscalationTiers(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const where: FindingDetail = { file: app.path, location: 'App.OnStart colEscalationTiers' };
  const found = rawTableFor(app, 'colEscalationTiers,');
  if (found === undefined) {
    out.error('powerapps.tiers.missing', 'App.fx.yaml declares no colEscalationTiers table.', where);
    return;
  }
  const records = tableRecords(found);
  const actual = records.map((item) => ({
    level: Number(unquote(item['Level'] ?? '')),
    name: unquote(item['TierName'] ?? ''),
    hours: Number(unquote(item['OverdueHoursAtLeast'] ?? '')),
  }));
  const expected = ctx.contract.escalation.tiers.map((tier) => ({
    level: tier.level,
    name: tier.name,
    hours: tier.overdueHoursAtLeast,
  }));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    out.error('powerapps.tiers.mismatch', 'The escalation tier table in the app does not match the contract.', {
      ...where,
      expected: JSON.stringify(expected),
      actual: JSON.stringify(actual),
    });
  }
}

/** `nfScorecardRefreshMs` states the contract's refresh cadence in milliseconds. */
function refreshMs(ctx: RepoContext): number {
  const seconds = ctx.contract.performanceTargets['galleryRefreshSeconds'];
  return seconds === undefined ? Number.NaN : seconds * 1000;
}

function checkNamedConstants(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const where: FindingDetail = { file: app.path, location: 'App.Formulas' };
  const constants: [string, number][] = [
    ['nfDelegationLimit', ctx.contract.limits.powerAppsDelegationLimit],
    ['nfGalleryPageSize', ctx.contract.performanceTargets['galleryPageSize'] ?? Number.NaN],
    ['nfTopOverdueCount', ctx.contract.readinessScoring.topOverdueCount],
    ['nfCriticalReadinessBelowPercent', ctx.contract.readinessScoring.criticalPathAlert.moduleReadinessBelowPercent],
    ['nfCriticalDaysToTargetBelow', ctx.contract.readinessScoring.criticalPathAlert.daysToSubmissionTargetBelow],
    ['nfDueSoonMaxDays', ctx.contract.dueDateBands.dueSoonMaxDays ?? Number.NaN],
    ['nfScorecardRefreshMs', refreshMs(ctx)],
  ];
  for (const [name, expected] of constants) {
    if (!Number.isFinite(expected)) continue;
    const match = app.text.match(new RegExp(`${name}\\s*:\\s*=\\s*(-?\\d+(?:\\.\\d+)?)`));
    const actual = match?.[1];
    if (actual === undefined) {
      // Deleting the named formula deletes the only comparison that pins the
      // value, so a WARN here is a switch that turns the check off. The
      // delegation limit and the critical-path thresholds are exactly the
      // numbers that must not be allowed to drift unobserved.
      out.error('powerapps.constant.missing', `Named formula ${name} is not declared in App.fx.yaml, so the contract value ${expected} is not pinned anywhere in the app and nothing would notice it changing.`, {
        ...where,
        expected: `${name}: =${expected}`,
        actual: '(absent)',
      });
      continue;
    }
    out.expectEqual('powerapps.constant', `${name}`, String(expected), actual, where);
  }
}

function compareSets(
  out: Collector,
  code: string,
  what: string,
  expected: readonly string[],
  actual: readonly string[],
  where: FindingDetail,
): void {
  const e = [...expected].sort();
  const a = [...actual].sort();
  if (JSON.stringify(e) === JSON.stringify(a)) return;
  out.error(code, `${what} does not match the contract.`, {
    ...where,
    expected: e.join(', ') || '(empty)',
    actual: a.join(', ') || '(empty)',
  });
}

/* --------------------------------------------------- data source metadata */

interface DataSourceFile {
  readonly ContractKey?: string;
  readonly ContractVersion?: string;
  readonly DataSources?: readonly {
    readonly Name?: string;
    readonly RelativeUrl?: string;
    readonly TemplateType?: number;
    readonly ColumnsMetadata?: readonly {
      readonly Name?: string;
      readonly DisplayName?: string;
      readonly SharePointType?: string;
      readonly IsRequired?: boolean;
      readonly IsIndexed?: boolean;
      readonly EnforceUniqueValues?: boolean;
      readonly Choices?: readonly string[];
    }[];
  }[];
}

/**
 * V-1 / V-2. Data source descriptors, against an expected set.
 *
 * The previous version globbed the directory and iterated whatever it found, so
 * deleting `Source/DataSources/` entirely produced ZERO findings: roughly forty
 * column assertions vanished and the printed note - which came from a different
 * function - still reported a healthy count. It also did
 * `if (key === undefined) continue`, so renaming one `ContractKey` to
 * `ContractKeyX` silently disabled every assertion in that file.
 *
 * Both holes are the same mistake: the check derived what it should examine
 * from what happened to be present. The expected set below is a literal, and a
 * descriptor that cannot say which contract list it describes is an error.
 */

/** SharePoint list/library descriptors the canvas app must ship. */
const EXPECTED_SHAREPOINT_DATA_SOURCES: readonly string[] = [
  'AuditLog',
  'DocumentRegistry',
  'ReviewAssignments',
  'eCTDDocuments',
];

/** Connector descriptors the app must ship. These carry no ContractKey. */
const EXPECTED_CONNECTOR_DATA_SOURCES: readonly string[] = ['Office365Groups', 'Office365Users'];

function checkDataSourceMetadata(ctx: RepoContext, out: Collector): void {
  const dir = `${SOURCE_DIR}DataSources/`;
  const present = new Map<string, string>();
  for (const file of ctx.glob(dir, '.json')) {
    present.set(file.slice(dir.length).replace(/\.json$/, ''), file);
  }

  const expected = [...EXPECTED_SHAREPOINT_DATA_SOURCES, ...EXPECTED_CONNECTOR_DATA_SOURCES];
  for (const name of expected) {
    if (present.has(name)) continue;
    out.error('powerapps.dataSource.missing', `Data source descriptor "${name}.json" is missing. Every column assertion it carries stops being made, and the app has no binding for that data source.`, {
      file: `${dir}${name}.json`,
      expected: 'the descriptor to exist',
      actual: `${dir} contains ${[...present.keys()].join(', ') || '(nothing)'}`,
    });
  }
  for (const [name, file] of present) {
    if (expected.includes(name)) continue;
    out.error('powerapps.dataSource.unexpected', `"${name}.json" is a data source descriptor this validator does not know about. Add it to EXPECTED_SHAREPOINT_DATA_SOURCES or EXPECTED_CONNECTOR_DATA_SOURCES in tools/validate/checks/powerapps.ts so it is covered, or remove it.`, { file, actual: name });
  }

  let descriptors = 0;
  let columnAssertions = 0;

  for (const [name, file] of [...present].sort()) {
    let parsed: DataSourceFile;
    try {
      parsed = ctx.readJson<DataSourceFile>(file);
    } catch (error: unknown) {
      out.error('powerapps.dataSource.parse', `Data source descriptor does not parse: ${String(error)}`, { file });
      continue;
    }
    descriptors += 1;

    // Every descriptor pins itself to a contract version. A stale one means the
    // file was written against a contract that no longer exists.
    const declaredVersion = parsed.ContractVersion;
    if (declaredVersion === undefined) {
      out.error('powerapps.dataSource.noContractVersion', `Data source descriptor "${name}.json" declares no ContractVersion, so nothing records which contract it was generated from.`, {
        file,
        expected: ctx.contract.contractVersion,
        actual: '(absent)',
      });
    } else if (declaredVersion !== ctx.contract.contractVersion) {
      out.error('powerapps.dataSource.staleContractVersion', `Data source descriptor "${name}.json" was generated from contract ${declaredVersion}; the contract is now ${ctx.contract.contractVersion}.`, {
        file,
        expected: ctx.contract.contractVersion,
        actual: declaredVersion,
      });
    }

    if (!EXPECTED_SHAREPOINT_DATA_SOURCES.includes(name)) continue;

    const key = parsed.ContractKey;
    if (key === undefined) {
      // Never `continue` past this. A descriptor that does not say which
      // contract list it describes disables every assertion below it, and the
      // check that is supposed to notice is this one.
      out.error('powerapps.dataSource.noContractKey', `Data source descriptor "${name}.json" declares no ContractKey, so nothing can compare its column metadata with the contract. Every assertion this file exists to make silently stops being made.`, {
        file,
        expected: `ContractKey: "${name}"`,
        actual: '(absent)',
      });
      continue;
    }
    const list = ctx.listByKey(key);
    if (list === undefined) {
      out.error('powerapps.dataSource.unknownList', `Data source declares ContractKey "${key}", which is not a contract list or library.`, { file, actual: key });
      continue;
    }
    if (key !== name) {
      out.error('powerapps.dataSource.keyFilenameMismatch', `"${name}.json" declares ContractKey "${key}". The file name and the key must agree, or the expected-set check above is guarding a different list from the one the file describes.`, {
        file,
        expected: name,
        actual: key,
      });
    }
    const source = parsed.DataSources?.[0];
    if (source === undefined) {
      out.error('powerapps.dataSource.noDataSources', `Data source descriptor "${name}.json" declares no DataSources entry, so the app has nothing to bind.`, { file });
      continue;
    }
    const where: FindingDetail = { file, location: key };
    out.expectEqual('powerapps.dataSource.name', `${key}: DataSource Name`, list.title, source.Name, where);
    out.expectEqual('powerapps.dataSource.url', `${key}: RelativeUrl`, list.url, source.RelativeUrl, where);
    out.expectEqual('powerapps.dataSource.templateType', `${key}: TemplateType`, list.templateType, source.TemplateType, where);

    const columns = source.ColumnsMetadata ?? [];
    if (columns.length === 0) {
      out.error('powerapps.dataSource.noColumns', `Data source descriptor "${name}.json" carries no ColumnsMetadata, so none of the ${list.columns.length} contract columns are pinned.`, {
        ...where,
        expected: `${list.columns.length} columns`,
        actual: '0',
      });
    }
    const declared = new Set(columns.map((column) => column.Name ?? ''));
    for (const column of list.columns) {
      columnAssertions += 1;
      const found = columns.find((entry) => entry.Name === column.name);
      if (found === undefined) {
        out.error('powerapps.dataSource.missingColumn', `Data source for ${key} omits contract column "${column.name}".`, { ...where, expected: column.name, actual: '(absent)' });
        continue;
      }
      out.expectEqual('powerapps.dataSource.displayName', `${key}.${column.name}: DisplayName`, column.displayName, found.DisplayName, where);
      out.expectEqual('powerapps.dataSource.type', `${key}.${column.name}: SharePointType`, column.type, found.SharePointType, where);
      out.expectEqual('powerapps.dataSource.required', `${key}.${column.name}: IsRequired`, column.required ?? false, found.IsRequired ?? false, where);
      out.expectEqual('powerapps.dataSource.indexed', `${key}.${column.name}: IsIndexed`, column.indexed ?? false, found.IsIndexed ?? false, where);
      if (column.choices !== undefined) {
        out.expectEqual('powerapps.dataSource.choices', `${key}.${column.name}: Choices`, column.choices, found.Choices, where);
      }
    }
    for (const columnName of declared) {
      if (columnName !== '' && ctx.columnOf(list, columnName) === undefined) {
        out.error('powerapps.dataSource.extraColumn', `Data source for ${key} declares column "${columnName}", which is not in the contract.`, { ...where, actual: columnName });
      }
    }
  }

  out.note(`data sources: ${descriptors} descriptor(s) examined of ${expected.length} expected, ${columnAssertions} column assertion(s) made.`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ------------------------------------------------- runtime-semantics parity */

const ENGINE_READINESS_FILE = 'engine/src/readiness.ts';

/**
 * The value expression that follows `Key:` in a Power Fx record literal, up to
 * the comma that ends it. Bracket-aware, so a nested `If(a, b, c)` is not cut in
 * half at its first argument separator.
 */
function valueAfterKey(code: string, from: number): string {
  let depth = 0;
  for (let i = from; i < code.length && i - from < 2000; i += 1) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return code.slice(from, i);
      depth -= 1;
    } else if (c === ',' && depth === 0) {
      return code.slice(from, i);
    }
  }
  return code.slice(from, Math.min(code.length, from + 2000));
}

/** The `=...` body of a named Power Fx user-defined function, if it is declared. */
function udfBody(app: SourceFile, signature: string): string | undefined {
  const at = app.text.indexOf(`"${signature}"`);
  if (at < 0) return undefined;
  // The next declaration starts at a quoted signature or a `name:` at the same
  // indentation; 900 characters is comfortably longer than any body here.
  return app.formulaText.slice(at, at + 900);
}

/** Double-quoted string literals inside a fragment of Power Fx. */
function quotedValues(fragment: string): string[] {
  return [...fragment.matchAll(/"((?:[^"]|"")*)"/g)]
    .map((match) => (match[1] ?? '').replace(/""/g, '"'))
    .filter((value) => value.length > 0);
}

/**
 * `IsReadyStatus` and `IsTerminalStatus` are the two predicates every screen
 * routes its status decisions through. They were transcribed by hand and
 * compared with nothing.
 */
function checkStatusPredicates(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const machine = ctx.contract.statusMachine;
  const cases: readonly (readonly [string, string, readonly string[]])[] = [
    ['IsReadyStatus', 'IsReadyStatus(statusName: Text): Boolean', machine.readyStatuses],
    ['IsTerminalStatus', 'IsTerminalStatus(statusName: Text): Boolean', machine.terminal],
  ];

  for (const [name, signature, expected] of cases) {
    const where: FindingDetail = { file: app.path, location: `App.Formulas.${name}` };
    const body = udfBody(app, signature);
    if (body === undefined) {
      out.error('powerapps.predicate.missing', `App.fx.yaml declares no ${name}() function, so the app has no transcription of the contract's ${name === 'IsReadyStatus' ? 'readyStatuses' : 'terminal'} set.`, where);
      continue;
    }
    // Everything up to the end of the single-expression body: the comparisons
    // are all `statusName = "..."`, so the quoted values are the set.
    const declared = quotedValues(body.slice(body.indexOf('=') + 1, body.indexOf('\n\n') >= 0 ? body.indexOf('\n\n') : body.length));
    const actual = [...new Set(declared)].sort();
    const wanted = [...expected].sort();
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      out.error('powerapps.predicate.set', `${name}() does not enumerate the contract set.`, {
        ...where,
        expected: wanted.join(', ') || '(empty)',
        actual: actual.join(', ') || '(empty)',
      });
    }
  }
}

/**
 * The `EscalationLevel` reset predicate.
 *
 * The engine resets on any ready status; the app reset on `IsTerminalStatus`,
 * which is `Submitted` alone. A document that hit tier 3, got approved and was
 * reopened therefore kept its level, and because the reminder only acts when the
 * computed tier EXCEEDS the stored one, its next overdue episode skipped the
 * owner reminder and opened at the director. CI was blind to it because nothing
 * compared the two predicates.
 */
/**
 * The set of status literals a single-argument Power Fx predicate tests for,
 * following one level of indirection through other user-defined functions.
 *
 * `ResetsEscalationLevel(s) = IsReadyStatus(s)` has no literals of its own, so
 * the check has to follow the call rather than conclude the predicate is empty.
 */
function predicateStatusSet(app: SourceFile, name: string, seen: Set<string> = new Set()): string[] | undefined {
  if (seen.has(name)) return undefined;
  seen.add(name);
  const at = app.text.indexOf(`"${name}(`);
  if (at < 0) return undefined;
  const body = app.formulaText.slice(at, at + 900);
  const expression = body.slice(body.indexOf('=') + 1);
  const stop = expression.indexOf('\n\n');
  const fragment = stop >= 0 ? expression.slice(0, stop) : expression;

  const literals = quotedValues(fragment);
  if (literals.length > 0) return [...new Set(literals)];

  for (const call of fragment.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const callee = call[1];
    if (callee === undefined || callee === name) continue;
    const nested = predicateStatusSet(app, callee, seen);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function checkEscalationReset(ctx: RepoContext, out: Collector, app: SourceFile, files: readonly SourceFile[]): void {
  const resetStatuses = ctx.contract.statusMachine.escalationResetStatuses ?? ctx.contract.statusMachine.readyStatuses;
  const terminal = ctx.contract.statusMachine.terminal;
  const resetsOnTerminalOnly =
    [...resetStatuses].sort().join('|') === [...terminal].sort().join('|');

  let sites = 0;
  for (const file of files) {
    for (const match of file.code.matchAll(/(?<![A-Za-z0-9_])EscalationLevel\s*:/g)) {
      const at = match.index;
      if (at === undefined) continue;
      const expression = valueAfterKey(file.code, at + match[0].length);
      // A plain pass-through (`EscalationLevel: d.EscalationLevel`) is a read,
      // not a reset site.
      if (!/\bIf\s*\(/.test(expression)) continue;
      sites += 1;
      const where: FindingDetail = { file: file.path, location: `line ${lineAt(file.text, at)}` };

      // The gate may be IsReadyStatus() directly or a named predicate that
      // delegates to it. Either is fine; what has to hold is that the set of
      // statuses it fires on is the contract's reset set.
      const gate = /\bIf\s*\(\s*(?:!\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(expression)?.[1];
      const gateSet = gate === undefined ? undefined : predicateStatusSet(app, gate);
      if (gateSet !== undefined) {
        const actual = [...gateSet].sort().join(', ');
        const wanted = [...resetStatuses].sort().join(', ');
        if (actual === wanted) continue;
        if (actual === [...terminal].sort().join(', ')) {
          out.error('powerapps.escalationReset.terminalOnly', `The EscalationLevel reset fires only on the terminal status set [${terminal.join(', ')}] via ${String(gate)}(). The contract resets on [${resetStatuses.join(', ')}], and the engine does the same. A document that was ever overdue keeps its tier through approval, so its next overdue episode skips the tier-1 owner reminder and opens at the director.`, {
            ...where,
            expected: wanted,
            actual,
          });
          continue;
        }
        out.error('powerapps.escalationReset.wrongSet', `The EscalationLevel reset is gated on ${String(gate)}(), which fires on [${actual}] rather than the contract's escalationResetStatuses.`, {
          ...where,
          expected: wanted,
          actual,
        });
        continue;
      }

      const usesTerminal = /\bIsTerminalStatus\s*\(/.test(expression);
      if (usesTerminal && !resetsOnTerminalOnly) {
        out.error('powerapps.escalationReset.terminalOnly', `The EscalationLevel reset is gated on IsTerminalStatus(), which is only [${terminal.join(', ')}]. The contract resets on [${resetStatuses.join(', ')}], and the engine does the same. A document that was ever overdue keeps its tier through approval, so its next overdue episode skips the tier-1 owner reminder and opens at the director.`, {
          ...where,
          expected: `IsReadyStatus(...) - contract statusMachine.escalationResetStatuses = ${resetStatuses.join(', ')}`,
          actual: expression.replace(/\s+/g, ' ').trim().slice(0, 160),
        });
        continue;
      }
      out.error('powerapps.escalationReset.unknownPredicate', 'The EscalationLevel reset is not gated on the contract ready-status predicate, so nothing pins when the escalation tier returns to zero.', {
        ...where,
        expected: 'IsReadyStatus(...)',
        actual: expression.replace(/\s+/g, ' ').trim().slice(0, 160),
      });
    }
  }

  if (sites === 0) {
    out.error('powerapps.escalationReset.noSite', 'No Power Fx write resets EscalationLevel. A document that reaches a ready status keeps the tier it escalated to, so it can never notify again after being reopened.', {
      file: SOURCE_DIR,
      expected: 'at least one Patch writing EscalationLevel: If(IsReadyStatus(...), 0, ...)',
      actual: '(none)',
    });
  } else {
    out.note(`escalation reset: ${sites} conditional EscalationLevel write(s) checked against statusMachine.escalationResetStatuses.`);
  }
}

/**
 * Rounding order.
 *
 * `engine/src/readiness.ts` computes `(ready * 100) / total` and says in a
 * comment that the ordering is load-bearing: dividing first loses exact halves
 * to binary floating point, so `roundHalfUp` rounds the wrong way on values such
 * as 23/40. The Power Fx transcription divided first. Both sides are pinned
 * here so neither can drift alone.
 */
function checkReadinessRounding(ctx: RepoContext, out: Collector, app: SourceFile): void {
  const where: FindingDetail = { file: app.path, location: 'App.Formulas.ReadinessPercent' };
  const body = udfBody(app, 'ReadinessPercent(readyCount: Number, totalCount: Number): Number');
  if (body === undefined) {
    out.error('powerapps.readiness.missing', 'App.fx.yaml declares no ReadinessPercent() function, so the readiness arithmetic the whole dashboard rests on is not transcribed anywhere the validator can compare.', where);
  } else {
    const line = body.replace(/\s+/g, ' ');
    const multiplyFirst = /readyCount\s*\*\s*100/.test(line);
    const divideFirst = /readyCount\s*\/\s*totalCount\s*\*\s*100/.test(line);
    if (divideFirst || !multiplyFirst) {
      out.error('powerapps.readiness.roundingOrder', 'ReadinessPercent() divides before multiplying. The engine computes (ready * 100) / total precisely so exact halves survive: dividing first turns 23/40 into 0.5749999... and roundHalfUp then reports 57% where the engine reports 58%.', {
        ...where,
        expected: 'Round((readyCount * 100) / totalCount, 0)',
        actual: line.slice(0, 200),
      });
    }
    const precision = ctx.contract.readinessScoring.precision;
    if (!new RegExp(`Round\\s*\\([^)]*,\\s*${precision}\\s*\\)`).test(line) && !line.includes(`, ${precision})`)) {
      out.error('powerapps.readiness.precision', `ReadinessPercent() does not round to the contract precision of ${precision}.`, {
        ...where,
        expected: `Round(..., ${precision})`,
        actual: line.slice(0, 200),
      });
    }
  }

  // The other half of the pair. If the engine ever divides first the app is
  // "correct" against a moved target, so both sides are asserted.
  if (!ctx.exists(ENGINE_READINESS_FILE)) {
    out.error('powerapps.readiness.engineMissing', 'engine/src/readiness.ts is missing, so the rounding order the app is compared against has no reference implementation.', { file: ENGINE_READINESS_FILE });
    return;
  }
  const engine = ctx.read(ENGINE_READINESS_FILE).replace(/\s+/g, ' ');
  if (!/\(\s*ready\s*\*\s*100\s*\)\s*\/\s*total/.test(engine)) {
    out.error('powerapps.readiness.engineRoundingOrder', 'engine/src/readiness.ts no longer computes (ready * 100) / total. The Power Fx transcription is checked against this ordering, so changing it here silently moves what the app is required to match.', {
      file: ENGINE_READINESS_FILE,
      expected: '(ready * 100) / total',
      actual: 'a different ordering',
    });
  }
}

/**
 * D-13. Person columns are not delegable in Power Apps. Filtering on one forces
 * the whole predicate client-side, which truncates at the delegation limit and
 * returns a short answer that still looks like an answer - a reviewer whose
 * documents sat past the first page opened their only screen and saw nothing.
 * The contract adds indexed `OwnerEmailText` / `ReviewerEmailText` shadows for
 * exactly this, so a query that still reaches for the Person column is a defect.
 */
function checkPersonColumnDelegation(ctx: RepoContext, out: Collector, files: readonly SourceFile[]): void {
  const registry = ctx.listByKey('DocumentRegistry');
  if (registry === undefined) return;

  // Person column -> its indexed Text shadow, derived from the contract.
  const shadows = new Map<string, string>();
  for (const column of registry.columns) {
    if (column.type !== 'User') continue;
    const shadow = `${column.name}EmailText`;
    if (ctx.columnOf(registry, shadow) !== undefined) shadows.set(column.name, shadow);
  }
  if (shadows.size === 0) return;

  const delegableQueries = ['Filter', 'LookUp', 'SortByColumns', 'Sort'];
  let flagged = 0;
  for (const file of files) {
    for (const call of findCalls(file.code, delegableQueries)) {
      const first = call.argList[0]?.trim();
      if (first === undefined) continue;
      const listKey = DATA_SOURCE_TO_LIST[first];
      if (listKey === undefined) continue;
      const predicate = call.argList.slice(1).join(',');
      for (const [person, shadow] of shadows) {
        const pattern = new RegExp(`(?<![A-Za-z0-9_.])${person}\\s*(?:\\.\\s*[A-Za-z]+\\s*)?(?:=|<>)`);
        if (!pattern.test(predicate)) continue;
        flagged += 1;
        out.error('powerapps.personDelegation', `A ${call.name}() over "${first}" filters on the Person column "${person}". SharePoint Person columns are never delegable, so the predicate runs client-side over at most the delegation limit and silently hides every row past it.`, {
          file: file.path,
          location: `line ${lineAt(file.text, call.index)}`,
          expected: `${shadow} (the indexed Text shadow the contract adds for this)`,
          actual: predicate.replace(/\s+/g, ' ').trim().slice(0, 160),
        });
      }
    }
  }

  // Floor: the shadow columns exist only to be used. If nothing references them
  // the delegation problem D-13 describes is still live, whatever the schema
  // says.
  const allCode = files.map((file) => file.code).join('\n');
  for (const shadow of shadows.values()) {
    if (allCode.includes(shadow)) continue;
    out.error('powerapps.personDelegation.shadowUnused', `The contract declares the indexed Text column "${shadow}" so person filtering can be delegated, but no Power Fx formula references it. The column is being maintained for nothing and the queries it exists to fix are still client-side.`, {
      file: SOURCE_DIR,
      expected: `at least one reference to ${shadow}`,
      actual: '(none)',
    });
  }
  out.note(`person delegation: ${shadows.size} Person column(s) with indexed Text shadows, ${flagged} non-delegable filter(s) found.`);
}
