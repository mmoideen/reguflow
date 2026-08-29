/**
 * Check 10 - the Teams app package.
 *
 * The manifest and its two icons were validated by nothing in this repository.
 * CI had one gate, and it degraded to an eight-key presence test and exit 0
 * whenever Microsoft's schema host was unreachable - which is also what happens
 * on a runner with no egress, so the gate could pass without ever having seen a
 * schema. Everything below is offline and deterministic.
 *
 * The version-sensitive part matters most. The manifest declares schema 1.17,
 * and `packageName` was REMOVED in 1.17: a manifest carrying both is rejected at
 * upload with an error that names a line number and not a cause. A single
 * "does it have eight keys" check cannot see that, because the key is present.
 */
import { readFileSync } from 'node:fs';
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';

const MANIFEST_FILE = 'src/teams/manifest.json';
const TEAMS_DIR = 'src/teams/';
const FLOW_DIR = 'src/flows/';
const CARDS_DIR = 'src/flows/adaptive-cards/';

export const id = 'teams';
export const title = 'Teams app package vs contract and manifest schema';

/* --------------------------------------------------------- schema knowledge */

/**
 * Manifest versions this check knows the rules for. A manifest declaring
 * anything else is an error rather than a silent pass: the whole point of this
 * check is that it does not need the network, and it cannot invent rules for a
 * schema it has never been told about.
 */
const KNOWN_MANIFEST_VERSIONS: readonly string[] = ['1.12', '1.13', '1.14', '1.15', '1.16', '1.17'];

interface VersionedField {
  readonly path: string;
  /** First manifest version that accepts the field. */
  readonly since?: string;
  /** First manifest version that REJECTS it. */
  readonly removedIn?: string;
  readonly required?: boolean;
  readonly why: string;
}

/**
 * Fields whose legality depends on `manifestVersion`.
 *
 * `packageName` is the live one: Microsoft removed it from the schema at 1.17
 * in favour of the reverse-domain form carried by `id` and the app package,
 * and a 1.17 manifest that still declares it fails validation on upload.
 */
const VERSIONED_FIELDS: readonly VersionedField[] = [
  {
    path: 'packageName',
    removedIn: '1.17',
    required: true,
    why: 'packageName was removed from the Teams manifest schema in 1.17. A manifest that declares schema 1.17 and still carries it is rejected at upload.',
  },
];

/** Fields every supported manifest version requires. */
const REQUIRED_FIELDS: readonly string[] = [
  'manifestVersion',
  'version',
  'id',
  'developer',
  'name',
  'description',
  'icons',
  'accentColor',
];

interface LengthLimit {
  readonly path: string;
  readonly max: number;
}

/** Documented maximum lengths. Exceeding one fails validation at upload time. */
const LENGTH_LIMITS: readonly LengthLimit[] = [
  { path: 'packageName', max: 64 },
  { path: 'developer.name', max: 32 },
  { path: 'developer.websiteUrl', max: 2048 },
  { path: 'developer.privacyUrl', max: 2048 },
  { path: 'developer.termsOfUseUrl', max: 2048 },
  { path: 'developer.mpnId', max: 10 },
  { path: 'name.short', max: 30 },
  { path: 'name.full', max: 100 },
  { path: 'description.short', max: 80 },
  { path: 'description.full', max: 4000 },
];

/** Maximum entries in the manifest's collection properties. */
const ARRAY_LIMITS: readonly { readonly path: string; readonly max: number }[] = [
  { path: 'staticTabs', max: 16 },
  { path: 'configurableTabs', max: 1 },
  { path: 'validDomains', max: 16 },
  { path: 'permissions', max: 2 },
];

/** Per-entry limits inside staticTabs. */
const STATIC_TAB_LIMITS: readonly LengthLimit[] = [
  { path: 'entityId', max: 64 },
  { path: 'name', max: 128 },
  { path: 'contentUrl', max: 2048 },
  { path: 'websiteUrl', max: 2048 },
];

/** The only device permissions this app declares a use for. */
const KNOWN_PERMISSIONS: readonly string[] = ['identity', 'messageTeamMembers'];

