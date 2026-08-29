/**
 * Check 2 - the PnP provisioning template must be a faithful transcription of
 * the contract.
 *
 * Every attribute compared here is one that silently changes runtime behaviour
 * if it drifts: an index that was not created makes a view break past the 5000
 * item threshold, a choice list in the wrong order changes what the default
 * dropdown offers, a missing EnforceUniqueValues makes the lookup fail to
 * provision at all, and a duplicated field GUID makes the second field silently
 * bind to the first.
 */
import { XMLParser } from 'fast-xml-parser';
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';
import type { ContractColumn, ContractList } from '../contract-types.js';

const TEMPLATE_FILE = 'infra/sharepoint/templates/reguflow-provisioning.xml';
const V4_GUID = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\}?$/i;

export const id = 'sharepoint';
export const title = 'Provisioning template vs contract';

type XmlNode = Record<string, unknown>;

const ARRAY_TAGS = new Set([
  'pnp:ListInstance',
  'pnp:Field',
  'Field',
  'View',
  'FieldRef',
  'pnp:FieldRef',
  'CHOICE',
  'pnp:SiteGroup',
]);

export function run(ctx: RepoContext, out: Collector): void {
  if (!ctx.exists(TEMPLATE_FILE)) {
    out.error('sharepoint.missingTemplate', 'The PnP provisioning template is missing.', { file: TEMPLATE_FILE });
    return;
  }
  const xml = ctx.read(TEMPLATE_FILE);

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseAttributeValue: false,
    trimValues: true,
    isArray: (name) => ARRAY_TAGS.has(name),
  });

  let doc: XmlNode;
  try {
    doc = parser.parse(xml) as XmlNode;
  } catch (error: unknown) {
    out.error('sharepoint.parse', `The provisioning template is not well-formed XML: ${String(error)}`, { file: TEMPLATE_FILE });
    return;
  }

  const template = dig(doc, ['pnp:Provisioning', 'pnp:Templates', 'pnp:ProvisioningTemplate']);
  const listInstances = asArray(dig(template, ['pnp:Lists', 'pnp:ListInstance']));
  if (listInstances.length === 0) {
    out.error('sharepoint.noLists', 'The provisioning template declares no pnp:ListInstance elements.', { file: TEMPLATE_FILE });
    return;
  }

  const byTitle = new Map<string, XmlNode>();
  for (const instance of listInstances) {
    const listTitle = attr(instance, 'Title');
    if (listTitle !== undefined) byTitle.set(listTitle, instance);
  }

  const guidOwners = new Map<string, string>();
  let fieldCount = 0;
  for (const instance of listInstances) fieldCount += asArray(dig(instance, ['pnp:Fields', 'Field'])).length;

  for (const { list, isLibrary } of ctx.allLists()) {
    const instance = byTitle.get(list.title);
    if (instance === undefined) {
      out.error('sharepoint.list.missing', `The template does not provision ${isLibrary ? 'library' : 'list'} "${list.title}".`, {
        file: TEMPLATE_FILE,
        location: `contract ${list.key}`,
        expected: `<pnp:ListInstance Title="${list.title}">`,
        actual: `(absent) - template provides ${[...byTitle.keys()].join(', ')}`,
      });
      continue;
    }
    checkListAttributes(ctx, out, list, instance);
    checkFields(ctx, out, list, instance, guidOwners);
    checkViews(ctx, out, list, instance);
  }

  out.note(`compared ${ctx.allLists().length} contract lists/libraries against ${listInstances.length} provisioned lists and ${fieldCount} fields (${guidOwners.size} distinct field GUIDs).`);

  for (const instance of listInstances) {
    const listTitle = attr(instance, 'Title') ?? '(untitled)';
    if (ctx.listByTitle(listTitle) === undefined) {
      out.error('sharepoint.list.extra', `The template provisions list "${listTitle}", which is not in the contract.`, {
        file: TEMPLATE_FILE,
        location: ctx.lineOf(TEMPLATE_FILE, `Title="${listTitle}"`),
      });
    }
  }
}

