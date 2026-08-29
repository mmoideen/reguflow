/**
 * Day arithmetic, including both 2026 DST transitions in America/New_York:
 * spring forward on 2026-03-08 and fall back on 2026-11-01.
 *
 * Every expected UTC instant in this file was computed by hand from the zone
 * rules (EST = UTC-5, EDT = UTC-4), not from the code under test.
 */
import { describe, expect, it } from 'vitest';
import {
  defaultTimeZone,
  formatDayInZone,
  hoursOverdue,
  isSameDayInZone,
  startOfDayInZone,
  startOfNextDayInZone,
  toIsoUtc,
  wholeDaysBetween,
  zoneOffsetMs,
  zonedParts,
  zonedTimeToInstant,
} from '../src/dates.js';

const HOUR = 3_600_000;

describe('defaultTimeZone', () => {
  it('comes from the contract', () => {
    expect(defaultTimeZone).toBe('America/New_York');
  });
});

describe('zonedParts', () => {
  it('reads wall-clock fields in the zone, not in UTC', () => {
    // 2026-01-01T04:59Z is still 2025 in New York.
    expect(zonedParts(new Date('2026-01-01T04:59:00Z'))).toEqual({
      year: 2025,
      month: 12,
      day: 31,
      hour: 23,
      minute: 59,
      second: 0,
    });
  });

  it('reports midnight as hour 0, not hour 24', () => {
    expect(zonedParts(new Date('2026-06-01T04:00:00Z')).hour).toBe(0);
  });

  it('rejects an invalid Date', () => {
    expect(() => zonedParts(new Date('not a date'))).toThrow(TypeError);
  });

  it('rejects an unknown time zone', () => {
    expect(() => zonedParts(new Date('2026-06-01T00:00:00Z'), 'Mars/Olympus_Mons')).toThrow(RangeError);
  });
});

describe('zoneOffsetMs', () => {
  it('is UTC-5 before the spring transition and UTC-4 after it', () => {
    expect(zoneOffsetMs(new Date('2026-03-08T06:59:00Z'))).toBe(-5 * HOUR);
    expect(zoneOffsetMs(new Date('2026-03-08T07:00:00Z'))).toBe(-4 * HOUR);
  });

  it('is UTC-4 before the autumn transition and UTC-5 after it', () => {
    expect(zoneOffsetMs(new Date('2026-11-01T05:59:00Z'))).toBe(-4 * HOUR);
    expect(zoneOffsetMs(new Date('2026-11-01T06:00:00Z'))).toBe(-5 * HOUR);
  });

  it('is a whole offset for a sub-second instant, not the offset minus the milliseconds', () => {
    // The formatter has second resolution, so the wall-clock reading it returns
    // has the milliseconds stripped. Comparing it against the untruncated
    // instant returns -4h + 1ms - 1000ms, and every day boundary derived from
    // it lands a fraction of a second out.
    expect(zoneOffsetMs(new Date('2026-06-01T12:00:00.500Z'))).toBe(-4 * HOUR);
    expect(zoneOffsetMs(new Date('2026-06-01T12:00:00.001Z'))).toBe(-4 * HOUR);
    expect(zoneOffsetMs(new Date('2026-06-01T12:00:00.999Z'))).toBe(-4 * HOUR);
    expect(zoneOffsetMs(new Date('2026-01-15T12:00:00.750Z'))).toBe(-5 * HOUR);
  });

  it('gives a sub-second instant the same local day as the whole second containing it', () => {
    // Local midnight is 05:00Z in January. An instant 1ms into the local day
    // must not be dragged back into the previous one.
    expect(toIsoUtc(startOfDayInZone(new Date('2026-01-15T05:00:00.001Z')))).toBe('2026-01-15T05:00:00.000Z');
    expect(formatDayInZone(new Date('2026-01-15T05:00:00.001Z'))).toBe('2026-01-15');
    expect(formatDayInZone(new Date('2026-01-15T04:59:59.999Z'))).toBe('2026-01-14');
  });
});

