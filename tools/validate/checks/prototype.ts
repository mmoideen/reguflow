/**
 * Check 7 - the clickable prototype vs the seed data and the contract.
 *
 * The prototype inlines the seed so it works from `file://` with no network.
 * That inlining is the risk: a copy that drifts turns the demo into a lie. The
 * embedded arrays are therefore compared to the seed files byte-for-value, and
 * the prototype's own transcription of the contract (gauge zones, tiers, role
 * screens, badge colours) is compared to the contract itself.
 */
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';

const PROTOTYPE_FILE = 'prototype/index.html';

/** PRD 6.2: the colour family each status badge must land in. */
const PRD_BADGE_FAMILIES: readonly [string, string][] = [
  ['draft', 'gray'],
  ['review', 'blue'],
  ['qc', 'orange'],
  ['approved', 'green'],
  ['submitted', 'purple'],
  ['rejected', 'red'],
];

/** Inclusive hue windows (degrees) for the named colour families. */
const HUE_WINDOWS: Readonly<Record<string, readonly [number, number]>> = {
  red: [340, 15],
  orange: [16, 50],
  green: [80, 165],
  blue: [190, 250],
  purple: [251, 320],
};

export const id = 'prototype';
export const title = 'Prototype vs seed data and contract';

export function run(ctx: RepoContext, out: Collector): void {
  if (!ctx.exists(PROTOTYPE_FILE)) {
    out.error('prototype.missing', 'The prototype is missing.', { file: PROTOTYPE_FILE });
    return;
  }
  const html = ctx.read(PROTOTYPE_FILE);

  checkSelfContained(out, html);
  checkEmbeddedSeed(ctx, out, html);
  checkEmbeddedContract(ctx, out, html);
  checkBadgeColours(out, html);
  out.note(`${Math.round(html.length / 1024)} KB, self-contained, embedded seed compared with ${EMBEDDED.length} seed files.`);
}

