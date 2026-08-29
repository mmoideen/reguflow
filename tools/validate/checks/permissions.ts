/**
 * Check 9 - the role permission model, and the deployment scripts that apply it.
 *
 * This is the check the repository did not have. `roles[].listPermissions` is
 * the most carefully argued table in the contract - PRD 8.1 plus deviations
 * D-03 and D-04 - and until now it was compared against nothing at all. Setting
 * `DocumentReviewers.AuditLog = "Contribute"`, which is write access to the
 * append-only seven-year compliance record, passed both `npm test` and
 * `npm run validate`. So did `Executives.AuditLog = "Read"`, which reverses
 * D-04 outright.
 *
 * Three things are proved here:
 *
 *   1. the integrity rule, as a rule: no role but ITAdmins may hold a
 *      write-capable level on the Audit Log, whatever the table says;
 *   2. the individual decisions, as pinned literals, so reversing a documented
 *      deviation is an error and not a silent edit - and the deviation document
 *      that argues for each one still has to exist;
 *   3. that the two artifacts which actually apply the model - the PnP template
 *      and Set-ReguFlowPermissions.ps1 - can still express every level the
 *      contract asks for.
 *
 * The pinned table is deliberately NOT derived from the contract. A check that
 * reads its expectations out of the values under test proves nothing, and that
 * is exactly how this hole stayed open.
 */
import { XMLParser } from 'fast-xml-parser';
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';
import {
  AUDIT_LOG_LIST_KEY,
  AUDIT_LOG_WRITE_ROLE,
  PERMISSION_LEVELS,
  WRITE_CAPABLE_PERMISSIONS,
} from '../contract-types.js';

const CONTRACT_FILE = 'contracts/reguflow.contract.json';
const TEMPLATE_FILE = 'infra/sharepoint/templates/reguflow-provisioning.xml';
const DEVIATIONS_FILE = 'contracts/DEVIATIONS.md';
const SCRIPT_DIR = 'infra/sharepoint/scripts/';
const PERMISSIONS_SCRIPT = `${SCRIPT_DIR}Set-ReguFlowPermissions.ps1`;

export const id = 'permissions';
export const title = 'Role permission model and deployment scripts vs contract';

/**
 * The deployment scripts this repository ships.
 *
 * An explicit set, not a glob floor: `ctx.glob` returning nothing is exactly the
 * vacuous pass this check exists to close, and "some .ps1 files were found" is
 * not the same statement as "the permission script is still here".
 */
const EXPECTED_SCRIPTS: readonly string[] = [
  'Add-ReguFlowIndexes.ps1',
  'Deploy-ReguFlow.ps1',
  'Import-SampleData.ps1',
  'New-ReguFlowGroups.ps1',
  'ReguFlow.Common.psm1',
  'Remove-ReguFlow.ps1',
  'Set-ReguFlowPermissions.ps1',
];

interface PinnedGrant {
  readonly role: string;
  readonly list: string;
  readonly level: string;
  /** Why this exact value, in one line, so a failure explains itself. */
  readonly why: string;
}

/**
 * The permission decisions that are not free to change.
 *
 * Every entry here is a decision somebody argued for in writing. Changing one is
 * legitimate - but it has to be a decision, taken by editing this table and the
 * deviation that justifies it, not a one-character edit to a JSON file that
 * nothing reads back.
 */