describe('startOfDayInZone', () => {
  it('anchors midnight with the offset in force on that day, not a fixed offset', () => {
    // Spring forward happens at 02:00 on 2026-03-08, so that day still starts at EST midnight.
    expect(toIsoUtc(startOfDayInZone(new Date('2026-03-08T12:00:00Z')))).toBe('2026-03-08T05:00:00.000Z');
    // The following day starts at EDT midnight, one hour earlier in UTC.
    expect(toIsoUtc(startOfDayInZone(new Date('2026-03-09T12:00:00Z')))).toBe('2026-03-09T04:00:00.000Z');
    // Fall back happens at 02:00 on 2026-11-01, so that day still starts at EDT midnight.
    expect(toIsoUtc(startOfDayInZone(new Date('2026-11-01T12:00:00Z')))).toBe('2026-11-01T04:00:00.000Z');
    expect(toIsoUtc(startOfDayInZone(new Date('2026-11-02T12:00:00Z')))).toBe('2026-11-02T05:00:00.000Z');
  });

  it('is idempotent', () => {
    const once = startOfDayInZone(new Date('2026-03-08T23:30:00Z'));
    expect(startOfDayInZone(once).getTime()).toBe(once.getTime());
  });

  it('resolves both readings of the repeated 01:30 hour to the same local day', () => {
    const firstPass = new Date('2026-11-01T05:30:00Z'); // 01:30 EDT
    const secondPass = new Date('2026-11-01T06:30:00Z'); // 01:30 EST, same wall clock
    expect(startOfDayInZone(firstPass).getTime()).toBe(startOfDayInZone(secondPass).getTime());
  });
});

describe('startOfNextDayInZone', () => {
  it('crosses a month end', () => {
    expect(toIsoUtc(startOfNextDayInZone(new Date('2026-02-28T18:00:00Z')))).toBe('2026-03-01T05:00:00.000Z');
  });

  it('crosses a year end', () => {
    expect(toIsoUtc(startOfNextDayInZone(new Date('2026-12-31T18:00:00Z')))).toBe('2027-01-01T05:00:00.000Z');
  });

  it('yields a 23-hour day on the spring-forward date', () => {
    const start = startOfDayInZone(new Date('2026-03-08T12:00:00Z'));
    const end = startOfNextDayInZone(new Date('2026-03-08T12:00:00Z'));
    expect(end.getTime() - start.getTime()).toBe(23 * HOUR);
  });

  it('yields a 25-hour day on the fall-back date', () => {
    const start = startOfDayInZone(new Date('2026-11-01T12:00:00Z'));
    const end = startOfNextDayInZone(new Date('2026-11-01T12:00:00Z'));
    expect(end.getTime() - start.getTime()).toBe(25 * HOUR);
  });
});

describe('zonedTimeToInstant', () => {
  it('maps a wall-clock reading to the correct UTC instant on both sides of a transition', () => {
    expect(toIsoUtc(zonedTimeToInstant(2026, 3, 7, 12, 0, 0))).toBe('2026-03-07T17:00:00.000Z');
    expect(toIsoUtc(zonedTimeToInstant(2026, 3, 9, 12, 0, 0))).toBe('2026-03-09T16:00:00.000Z');
    expect(toIsoUtc(zonedTimeToInstant(2026, 10, 31, 12, 0, 0))).toBe('2026-10-31T16:00:00.000Z');
    expect(toIsoUtc(zonedTimeToInstant(2026, 11, 2, 12, 0, 0))).toBe('2026-11-02T17:00:00.000Z');
  });

  it('round-trips through zonedParts', () => {
    const instant = zonedTimeToInstant(2026, 7, 4, 9, 15, 30);
    expect(zonedParts(instant)).toEqual({ year: 2026, month: 7, day: 4, hour: 9, minute: 15, second: 30 });
  });

  it('resolves a wall time inside the spring-forward gap forwards, never backwards', () => {
    // 02:30 on 2026-03-08 never happens in New York.
    const resolved = zonedTimeToInstant(2026, 3, 8, 2, 30, 0);
    expect(toIsoUtc(resolved)).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedParts(resolved).hour).toBe(3);
    // The naive two-pass answer would have been 01:30, an hour earlier.
    expect(resolved.getTime()).toBeGreaterThan(new Date('2026-03-08T06:30:00Z').getTime());
  });

  it('resolves the first hour after the spring-forward gap to that hour, not the next', () => {
    // 03:00 is the first wall time that exists again after the gap. Both
    // candidate instants are plausible here - one computed with the offset
    // before the transition and one with the offset after - and only the
    // second reads back as 03:00. Preferring the other lands at 04:00 and
    // moves every deadline on that morning an hour late.
    const three = zonedTimeToInstant(2026, 3, 8, 3, 0, 0);
    expect(toIsoUtc(three)).toBe('2026-03-08T07:00:00.000Z');
    expect(zonedParts(three).hour).toBe(3);

    const threeThirty = zonedTimeToInstant(2026, 3, 8, 3, 30, 0);
    expect(toIsoUtc(threeThirty)).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedParts(threeThirty).hour).toBe(3);

    // The same reading in the other years the programme spans.
    expect(toIsoUtc(zonedTimeToInstant(2024, 3, 10, 3, 0, 0))).toBe('2024-03-10T07:00:00.000Z');
    expect(toIsoUtc(zonedTimeToInstant(2025, 3, 9, 3, 0, 0))).toBe('2025-03-09T07:00:00.000Z');
    expect(toIsoUtc(zonedTimeToInstant(2027, 3, 14, 3, 0, 0))).toBe('2027-03-14T07:00:00.000Z');
  });

  it('resolves the first hour after the fall-back transition to that hour', () => {
    // 02:00 on 1 November exists exactly once, an hour after the repeated one.
    const two = zonedTimeToInstant(2026, 11, 1, 2, 0, 0);
    expect(toIsoUtc(two)).toBe('2026-11-01T07:00:00.000Z');
    expect(zonedParts(two).hour).toBe(2);
  });

  it('resolves the repeated fall-back hour to its first occurrence', () => {
    // 01:30 on 2026-11-01 happens twice: once at EDT, once at EST.
    expect(toIsoUtc(zonedTimeToInstant(2026, 11, 1, 1, 30, 0))).toBe('2026-11-01T05:30:00.000Z');
  });
});

