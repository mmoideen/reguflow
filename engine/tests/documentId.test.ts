/** ID generation and validation: gaps, rollover, exhaustion, malformed input. */
import { describe, expect, it } from 'vitest';
import {
  IdSequenceExhaustedError,
  InvalidIdError,
  formatId,
  isValidAssignmentId,
  isValidDocumentId,
  nextAssignmentId,
  nextDocumentId,
  nextId,
  parseId,
  parseIdOrThrow,
} from '../src/documentId.js';

describe('validation', () => {
  it('accepts well-formed IDs', () => {
    expect(isValidDocumentId('REG-2026-0001')).toBe(true);
    expect(isValidDocumentId('REG-1999-9999')).toBe(true);
    expect(isValidAssignmentId('RA-2026-0042')).toBe(true);
  });

  it('rejects malformed IDs', () => {
    const bad = [
      '',
      'REG-2026-001', // three digits
      'REG-2026-00001', // five digits
      'REG-26-0001', // two-digit year
      'REG-2126-0001', // year outside 19xx/20xx
      'reg-2026-0001', // lowercase prefix
      'REG_2026_0001', // wrong separator
      ' REG-2026-0001', // leading space
      'REG-2026-0001 ', // trailing space
      'REG-2026-0001\n', // trailing newline: anchors must not be multiline
      'XREG-2026-0001',
      'REG-2026-000A',
    ];
    for (const value of bad) {
      expect(isValidDocumentId(value)).toBe(false);
    }
  });

  it('does not confuse the two ID families', () => {
    expect(isValidDocumentId('RA-2026-0001')).toBe(false);
    expect(isValidAssignmentId('REG-2026-0001')).toBe(false);
  });

  it('rejects non-string input without throwing', () => {
    expect(isValidDocumentId(undefined)).toBe(false);
    expect(isValidDocumentId(20260001)).toBe(false);
    expect(isValidDocumentId({ id: 'REG-2026-0001' })).toBe(false);
  });
});

describe('parsing', () => {
  it('splits a valid ID into its parts', () => {
    expect(parseId('REG-2026-0042', 'document')).toEqual({
      kind: 'document',
      prefix: 'REG',
      year: 2026,
      sequence: 42,
      id: 'REG-2026-0042',
    });
    expect(parseId('RA-1998-0007', 'assignment')?.sequence).toBe(7);
  });

  it('returns null rather than guessing at a malformed ID', () => {
    expect(parseId('REG-2026-ABCD', 'document')).toBeNull();
  });

  it('throws from parseIdOrThrow with the expected format in the message', () => {
    expect(() => parseIdOrThrow('nope', 'document')).toThrow(InvalidIdError);
    expect(() => parseIdOrThrow('nope', 'document')).toThrow(/REG-YYYY-NNNN/);
  });
});

describe('formatting', () => {
  it('zero-pads the sequence to four digits', () => {
    expect(formatId('document', 2026, 1)).toBe('REG-2026-0001');
    expect(formatId('document', 2026, 9999)).toBe('REG-2026-9999');
    expect(formatId('assignment', 2026, 250)).toBe('RA-2026-0250');
  });

  it('refuses to emit an ID the contract regex would reject', () => {
    expect(() => formatId('document', 2026, 10000)).toThrow(InvalidIdError);
    expect(() => formatId('document', 2026, 0)).toThrow(InvalidIdError);
    expect(() => formatId('document', 2026, -1)).toThrow(InvalidIdError);
    expect(() => formatId('document', 2100, 1)).toThrow(/1900-2099/);
    expect(() => formatId('document', 1899, 1)).toThrow(/1900-2099/);
    expect(() => formatId('document', 2026.5, 1)).toThrow(InvalidIdError);
    expect(() => formatId('document', 2026, 1.5)).toThrow(InvalidIdError);
  });
});

describe('generation', () => {
  it('starts at 0001 for an empty set', () => {
    expect(nextDocumentId([], 2026)).toBe('REG-2026-0001');
    expect(nextDocumentId(new Set<string>(), 2026)).toBe('REG-2026-0001');
  });

  it('continues from the highest sequence and never backfills gaps', () => {
    const existing = ['REG-2026-0001', 'REG-2026-0002', 'REG-2026-0007'];
    expect(nextDocumentId(existing, 2026)).toBe('REG-2026-0008');
    // The gaps at 3-6 stay open: reusing a freed number makes the audit trail
    // ambiguous, and DocumentID is a unique-indexed lookup target.
    expect(nextDocumentId([...existing, 'REG-2026-0008'], 2026)).toBe('REG-2026-0009');
  });

  it('is insensitive to the order of the existing set', () => {
    expect(nextDocumentId(['REG-2026-0009', 'REG-2026-0001'], 2026)).toBe('REG-2026-0010');
  });

  it('restarts at 0001 after a year rollover', () => {
    const existing = ['REG-2025-0001', 'REG-2025-0500'];
    expect(nextDocumentId(existing, 2026)).toBe('REG-2026-0001');
    expect(nextDocumentId([...existing, 'REG-2026-0001'], 2026)).toBe('REG-2026-0002');
    // The old year keeps its own sequence.
    expect(nextDocumentId([...existing, 'REG-2026-0001'], 2025)).toBe('REG-2025-0501');
  });

  it('throws when the year is exhausted instead of emitting REG-2026-10000', () => {
    expect(() => nextDocumentId(['REG-2026-9999'], 2026)).toThrow(IdSequenceExhaustedError);
    expect(() => nextDocumentId(['REG-2026-9999'], 2026)).toThrow(/exhausted/);
    // A different year is unaffected.
    expect(nextDocumentId(['REG-2026-9999'], 2027)).toBe('REG-2027-0001');
  });

  it('refuses to generate against a set containing a malformed ID', () => {
    expect(() => nextDocumentId(['REG-2026-0001', 'REG-26-2'], 2026)).toThrow(InvalidIdError);
    expect(() => nextDocumentId(['REG-2026-0001', 'REG-26-2'], 2026)).toThrow(/malformed/);
  });

  it('treats an assignment ID as malformed when generating a document ID', () => {
    expect(() => nextDocumentId(['RA-2026-0001'], 2026)).toThrow(InvalidIdError);
  });

  it('generates assignment IDs independently', () => {
    expect(nextAssignmentId(['RA-2026-0003'], 2026)).toBe('RA-2026-0004');
  });

  it('rejects a non-integer year', () => {
    expect(() => nextId([], 2026.5, 'document')).toThrow(InvalidIdError);
  });

  it('rejects a year the regex cannot express', () => {
    expect(() => nextDocumentId([], 2100)).toThrow(InvalidIdError);
  });
});