/** Required icon geometry, in pixels. Teams rejects anything else. */
const ICON_RULES: readonly { readonly key: 'color' | 'outline'; readonly size: number }[] = [
  { key: 'color', size: 192 },
  { key: 'outline', size: 32 },
];

/**
 * Hosts a flow or card may name without appearing in `validDomains`.
 *
 * These are never navigated to inside a Teams tab: two are JSON Schema
 * namespaces that exist only in a `$schema` property, and the Logic Apps
 * runtime host is a server-to-server callback URL.
 */
const NON_NAVIGABLE_HOSTS: readonly RegExp[] = [
  /^schema\.management\.azure\.com$/,
  /^adaptivecards\.io$/,
  /^schemas?\.[a-z.]*office\.com$/,
  /^developer\.microsoft\.com$/,
  /^json-schema\.org$/,
  /\.logic\.azure\.com$/,
];

export function run(ctx: RepoContext, out: Collector): void {
  const where: FindingDetail = { file: MANIFEST_FILE };
  if (!ctx.exists(MANIFEST_FILE)) {
    out.error('teams.manifest.missing', 'The Teams app manifest is missing, so the app cannot be packaged or sideloaded at all.', where);
    return;
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = ctx.readJson<Record<string, unknown>>(MANIFEST_FILE);
  } catch (error: unknown) {
    out.error('teams.manifest.parse', `The Teams manifest does not parse as JSON: ${String(error)}`, where);
    return;
  }

  const declared = checkVersion(ctx, out, manifest);
  checkRequiredFields(out, manifest);
  checkVersionedFields(out, manifest, declared);
  checkLengths(out, manifest);
  checkIdentityAndColour(out, manifest);
  checkTabsAndPermissions(out, manifest);
  checkContractAgreement(ctx, out, manifest);
  checkIcons(ctx, out, manifest);
  checkValidDomains(ctx, out, manifest);
}

/* ------------------------------------------------------------------ helpers */

function at(manifest: Record<string, unknown>, path: string): unknown {
  let current: unknown = manifest;
  for (const step of path.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[step];
  }
  return current;
}

/** `1.17` -> 117 for ordering. Returns null when it is not `major.minor`. */
function versionRank(value: string): number | null {
  const match = /^(\d+)\.(\d+)$/.exec(value);
  if (match === null) return null;
  return Number(match[1]) * 1000 + Number(match[2]);
}

/* ------------------------------------------------------------------- checks */

function checkVersion(ctx: RepoContext, out: Collector, manifest: Record<string, unknown>): string | null {
  const where: FindingDetail = { file: MANIFEST_FILE, location: 'manifestVersion' };
  const declared = manifest['manifestVersion'];
  if (typeof declared !== 'string') {
    out.error('teams.manifest.noVersion', 'The manifest declares no manifestVersion, so no schema rules apply to it.', where);
    return null;
  }
  if (!KNOWN_MANIFEST_VERSIONS.includes(declared)) {
    out.error('teams.manifest.unknownVersion', `The manifest declares schema version "${declared}", which this validator has no offline rule set for. Add it to KNOWN_MANIFEST_VERSIONS in tools/validate/checks/teams.ts together with whatever the version changed, rather than upgrading blind.`, {
      ...where,
      expected: KNOWN_MANIFEST_VERSIONS.join(' | '),
      actual: declared,
    });
    return null;
  }

  // $schema and manifestVersion must name the same version. They are read by
  // different tools - the editor reads one, Teams reads the other - so a
  // mismatch means the thing validating your edits is not the thing that will
  // reject them.
  const schemaUrl = manifest['$schema'];
  if (typeof schemaUrl !== 'string' || schemaUrl.length === 0) {
    out.error('teams.manifest.noSchema', 'The manifest declares no $schema, so nothing in an editor or in CI can tell which rules it is written against.', { ...where, location: '$schema' });
  } else if (!schemaUrl.includes(`/v${declared}/`)) {
    out.error('teams.manifest.schemaMismatch', `The $schema URL and manifestVersion name different schema versions. The editor validates against one and Teams enforces the other.`, {
      ...where,
      location: '$schema',
      expected: `a URL containing /v${declared}/`,
      actual: schemaUrl,
    });
  }

  const contractVersionRequired = ctx.contract.teams.manifestVersion;
  if (contractVersionRequired !== undefined && declared !== contractVersionRequired) {
    out.error('teams.manifest.contractVersion', 'The manifest schema version does not match teams.manifestVersion in the contract.', {
      ...where,
      expected: contractVersionRequired,
      actual: declared,
    });
  }
  // CI validates the manifest against a COMMITTED copy of the published schema,
  // because the gate that fetched one at run time degraded to a presence test
  // and exit 0 whenever the host was unreachable. A version bump that does not
  // bring its schema with it silently restores that hole.
  const vendored = `tools/validate/schemas/teams-manifest-v${declared}.schema.json`;
  if (!ctx.exists(vendored)) {
    out.error('teams.manifest.schemaNotVendored', `No vendored JSON schema for manifestVersion ${declared}. CI validates the manifest offline against a committed schema; without one the only gate left is this file's own rules.`, {
      ...where,
      file: vendored,
      expected: 'the schema committed under tools/validate/schemas/ (see the README there)',
      actual: '(absent)',
    });
  }

  out.note(`manifest schema ${declared}${ctx.exists(vendored) ? ', validated offline against the vendored copy in CI' : ''}.`);
  return declared;
}