function checkListAttributes(ctx: RepoContext, out: Collector, list: ContractList, instance: XmlNode): void {
  const where: FindingDetail = {
    file: TEMPLATE_FILE,
    location: ctx.lineOf(TEMPLATE_FILE, `Title="${list.title}"`) ?? list.title,
  };
  out.expectEqual('sharepoint.list.url', `${list.key}: ListInstance Url`, list.url, attr(instance, 'Url'), where);
  out.expectEqual('sharepoint.list.templateType', `${list.key}: ListInstance TemplateType`, String(list.templateType), attr(instance, 'TemplateType'), where);
  if (list.enableVersioning !== undefined) {
    out.expectEqual('sharepoint.list.versioning', `${list.key}: ListInstance EnableVersioning`, String(list.enableVersioning), lower(attr(instance, 'EnableVersioning')), where);
  }
  if (list.majorVersionLimit !== undefined) {
    out.expectEqual('sharepoint.list.maxVersions', `${list.key}: ListInstance MaxVersionLimit`, String(list.majorVersionLimit), attr(instance, 'MaxVersionLimit'), where);
  }
  if (list.enableMinorVersions !== undefined) {
    out.expectEqual('sharepoint.list.minorVersions', `${list.key}: ListInstance EnableMinorVersions`, String(list.enableMinorVersions), lower(attr(instance, 'EnableMinorVersions')), where);
  }
}

function checkFields(
  ctx: RepoContext,
  out: Collector,
  list: ContractList,
  instance: XmlNode,
  guidOwners: Map<string, string>,
): void {
  const fields = asArray(dig(instance, ['pnp:Fields', 'Field']));
  const byName = new Map<string, XmlNode>();
  for (const field of fields) {
    const name = attr(field, 'Name');
    if (name !== undefined) byName.set(name, field);

    const guid = attr(field, 'ID');
    const where: FindingDetail = {
      file: TEMPLATE_FILE,
      location: ctx.lineOf(TEMPLATE_FILE, `Name="${name ?? ''}" StaticName`) ?? `${list.title}/${name ?? '?'}`,
    };
    if (guid === undefined) {
      out.error('sharepoint.field.noGuid', `Field "${name ?? '?'}" on "${list.title}" has no ID attribute.`, where);
    } else {
      if (!V4_GUID.test(guid)) {
        out.error('sharepoint.field.guidNotV4', `Field "${name ?? '?'}" on "${list.title}" has an ID that is not a syntactically valid v4 GUID.`, {
          ...where,
          expected: 'xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx',
          actual: guid,
        });
      }
      const key = guid.toLowerCase().replace(/[{}]/g, '');
      const owner = guidOwners.get(key);
      if (owner !== undefined) {
        out.error('sharepoint.field.duplicateGuid', `Field GUID ${guid} is used twice; the second field would silently bind to the first.`, {
          ...where,
          expected: 'a unique GUID per field',
          actual: `also used by ${owner}`,
        });
      } else {
        guidOwners.set(key, `${list.title}/${name ?? '?'}`);
      }
    }

    const staticName = attr(field, 'StaticName');
    if (name !== undefined && staticName !== undefined && staticName !== name) {
      out.error('sharepoint.field.staticNameMismatch', `Field "${name}" on "${list.title}" has a StaticName that differs from its Name.`, {
        ...where,
        expected: name,
        actual: staticName,
      });
    }
  }

  for (const column of list.columns) {
    const field = byName.get(column.name);
    if (field === undefined) {
      out.error('sharepoint.field.missing', `The template does not provision column "${column.name}" on "${list.title}".`, {
        file: TEMPLATE_FILE,
        location: list.title,
        expected: `<Field Name="${column.name}" ...>`,
        actual: '(absent)',
      });
      continue;
    }
    compareField(ctx, out, list, column, field);
  }

  for (const [name] of byName) {
    if (ctx.columnOf(list, name) === undefined) {
      out.error('sharepoint.field.extra', `The template provisions column "${name}" on "${list.title}", which is not in the contract.`, {
        file: TEMPLATE_FILE,
        location: ctx.lineOf(TEMPLATE_FILE, `Name="${name}" StaticName`) ?? `${list.title}/${name}`,
        expected: 'a matching contract column',
        actual: name,
      });
    }
  }
}

