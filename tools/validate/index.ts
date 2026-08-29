#!/usr/bin/env tsx
/**
 * ReguFlow cross-artifact validator.
 *
 * `contracts/reguflow.contract.json` is the single source of truth. Everything
 * else in this repository - the PnP provisioning template, the seven flow
 * definitions, the Power Fx canvas source, the seed data, the prototype and the
 * rules engine - is a projection of it. This tool proves the projections still
 * agree, and fails the build when they do not.
 *
 *   npm run validate            human-readable report
 *   npm run validate -- --json  machine-readable report on stdout
 *
 * Exit code 1 on any ERROR; 0 when the worst finding is a WARN.
 */
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { RepoContext } from './context.js';
import { Collector, countBySeverity } from './framework.js';
import type { CheckResult, Finding } from './framework.js';

import * as contractCheck from './checks/contract.js';
import * as sharepointCheck from './checks/sharepoint.js';
import * as flowsCheck from './checks/flows.js';
import * as powerappsCheck from './checks/powerapps.js';
import * as seedCheck from './checks/seed.js';
import * as engineCheck from './checks/engine.js';
import * as prototypeCheck from './checks/prototype.js';
import * as permissionsCheck from './checks/permissions.js';
import * as teamsCheck from './checks/teams.js';
import * as hygieneCheck from './checks/hygiene.js';

interface Check {
  readonly id: string;
  readonly title: string;
  run(ctx: RepoContext, out: Collector): void | Promise<void>;
}

/** Ordered so the contract is validated before anything is compared to it. */
const CHECKS: readonly Check[] = [
  contractCheck,
  sharepointCheck,
  flowsCheck,
  powerappsCheck,
  seedCheck,
  engineCheck,
  prototypeCheck,
  permissionsCheck,
  teamsCheck,
  hygieneCheck,
];

/**
 * Colour is opt-out, not unconditional.
 *
 * The report was emitting raw escape sequences into every pipe: a CI log, a file
 * redirect, `less` without -R. NO_COLOR is the cross-tool convention, and a
 * non-TTY stdout is the case that actually bites - `npm run validate > report.txt`
 * produced a file full of `ESC[31m`.
 */
const USE_COLOUR =
  process.env['NO_COLOR'] === undefined &&
  process.env['TERM'] !== 'dumb' &&
  process.stdout.isTTY === true;

const BOLD = USE_COLOUR ? '[1m' : '';
const DIM = USE_COLOUR ? '[2m' : '';
const RED = USE_COLOUR ? '[31m' : '';
const YELLOW = USE_COLOUR ? '[33m' : '';
const GREEN = USE_COLOUR ? '[32m' : '';
const RESET = USE_COLOUR ? '[0m' : '';

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const only = argv.filter((argument) => !argument.startsWith('--'));

  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, '..', '..');

  let ctx: RepoContext;
  try {
    ctx = new RepoContext(repoRoot);
  } catch (error: unknown) {
    process.stderr.write(`Could not load the repository or the contract: ${String(error)}\n`);
    return 1;
  }

  const results: CheckResult[] = [];
  for (const check of CHECKS) {
    if (only.length > 0 && !only.includes(check.id)) continue;
    const collector = new Collector();
    const started = Date.now();
    let crashed = false;
    try {
      await check.run(ctx, collector);
    } catch (error: unknown) {
      crashed = true;
      collector.error('check.crashed', `The check threw: ${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}`);
    }
    results.push({
      id: check.id,
      title: check.title,
      findings: collector.findings,
      notes: collector.notes,
      durationMs: Date.now() - started,
      crashed,
    });
  }

  const allFindings = results.flatMap((result) => result.findings);
  const totals = countBySeverity(allFindings);

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          contractVersion: ctx.contract.contractVersion,
          generatedAt: new Date().toISOString(),
          totals: { errors: totals.errors, warnings: totals.warnings },
          checks: results,
        },
        null,
        2,
      )}\n`,
    );
    return totals.errors > 0 ? 1 : 0;
  }

  printReport(ctx, results, totals);
  return totals.errors > 0 ? 1 : 0;
}

function printReport(
  ctx: RepoContext,
  results: readonly CheckResult[],
  totals: { errors: number; warnings: number },
): void {
  const write = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };

  write('');
  write(`${BOLD}ReguFlow cross-artifact validation${RESET}  ${DIM}contract ${ctx.contract.contractVersion} - ${ctx.files.length} files${RESET}`);
  write('='.repeat(78));

  for (const result of results) {
    const { errors, warnings } = countBySeverity(result.findings);
    const badge =
      errors > 0 ? `${RED}FAIL${RESET}` : warnings > 0 ? `${YELLOW}WARN${RESET}` : `${GREEN}PASS${RESET}`;
    write('');
    write(`${badge}  ${BOLD}${result.id}${RESET} - ${result.title}  ${DIM}(${result.durationMs}ms, ${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'})${RESET}`);

    for (const note of result.notes) write(`      ${DIM}. ${note}${RESET}`);

    for (const finding of sortFindings(result.findings)) {
      const colour = finding.severity === 'ERROR' ? RED : YELLOW;
      write(`  ${colour}${finding.severity}${RESET} ${finding.message}  ${DIM}[${finding.code}]${RESET}`);
      const where = [finding.file, finding.location].filter((part) => part !== undefined).join(' : ');
      if (where.length > 0) write(`        at       ${where}`);
      if (finding.expected !== undefined) write(`        expected ${truncate(finding.expected)}`);
      if (finding.actual !== undefined) write(`        actual   ${truncate(finding.actual)}`);
    }
  }

  write('');
  write('-'.repeat(78));
  const summary = results
    .map((result) => {
      const { errors, warnings } = countBySeverity(result.findings);
      return `${result.id}=${errors}E/${warnings}W`;
    })
    .join('  ');
  write(summary);
  if (totals.errors > 0) {
    write(`${RED}${BOLD}FAILED${RESET}  ${totals.errors} error${totals.errors === 1 ? '' : 's'}, ${totals.warnings} warning${totals.warnings === 1 ? '' : 's'}.`);
  } else if (totals.warnings > 0) {
    write(`${YELLOW}${BOLD}PASSED WITH WARNINGS${RESET}  ${totals.warnings} warning${totals.warnings === 1 ? '' : 's'}.`);
  } else {
    write(`${GREEN}${BOLD}PASSED${RESET}  every artifact agrees with the contract.`);
  }
  write('');
}

function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'ERROR' ? -1 : 1;
    const fileOrder = (a.file ?? '').localeCompare(b.file ?? '');
    if (fileOrder !== 0) return fileOrder;
    return (a.location ?? '').localeCompare(b.location ?? '');
  });
}

function truncate(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > 180 ? `${flat.slice(0, 177)}...` : flat;
}

process.exitCode = await main();