function checkRequiredFields(out: Collector, manifest: Record<string, unknown>): void {
  for (const field of REQUIRED_FIELDS) {
    if (at(manifest, field) === undefined) {
      out.error('teams.manifest.requiredMissing', `The manifest omits required property "${field}".`, {
        file: MANIFEST_FILE,
        location: field,
        expected: 'present',
        actual: '(absent)',
      });
    }
  }
}

function checkVersionedFields(out: Collector, manifest: Record<string, unknown>, declared: string | null): void {
  if (declared === null) return;
  const rank = versionRank(declared);
  if (rank === null) return;

  for (const field of VERSIONED_FIELDS) {
    const present = at(manifest, field.path) !== undefined;
    const where: FindingDetail = { file: MANIFEST_FILE, location: field.path };

    const removedRank = field.removedIn === undefined ? null : versionRank(field.removedIn);
    if (removedRank !== null && rank >= removedRank) {
      if (present) {
        out.error('teams.manifest.fieldRemoved', `The manifest declares "${field.path}" while declaring schema ${declared}. ${field.why}`, {
          ...where,
          expected: `no "${field.path}" property at manifestVersion ${declared} or later`,
          actual: String(at(manifest, field.path)),
        });
      }
      continue;
    }
    if (field.required === true && !present) {
      out.error('teams.manifest.fieldRequired', `Schema ${declared} requires "${field.path}", which the manifest omits. ${field.why}`, {
        ...where,
        expected: 'present',
        actual: '(absent)',
      });
    }
    const sinceRank = field.since === undefined ? null : versionRank(field.since);
    if (sinceRank !== null && rank < sinceRank && present) {
      out.error('teams.manifest.fieldTooNew', `The manifest declares "${field.path}", which schema ${declared} does not yet accept. ${field.why}`, where);
    }
  }
}

function checkLengths(out: Collector, manifest: Record<string, unknown>): void {
  for (const limit of LENGTH_LIMITS) {
    const value = at(manifest, limit.path);
    if (typeof value !== 'string') continue;
    if (value.length > limit.max) {
      out.error('teams.manifest.tooLong', `"${limit.path}" is longer than the Teams manifest schema allows; the app package is rejected at upload.`, {
        file: MANIFEST_FILE,
        location: limit.path,
        expected: `<= ${limit.max} characters`,
        actual: `${value.length} characters`,
      });
    }
  }
  for (const limit of ARRAY_LIMITS) {
    const value = at(manifest, limit.path);
    if (!Array.isArray(value)) continue;
    if (value.length > limit.max) {
      out.error('teams.manifest.tooMany', `"${limit.path}" declares more entries than the Teams manifest schema allows.`, {
        file: MANIFEST_FILE,
        location: limit.path,
        expected: `<= ${limit.max} entries`,
        actual: `${value.length} entries`,
      });
    }
  }
}