const PINNED_GRANTS: readonly PinnedGrant[] = [
  {
    role: 'RegulatoryDirectors',
    list: 'AuditLog',
    level: 'Read',
    why: 'DEVIATIONS D-03: PRD 3.1 asks for Full Control, PRD 8.1 requires the audit log be writable only by the service account. The integrity requirement wins.',
  },
  {
    role: 'Executives',
    list: 'AuditLog',
    level: 'None',
    why: 'DEVIATIONS D-04: PRD 6.1 scopes executives to a scorecard with no document-level detail. The audit log is the most document-level surface in the system and doubles as a per-user activity record.',
  },
  {
    role: 'RegulatoryAssociates',
    list: 'AuditLog',
    level: 'Read',
    why: 'Associates can see the history of their own documents; PRD 8.1 stops them editing it.',
  },
  {
    role: 'DocumentReviewers',
    list: 'AuditLog',
    level: 'None',
    why: 'Reviewers work one screen and one list. The audit log is a per-user performance record they have no described use for.',
  },
  {
    role: 'ITAdmins',
    list: 'AuditLog',
    level: 'FullControl',
    why: 'The single break-glass holder. Set-ReguFlowPermissions.ps1 derives the expected-writers list for its own integrity assertion from exactly this grant.',
  },
  {
    role: 'DocumentReviewers',
    list: 'DocumentRegistry',
    level: 'Read',
    why: 'A reviewer with write access to the registry could set the status of the document they are reviewing, which defeats the whole review step.',
  },
  {
    role: 'Executives',
    list: 'DocumentRegistry',
    level: 'Read',
    why: 'PRD 6.1: read-only scorecard audience.',
  },
];

/** Roles that must hold no write-capable level on any container. */
const READ_ONLY_ROLES: readonly string[] = ['Executives'];

/** Deviation ids that must still be argued in DEVIATIONS.md for the pinned table to stand. */
const REQUIRED_DEVIATIONS: readonly string[] = ['D-03', 'D-04'];

export function run(ctx: RepoContext, out: Collector): void {
  checkAuditLogIntegrity(ctx, out);
  checkPinnedGrants(ctx, out);
  checkReadOnlyRoles(ctx, out);
  checkDeviationsDocumented(ctx, out);
  checkPermissionScript(ctx, out);
  checkTemplateGroups(ctx, out);
  checkScriptInventory(ctx, out);
}

/* ------------------------------------------------------- the integrity rule */

function checkAuditLogIntegrity(ctx: RepoContext, out: Collector): void {
  const auditLog = ctx.listByKey(AUDIT_LOG_LIST_KEY);
  if (auditLog === undefined) {
    out.error('permissions.auditLog.missing', `The contract declares no "${AUDIT_LOG_LIST_KEY}" list, so the append-only compliance record this check protects does not exist.`, {
      file: CONTRACT_FILE,
      location: 'lists',
    });
    return;
  }

  let writers = 0;
  for (const role of ctx.contract.roles) {
    const level = role.listPermissions[AUDIT_LOG_LIST_KEY];
    const where: FindingDetail = {
      file: CONTRACT_FILE,
      location: `roles.${role.key}.listPermissions.${AUDIT_LOG_LIST_KEY}`,
    };
    if (level === undefined) continue;
    if (!WRITE_CAPABLE_PERMISSIONS.includes(level)) continue;
    writers += 1;
    if (role.key === AUDIT_LOG_WRITE_ROLE) continue;
    out.error('permissions.auditLog.writeGrant', `Role "${role.key}" holds "${level}" on the Audit Log. That is write access to an append-only record retained for ${ctx.contract.retention.auditLogYears} years, which PRD 8.1 reserves for the service account. An audit trail an operational user can edit is not an audit trail.`, {
      ...where,
      expected: `a non-write level (${PERMISSION_LEVELS.filter((entry) => !WRITE_CAPABLE_PERMISSIONS.includes(entry)).join(' | ')}); only "${AUDIT_LOG_WRITE_ROLE}" may hold write`,
      actual: level,
    });
  }

  const adminLevel = ctx.contract.roles.find((role) => role.key === AUDIT_LOG_WRITE_ROLE)?.listPermissions[AUDIT_LOG_LIST_KEY];
  if (adminLevel === undefined) {
    out.error('permissions.auditLog.noAdminRole', `The contract declares no "${AUDIT_LOG_WRITE_ROLE}" role, so there is no break-glass holder and Set-ReguFlowPermissions.ps1 has an empty expected-writers list for its own integrity assertion.`, {
      file: CONTRACT_FILE,
      location: 'roles',
    });
  } else if (!WRITE_CAPABLE_PERMISSIONS.includes(adminLevel)) {
    out.error('permissions.auditLog.adminCannotRecover', `"${AUDIT_LOG_WRITE_ROLE}" holds "${adminLevel}" on the Audit Log. Nobody can then correct a bad row or run a retention export, and the deployment script's own audit-protection assertion has nothing to expect.`, {
      file: CONTRACT_FILE,
      location: `roles.${AUDIT_LOG_WRITE_ROLE}.listPermissions.${AUDIT_LOG_LIST_KEY}`,
      expected: WRITE_CAPABLE_PERMISSIONS.join(' | '),
      actual: adminLevel,
    });
  }

  out.note(`audit log: ${writers} role(s) hold a write-capable level, of which ${AUDIT_LOG_WRITE_ROLE} is the only one permitted.`);
}

