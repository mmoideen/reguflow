/**
 * Check 8 - repo hygiene.
 *
 * Nothing here is about business rules. It is about the things that make a repo
 * unshippable: unfinished markers left in code, a credential committed by
 * accident, a real tenant identifier baked into a file that ships, a config
 * file that does not parse, and a .gitignore that lets build output back in.
 */
import { parse as parseYaml } from 'yaml';
import { XMLValidator } from 'fast-xml-parser';
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';

/** Extensions treated as code/config; prose files are excluded from the marker scan. */
const CODE_EXTENSIONS = ['.ts', '.js', '.json', '.xml', '.ps1', '.psm1', '.yaml', '.yml', '.html', '.sh', '.css'];

/**
 * Files that may legitimately contain the marker words.
 *
 * `DEVIATIONS.md` discusses them in prose; this file *defines* them, so scanning
 * it would make the check permanently self-failing.
 */
const MARKER_EXEMPT = ['contracts/DEVIATIONS.md', 'tools/validate/checks/hygiene.ts'];

const UNFINISHED_MARKERS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'TODO', pattern: /\bTODO\b/g },
  { label: 'FIXME', pattern: /\bFIXME\b/g },
  { label: 'XXX', pattern: /\bXXX\b/g },
  // Case-sensitive: the all-caps form is the unfinished-work convention, whereas
  // the lower-case word is an ordinary HTML attribute and ordinary English.
  { label: 'PLACEHOLDER', pattern: /\bPLACEHOLDER\b/g },
  { label: 'merge conflict / template marker', pattern: /<</g },
  { label: 'lorem ipsum', pattern: /lorem\s+ipsum/gi },
];