function checkSelfContained(out: Collector, html: string): void {
  const patterns: readonly [string, RegExp][] = [
    ['src=', /\bsrc\s*=\s*["']?(https?:)?\/\/[^"'\s>]+/gi],
    ['href=', /\bhref\s*=\s*["']?(https?:)?\/\/[^"'\s>]+/gi],
    ['url(', /url\(\s*["']?(https?:)?\/\/[^)"']+/gi],
  ];
  for (const [label, pattern] of patterns) {
    for (const match of html.matchAll(pattern)) {
      out.error('prototype.externalAsset', `The prototype loads an external resource via ${label}; it must be fully self-contained so it works from file:// with no network.`, {
        file: PROTOTYPE_FILE,
        location: `line ${lineOf(html, match.index ?? 0)}`,
        expected: 'a data: URI, a fragment href, or inline content',
        actual: match[0].slice(0, 120),
      });
    }
  }
}

interface Embedded {
  readonly name: string;
  readonly seedFile: string;
}

const EMBEDDED: readonly Embedded[] = [
  { name: 'REGISTRY', seedFile: 'data/seed/document-registry.seed.json' },
  { name: 'ASSIGNMENTS', seedFile: 'data/seed/review-assignments.seed.json' },
  { name: 'USERS', seedFile: 'data/seed/users.seed.json' },
];

function checkEmbeddedSeed(ctx: RepoContext, out: Collector, html: string): void {
  for (const { name, seedFile } of EMBEDDED) {
    const where: FindingDetail = { file: PROTOTYPE_FILE, location: `const ${name}` };
    const literal = arrayLiteralAfter(html, `const ${name} = `);
    if (literal === null) {
      out.error('prototype.seedMissing', `The prototype does not declare an embedded "${name}" array; it cannot be compared with ${seedFile}.`, where);
      continue;
    }
    let embedded: unknown;
    try {
      embedded = JSON.parse(literal.text);
    } catch (error: unknown) {
      out.error('prototype.seedParse', `The embedded "${name}" array is not valid JSON: ${String(error)}`, {
        ...where,
        location: `line ${lineOf(html, literal.index)}`,
      });
      continue;
    }
    let seed: unknown;
    try {
      seed = ctx.readJson<unknown>(seedFile);
    } catch (error: unknown) {
      out.error('prototype.seedFile', `Could not read ${seedFile}: ${String(error)}`, { file: seedFile });
      continue;
    }
    const drift = firstDifference(seed, embedded, '$');
    if (drift !== null) {
      out.error('prototype.seedDrift', `The prototype's embedded "${name}" data has drifted from ${seedFile}.`, {
        ...where,
        location: `line ${lineOf(html, literal.index)} (${drift.path})`,
        expected: drift.expected,
        actual: drift.actual,
      });
    }
  }
}

function checkEmbeddedContract(ctx: RepoContext, out: Collector, html: string): void {
  const where: FindingDetail = { file: PROTOTYPE_FILE, location: 'const CONTRACT' };
  const start = html.indexOf('const CONTRACT = ');
  if (start < 0) {
    out.error('prototype.contractMissing', 'The prototype declares no CONTRACT block, so its rules cannot be compared with the contract.', where);
    return;
  }
  const block = html.slice(start, html.indexOf('\n};', start) + 3);

  const registry = ctx.listByKey('DocumentRegistry');
  const statuses = registry === undefined ? [] : (ctx.columnOf(registry, 'Status')?.choices ?? []);
  const modules = registry === undefined ? [] : (ctx.columnOf(registry, 'eCTDModule')?.choices ?? []);

  compareList(out, 'prototype.statuses', 'CONTRACT.statuses', statuses, jsArray(block, 'statuses'), where);
  compareList(out, 'prototype.modules', 'CONTRACT.modules', modules, jsArray(block, 'modules'), where);
  compareList(out, 'prototype.readyStatuses', 'CONTRACT.readyStatuses', ctx.contract.statusMachine.readyStatuses, jsArray(block, 'readyStatuses'), where);
  compareList(out, 'prototype.excludedStatuses', 'CONTRACT.dueDateBands.excludedStatuses', ctx.contract.dueDateBands.excludedStatuses, jsArray(block, 'excludedStatuses'), where);

  // Gauge zones.
  const zones: { label: string; min: number; max: number; inclusive: boolean }[] = [];
  for (const match of block.matchAll(/\{\s*label:\s*"([a-z]+)",?\s*min[Ii]nclusive:\s*(\d+),\s*max(Exclusive|Inclusive):\s*(\d+)\s*\}/g)) {
    const label = match[1];
    const min = Number(match[2]);
    const kind = match[3];
    const max = Number(match[4]);
    if (label === undefined || kind === undefined) continue;
    zones.push({ label, min, max, inclusive: kind === 'Inclusive' });
  }
  const expectedZones = ctx.contract.readinessScoring.gaugeZones.map((zone) => ({
    label: zone.label,
    min: zone.minInclusive,
    max: zone.maxExclusive ?? zone.maxInclusive ?? Number.NaN,
    inclusive: zone.maxInclusive !== undefined,
  }));
  if (JSON.stringify(zones) !== JSON.stringify(expectedZones)) {
    out.error('prototype.gaugeZones', 'The prototype gauge zone bounds do not match the contract.', {
      ...where,
      expected: JSON.stringify(expectedZones),
      actual: JSON.stringify(zones),
    });
  }

  // Escalation tiers.
  const tiers: { level: number; name: string; hours: number }[] = [];
  for (const match of block.matchAll(/\{\s*level:\s*(\d+),\s*name:\s*"([A-Za-z]+)",\s*overdueHoursAtLeast:\s*(\d+)\s*\}/g)) {
    const name = match[2];
    if (name === undefined) continue;
    tiers.push({ level: Number(match[1]), name, hours: Number(match[3]) });
  }
  const expectedTiers = ctx.contract.escalation.tiers.map((tier) => ({ level: tier.level, name: tier.name, hours: tier.overdueHoursAtLeast }));
  if (JSON.stringify(tiers) !== JSON.stringify(expectedTiers)) {
    out.error('prototype.escalationTiers', 'The prototype escalation tier thresholds do not match the contract.', {
      ...where,
      expected: JSON.stringify(expectedTiers),
      actual: JSON.stringify(tiers),
    });
  }

  // Critical-path alert thresholds.
  const alert = ctx.contract.readinessScoring.criticalPathAlert;
  for (const [key, expected] of [
    ['moduleReadinessBelowPercent', alert.moduleReadinessBelowPercent],
    ['daysToSubmissionTargetBelow', alert.daysToSubmissionTargetBelow],
    ['topOverdueCount', ctx.contract.readinessScoring.topOverdueCount],
  ] as const) {
    const match = block.match(new RegExp(`${key}:\\s*(\\d+)`));
    if (match?.[1] === undefined) {
      out.error('prototype.alertMissing', `The prototype CONTRACT block declares no ${key}.`, { ...where, expected: String(expected) });
      continue;
    }
    out.expectEqual('prototype.alert', `CONTRACT.${key}`, String(expected), match[1], where);
  }

  // v2.0.0 auditing block. The prototype renders the audit trail, so it carries
  // its own copy of the Action vocabulary and the person rendering.
  const auditing = ctx.contract.auditing;
  if (auditing !== undefined) {
    const auditLog = ctx.listByKey('AuditLog');
    const actions = auditLog === undefined ? [] : (ctx.columnOf(auditLog, 'Action')?.choices ?? []);
    compareList(out, 'prototype.auditActions', 'CONTRACT.auditing.actions', actions, jsArray(block, 'actions'), where);

    const rendering = block.match(/personRendering:\s*"([a-z]+)"/)?.[1];
    if (rendering === undefined) {
      out.error('prototype.auditingMissing', 'The prototype CONTRACT block declares no auditing.personRendering, so nothing pins whether it shows a UPN or a display name in the audit trail it renders.', {
        ...where,
        expected: auditing.personRendering,
        actual: '(absent)',
      });
    } else {
      out.expectEqual('prototype.personRendering', 'CONTRACT.auditing.personRendering', auditing.personRendering, rendering, where);
    }

    const maxLength = block.match(/valueMaxLength:\s*(\d+)/)?.[1];
    if (maxLength === undefined) {
      out.error('prototype.auditingMissing', 'The prototype CONTRACT block declares no auditing.valueMaxLength.', { ...where, expected: String(auditing.valueMaxLength) });
    } else {
      out.expectEqual('prototype.valueMaxLength', 'CONTRACT.auditing.valueMaxLength', String(auditing.valueMaxLength), maxLength, where);
    }
  }

  // dueDateBands.dueSoonMaxDays. The prototype computes the band itself, so a
  // stale window here is a demo that colours documents differently from the app.
  const dueSoon = ctx.contract.dueDateBands.dueSoonMaxDays;
  if (dueSoon !== undefined) {
    const declared = block.match(/dueSoon(?:WindowDays|MaxDays):\s*(\d+)/)?.[1];
    if (declared === undefined) {
      out.error('prototype.dueSoonMissing', 'The prototype CONTRACT block declares no dueSoon window, so its due-date banding is derived from nothing the contract states.', {
        ...where,
        expected: String(dueSoon),
        actual: '(absent)',
      });
    } else {
      out.expectEqual('prototype.dueSoonMaxDays', 'CONTRACT.dueDateBands dueSoon window (days)', String(dueSoon), declared, where);
    }
  }

  // Role -> screen map.
  for (const role of ctx.contract.roles) {
    const match = block.match(new RegExp(`key:\\s*"${role.key}"[^}]*screens:\\s*\\[([^\\]]*)\\]`));
    if (match?.[1] === undefined) {
      out.error('prototype.roleMissing', `The prototype CONTRACT block has no entry for role "${role.key}".`, { ...where, expected: role.key });
      continue;
    }
    const screens = match[1].split(',').map((entry) => entry.trim().replace(/^"|"$/g, '')).filter((entry) => entry.length > 0);
    compareList(out, 'prototype.roleScreens', `role ${role.key}: screens`, role.screens, screens, where);
  }
}

function checkBadgeColours(out: Collector, html: string): void {
  const where: FindingDetail = { file: PROTOTYPE_FILE, location: ':root status badge palette' };
  for (const [slug, family] of PRD_BADGE_FAMILIES) {
    const match = html.match(new RegExp(`--st-${slug}-dot\\s*:\\s*(#[0-9A-Fa-f]{6})`));
    const hex = match?.[1];
    if (hex === undefined) {
      out.error('prototype.badgeMissing', `The prototype declares no --st-${slug}-dot colour, so the PRD 6.2 badge colour for that status cannot be verified.`, {
        ...where,
        expected: `--st-${slug}-dot: a ${family} hue`,
        actual: '(absent)',
      });
      continue;
    }
    const actualFamily = classifyHex(hex);
    if (actualFamily !== family) {
      out.error('prototype.badgeColour', `The status badge colour for "${slug}" is not the ${family} the PRD 6.2 badge palette calls for.`, {
        ...where,
        expected: `${family} (PRD 6.2)`,
        actual: `${hex} reads as ${actualFamily}`,
      });
    }
  }
}

/* ------------------------------------------------------------------ utils */

function classifyHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lightness = (max + min) / 2;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  if (saturation < 0.2) return 'gray';

  let hue = 0;
  if (delta !== 0) {
    if (max === r) hue = 60 * (((g - b) / delta) % 6);
    else if (max === g) hue = 60 * ((b - r) / delta + 2);
    else hue = 60 * ((r - g) / delta + 4);
  }
  if (hue < 0) hue += 360;

  for (const [family, window] of Object.entries(HUE_WINDOWS)) {
    const [low, high] = window;
    if (low > high) {
      if (hue >= low || hue <= high) return family;
    } else if (hue >= low && hue <= high) {
      return family;
    }
  }
  return `hue ${Math.round(hue)}`;
}

/** Extracts a balanced `[...]` literal that starts right after `marker`. */
function arrayLiteralAfter(html: string, marker: string): { text: string; index: number } | null {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('[', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '[') depth += 1;
    else if (c === ']') {
      depth -= 1;
      if (depth === 0) return { text: html.slice(start, i + 1), index: start };
    }
  }
  return null;
}

function jsArray(block: string, key: string): string[] | null {
  const match = block.match(new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`));
  if (match?.[1] === undefined) return null;
  return match[1].split(',').map((entry) => entry.trim().replace(/^"|"$/g, '')).filter((entry) => entry.length > 0);
}

function compareList(
  out: Collector,
  code: string,
  what: string,
  expected: readonly string[],
  actual: readonly string[] | null,
  where: FindingDetail,
): void {
  if (actual === null) {
    out.error(code, `${what} is not declared in the prototype.`, { ...where, expected: expected.join(', ') });
    return;
  }
  if (JSON.stringify([...expected]) === JSON.stringify([...actual])) return;
  out.error(code, `${what} does not match the contract.`, { ...where, expected: expected.join(', '), actual: actual.join(', ') });
}

interface Difference {
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
}

/** First structural difference between the seed and the embedded copy. */
function firstDifference(expected: unknown, actual: unknown, path: string): Difference | null {
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      return { path, expected: typeName(expected), actual: typeName(actual) };
    }
    if (expected.length !== actual.length) {
      return { path: `${path}.length`, expected: String(expected.length), actual: String(actual.length) };
    }
    for (let i = 0; i < expected.length; i += 1) {
      const drift = firstDifference(expected[i], actual[i], `${path}[${i}]`);
      if (drift !== null) return drift;
    }
    return null;
  }
  if (expected !== null && actual !== null && typeof expected === 'object' && typeof actual === 'object') {
    const expectedKeys = Object.keys(expected as Record<string, unknown>).sort();
    const actualKeys = Object.keys(actual as Record<string, unknown>).sort();
    if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)) {
      return { path: `${path} (keys)`, expected: expectedKeys.join(','), actual: actualKeys.join(',') };
    }
    for (const key of expectedKeys) {
      const drift = firstDifference(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
      if (drift !== null) return drift;
    }
    return null;
  }
  if (expected !== actual) {
    return { path, expected: JSON.stringify(expected) ?? String(expected), actual: JSON.stringify(actual) ?? String(actual) };
  }
  return null;
}

function typeName(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}