/* -------------------------------------------------------- the pinned table */

function checkPinnedGrants(ctx: RepoContext, out: Collector): void {
  const roleKeys = new Set(ctx.contract.roles.map((role) => role.key));
  for (const pinned of PINNED_GRANTS) {
    const where: FindingDetail = {
      file: CONTRACT_FILE,
      location: `roles.${pinned.role}.listPermissions.${pinned.list}`,
    };
    if (!roleKeys.has(pinned.role)) {
      out.error('permissions.pinned.roleMissing', `Contract role "${pinned.role}" no longer exists, but the permission model pins a grant for it. ${pinned.why}`, {
        ...where,
        expected: `a role with key ${pinned.role}`,
        actual: `roles are ${[...roleKeys].join(', ')}`,
      });
      continue;
    }
    const role = ctx.contract.roles.find((entry) => entry.key === pinned.role);
    const actual = role?.listPermissions[pinned.list];
    if (actual === pinned.level) continue;
    out.error('permissions.pinned.changed', `Role "${pinned.role}" holds "${String(actual ?? '(absent)')}" on "${pinned.list}", not the level this permission model pins. ${pinned.why}`, {
      ...where,
      expected: pinned.level,
      actual: String(actual ?? '(absent)'),
    });
  }
  out.note(`${PINNED_GRANTS.length} pinned grant(s) compared against the contract.`);
}

function checkReadOnlyRoles(ctx: RepoContext, out: Collector): void {
  for (const roleKey of READ_ONLY_ROLES) {
    const role = ctx.contract.roles.find((entry) => entry.key === roleKey);
    if (role === undefined) continue;
    for (const [listKey, level] of Object.entries(role.listPermissions)) {
      if (!WRITE_CAPABLE_PERMISSIONS.includes(level)) continue;
      out.error('permissions.readOnlyRole.write', `Role "${roleKey}" holds "${level}" on "${listKey}". This is a read-only audience: PRD 6.1 gives it a scorecard, not the ability to change the data the scorecard is computed from.`, {
        file: CONTRACT_FILE,
        location: `roles.${roleKey}.listPermissions.${listKey}`,
        expected: 'Read or None',
        actual: level,
      });
    }
  }
}

/**
 * A pinned grant is only defensible while the argument for it is still in the
 * repository. Deleting the deviation and leaving the grant - or the reverse -
 * leaves a decision nobody can reconstruct in an audit three years from now.
 */
function checkDeviationsDocumented(ctx: RepoContext, out: Collector): void {
  if (!ctx.exists(DEVIATIONS_FILE)) {
    out.error('permissions.deviations.missing', 'contracts/DEVIATIONS.md is missing, so the permission grants that deliberately contradict the PRD have no recorded justification.', { file: DEVIATIONS_FILE });
    return;
  }
  const text = ctx.read(DEVIATIONS_FILE);
  for (const id of REQUIRED_DEVIATIONS) {
    // `\b` alone accepts `## D-03-removed`, because the boundary between "3"
    // and "-" is a word boundary. The id has to be the whole token.
    const heading = new RegExp(`^#{2,3}\\s*${id}(?![\\w-])`, 'm');
    if (!heading.test(text)) {
      out.error('permissions.deviations.undocumented', `Deviation ${id} is no longer documented in DEVIATIONS.md, but the permission model still pins the grant it argues for.`, {
        file: DEVIATIONS_FILE,
        expected: `a "## ${id}" section`,
        actual: '(absent)',
      });
    }
  }
}

/* ------------------------------------- the script that applies the contract */

/** `$name = 'value'` assignments, including `$script:` scoped ones. */
function scalarAssignments(script: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of script.matchAll(/^\s*\$(?:script:|global:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*'([^']*)'\s*$/gm)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) found.set(name, value);
  }
  return found;
}

