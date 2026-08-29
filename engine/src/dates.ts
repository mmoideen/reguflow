/**
 * Timezone-correct day arithmetic.
 *
 * Every date rule in ReguFlow is expressed in whole *calendar days* in the
 * contract's timezone (`America/New_York`), not in fixed 24-hour blocks. The
 * distinction matters twice a year: the day a DST transition happens is 23 or
 * 25 hours long, so any implementation that adds or divides by 86_400_000 will
 * report the wrong number of days on those days, and a document will silently
 * change colour or escalation tier for one day in March and one in November.
 *
 * The implementation therefore never assumes a fixed UTC offset. It asks
 * `Intl.DateTimeFormat` what the wall-clock time is in the zone for a given
 * instant, and inverts that mapping when it needs to go the other way.
 */
import { timeZone as contractTimeZone } from './contract.js';

/** Milliseconds in a nominal day. Only ever used to convert an already-computed day count. */
const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;

/** The timezone the engine evaluates day boundaries in. */
export const defaultTimeZone: string = contractTimeZone;

/** Wall-clock calendar and clock fields in a specific zone. */
export interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(zone);
  if (cached !== undefined) return cached;
  let created: Intl.DateTimeFormat;
  try {
    created = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch (error: unknown) {
    throw new RangeError(`"${zone}" is not a time zone this runtime recognises: ${String(error)}`);
  }
  formatterCache.set(zone, created);
  return created;
}

