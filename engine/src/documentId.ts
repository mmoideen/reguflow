/**
 * Generation and validation of `REG-YYYY-NNNN` document IDs and
 * `RA-YYYY-NNNN` review-assignment IDs.
 *
 * Both patterns come from `namingConventions` in the contract; neither the
 * regex nor the field width is restated here. `DocumentID` carries
 * `enforceUniqueValues` in SharePoint (it is the lookup target for two other
 * lists), so a malformed or duplicated ID is a hard failure at write time in
 * production. This module fails loudly and early instead.
 */
import { documentIdMaxLength, naming } from './contract.js';

/** Which of the two ID families an operation applies to. */
export type IdKind = 'document' | 'assignment';

/** A parsed ID. */
export interface ParsedId {
  readonly kind: IdKind;
  readonly prefix: string;
  readonly year: number;
  readonly sequence: number;
  readonly id: string;
}

/** Thrown when an ID does not match the contract's pattern for its kind. */
export class InvalidIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidIdError';
  }
}

/** Thrown when a year's sequence space (0001-9999) is exhausted. */
export class IdSequenceExhaustedError extends Error {
  readonly kind: IdKind;
  readonly year: number;
  constructor(kind: IdKind, year: number) {
    super(
      `The ${kind} ID sequence for ${year} is exhausted: ${SEQUENCE_MAX} IDs already exist, ` +
        `and ${formatPrefix(kind)}-${year}-${SEQUENCE_MAX + 1} would not match ${describePattern(kind)}.`,
    );
    this.name = 'IdSequenceExhaustedError';
    this.kind = kind;
    this.year = year;
  }
}

const SEQUENCE_DIGITS = 4;
const SEQUENCE_MAX = 9999;
const SEQUENCE_MIN = 1;

function formatPrefix(kind: IdKind): string {
  return kind === 'document' ? 'REG' : 'RA';
}

function patternFor(kind: IdKind): RegExp {
  return kind === 'document' ? naming.documentIdRegex : naming.assignmentIdRegex;
}

function describePattern(kind: IdKind): string {
  return kind === 'document' ? naming.documentIdFormat : naming.assignmentIdFormat;
}

/** True when `value` matches the contract regex for the given ID kind. */
export function isValidId(value: unknown, kind: IdKind): boolean {
  return typeof value === 'string' && patternFor(kind).test(value);
}

/** True when `value` is a well-formed `REG-YYYY-NNNN` document ID. */
export function isValidDocumentId(value: unknown): boolean {
  return isValidId(value, 'document');
}

/** True when `value` is a well-formed `RA-YYYY-NNNN` assignment ID. */
export function isValidAssignmentId(value: unknown): boolean {
  return isValidId(value, 'assignment');
}

/**
 * Parses an ID into its parts, or returns `null` when it does not match the
 * contract pattern for `kind`. Note that the contract regex is the authority:
 * this function never accepts something the regex would reject.
 */
export function parseId(value: string, kind: IdKind): ParsedId | null {
  if (!isValidId(value, kind)) return null;
  const prefix = formatPrefix(kind);
  const body = value.slice(prefix.length + 1);
  const yearText = body.slice(0, 4);
  const sequenceText = body.slice(5);
  const year = Number.parseInt(yearText, 10);
  const sequence = Number.parseInt(sequenceText, 10);
  if (!Number.isInteger(year) || !Number.isInteger(sequence)) return null;
  return { kind, prefix, year, sequence, id: value };
}

/** Parses an ID, throwing `InvalidIdError` instead of returning `null`. */
export function parseIdOrThrow(value: string, kind: IdKind): ParsedId {
  const parsed = parseId(value, kind);
  if (parsed === null) {
    throw new InvalidIdError(
      `"${value}" is not a valid ${kind} ID. Expected ${describePattern(kind)} matching ${patternFor(kind).source}.`,
    );
  }
  return parsed;
}

/**
 * Formats a sequential ID, refusing to emit anything the contract regex would
 * reject. A caller that asks for sequence 10000, year 12, or a negative
 * sequence gets an exception rather than a string that SharePoint will accept
 * into a unique-indexed column and that nothing downstream can parse.
 */
export function formatId(kind: IdKind, year: number, sequence: number): string {
  if (!Number.isInteger(year)) {
    throw new InvalidIdError(`Year must be an integer, got ${year}.`);
  }
  if (!Number.isInteger(sequence)) {
    throw new InvalidIdError(`Sequence must be an integer, got ${sequence}.`);
  }
  if (sequence < SEQUENCE_MIN || sequence > SEQUENCE_MAX) {
    throw new InvalidIdError(
      `Sequence must be between ${SEQUENCE_MIN} and ${SEQUENCE_MAX}, got ${sequence}.`,
    );
  }
  const candidate = `${formatPrefix(kind)}-${String(year).padStart(4, '0')}-${String(sequence).padStart(SEQUENCE_DIGITS, '0')}`;
  if (!patternFor(kind).test(candidate)) {
    throw new InvalidIdError(
      `"${candidate}" does not match ${patternFor(kind).source}. ` +
        `The contract only allows years 1900-2099 for ${describePattern(kind)}.`,
    );
  }
  if (candidate.length > documentIdMaxLength) {
    throw new InvalidIdError(
      `"${candidate}" is ${candidate.length} characters, exceeding the ${documentIdMaxLength}-character column limit.`,
    );
  }
  return candidate;
}

/**
 * Returns the next sequential ID for `year`.
 *
 * - An empty set yields sequence 0001.
 * - Gaps are never backfilled: the next ID is always `max + 1` for that year,
 *   because reusing a freed number would make the audit trail ambiguous.
 * - IDs from other years are ignored, so a year rollover restarts at 0001.
 * - Every existing entry must match the contract pattern for `kind`. Silently
 *   skipping an unparseable entry could hand back an ID that collides with it,
 *   and `DocumentID` is a unique-indexed lookup target.
 * - Exhausting the 9999-wide sequence throws rather than emitting `REG-2026-10000`.
 */
export function nextId(existingIds: Iterable<string>, year: number, kind: IdKind): string {
  if (!Number.isInteger(year)) {
    throw new InvalidIdError(`Year must be an integer, got ${year}.`);
  }
  let highest = 0;
  for (const existing of existingIds) {
    if (typeof existing !== 'string') {
      throw new InvalidIdError(`Existing ${kind} IDs must be strings, got ${typeof existing}.`);
    }
    const parsed = parseId(existing, kind);
    if (parsed === null) {
      throw new InvalidIdError(
        `Existing ${kind} ID "${existing}" does not match ${patternFor(kind).source}. ` +
          `Refusing to generate a new ID against a registry that already contains a malformed one.`,
      );
    }
    if (parsed.year !== year) continue;
    if (parsed.sequence > highest) highest = parsed.sequence;
  }
  if (highest >= SEQUENCE_MAX) {
    throw new IdSequenceExhaustedError(kind, year);
  }
  return formatId(kind, year, highest + 1);
}

/** Next `REG-YYYY-NNNN` for the given year. */
export function nextDocumentId(existingIds: Iterable<string>, year: number): string {
  return nextId(existingIds, year, 'document');
}

/** Next `RA-YYYY-NNNN` for the given year. */
export function nextAssignmentId(existingIds: Iterable<string>, year: number): string {
  return nextId(existingIds, year, 'assignment');
}