const SECRET_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: 'Azure Storage account key', pattern: /AccountKey\s*=\s*[A-Za-z0-9+/=]{10,}/g },
  { label: 'PEM private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { label: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36}\b/g },
  { label: 'AWS access key id', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'client secret literal', pattern: /client_secret["'\s]*[:=]\s*["'][^"'$][^"']{7,}["']/gi },
  { label: 'bearer token literal', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
];

/**
 * Files where a literal GUID is legitimate ANYWHERE in the file.
 *
 * The provisioning template is the whole list: every `<Field ID="...">` is a
 * field GUID this repository owns and must keep stable. `src/teams/manifest.json`
 * used to be here too, and that blanket exemption is what let a real
 * `tenantId` sit in a shipped file while the validator reported it clean
 * (security M6). The manifest is now handled field by field below.
 */
const GUID_ALLOWLIST: readonly string[] = [
  'infra/sharepoint/templates/reguflow-provisioning.xml',
];

/**
 * The Teams manifest, where a `${...}` token is not always possible.
 *
 * The Teams schema pattern-matches these two properties as GUIDs and rejects a
 * placeholder token outright, so they must hold a syntactically valid GUID even
 * before an environment is bound. The RFC 4122 nil UUID is the agreed stand-in:
 * it is unmistakably not a real identifier, and committing a real client id
 * there would leak the app registration.
 *
 * `id` is the app's own identity - a stable, published GUID that is not a tenant
 * secret - so it is exempt as itself.
 */
const MANIFEST_FILE = 'src/teams/manifest.json';
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
/** JSON pointers into the manifest where a literal GUID is permitted. */
const MANIFEST_GUID_FIELDS: readonly { readonly path: string; readonly onlyNil: boolean }[] = [
  { path: 'id', onlyNil: false },
  { path: 'webApplicationInfo.id', onlyNil: true },
  { path: 'webApplicationInfo.resource', onlyNil: true },
];

/** The one SharePoint host this repository is allowed to name. */
const ALLOWED_SHAREPOINT_HOST = 'contoso.sharepoint.com';
/** Hosts derived from it that are equally legitimate (the admin centre). */
const ALLOWED_SHAREPOINT_HOST_ALIASES: readonly string[] = ['contoso-admin.sharepoint.com'];
/** The only email domains this repository is allowed to name. */
const ALLOWED_EMAIL_DOMAINS: readonly string[] = ['contoso.com'];

const GITIGNORE_REQUIRED: readonly string[] = ['node_modules/', 'dist/', '*.msapp', '.env'];

export const id = 'hygiene';
export const title = 'Repo hygiene';

export function run(ctx: RepoContext, out: Collector): void {
  checkMarkers(ctx, out);
  checkSecrets(ctx, out);
  checkTenantIdentifiers(ctx, out);
  checkManifestIdentifiers(ctx, out);
  checkParseability(ctx, out);
  checkGitignore(ctx, out);
}

function isCode(file: string): boolean {
  return CODE_EXTENSIONS.some((extension) => file.endsWith(extension));
}

function checkMarkers(ctx: RepoContext, out: Collector): void {
  for (const file of ctx.files) {
    if (!isCode(file)) continue;
    if (MARKER_EXEMPT.includes(file)) continue;
    const text = ctx.read(file);
    for (const { label, pattern } of UNFINISHED_MARKERS) {
      for (const match of text.matchAll(pattern)) {
        out.error('hygiene.marker', `Unfinished-work marker "${label}" in a source file.`, {
          file,
          location: `line ${lineOf(text, match.index ?? 0)}`,
          expected: 'no unfinished-work markers in code or config',
          actual: excerpt(text, match.index ?? 0),
        });
      }
    }
  }
}

function checkSecrets(ctx: RepoContext, out: Collector): void {
  for (const file of ctx.files) {
    if (file.endsWith('.png') || file.endsWith('.jpg') || file.endsWith('.ico')) continue;
    if (file === 'package-lock.json') continue;
    const text = ctx.read(file);
    for (const { label, pattern } of SECRET_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        out.error('hygiene.secret', `Possible ${label} committed to the repository.`, {
          file,
          location: `line ${lineOf(text, match.index ?? 0)}`,
          expected: 'secrets supplied at deploy time, never committed',
          actual: `${match[0].slice(0, 24)}...`,
        });
      }
    }
  }
}

function checkTenantIdentifiers(ctx: RepoContext, out: Collector): void {
  const guid = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
  // The leading `(?<![A-Za-z0-9.-])` is what keeps `<tenant>-admin.sharepoint.com`
  // out of the results: once the `<tenant>` placeholder is blanked the host
  // begins with a bare `-`, which is not a tenant name anybody typed.
  const sharePointHost = /(?<![A-Za-z0-9.-])([A-Za-z0-9][A-Za-z0-9-]*)\.sharepoint\.com\b/g;
  const email = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

  for (const file of ctx.files) {
    if (file.endsWith('.png') || file.endsWith('.ico')) continue;
    if (file === 'package-lock.json') continue;
    const raw = ctx.read(file);
    // Deployment placeholders (`<tenant>`, `${SHAREPOINT_SITE_URL}`) are blanked,
    // offsets preserved, so they are never mistaken for real identifiers.
    const text = raw.replace(/<[^<>\s]{1,60}>|\$\{[^}]{1,80}\}/g, (token) => ' '.repeat(token.length));
    const isProse = file.endsWith('.md');

    if (!GUID_ALLOWLIST.includes(file)) {
      // The Teams manifest is exempt FIELD BY FIELD rather than wholesale: the
      // blanket exemption it used to have is what let a real tenantId ship while
      // the validator reported the file clean. Only the values actually sitting
      // in the three permitted properties are skipped here; any other literal
      // GUID in that file is reported like it would be anywhere else, and
      // checkManifestIdentifiers separately holds two of those properties to the
      // nil UUID.
      const exempt = file === MANIFEST_FILE ? manifestExemptGuids(ctx) : new Set<string>();
      for (const match of text.matchAll(guid)) {
        const value = match[0];
        // An all-zero / all-repeated GUID is an obvious documentation stand-in.
        if (/^([0-9a-fA-F])\1{7}-(\1{4}-){3}\1{12}$/.test(value)) continue;
        if (exempt.has(value.toLowerCase())) continue;
        const detail: FindingDetail = {
          file,
          location: `line ${lineOf(text, match.index ?? 0)}`,
          expected: `a ${'${VAR}'} binding or a documented placeholder; literal GUIDs belong only in ${GUID_ALLOWLIST.join(' and ')}`,
          actual: value,
        };
        if (isProse) out.warn('hygiene.guid', 'A literal GUID appears in documentation prose.', detail);
        else out.error('hygiene.guid', 'A real-looking tenant/environment GUID is committed outside the allowlisted files.', detail);
      }
    }

    // Reported once per (file, offending value). A seed file naming the same
    // wrong domain on 140 rows is one defect with one fix; 140 identical
    // findings bury every other line of the report and teach people to skim it.
    reportFirstPerValue(
      out,
      text,
      sharePointHost,
      (match) => {
        const host = `${match[1] ?? ''}.sharepoint.com`;
        if (host === ALLOWED_SHAREPOINT_HOST) return null;
        if (ALLOWED_SHAREPOINT_HOST_ALIASES.includes(host)) return null;
        return host;
      },
      (host, first, occurrences) => {
        const detail: FindingDetail = {
          file,
          location: `line ${first}${occurrences > 1 ? ` and ${occurrences - 1} more` : ''}`,
          expected: ALLOWED_SHAREPOINT_HOST,
          actual: host,
        };
        if (isProse || file.endsWith('.ps1') || file.endsWith('.psm1')) {
          out.warn('hygiene.sharePointHost', 'A SharePoint host other than the documented placeholder appears in documentation or comment-based help.', detail);
        } else {
          out.error('hygiene.sharePointHost', 'A SharePoint host other than the documented placeholder is baked into a shipped artifact.', detail);
        }
      },
    );

    reportFirstPerValue(
      out,
      text,
      email,
      (match) => {
        // DNS names are case-insensitive (RFC 4343), so compare folded. The engine's
        // UPN case-insensitivity tests deliberately spell the same domain several ways;
        // flagging those as a foreign domain would push us to weaken a real test.
        const domain = (match[1] ?? '').toLowerCase();
        if (ALLOWED_EMAIL_DOMAINS.includes(domain)) return null;
        if (ALLOWED_EMAIL_DOMAINS.some((allowed) => domain.endsWith(`.${allowed}`))) return null;
        // Schema/namespace URLs and Teams thread ids are not addresses.
        if (/thread\.tacv2?$/.test(domain)) return null;
        return domain;
      },
      (domain, first, occurrences) => {
        const detail: FindingDetail = {
          file,
          location: `line ${first}${occurrences > 1 ? ` and ${occurrences - 1} more` : ''}`,
          expected: ALLOWED_EMAIL_DOMAINS.join(' or '),
          actual: `${occurrences} address(es) at ${domain}`,
        };
        if (isProse || file.endsWith('.ps1') || file.endsWith('.psm1')) {
          out.warn('hygiene.emailDomain', 'An email domain other than the documented placeholder appears in documentation or comment-based help.', detail);
        } else {
          out.error('hygiene.emailDomain', 'An email domain other than the documented placeholder is baked into a shipped artifact.', detail);
        }
      },
    );
  }
}

function checkParseability(ctx: RepoContext, out: Collector): void {
  let json = 0;
  let yaml = 0;
  let xml = 0;
  for (const file of ctx.files) {
    if (file.endsWith('.json')) {
      json += 1;
      try {
        JSON.parse(ctx.read(file));
      } catch (error: unknown) {
        out.error('hygiene.json', `JSON file does not parse: ${String(error)}`, { file });
      }
    } else if (file.endsWith('.yaml') || file.endsWith('.yml')) {
      yaml += 1;
      try {
        parseYaml(ctx.read(file));
      } catch (error: unknown) {
        out.error('hygiene.yaml', `YAML file does not parse: ${String(error)}`, { file });
      }
    } else if (file.endsWith('.xml')) {
      xml += 1;
      const result = XMLValidator.validate(ctx.read(file), { allowBooleanAttributes: true });
      if (result !== true) {
        out.error('hygiene.xml', `XML file is not well-formed: ${result.err.msg}`, {
          file,
          location: `line ${result.err.line}`,
          actual: result.err.code,
        });
      }
    }
  }
  out.note(`parsed ${json} JSON, ${yaml} YAML and ${xml} XML files.`);
}

function checkGitignore(ctx: RepoContext, out: Collector): void {
  if (!ctx.exists('.gitignore')) {
    out.error('hygiene.gitignore', '.gitignore is missing.', { file: '.gitignore' });
    return;
  }
  const lines = ctx
    .read('.gitignore')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  for (const required of GITIGNORE_REQUIRED) {
    if (!lines.includes(required)) {
      out.error('hygiene.gitignore', `.gitignore does not cover "${required}".`, {
        file: '.gitignore',
        expected: required,
        actual: '(absent)',
      });
    }
  }
}

/**
 * Groups every match by the offending value and reports each value once, with
 * the first line it appears on and how many times it occurs.
 */
function reportFirstPerValue(
  out: Collector,
  text: string,
  pattern: RegExp,
  classify: (match: RegExpMatchArray) => string | null,
  report: (value: string, firstLine: number, occurrences: number) => void,
): void {
  void out;
  const seen = new Map<string, { firstLine: number; count: number }>();
  for (const match of text.matchAll(pattern)) {
    const value = classify(match);
    if (value === null) continue;
    const line = lineOf(text, match.index ?? 0);
    const entry = seen.get(value);
    if (entry === undefined) seen.set(value, { firstLine: line, count: 1 });
    else entry.count += 1;
  }
  for (const [value, entry] of seen) report(value, entry.firstLine, entry.count);
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

function excerpt(text: string, index: number): string {
  const start = text.lastIndexOf('\n', index) + 1;
  let end = text.indexOf('\n', index);
  if (end < 0) end = text.length;
  return text.slice(start, end).trim().slice(0, 120);
}

/**
 * The GUID values sitting in the manifest properties that are allowed to hold
 * one. Read from the parsed file, so moving a GUID to any OTHER property makes
 * it a finding again.
 */
function manifestExemptGuids(ctx: RepoContext): Set<string> {
  const found = new Set<string>();
  let manifest: Record<string, unknown>;
  try {
    manifest = ctx.readJson<Record<string, unknown>>(MANIFEST_FILE);
  } catch {
    return found;
  }
  const guid = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
  for (const field of MANIFEST_GUID_FIELDS) {
    let current: unknown = manifest;
    for (const step of field.path.split('.')) {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) {
        current = undefined;
        break;
      }
      current = (current as Record<string, unknown>)[step];
    }
    if (typeof current !== 'string') continue;
    for (const match of current.matchAll(guid)) found.add(match[0].toLowerCase());
  }
  return found;
}

/**
 * Security M6, the half that was left open.
 *
 * The manifest is no longer blanket-exempt from the GUID scan, so this decides
 * per field. Two properties may hold a literal GUID because the Teams schema
 * will not accept a `${...}` token in them - and in both the ONLY literal
 * permitted is the nil UUID, so a real Entra client id cannot be committed
 * there under cover of the exemption.
 */
function checkManifestIdentifiers(ctx: RepoContext, out: Collector): void {
  if (!ctx.exists(MANIFEST_FILE)) return;
  let manifest: Record<string, unknown>;
  try {
    manifest = ctx.readJson<Record<string, unknown>>(MANIFEST_FILE);
  } catch {
    return; // Reported by checkParseability and by the teams check.
  }

  const guid = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/;
  const read = (path: string): unknown => {
    let current: unknown = manifest;
    for (const step of path.split('.')) {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
      current = (current as Record<string, unknown>)[step];
    }
    return current;
  };

  for (const field of MANIFEST_GUID_FIELDS) {
    const value = read(field.path);
    if (typeof value !== 'string') continue;
    const found = guid.exec(value)?.[0];
    if (found === undefined) continue;
    if (!field.onlyNil) continue;
    if (found.toLowerCase() === NIL_UUID) continue;
    out.error('hygiene.manifestGuid', `src/teams/manifest.json ${field.path} carries a real GUID. The Teams schema will not accept a ${'${VAR}'} token here, so the committed value must be the RFC 4122 nil UUID and the real identifier must be substituted at package time - otherwise the app registration is published in the repository.`, {
      file: MANIFEST_FILE,
      location: field.path,
      expected: NIL_UUID,
      actual: found,
    });
  }
}