describe('wholeDaysBetween', () => {
  it('counts calendar days, ignoring the time of day', () => {
    // 10:00 to 23:59 on the same local day, spanning a UTC midnight.
    expect(wholeDaysBetween(new Date('2026-06-01T14:00:00Z'), new Date('2026-06-02T03:59:00Z'))).toBe(0);
    expect(wholeDaysBetween(new Date('2026-06-01T04:00:00Z'), new Date('2026-06-04T04:00:00Z'))).toBe(3);
  });

  it('is negative when the target is in the past', () => {
    expect(wholeDaysBetween(new Date('2026-06-10T12:00:00Z'), new Date('2026-06-07T12:00:00Z'))).toBe(-3);
  });

  it('does not lose a day across the spring-forward transition', () => {
    // Local noon on 7 March to local noon on 9 March is 47 real hours.
    const from = new Date('2026-03-07T17:00:00Z');
    const to = new Date('2026-03-09T16:00:00Z');
    expect(to.getTime() - from.getTime()).toBe(47 * HOUR);
    expect(wholeDaysBetween(from, to)).toBe(2);
  });

  it('does not gain a day across the fall-back transition', () => {
    // Local noon on 31 October to local noon on 2 November is 49 real hours.
    const from = new Date('2026-10-31T16:00:00Z');
    const to = new Date('2026-11-02T17:00:00Z');
    expect(to.getTime() - from.getTime()).toBe(49 * HOUR);
    expect(wholeDaysBetween(from, to)).toBe(2);
  });

  it('gives a stable count for a document due 2026-03-08 evaluated on both sides of the transition', () => {
    const due = new Date('2026-03-08T05:00:00Z'); // local midnight, 8 March
    const justBefore = new Date('2026-03-08T06:59:00Z'); // 01:59 EST
    const justAfter = new Date('2026-03-08T07:01:00Z'); // 03:01 EDT
    expect(wholeDaysBetween(justBefore, due)).toBe(0);
    expect(wholeDaysBetween(justAfter, due)).toBe(0);

    const dayBefore = new Date('2026-03-07T20:00:00Z'); // 15:00 EST, 7 March
    expect(wholeDaysBetween(dayBefore, due)).toBe(1);
  });

  it('gives a stable count for a document due 2026-11-01 evaluated on both sides of the transition', () => {
    const due = new Date('2026-11-01T04:00:00Z'); // local midnight, 1 November
    const firstOneThirty = new Date('2026-11-01T05:30:00Z'); // 01:30 EDT
    const secondOneThirty = new Date('2026-11-01T06:30:00Z'); // 01:30 EST
    expect(wholeDaysBetween(firstOneThirty, due)).toBe(0);
    expect(wholeDaysBetween(secondOneThirty, due)).toBe(0);

    const dayBefore = new Date('2026-10-31T20:00:00Z'); // 16:00 EDT, 31 October
    expect(wholeDaysBetween(dayBefore, due)).toBe(1);
  });
});