function compareField(
  ctx: RepoContext,
  out: Collector,
  list: ContractList,
  column: ContractColumn,
  field: XmlNode,
): void {
  const where: FindingDetail = {
    file: TEMPLATE_FILE,
    location: ctx.lineOf(TEMPLATE_FILE, `Name="${column.name}" StaticName`) ?? `${list.title}/${column.name}`,
  };
  const label = `${list.key}.${column.name}`;

  out.expectEqual('sharepoint.field.displayName', `${label}: DisplayName`, column.displayName, attr(field, 'DisplayName'), where);
  out.expectEqual('sharepoint.field.type', `${label}: Type`, column.type, attr(field, 'Type'), where);
  out.expectEqual('sharepoint.field.required', `${label}: Required`, boolText(column.required ?? false), boolText(attr(field, 'Required')), where);
  out.expectEqual('sharepoint.field.indexed', `${label}: Indexed`, boolText(column.indexed ?? false), boolText(attr(field, 'Indexed')), where);
  out.expectEqual('sharepoint.field.unique', `${label}: EnforceUniqueValues`, boolText(column.enforceUniqueValues ?? false), boolText(attr(field, 'EnforceUniqueValues')), where);

  if (column.maxLength !== undefined) {
    out.expectEqual('sharepoint.field.maxLength', `${label}: MaxLength`, String(column.maxLength), attr(field, 'MaxLength'), where);
  }
  if (column.numLines !== undefined) {
    out.expectEqual('sharepoint.field.numLines', `${label}: NumLines`, String(column.numLines), attr(field, 'NumLines'), where);
  }
  if (column.type === 'Note') {
    out.expectEqual('sharepoint.field.appendOnly', `${label}: AppendOnly`, boolText(column.appendOnly ?? false), boolText(attr(field, 'AppendOnly')), where);
    if (column.richText !== undefined) {
      out.expectEqual('sharepoint.field.richText', `${label}: RichText`, boolText(column.richText), boolText(attr(field, 'RichText')), where);
    }
    const numLines = attr(field, 'NumLines');
    if (numLines === undefined) {
      out.warn('sharepoint.field.numLinesAbsent', `${label}: the template declares no NumLines for a Note column; SharePoint defaults to 6.`, where);
    }
  }

  if (column.choices !== undefined) {
    const choices = asArray(dig(field, ['CHOICES', 'CHOICE'])).map((entry) => textOf(entry));
    const expected = [...column.choices];
    if (JSON.stringify(choices) !== JSON.stringify(expected)) {
      out.error('sharepoint.field.choices', `${label}: the CHOICES list does not match the contract (values and order both matter - order drives the dropdown).`, {
        ...where,
        expected: JSON.stringify(expected),
        actual: JSON.stringify(choices),
      });
    }
  }

  const defaultValue = column.defaultValue;
  const templateDefault = textOf(field['Default']);
  if (defaultValue !== undefined) {
    out.expectEqual('sharepoint.field.default', `${label}: <Default>`, String(defaultValue), templateDefault, where);
  } else if (templateDefault !== undefined) {
    out.error('sharepoint.field.unexpectedDefault', `${label}: the template sets a default value the contract does not declare.`, {
      ...where,
      expected: '(no default)',
      actual: templateDefault,
    });
  }

  if (column.type === 'DateTime') {
    out.expectEqual('sharepoint.field.dateFormat', `${label}: DateTime Format`, column.displayFormat ?? 'DateOnly', attr(field, 'Format'), where);
  }
  if (column.type === 'URL' && column.format !== undefined) {
    out.expectEqual('sharepoint.field.urlFormat', `${label}: URL Format`, column.format, attr(field, 'Format'), where);
  }
  if (column.type === 'User') {
    out.expectEqual('sharepoint.field.userSelectionMode', `${label}: UserSelectionMode`, column.userSelectionMode ?? 'PeopleOnly', attr(field, 'UserSelectionMode'), where);
  }
  if (column.type === 'Lookup') {
    const target = column.lookupList === undefined ? undefined : ctx.listByKey(column.lookupList);
    const expectedList = target === undefined ? undefined : `{listid:${target.title}}`;
    out.expectEqual('sharepoint.field.lookupList', `${label}: Lookup List`, expectedList, attr(field, 'List'), where);
    out.expectEqual('sharepoint.field.lookupShowField', `${label}: Lookup ShowField`, column.lookupField, attr(field, 'ShowField'), where);
    out.expectEqual('sharepoint.field.lookupDelete', `${label}: RelationshipDeleteBehavior`, column.relationshipDeleteBehavior, attr(field, 'RelationshipDeleteBehavior'), where);
  }
  if (column.type === 'Number') {
    if (column.minimum !== undefined) out.expectEqual('sharepoint.field.min', `${label}: Min`, String(column.minimum), attr(field, 'Min'), where);
    if (column.maximum !== undefined) out.expectEqual('sharepoint.field.max', `${label}: Max`, String(column.maximum), attr(field, 'Max'), where);
  }
}