function checkIdentityAndColour(out: Collector, manifest: Record<string, unknown>): void {
  const id_ = manifest['id'];
  if (typeof id_ !== 'string' || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id_)) {
    out.error('teams.manifest.id', 'The manifest id must be a GUID; Teams keys the installed app on it.', {
      file: MANIFEST_FILE,
      location: 'id',
      expected: 'a GUID',
      actual: String(id_ ?? '(absent)'),
    });
  }
  const version = manifest['version'];
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    out.error('teams.manifest.version', 'The manifest app version must be three-part semantic version; Teams uses it to decide whether an update is offered.', {
      file: MANIFEST_FILE,
      location: 'version',
      expected: 'MAJOR.MINOR.PATCH',
      actual: String(version ?? '(absent)'),
    });
  }
  const accent = manifest['accentColor'];
  if (typeof accent !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(accent)) {
    out.error('teams.manifest.accentColor', 'accentColor must be a six-digit hex colour; it is the background the outline icon is composited onto.', {
      file: MANIFEST_FILE,
      location: 'accentColor',
      expected: '#RRGGBB',
      actual: String(accent ?? '(absent)'),
    });
  }
  for (const key of ['websiteUrl', 'privacyUrl', 'termsOfUseUrl'] as const) {
    const value = at(manifest, `developer.${key}`);
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.startsWith('https://')) {
      out.error('teams.manifest.developerUrl', `developer.${key} must be an absolute https URL.`, {
        file: MANIFEST_FILE,
        location: `developer.${key}`,
        expected: 'https://...',
        actual: String(value),
      });
    }
  }
}

function checkTabsAndPermissions(out: Collector, manifest: Record<string, unknown>): void {
  const staticTabs = manifest['staticTabs'];
  if (Array.isArray(staticTabs)) {
    for (const [index, raw] of staticTabs.entries()) {
      if (raw === null || typeof raw !== 'object') continue;
      const tab = raw as Record<string, unknown>;
      for (const limit of STATIC_TAB_LIMITS) {
        const value = tab[limit.path];
        if (typeof value !== 'string') continue;
        if (value.length > limit.max) {
          out.error('teams.manifest.tooLong', `staticTabs[${index}].${limit.path} exceeds the schema limit.`, {
            file: MANIFEST_FILE,
            location: `staticTabs[${index}].${limit.path}`,
            expected: `<= ${limit.max} characters`,
            actual: `${value.length} characters`,
          });
        }
      }
      const scopes = tab['scopes'];
      if (!Array.isArray(scopes) || scopes.length === 0) {
        out.error('teams.manifest.tabScopes', `staticTabs[${index}] declares no scopes, so Teams does not know where to surface it.`, {
          file: MANIFEST_FILE,
          location: `staticTabs[${index}].scopes`,
        });
      }
    }
  }

  const permissions = manifest['permissions'];
  if (Array.isArray(permissions)) {
    for (const permission of permissions) {
      if (typeof permission !== 'string' || !KNOWN_PERMISSIONS.includes(permission)) {
        out.error('teams.manifest.permission', `The manifest requests device permission "${String(permission)}", which is not one this app is documented to use.`, {
          file: MANIFEST_FILE,
          location: 'permissions',
          expected: KNOWN_PERMISSIONS.join(' | '),
          actual: String(permission),
        });
      }
    }
    // A bot-only permission with no bot declared is a consent prompt the user
    // is asked for and the app can never act on.
    if (permissions.includes('messageTeamMembers') && manifest['bots'] === undefined) {
      out.error('teams.manifest.permissionUnused', 'The manifest requests "messageTeamMembers" but declares no bot. Teams shows the user a consent prompt for a capability the package cannot exercise.', {
        file: MANIFEST_FILE,
        location: 'permissions',
        expected: 'a bots[] declaration, or the permission removed',
        actual: 'messageTeamMembers with no bots[]',
      });
    }
  }
}