/** Resolves `'literal'` or `$script:Variable` to its string value. */
function resolveValue(raw: string, scalars: Map<string, string>): string | undefined {
  const trimmed = raw.trim();
  const literal = /^'([^']*)'$/.exec(trimmed);
  if (literal !== null) return literal[1];
  const variable = /^\$(?:script:|global:)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  const name = variable?.[1];
  if (name === undefined) return undefined;
  return scalars.get(name);
}

function checkPermissionScript(ctx: RepoContext, out: Collector): void {
  const where: FindingDetail = { file: PERMISSIONS_SCRIPT };
  if (!ctx.exists(PERMISSIONS_SCRIPT)) {
    out.error('permissions.script.missing', 'Set-ReguFlowPermissions.ps1 is missing. Nothing applies the contract permission model to a real site, and nothing verifies the Audit Log is write-protected after deployment.', where);
    return;
  }
  const script = ctx.read(PERMISSIONS_SCRIPT);
  const scalars = scalarAssignments(script);

  // 1. The level -> SharePoint role-definition map. Every level the contract
  //    uses has to be in it; the script throws at deploy time otherwise, which
  //    is several weeks too late to be useful.
  const mapBlock = /\$roleNameMap\s*=\s*@\{([\s\S]*?)^\s*\}/m.exec(script);
  if (mapBlock === null || mapBlock[1] === undefined) {
    out.error('permissions.script.noRoleNameMap', 'Set-ReguFlowPermissions.ps1 declares no $roleNameMap, so nothing maps the contract permission levels onto SharePoint role definitions.', {
      ...where,
      expected: '$roleNameMap = @{ ... }',
      actual: '(absent)',
    });
    return;
  }
  const mapped = new Map<string, string>();
  for (const line of mapBlock[1].split('\n')) {
    const entry = /^\s*'([^']+)'\s*=\s*(.+?)\s*$/.exec(line);
    const key = entry?.[1];
    const rawValue = entry?.[2];
    if (key === undefined || rawValue === undefined) continue;
    const value = resolveValue(rawValue, scalars);
    if (value !== undefined) mapped.set(key, value);
  }

  const levelsUsed = new Set<string>();
  for (const role of ctx.contract.roles) {
    for (const level of Object.values(role.listPermissions)) levelsUsed.add(level);
  }
  for (const level of [...levelsUsed].sort()) {
    if (!mapped.has(level)) {
      out.error('permissions.script.unmappedLevel', `The contract grants permission level "${level}", which Set-ReguFlowPermissions.ps1 cannot translate into a SharePoint role definition. Deployment throws on the first role that asks for it.`, {
        ...where,
        location: '$roleNameMap',
        expected: `a $roleNameMap entry for "${level}"`,
        actual: `mapped: ${[...mapped.keys()].join(', ')}`,
      });
    }
  }

  // 2. Every write-capable contract level must land on a role definition the
  //    script's own audit-protection assertion recognises as write-capable.
  //    Without that, granting the Audit Log a level the assertion does not know
  //    about would pass the post-deployment verification silently.
  const writeBlock = /\$grantsWrite\s*=\s*@\(([^)]*)\)/.exec(script);
  if (writeBlock === null || writeBlock[1] === undefined) {
    out.error('permissions.script.noWriteVocabulary', 'Set-ReguFlowPermissions.ps1 declares no list of write-capable role definitions, so its Audit Log protection assertion cannot recognise a write grant.', {
      ...where,
      location: '$grantsWrite',
    });
  } else {
    const writeNames = new Set<string>();
    for (const raw of writeBlock[1].split(',')) {
      const value = resolveValue(raw, scalars);
      if (value !== undefined) writeNames.add(value);
    }
    for (const level of [...levelsUsed].sort()) {
      if (!WRITE_CAPABLE_PERMISSIONS.includes(level)) continue;
      const definition = mapped.get(level);
      if (definition === undefined) continue;
      if (!writeNames.has(definition)) {
        out.error('permissions.script.writeNotRecognised', `The contract's write-capable level "${level}" maps to SharePoint role definition "${definition}", which the script does not count as write access. A grant of it on the Audit Log would pass the post-deployment integrity assertion.`, {
          ...where,
          location: '$grantsWrite',
          expected: `"${definition}" listed in $grantsWrite`,
          actual: [...writeNames].join(', ') || '(empty)',
        });
      }
    }
  }

  // 3. The script's own hard-coded break-glass role has to be the one the
  //    contract designates.
  if (!new RegExp(`'${AUDIT_LOG_WRITE_ROLE}'`).test(script)) {
    out.error('permissions.script.adminRoleDrift', `Set-ReguFlowPermissions.ps1 does not reference the contract role "${AUDIT_LOG_WRITE_ROLE}", so its Audit Log expected-writers list is built from something other than the designated break-glass holder.`, {
      ...where,
      expected: `a reference to '${AUDIT_LOG_WRITE_ROLE}'`,
      actual: '(absent)',
    });
  }

  out.note(`permission script: ${mapped.size} level(s) mapped to SharePoint role definitions, ${levelsUsed.size} level(s) used by the contract.`);
}