function checkViews(ctx: RepoContext, out: Collector, list: ContractList, instance: XmlNode): void {
  const views = asArray(dig(instance, ['pnp:Views', 'View']));
  for (const view of views) {
    const viewName = attr(view, 'DisplayName') ?? '(unnamed view)';
    const query = view['Query'];
    if (query === undefined || query === null || typeof query !== 'object') continue;
    for (const clause of ['Where', 'OrderBy'] as const) {
      const node = (query as XmlNode)[clause];
      if (node === undefined) continue;
      for (const fieldName of collectFieldRefNames(node)) {
        const column = ctx.columnOf(list, fieldName);
        if (column === undefined) {
          // System fields (ID, Modified, ...) are always indexable/sortable.
          continue;
        }
        if (column.indexed !== true) {
          out.error('sharepoint.view.unindexedFilter', `View "${viewName}" on "${list.title}" ${clause === 'Where' ? 'filters' : 'sorts'} on "${fieldName}", which is not indexed; the view breaks past the ${ctx.contract.limits.sharePointViewThreshold}-item threshold.`, {
            file: TEMPLATE_FILE,
            location: ctx.lineOf(TEMPLATE_FILE, `DisplayName="${viewName}"`) ?? `${list.title}/${viewName}`,
            expected: `${fieldName}.indexed = true, or a different ${clause} column`,
            actual: `${fieldName}.indexed = ${column.indexed ?? false}`,
          });
        }
      }
    }
  }
}

function collectFieldRefNames(node: unknown): string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as XmlNode;
    for (const [key, child] of Object.entries(record)) {
      if (key === 'FieldRef') {
        for (const ref of asArray(child)) {
          const name = attr(ref, 'Name');
          if (name !== undefined) found.push(name);
        }
      } else {
        visit(child);
      }
    }
  };
  visit(node);
  return found;
}

/* --------------------------------------------------------------- xml utils */

/**
 * Walks a path of element names. Intermediate steps collapse to the first
 * match; the FINAL step is returned untouched, so a repeated element such as
 * `Field` comes back as the whole array rather than just its first entry.
 */
function dig(node: unknown, path: readonly string[]): unknown {
  let current: unknown = node;
  for (const [index, step] of path.entries()) {
    if (current === null || typeof current !== 'object') return undefined;
    const next = (current as XmlNode)[step];
    if (index === path.length - 1) return next;
    current = Array.isArray(next) ? next[0] : next;
  }
  return current;
}

function asArray(value: unknown): XmlNode[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.filter((entry): entry is XmlNode => entry !== null && typeof entry === 'object' || typeof entry === 'string').map((entry) => (typeof entry === 'string' ? ({ '#text': entry } as XmlNode) : entry));
  if (typeof value === 'object') return [value as XmlNode];
  return [{ '#text': String(value) } as XmlNode];
}

function attr(node: XmlNode | undefined, name: string): string | undefined {
  if (node === undefined) return undefined;
  const value = node[`@_${name}`];
  return value === undefined || value === null ? undefined : String(value);
}

function textOf(node: unknown): string | undefined {
  if (node === undefined || node === null) return undefined;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) return textOf(node[0]);
  const text = (node as XmlNode)['#text'];
  return text === undefined || text === null ? undefined : String(text);
}

function lower(value: string | undefined): string | undefined {
  return value?.toLowerCase();
}

/** Normalises TRUE/true/True into `true` so XML casing never matters. */
function boolText(value: string | boolean | undefined): string {
  if (value === undefined) return 'false';
  if (typeof value === 'boolean') return String(value);
  return value.toLowerCase() === 'true' ? 'true' : value.toLowerCase() === 'false' ? 'false' : value;
}