describe('isSameDayInZone', () => {
  it('treats both readings of the repeated hour as the same day', () => {
    expect(isSameDayInZone(new Date('2026-11-01T05:30:00Z'), new Date('2026-11-01T06:30:00Z'))).toBe(true);
  });

  it('separates local days that share a UTC day', () => {
    // 2026-11-01T03:00Z is 23:00 on 31 October locally.
    expect(isSameDayInZone(new Date('2026-11-01T03:00:00Z'), new Date('2026-11-01T05:00:00Z'))).toBe(false);
  });

  it('is true only for the same day of the same month of the same year', () => {
    const reference = new Date('2026-02-15T17:00:00Z'); // 12:00 on 15 February
    expect(isSameDayInZone(reference, new Date('2026-02-15T05:01:00Z'))).toBe(true);
    // Same day-of-month, different month: a comparison that looks only at the
    // day number reads these as the same day and would let a document due in
    // January count as due in February.
    expect(isSameDayInZone(reference, new Date('2026-01-15T17:00:00Z'))).toBe(false);
    expect(isSameDayInZone(reference, new Date('2026-03-15T17:00:00Z'))).toBe(false);
    // Same day and month, different year.
    expect(isSameDayInZone(reference, new Date('2025-02-15T17:00:00Z'))).toBe(false);
    expect(isSameDayInZone(reference, new Date('2027-02-15T17:00:00Z'))).toBe(false);
    // Same month and year, different day.
    expect(isSameDayInZone(reference, new Date('2026-02-16T17:00:00Z'))).toBe(false);
  });

  it('separates a leap day from the same day-of-month in the next month', () => {
    const leapDay = new Date('2028-02-29T17:00:00Z');
    expect(isSameDayInZone(leapDay, new Date('2028-02-29T05:00:00Z'))).toBe(true);
    expect(isSameDayInZone(leapDay, new Date('2028-03-29T16:00:00Z'))).toBe(false);
  });

  it('separates a year boundary that shares a day and month reading', () => {
    // 31 December 2026 and 31 December 2027.
    expect(isSameDayInZone(new Date('2026-12-31T17:00:00Z'), new Date('2027-12-31T17:00:00Z'))).toBe(false);
  });
});

describe('hoursOverdue', () => {
  it('is measured from the start of the due day', () => {
    const due = new Date('2026-06-01T12:00:00Z'); // any instant on 1 June locally
    // Local midnight on 1 June is 04:00Z (EDT).
    expect(hoursOverdue(due, new Date('2026-06-01T04:00:00Z'))).toBe(0);
    expect(hoursOverdue(due, new Date('2026-06-03T04:00:00Z'))).toBe(48);
    expect(hoursOverdue(due, new Date('2026-06-08T04:00:00Z'))).toBe(168);
  });

  it('is negative before the due day begins', () => {
    const due = new Date('2026-06-05T12:00:00Z');
    expect(hoursOverdue(due, new Date('2026-06-04T04:00:00Z'))).toBe(-24);
  });

  it('is a small positive number just after midnight on the due day', () => {
    // The document is due today at 23:00 local; the flow runs at 00:30 local.
    const due = new Date('2026-06-01T03:00:00Z'); // 23:00 on 31 May? No: see below.
    // 2026-06-01T03:00Z is 23:00 on 31 May locally, so use an explicit local reading instead.
    expect(zonedParts(due).day).toBe(31);

    const dueOnTheFirst = new Date('2026-06-02T03:00:00Z'); // 23:00 local on 1 June
    const runAt = new Date('2026-06-01T04:30:00Z'); // 00:30 local on 1 June
    expect(zonedParts(dueOnTheFirst).day).toBe(1);
    expect(hoursOverdue(dueOnTheFirst, runAt)).toBe(0.5);
  });

  it('counts real hours, so a span over spring forward is an hour shorter than the day count', () => {
    const due = new Date('2026-03-06T12:00:00Z');
    const now = new Date('2026-03-09T04:00:00Z'); // local midnight on 9 March
    // Three calendar days, but only 71 real hours.
    expect(wholeDaysBetween(due, now)).toBe(3);
    expect(hoursOverdue(due, now)).toBe(71);
  });

  it('rejects an invalid now', () => {
    expect(() => hoursOverdue(new Date('2026-06-01T00:00:00Z'), new Date(Number.NaN))).toThrow(TypeError);
  });
});

describe('formatDayInZone', () => {
  it('renders the local calendar day, not the UTC one', () => {
    expect(formatDayInZone(new Date('2026-01-01T04:59:00Z'))).toBe('2025-12-31');
    expect(formatDayInZone(new Date('2026-01-01T05:00:00Z'))).toBe('2026-01-01');
  });
});

describe('toIsoUtc', () => {
  it('renders an ISO-8601 UTC instant', () => {
    expect(toIsoUtc(new Date('2026-03-08T13:00:00Z'))).toBe('2026-03-08T13:00:00.000Z');
  });

  it('rejects an invalid Date', () => {
    expect(() => toIsoUtc(new Date(Number.NaN))).toThrow(TypeError);
  });
});