function checkContractAgreement(ctx: RepoContext, out: Collector, manifest: Record<string, unknown>): void {
  const teams = ctx.contract.teams;
  const pairs: readonly (readonly [string, string, unknown])[] = [
    ['name.short', teams.appName, at(manifest, 'name.short')],
    ['description.short', teams.appShortDescription, at(manifest, 'description.short')],
  ];
  for (const [path, expected, actual] of pairs) {
    if (expected === undefined) continue;
    out.expectEqual('teams.manifest.contract', `manifest ${path}`, expected, actual, {
      file: MANIFEST_FILE,
      location: path,
    });
  }
}

/** Width and height of a PNG, read from its IHDR chunk. */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) return null;
  if (bytes.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function checkIcons(ctx: RepoContext, out: Collector, manifest: Record<string, unknown>): void {
  for (const rule of ICON_RULES) {
    const declared = at(manifest, `icons.${rule.key}`);
    const where: FindingDetail = { file: MANIFEST_FILE, location: `icons.${rule.key}` };
    if (typeof declared !== 'string' || declared.length === 0) {
      out.error('teams.icons.undeclared', `The manifest declares no ${rule.key} icon. Teams refuses to install a package without both icons.`, where);
      continue;
    }
    if (declared.includes('/') || declared.includes('..')) {
      out.error('teams.icons.path', `icons.${rule.key} must be a file name inside the app package, not a path.`, { ...where, actual: declared });
      continue;
    }
    const file = `${TEAMS_DIR}${declared}`;
    if (!ctx.exists(file)) {
      out.error('teams.icons.missing', `icons.${rule.key} names "${declared}", which is not in ${TEAMS_DIR}. The package would be built without it.`, {
        ...where,
        expected: file,
        actual: '(absent)',
      });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(ctx.abs(file));
    } catch (error: unknown) {
      out.error('teams.icons.unreadable', `Could not read ${file}: ${String(error)}`, { ...where, file });
      continue;
    }
    const size = pngSize(bytes);
    if (size === null) {
      out.error('teams.icons.notPng', `${file} is not a PNG. Teams accepts PNG only for app icons.`, { ...where, file, expected: 'a PNG', actual: `${bytes.length} bytes, no PNG signature` });
      continue;
    }
    if (size.width !== rule.size || size.height !== rule.size) {
      out.error('teams.icons.dimensions', `${file} is ${size.width}x${size.height}. Teams requires exactly ${rule.size}x${rule.size} for the ${rule.key} icon and rejects the package otherwise.`, {
        ...where,
        file,
        expected: `${rule.size}x${rule.size}`,
        actual: `${size.width}x${size.height}`,
      });
    }
  }
}

/* --------------------------------------------------------- validDomains vs. */

interface HostReference {
  readonly host: string;
  readonly file: string;
  readonly location: string;
}

/** Hosts named in a link-carrying position of a flow or adaptive card. */
function collectLinkHosts(ctx: RepoContext, files: readonly string[]): HostReference[] {
  const found: HostReference[] = [];
  const record = (value: string, file: string, location: string): void => {
    // `${VAR}` bindings are environment placeholders, not hosts.
    const text = value.replace(/\$\{[^}]{1,80}\}/g, ' ');
    for (const match of text.matchAll(/https?:\/\/([A-Za-z0-9._-]+)/g)) {
      const host = match[1];
      if (host === undefined) continue;
      found.push({ host: host.toLowerCase(), file, location });
    }
  };
  const walk = (node: unknown, file: string, path: string, inLinkPosition: boolean): void => {
    if (Array.isArray(node)) {
      for (const [index, entry] of node.entries()) walk(entry, file, `${path}[${index}]`, inLinkPosition);
      return;
    }
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'string' && inLinkPosition) record(node, file, path);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const isLink = /url|link|href/i.test(key) && key !== '$schema';
      walk(value, file, `${path}.${key}`, isLink);
    }
  };
  const html = (node: unknown, file: string, path: string): void => {
    if (Array.isArray(node)) {
      for (const [index, entry] of node.entries()) html(entry, file, `${path}[${index}]`);
      return;
    }
    if (typeof node === 'string') {
      // Markdown and HTML links inside card text and mail bodies navigate too.
      for (const match of node.matchAll(/(?:\]\(|href=")(https?:\/\/[^)"\s]+)/g)) {
        const url = match[1];
        if (url !== undefined) record(url, file, path);
      }
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      html(value, file, `${path}.${key}`);
    }
  };

  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = ctx.readJson<unknown>(file);
    } catch {
      continue; // The flows/cards checks report the parse failure.
    }
    walk(parsed, file, '$', false);
    html(parsed, file, '$');
  }
  return found;
}