/* --------------------------------------------- what the PnP template creates */

type XmlNode = Record<string, unknown>;

function attr(node: XmlNode | undefined, name: string): string | undefined {
  if (node === undefined) return undefined;
  const value = node[`@_${name}`];
  return value === undefined || value === null ? undefined : String(value);
}

function checkTemplateGroups(ctx: RepoContext, out: Collector): void {
  const where: FindingDetail = { file: TEMPLATE_FILE };
  if (!ctx.exists(TEMPLATE_FILE)) {
    out.error('permissions.template.missing', 'The PnP provisioning template is missing, so the SharePoint groups the permission model binds to are never created.', where);
    return;
  }
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseAttributeValue: false,
    trimValues: true,
    isArray: (name) => name === 'pnp:SiteGroup' || name === 'pnp:ListInstance',
  });
  let doc: XmlNode;
  try {
    doc = parser.parse(ctx.read(TEMPLATE_FILE)) as XmlNode;
  } catch (error: unknown) {
    out.error('permissions.template.parse', `The provisioning template is not well-formed XML: ${String(error)}`, where);
    return;
  }

  const templates = (doc['pnp:Provisioning'] as XmlNode | undefined)?.['pnp:Templates'] as XmlNode | undefined;
  const template = templates?.['pnp:ProvisioningTemplate'] as XmlNode | undefined;
  const security = template?.['pnp:Security'] as XmlNode | undefined;
  const siteGroups = (security?.['pnp:SiteGroups'] as XmlNode | undefined)?.['pnp:SiteGroup'];
  const groups: XmlNode[] = Array.isArray(siteGroups) ? (siteGroups as XmlNode[]) : [];

  if (groups.length === 0) {
    out.error('permissions.template.noGroups', 'The provisioning template declares no pnp:SiteGroup elements, so none of the SharePoint groups the contract binds permissions to are created.', {
      ...where,
      expected: `${ctx.contract.roles.length} site groups`,
      actual: '0',
    });
    return;
  }

  const byTitle = new Map<string, XmlNode>();
  for (const group of groups) {
    const groupTitle = attr(group, 'Title');
    if (groupTitle !== undefined) byTitle.set(groupTitle, group);
  }

  for (const role of ctx.contract.roles) {
    const group = byTitle.get(role.sharePointGroup);
    const at: FindingDetail = {
      ...where,
      location: ctx.lineOf(TEMPLATE_FILE, `Title="${role.sharePointGroup}"`) ?? role.sharePointGroup,
    };
    if (group === undefined) {
      out.error('permissions.template.groupMissing', `The template does not create SharePoint group "${role.sharePointGroup}" for contract role "${role.key}", so Set-ReguFlowPermissions.ps1 has nothing to grant its permissions to.`, {
        ...where,
        location: `contract role ${role.key}`,
        expected: `<pnp:SiteGroup Title="${role.sharePointGroup}">`,
        actual: `template provides ${[...byTitle.keys()].join(', ')}`,
      });
      continue;
    }
    // A self-joinable group is a permission model with an open door: any user
    // who can see it can grant themselves the role it carries.
    for (const flag of ['AllowRequestToJoinLeave', 'AutoAcceptRequestToJoinLeave', 'AllowMembersEditMembership'] as const) {
      const value = attr(group, flag);
      if (value === undefined) {
        out.error('permissions.template.groupFlagAbsent', `SharePoint group "${role.sharePointGroup}" does not set ${flag}. The SharePoint default lets membership be changed outside the Entra group mapping, which makes the role assignment self-service.`, {
          ...at,
          expected: `${flag}="false"`,
          actual: '(absent)',
        });
      } else if (value.toLowerCase() !== 'false') {
        out.error('permissions.template.groupSelfJoin', `SharePoint group "${role.sharePointGroup}" sets ${flag}="${value}". Membership of this group carries the role's permissions, so a user who can join it grants themselves those permissions.`, {
          ...at,
          expected: `${flag}="false"`,
          actual: value,
        });
      }
    }
  }

  const expectedGroups = new Set(ctx.contract.roles.map((role) => role.sharePointGroup));
  for (const groupTitle of byTitle.keys()) {
    if (!expectedGroups.has(groupTitle)) {
      out.error('permissions.template.groupExtra', `The template creates SharePoint group "${groupTitle}", which no contract role maps to. Set-ReguFlowPermissions.ps1 will never manage it, so whatever it is granted persists unreviewed.`, {
        ...where,
        location: ctx.lineOf(TEMPLATE_FILE, `Title="${groupTitle}"`) ?? groupTitle,
        expected: `one of ${[...expectedGroups].join(', ')}`,
        actual: groupTitle,
      });
    }
  }
  out.note(`provisioning template: ${byTitle.size} site group(s) for ${ctx.contract.roles.length} contract role(s).`);
}

