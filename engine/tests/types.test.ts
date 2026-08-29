/** Clock injection and person rendering. */
import { describe, expect, it } from 'vitest';
import { fixedClock, isPersonEmpty, personKey, renderPerson, samePerson, systemClock } from '../src/types.js';
import { person } from './fixtures.js';

describe('fixedClock', () => {
  it('always returns the same instant, as a fresh Date each time', () => {
    const clock = fixedClock(new Date('2026-06-01T12:00:00Z'));
    const first = clock.now();
    const second = clock.now();
    // `first.getTime() === second.getTime()` compares two calls to one function
    // and would hold for a clock that returned Date.now(); pin the value.
    expect(first.getTime()).toBe(Date.UTC(2026, 5, 1, 12, 0, 0));
    expect(second.getTime()).toBe(Date.UTC(2026, 5, 1, 12, 0, 0));
    expect(first.toISOString()).toBe('2026-06-01T12:00:00.000Z');
    // Distinct objects, so a caller mutating one cannot reach the other.
    expect(second).not.toBe(first);
  });

  it('hands out copies, so a caller cannot mutate the frozen instant', () => {
    const clock = fixedClock(new Date('2026-06-01T12:00:00Z'));
    const first = clock.now();
    first.setUTCFullYear(1999);
    expect(clock.now().toISOString()).toBe('2026-06-01T12:00:00.000Z');
  });

  it('is not affected by later mutation of the Date it was built from', () => {
    const seed = new Date('2026-06-01T12:00:00Z');
    const clock = fixedClock(seed);
    seed.setUTCFullYear(1999);
    expect(clock.now().toISOString()).toBe('2026-06-01T12:00:00.000Z');
  });

  it('rejects an invalid Date', () => {
    expect(() => fixedClock(new Date('nope'))).toThrow(TypeError);
  });
});

describe('systemClock', () => {
  it('returns a valid, advancing instant', () => {
    const before = Date.now();
    const observed = systemClock.now().getTime();
    const after = Date.now();
    expect(observed).toBeGreaterThanOrEqual(before);
    expect(observed).toBeLessThanOrEqual(after);
  });
});

describe('person helpers', () => {
  it('renders a person as their UPN and an absent person as an empty string', () => {
    expect(renderPerson(person('alice@contoso.com', 'Alice'))).toBe('alice@contoso.com');
    expect(renderPerson(null)).toBe('');
  });

  it('treats null and a blank UPN as empty', () => {
    expect(isPersonEmpty(null)).toBe(true);
    expect(isPersonEmpty(person('   '))).toBe(true);
    expect(isPersonEmpty(person('alice@contoso.com'))).toBe(false);
  });

  it('compares by UPN, not by display name', () => {
    expect(samePerson(person('a@contoso.com', 'Alice'), person('a@contoso.com', 'A. Associate'))).toBe(true);
    expect(samePerson(person('a@contoso.com'), person('b@contoso.com'))).toBe(false);
    expect(samePerson(null, person('  '))).toBe(true);
  });

  it('compares UPNs case-insensitively, because Entra does', () => {
    // Alice@contoso.com and alice@contoso.com are one account. Comparing them as raw strings splits
    // one person into two owners, two escalation episodes, and lets an author
    // pass the self-review check by capitalising a letter.
    expect(samePerson(person('Alice@Contoso.com'), person('alice@contoso.com'))).toBe(true);
    expect(samePerson(person('ALICE@CONTOSO.COM'), person('alice@contoso.com'))).toBe(true);
    expect(samePerson(person(' Alice@contoso.com '), person('alice@contoso.com'))).toBe(true);
    // Still different people, whatever the case.
    expect(samePerson(person('Alice@contoso.com'), person('alicia@contoso.com'))).toBe(false);
  });

  it('renders one identity key per person, trimmed and case-folded', () => {
    expect(personKey(person('Alice@Contoso.com'))).toBe('alice@contoso.com');
    expect(personKey(person('  alice@contoso.com\t'))).toBe('alice@contoso.com');
    expect(personKey(person('alice@contoso.com'))).toBe('alice@contoso.com');
    expect(personKey(null)).toBe('');
    expect(personKey(person('   '))).toBe('');
    // The key is for comparison only: the rendered value keeps the real case,
    // because that is what SharePoint stored and what the audit log must show.
    expect(renderPerson(person('Alice@Contoso.com'))).toBe('Alice@Contoso.com');
  });
});