function domainCovers(pattern: string, host: string): boolean {
  const normalised = pattern.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (normalised === host) return true;
  if (normalised.startsWith('*.')) {
    const suffix = normalised.slice(1); // ".example.com"
    return host.endsWith(suffix);
  }
  return false;
}

function checkValidDomains(ctx: RepoContext, out: Collector, manifest: Record<string, unknown>): void {
  const where: FindingDetail = { file: MANIFEST_FILE, location: 'validDomains' };
  const raw = manifest['validDomains'];
  const domains: string[] = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === 'string') : [];

  if (!Array.isArray(raw)) {
    out.error('teams.validDomains.absent', 'The manifest declares no validDomains. Every link the app or a card opens is then treated as external and leaves the Teams client.', where);
    return;
  }
  for (const domain of domains) {
    if (domain.trim() === '*' || domain.startsWith('*.') === false && domain.includes('*')) {
      out.error('teams.validDomains.wildcard', `validDomains entry "${domain}" is too broad. A bare or interior wildcard lets any host render inside the app's Teams context.`, {
        ...where,
        expected: 'an exact host, or a single leading *. label',
        actual: domain,
      });
    }
  }

  // Every host the app itself RENDERS has to be covered. developer.* and
  // staticTabs[].websiteUrl are the "open this in a browser" links and are
  // meant to leave Teams, so only the embedding URLs count here.
  const selfReferenced = collectLinkHosts(ctx, [MANIFEST_FILE]).filter(
    (reference) => /\.contentUrl$|\.configurationUrl$/.test(reference.location),
  );
  const flowFiles = [...ctx.glob(FLOW_DIR, '.flow.json'), ...ctx.glob(CARDS_DIR, '.json')];
  const referenced = [...selfReferenced, ...collectLinkHosts(ctx, flowFiles)];

  const reported = new Set<string>();
  let covered = 0;
  for (const reference of referenced) {
    if (NON_NAVIGABLE_HOSTS.some((pattern) => pattern.test(reference.host))) continue;
    if (domains.some((domain) => domainCovers(domain, reference.host))) {
      covered += 1;
      continue;
    }
    if (reported.has(reference.host)) continue;
    reported.add(reference.host);
    out.error('teams.validDomains.uncovered', `Host "${reference.host}" is opened by the app package but is not in the manifest validDomains. The link leaves Teams for an external browser, and in the mobile client it may not open at all.`, {
      ...where,
      file: reference.file,
      location: reference.location,
      expected: `a validDomains entry covering ${reference.host} (declared: ${domains.join(', ') || '(none)'})`,
      actual: reference.host,
    });
  }

  // A domain nobody uses is a widened trust boundary with no purpose.
  const usedHosts = new Set(referenced.map((reference) => reference.host));
  for (const domain of domains) {
    if ([...usedHosts].some((host) => domainCovers(domain, host))) continue;
    out.warn('teams.validDomains.unused', `validDomains lists "${domain}", which no flow, card or tab URL in this repository refers to. Every entry widens what may render inside the app.`, { ...where, actual: domain });
  }

  out.note(`validDomains: ${domains.length} declared, ${covered} navigable host reference(s) covered across ${flowFiles.length + 1} file(s).`);
}