function assertValidDate(value: Date, label: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${label} must be a valid Date.`);
  }
}

/** Splits an instant into wall-clock fields in the given zone. */
export function zonedParts(instant: Date, zone: string = defaultTimeZone): ZonedParts {
  assertValidDate(instant, 'instant');
  const parts = formatterFor(zone).formatToParts(instant);
  const values = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== 'literal') values.set(part.type, part.value);
  }
  const read = (key: string): number => {
    const raw = values.get(key);
    if (raw === undefined) {
      throw new RangeError(`Intl.DateTimeFormat did not report "${key}" for zone "${zone}".`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
      throw new RangeError(`Intl.DateTimeFormat reported a non-numeric "${key}" ("${raw}") for zone "${zone}".`);
    }
    return parsed;
  };
  // Some ICU builds report midnight as hour 24 rather than 0 under h23.
  const hour = read('hour') % 24;
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour,
    minute: read('minute'),
    second: read('second'),
  };
}

/** Builds a UTC timestamp from calendar fields, safe for years below 100. */
function utcTimestampFromFields(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number {
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  if (year >= 0 && year <= 99) {
    // Date.UTC maps 0-99 onto 1900-1999; undo that.
    const corrected = new Date(timestamp);
    corrected.setUTCFullYear(year);
    return corrected.getTime();
  }
  return timestamp;
}

/**
 * The zone's UTC offset, in milliseconds, that applies at `instant`.
 * Positive east of Greenwich. This is measured, never assumed.
 */
export function zoneOffsetMs(instant: Date, zone: string = defaultTimeZone): number {
  assertValidDate(instant, 'instant');
  const parts = zonedParts(instant, zone);
  const wallAsUtc = utcTimestampFromFields(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
  // The formatter has second resolution, so compare against the truncated instant.
  const truncated = Math.floor(instant.getTime() / 1000) * 1000;
  return wallAsUtc - truncated;
}

/**
 * Inverts `zonedParts`: finds the instant whose wall-clock time in `zone` is
 * the given calendar/clock reading.
 *
 * Two passes are needed. The first uses the offset in force at the naive UTC
 * guess; the second re-measures at the corrected instant, which fixes readings
 * on the far side of a DST transition from the guess. Where the two passes
 * disagree, the candidate that actually round-trips wins:
 *
 * - Ambiguous readings (the hour repeated at fall-back) resolve to the *first*
 *   occurrence, which is the earlier instant and the conventional choice.
 * - Nonexistent readings (the hour skipped at spring-forward) have no correct
 *   answer, so the reading is shifted forward out of the gap by the gap's
 *   length: 02:30 on 2026-03-08 resolves to 03:30. Silently landing at 01:30
 *   instead, as a naive two-pass loop does, would move a deadline backwards.
 */
export function zonedTimeToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  zone: string = defaultTimeZone,
): Date {
  const naive = utcTimestampFromFields(year, month, day, hour, minute, second);
  const firstOffset = zoneOffsetMs(new Date(naive), zone);
  const firstCandidate = naive - firstOffset;
  const secondOffset = zoneOffsetMs(new Date(firstCandidate), zone);
  const secondCandidate = naive - secondOffset;
  if (firstOffset === secondOffset) return new Date(secondCandidate);

  const matches = (candidate: number): boolean => {
    const parts = zonedParts(new Date(candidate), zone);
    return (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === second
    );
  };
  if (matches(secondCandidate)) return new Date(secondCandidate);
  if (matches(firstCandidate)) return new Date(firstCandidate);
  // Neither reading exists: the wall time sits inside a spring-forward gap.
  // The larger candidate is the one computed with the pre-transition offset,
  // which lands just past the gap.
  return new Date(Math.max(firstCandidate, secondCandidate));
}

/**
 * The instant at which the calendar day containing `instant` begins in `zone`.
 * On a spring-forward day this is still local midnight; the day is simply
 * shorter than 24 hours.
 */
export function startOfDayInZone(instant: Date, zone: string = defaultTimeZone): Date {
  const parts = zonedParts(instant, zone);
  return zonedTimeToInstant(parts.year, parts.month, parts.day, 0, 0, 0, zone);
}

/** The instant at which the calendar day containing `instant` ends (exclusive). */
export function startOfNextDayInZone(instant: Date, zone: string = defaultTimeZone): Date {
  const parts = zonedParts(instant, zone);
  // Adding one to the day and letting `Date.UTC` normalise handles month and
  // year ends; the value is then mapped back through the zone.
  const nextDayUtc = new Date(utcTimestampFromFields(parts.year, parts.month, parts.day, 12, 0, 0) + MS_PER_DAY);
  const next = zonedParts(nextDayUtc, 'UTC');
  return zonedTimeToInstant(next.year, next.month, next.day, 0, 0, 0, zone);
}

/** True when both instants fall on the same calendar day in `zone`. */
export function isSameDayInZone(a: Date, b: Date, zone: string = defaultTimeZone): boolean {
  const left = zonedParts(a, zone);
  const right = zonedParts(b, zone);
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

/**
 * Whole calendar days from `from` to `to` in `zone`. Positive when `to` is
 * later. Time of day is irrelevant: both instants are collapsed to the start of
 * their local day first, then the elapsed milliseconds are divided and rounded.
 * Rounding (rather than truncation) is what absorbs the 23- and 25-hour days.
 */
export function wholeDaysBetween(from: Date, to: Date, zone: string = defaultTimeZone): number {
  const fromStart = startOfDayInZone(from, zone).getTime();
  const toStart = startOfDayInZone(to, zone).getTime();
  return Math.round((toStart - fromStart) / MS_PER_DAY);
}

/**
 * Real elapsed hours since the *start* of the due day in `zone`. Negative
 * before the due day begins.
 *
 * The escalation tiers in the contract are measured on this scale, which is why
 * level 1 (`overdueHoursAtLeast: 0`) fires on the due date itself; the contract
 * notes exactly that ("Also fires for documents due today, which are not yet
 * overdue"). Colour banding does not use this function: a document due today is
 * never *overdue*, and `classifyDueDate` decides that on whole days.
 *
 * The result counts real hours, so a span crossing a spring-forward boundary is
 * one hour shorter than the nominal day count suggests. That is deliberate: an
 * SLA measured in hours should track the clock people actually lived through.
 */
export function hoursOverdue(dueDate: Date, now: Date, zone: string = defaultTimeZone): number {
  assertValidDate(now, 'now');
  const dueStart = startOfDayInZone(dueDate, zone).getTime();
  return (now.getTime() - dueStart) / MS_PER_HOUR;
}

/** Renders the calendar day of an instant in `zone` as `YYYY-MM-DD`. */
export function formatDayInZone(instant: Date, zone: string = defaultTimeZone): string {
  const parts = zonedParts(instant, zone);
  const pad = (value: number, width: number): string => String(value).padStart(width, '0');
  return `${pad(parts.year, 4)}-${pad(parts.month, 2)}-${pad(parts.day, 2)}`;
}

/** Renders an instant as an ISO-8601 UTC string, the format the Audit Log stores. */
export function toIsoUtc(instant: Date): string {
  assertValidDate(instant, 'instant');
  return instant.toISOString();
}
