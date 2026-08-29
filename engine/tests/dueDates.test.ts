/** Kanban colour banding (PRD 3.2.2). */
import { describe, expect, it } from 'vitest';
import { documentStatuses, dueDateBands } from '../src/contract.js';
import { classifyDueDate, isExcludedFromBanding, isOverdue } from '../src/dueDates.js';
import { makeDocument, nyTime } from './fixtures.js';

describe('classifyDueDate', () => {
  it('is dueSoon on the due date itself', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 6, 1) });
    const result = classifyDueDate(doc, nyTime(2026, 6, 1, 9, 0));
    expect(result.label).toBe('dueSoon');
    expect(result.colour).toBe('yellow');
    expect(result.daysUntilDue).toBe(0);
    expect(result.overdue).toBe(false);
  });

  it('does not flag a document due today at 23:00 as overdue at 00:30 the same day', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 6, 1, 23, 0) });
    const result = classifyDueDate(doc, nyTime(2026, 6, 1, 0, 30));
    expect(result.overdue).toBe(false);
    expect(result.label).toBe('dueSoon');
    expect(result.daysOverdue).toBe(0);
  });

  it('covers today, tomorrow and the day after with dueSoon', () => {
    const now = nyTime(2026, 6, 1, 8, 0);
    for (const day of [1, 2, 3]) {
      const doc = makeDocument({ dueDate: nyTime(2026, 6, day) });
      expect(classifyDueDate(doc, now).label).toBe('dueSoon');
    }
  });

  it('takes the dueSoon bound from the contract rather than restating 48h', () => {
    const now = nyTime(2026, 6, 1, 8, 0);
    const bound = dueDateBands.dueSoonMaxDays;
    expect(bound).toBe(2);
    // The last day inside the band and the first day outside it, both located
    // from the contract's number.
    const lastDueSoon = classifyDueDate(makeDocument({ dueDate: nyTime(2026, 6, 1 + bound) }), now);
    const firstOnTrack = classifyDueDate(makeDocument({ dueDate: nyTime(2026, 6, 2 + bound) }), now);
    expect(lastDueSoon.daysUntilDue).toBe(bound);
    expect(lastDueSoon.label).toBe('dueSoon');
    expect(firstOnTrack.daysUntilDue).toBe(bound + 1);
    expect(firstOnTrack.label).toBe('onTrack');
  });

  it('is onTrack from three days out', () => {
    const now = nyTime(2026, 6, 1, 8, 0);
    const result = classifyDueDate(makeDocument({ dueDate: nyTime(2026, 6, 4) }), now);
    expect(result.label).toBe('onTrack');
    expect(result.colour).toBe('green');
    expect(result.daysUntilDue).toBe(3);
  });

  it('reports zero days overdue for every document that is not overdue', () => {
    // daysOverdue is what the reminder card prints. Reporting the days
    // REMAINING there tells an owner their document is nine days late on the
    // day it is assigned.
    const now = nyTime(2026, 6, 1, 8, 0);
    for (const [day, expectedUntil] of [
      [1, 0],
      [2, 1],
      [3, 2],
      [4, 3],
      [10, 9],
    ] as const) {
      const result = classifyDueDate(makeDocument({ dueDate: nyTime(2026, 6, day) }), now);
      expect(result.daysUntilDue, `due on the ${day}th`).toBe(expectedUntil);
      expect(result.overdue, `due on the ${day}th`).toBe(false);
      expect(result.daysOverdue, `due on the ${day}th`).toBe(0);
    }
  });

  it('is overdue from the day after the due date, and counts whole days', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 6, 1) });
    const justAfterMidnight = classifyDueDate(doc, nyTime(2026, 6, 2, 0, 1));
    expect(justAfterMidnight.label).toBe('overdue');
    expect(justAfterMidnight.colour).toBe('red');
    expect(justAfterMidnight.daysOverdue).toBe(1);
    expect(justAfterMidnight.daysUntilDue).toBe(-1);

    expect(classifyDueDate(doc, nyTime(2026, 6, 8, 23, 59)).daysOverdue).toBe(7);
  });

  it('labels every ready status complete and never overdue, however old the due date', () => {
    for (const status of ['Approved', 'Submitted'] as const) {
      const doc = makeDocument({ status, dueDate: nyTime(2020, 1, 1) });
      const result = classifyDueDate(doc, nyTime(2026, 6, 1, 8, 0));
      expect(result.label).toBe('complete');
      expect(result.colour).toBe('green');
      expect(result.overdue).toBe(false);
      expect(result.complete).toBe(true);
      expect(result.daysOverdue).toBe(0);
      // The raw day count is still reported, it just does not drive the colour.
      expect(result.daysUntilDue).toBeLessThan(0);
    }
  });

  it('bands every non-ready status normally', () => {
    const nonReady = documentStatuses.filter((status) => !isExcludedFromBanding(status));
    expect(nonReady).toEqual(['Draft', 'In Review', 'QC Pending', 'Rejected']);
    for (const status of nonReady) {
      const doc = makeDocument({ status, dueDate: nyTime(2020, 1, 1) });
      expect(classifyDueDate(doc, nyTime(2026, 6, 1)).overdue).toBe(true);
    }
  });

  it('keeps the band stable across the spring-forward transition', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 3, 8) });
    const justBefore = new Date('2026-03-08T06:59:00Z'); // 01:59 EST
    const justAfter = new Date('2026-03-08T07:01:00Z'); // 03:01 EDT
    expect(classifyDueDate(doc, justBefore).daysUntilDue).toBe(0);
    expect(classifyDueDate(doc, justAfter).daysUntilDue).toBe(0);
    expect(classifyDueDate(doc, justBefore).label).toBe('dueSoon');
    expect(classifyDueDate(doc, justAfter).label).toBe('dueSoon');
    expect(classifyDueDate(doc, justBefore).overdue).toBe(false);
    expect(classifyDueDate(doc, justAfter).overdue).toBe(false);
  });

  it('keeps the band stable across the fall-back transition', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 11, 1) });
    const firstOneThirty = new Date('2026-11-01T05:30:00Z'); // 01:30 EDT
    const secondOneThirty = new Date('2026-11-01T06:30:00Z'); // 01:30 EST, same wall clock
    expect(classifyDueDate(doc, firstOneThirty).daysUntilDue).toBe(0);
    expect(classifyDueDate(doc, secondOneThirty).daysUntilDue).toBe(0);
    expect(classifyDueDate(doc, firstOneThirty).overdue).toBe(false);
    expect(classifyDueDate(doc, secondOneThirty).overdue).toBe(false);
  });

  it('counts a DST-crossing span in calendar days, not 24-hour blocks', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 3, 6) });
    // 3 calendar days later, but only 71 real hours because of the lost hour.
    expect(classifyDueDate(doc, nyTime(2026, 3, 9)).daysOverdue).toBe(3);
  });

  it('honours an explicit timezone override', () => {
    const doc = makeDocument({ dueDate: new Date('2026-06-02T03:00:00Z') });
    // 23:00 on 1 June in New York, but already 2 June in UTC.
    expect(classifyDueDate(doc, new Date('2026-06-02T01:00:00Z'), 'America/New_York').daysUntilDue).toBe(0);
    expect(classifyDueDate(doc, new Date('2026-06-02T01:00:00Z'), 'UTC').daysUntilDue).toBe(0);
    expect(classifyDueDate(doc, new Date('2026-06-01T23:00:00Z'), 'UTC').daysUntilDue).toBe(1);
  });
});

describe('isOverdue', () => {
  it('agrees with classifyDueDate', () => {
    const doc = makeDocument({ dueDate: nyTime(2026, 6, 1) });
    expect(isOverdue(doc, nyTime(2026, 6, 1, 23, 59))).toBe(false);
    expect(isOverdue(doc, nyTime(2026, 6, 2, 0, 0))).toBe(true);
  });
});
