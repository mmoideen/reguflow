/**
 * Reporting primitives for the cross-artifact validator.
 *
 * Every check receives a `Collector`, pushes findings into it and returns. The
 * runner owns the exit code: any ERROR fails the build, WARNs are printed but
 * do not. Notes are free-form lines a check wants a human to read even when it
 * passes (computed readiness, counts, the evaluation date, and so on).
 */

export type Severity = 'ERROR' | 'WARN';

/** Optional context attached to a finding so a human can go straight to it. */
export interface FindingDetail {
  /** Repo-relative path. */
  readonly file?: string | undefined;
  /** Line number, XPath-ish path, JSON pointer, action name - whatever locates it. */
  readonly location?: string | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
}

export interface Finding extends FindingDetail {
  readonly severity: Severity;
  /** Stable dotted code, e.g. `contract.lookup.targetNotUnique`. */
  readonly code: string;
  readonly message: string;
}

export interface CheckResult {
  readonly id: string;
  readonly title: string;
  readonly findings: readonly Finding[];
  readonly notes: readonly string[];
  readonly durationMs: number;
  /** Set when the check itself blew up rather than reporting findings. */
  readonly crashed: boolean;
}

/** Accumulates findings for a single check. */
export class Collector {
  readonly findings: Finding[] = [];
  readonly notes: string[] = [];

  error(code: string, message: string, detail: FindingDetail = {}): void {
    this.findings.push({ severity: 'ERROR', code, message, ...detail });
  }

  warn(code: string, message: string, detail: FindingDetail = {}): void {
    this.findings.push({ severity: 'WARN', code, message, ...detail });
  }

  note(line: string): void {
    this.notes.push(line);
  }

  /** `expect(actual === expected)` with a ready-made message. */
  expectEqual(
    code: string,
    what: string,
    expected: unknown,
    actual: unknown,
    detail: FindingDetail = {},
  ): boolean {
    const a = render(actual);
    const e = render(expected);
    if (a === e) return true;
    this.error(code, `${what} does not match the contract.`, { ...detail, expected: e, actual: a });
    return false;
  }
}

export function render(value: unknown): string {
  if (value === undefined) return '(absent)';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export function countBySeverity(findings: readonly Finding[]): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const finding of findings) {
    if (finding.severity === 'ERROR') errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}