/* --------------------------------------------------- deployment script floor */

function checkScriptInventory(ctx: RepoContext, out: Collector): void {
  const present = new Set(
    ctx.files
      .filter((file) => file.startsWith(SCRIPT_DIR) && (file.endsWith('.ps1') || file.endsWith('.psm1')))
      .map((file) => file.slice(SCRIPT_DIR.length)),
  );

  for (const name of EXPECTED_SCRIPTS) {
    if (!present.has(name)) {
      out.error('permissions.scripts.missing', `Deployment script "${name}" is missing. Every check that reads it, and every deployment step that runs it, silently does nothing instead.`, {
        file: `${SCRIPT_DIR}${name}`,
        expected: 'the file to exist',
        actual: `${SCRIPT_DIR} contains ${[...present].join(', ') || '(nothing)'}`,
      });
    }
  }
  for (const name of present) {
    if (!EXPECTED_SCRIPTS.includes(name)) {
      out.error('permissions.scripts.extra', `"${name}" is a deployment script this repository does not know about. Add it to EXPECTED_SCRIPTS in tools/validate/checks/permissions.ts so it is covered, or remove it.`, {
        file: `${SCRIPT_DIR}${name}`,
        actual: name,
      });
    }
  }

  // Both PowerShell steps in CI assume every script stops on the first error.
  // A script that does not say so continues past a failed grant and reports
  // success.
  for (const name of present) {
    const file = `${SCRIPT_DIR}${name}`;
    const text = ctx.read(file);
    if (!/#Requires\s+-Version/.test(text)) {
      out.error('permissions.scripts.noRequires', `"${name}" declares no #Requires -Version. PnP.PowerShell needs PowerShell 7, and on 5.1 the failure is a confusing parse error rather than a clear refusal.`, {
        file,
        expected: '#Requires -Version 7.0',
        actual: '(absent)',
      });
    }
    const isModule = name.endsWith('.psm1');
    if (!isModule && !/\$ErrorActionPreference\s*=\s*'Stop'/.test(text)) {
      out.error('permissions.scripts.noErrorPreference', `"${name}" does not set $ErrorActionPreference = 'Stop', so a failed cmdlet lets the script continue and report success on a half-applied deployment.`, {
        file,
        expected: "$ErrorActionPreference = 'Stop'",
        actual: '(absent)',
      });
    }
  }

  out.note(`${present.size} deployment script(s) present, ${EXPECTED_SCRIPTS.length} expected.`);
}
