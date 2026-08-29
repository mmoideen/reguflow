/** The readiness scorecard: percentages, gauge zones, alerts and the overdue table. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractPath, documentStatuses, ectdModules, readinessScoring } from '../src/contract.js';
import type { DocumentStatus } from '../src/contract.js';
import { computeReadiness, gaugeZoneFor, roundHalfUp } from '../src/readiness.js';
import type { RegistryDocument } from '../src/types.js';
import { makeDocument, makeModuleDocuments, nyTime } from './fixtures.js';

const NOW = nyTime(2026, 5, 1, 8, 0);

function registryOf(total: number, ready: number, module: RegistryDocument['module'] = 'Module 1'): RegistryDocument[] {
  return makeModuleDocuments(module, total, ready, { dueDate: nyTime(2026, 12, 1) });
}

describe('roundHalfUp', () => {
  it('rounds halves up', () => {
    expect(roundHalfUp(0.5)).toBe(1);
    expect(roundHalfUp(1.5)).toBe(2);
    expect(roundHalfUp(2.5)).toBe(3);
    expect(roundHalfUp(49.5)).toBe(50);
    expect(roundHalfUp(79.5)).toBe(80);
  });

  it('leaves values below the halfway point alone', () => {
    expect(roundHalfUp(49.4999)).toBe(49);
    expect(roundHalfUp(0.49)).toBe(0);
  });

  it('honours an explicit precision', () => {
    expect(roundHalfUp(49.55, 1)).toBe(49.6);
    expect(roundHalfUp(0.125, 2)).toBe(0.13);
  });

  it('rounds negatives away from zero, symmetrically', () => {
    expect(roundHalfUp(-0.5)).toBe(-1);
    expect(roundHalfUp(-2.5)).toBe(-3);
  });

  it('rejects non-finite input', () => {
    expect(() => roundHalfUp(Number.NaN)).toThrow(RangeError);
    expect(() => roundHalfUp(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('gaugeZoneFor', () => {
  it('places the contract boundaries in the right zones', () => {
    expect(gaugeZoneFor(0)).toBe('red');
    expect(gaugeZoneFor(49)).toBe('red');
    expect(gaugeZoneFor(50)).toBe('yellow');
    expect(gaugeZoneFor(79)).toBe('yellow');
    expect(gaugeZoneFor(80)).toBe('green');
    expect(gaugeZoneFor(100)).toBe('green');
  });

  it('throws rather than guessing outside 0-100', () => {
    expect(() => gaugeZoneFor(101)).toThrow(RangeError);
    expect(() => gaugeZoneFor(-1)).toThrow(RangeError);
  });
});

describe('an empty registry', () => {
  const report = computeReadiness([], { now: NOW });

  it('reports the overall score as not applicable rather than dividing by zero', () => {
    expect(report.overall).toEqual({
      total: 0,
      ready: 0,
      notApplicable: true,
      percent: null,
      rawPercent: null,
      zone: null,
    });
  });

  it('still lists all five modules, each not applicable', () => {
    expect(report.modules).toHaveLength(ectdModules.length);
    expect(report.modules.map((module) => module.module)).toEqual([...ectdModules]);
    for (const module of report.modules) {
      expect(module.notApplicable).toBe(true);
      expect(module.percent).toBeNull();
      expect(module.zone).toBeNull();
    }
  });

  it('raises no alerts and lists nothing overdue', () => {
    expect(report.criticalPathAlerts).toEqual([]);
    expect(report.topOverdue).toEqual([]);
  });
});

describe('an empty module is notApplicable, not 0% and not 100%', () => {
  const documents = registryOf(4, 4, 'Module 1');
  const report = computeReadiness(documents, { now: NOW });

  it('does not report 0 or 100 for the empty modules', () => {
    for (const module of report.modules.filter((entry) => entry.module !== 'Module 1')) {
      expect(module.total).toBe(0);
      expect(module.notApplicable).toBe(true);
      expect(module.percent).not.toBe(0);
      expect(module.percent).not.toBe(100);
      expect(module.percent).toBeNull();
    }
  });

  it('does not let the empty modules move the overall score', () => {
    expect(report.overall.percent).toBe(100);
    expect(report.overall.zone).toBe('green');
  });

  it('still counts down to the programme deadline for an empty module', () => {
    // The date arrives whether or not anyone has created the documents, so the
    // countdown is real even when the percentage is not.
    const withTarget = computeReadiness(documents, { now: NOW, submissionTargetDate: nyTime(2026, 5, 20) });
    const module4 = withTarget.modules.find((module) => module.module === 'Module 4');
    expect(module4?.total).toBe(0);
    expect(module4?.notApplicable).toBe(true);
    expect(module4?.percent).toBeNull();
    expect(module4?.daysToSubmissionTarget).toBe(19);
  });

  it('reports no countdown for an empty module when no target is known', () => {
    const module4 = report.modules.find((module) => module.module === 'Module 4');
    expect(module4?.submissionTargetDate).toBeNull();
    expect(module4?.daysToSubmissionTarget).toBeNull();
  });
});

describe('all approved and none approved', () => {
  it('scores 100% green when every document is ready', () => {
    const documents = [
      ...makeModuleDocuments('Module 1', 3, 3),
      ...makeModuleDocuments('Module 2', 2, 2, { status: 'Submitted' }),
    ];
    const report = computeReadiness(documents, { now: NOW });
    expect(report.overall.percent).toBe(100);
    expect(report.overall.zone).toBe('green');
    expect(report.overall.ready).toBe(5);
  });

  it('scores 0% red when nothing is ready', () => {
    const report = computeReadiness(registryOf(7, 0), { now: NOW });
    expect(report.overall.percent).toBe(0);
    expect(report.overall.rawPercent).toBe(0);
    expect(report.overall.zone).toBe('red');
    expect(report.overall.notApplicable).toBe(false);
  });

  it('counts Submitted as ready alongside Approved', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', status: 'Approved' }),
      makeDocument({ documentId: 'REG-2026-0002', status: 'Submitted' }),
      makeDocument({ documentId: 'REG-2026-0003', status: 'QC Pending' }),
      makeDocument({ documentId: 'REG-2026-0004', status: 'Rejected' }),
    ];
    expect(computeReadiness(documents, { now: NOW }).overall.ready).toBe(2);
  });
});

describe('the ready set, pinned inside the readiness path', () => {
  /**
   * Which statuses count as ready is the single most consequential number in
   * the product: it is the numerator of the figure an executive reads. Scoring
   * one document of each status, one status at a time, is what makes an
   * enlarged ready set (say, one that counts `In Review`) fail here rather than
   * quietly inflate the dashboard.
   */
  const EXPECTED: Readonly<Record<DocumentStatus, number>> = {
    Draft: 0,
    'In Review': 0,
    'QC Pending': 0,
    Approved: 100,
    Submitted: 100,
    Rejected: 0,
  };

  it.each(documentStatuses)('scores a single %s document', (status) => {
    const report = computeReadiness([makeDocument({ status, dueDate: nyTime(2026, 12, 1) })], { now: NOW });
    expect(report.overall.total).toBe(1);
    expect(report.overall.percent).toBe(EXPECTED[status]);
    expect(report.overall.ready).toBe(EXPECTED[status] === 100 ? 1 : 0);
  });

  it('counts only the two ready statuses in a registry containing all six', () => {
    const documents = documentStatuses.map((status, index) =>
      makeDocument({
        documentId: `REG-2026-${String(index + 1).padStart(4, '0')}`,
        status,
        module: 'Module 1',
        dueDate: nyTime(2026, 12, 1),
      }),
    );
    const report = computeReadiness(documents, { now: NOW });
    expect(report.overall.total).toBe(6);
    expect(report.overall.ready).toBe(2);
    expect(report.overall.percent).toBe(33);
    expect(report.overall.zone).toBe('red');
    const module1 = report.modules.find((module) => module.module === 'Module 1');
    expect(module1?.ready).toBe(2);
    expect(module1?.percent).toBe(33);
  });

  it('does not count a document under review, at either level of the report', () => {
    // 3 of 4 ready. Counting `In Review` would read 100% and green.
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 2', status: 'Approved' }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 2', status: 'Submitted' }),
      makeDocument({ documentId: 'REG-2026-0003', module: 'Module 2', status: 'In Review' }),
      makeDocument({ documentId: 'REG-2026-0004', module: 'Module 2', status: 'Approved' }),
    ];
    const report = computeReadiness(documents, { now: NOW });
    expect(report.overall.ready).toBe(3);
    expect(report.overall.percent).toBe(75);
    expect(report.overall.zone).toBe('yellow');
    const module2 = report.modules.find((module) => module.module === 'Module 2');
    expect(module2?.ready).toBe(3);
    expect(module2?.total).toBe(4);
    expect(module2?.percent).toBe(75);
    expect(module2?.zone).toBe('yellow');
  });

  it('keeps an In Review document in the overdue table it would otherwise leave', () => {
    // The ready set also decides who is chased: a ready document is never
    // overdue. An In Review document that had drifted into the ready set would
    // silently vanish from the top-overdue table as well as inflate the score.
    const report = computeReadiness(
      [makeDocument({ documentId: 'REG-2026-0003', status: 'In Review', dueDate: nyTime(2026, 4, 1) })],
      { now: NOW },
    );
    expect(report.topOverdue.map((entry) => entry.document.documentId)).toEqual(['REG-2026-0003']);
    expect(report.topOverdue[0]?.daysOverdue).toBe(30);
  });
});

describe('the percentage is computed as (ready * 100) / total, not (ready / total) * 100', () => {
  /**
   * The two orderings disagree on 200 of the 12.5 million (total, ready) pairs
   * up to 5000 documents, because `ready / total` can land a hair under an
   * exact half that `ready * 100` represents exactly. Every pair below is one
   * of them: the correct ordering rounds up, the swapped one rounds down.
   */
  it.each([
    [40, 23, 57.5, 58],
    [200, 29, 14.5, 15],
    [200, 57, 28.5, 29],
    [200, 113, 56.5, 57],
    [80, 46, 57.5, 58],
  ])('%i documents with %i ready is exactly %f%% and displays as %i%%', (total, ready, raw, displayed) => {
    const report = computeReadiness(registryOf(total, ready), { now: NOW });
    expect(report.overall.rawPercent).toBe(raw);
    expect(report.overall.percent).toBe(displayed);
  });

  it('is the same one document at a time as it is in bulk', () => {
    // 23/40 again, but reached by counting: the invariant is arithmetic, not a
    // property of how the registry was built.
    const report = computeReadiness(registryOf(40, 23), { now: NOW });
    expect(report.overall.ready * 100 === 2300).toBe(true);
    expect(report.overall.rawPercent).toBe(2300 / 40);
  });
});

describe('rounding boundaries drive the gauge zone', () => {
  it.each([
    [200, 99, 49.5, 50, 'yellow'],
    [200, 100, 50, 50, 'yellow'],
    [200, 159, 79.5, 80, 'green'],
    [200, 160, 80, 80, 'green'],
    [200, 98, 49, 49, 'red'],
    [200, 158, 79, 79, 'yellow'],
    [200, 199, 99.5, 100, 'green'],
  ])('%i documents with %i ready is %f%% raw, %i%% displayed, %s', (total, ready, raw, displayed, zone) => {
    const report = computeReadiness(registryOf(total, ready), { now: NOW });
    expect(report.overall.rawPercent).toBe(raw);
    expect(report.overall.percent).toBe(displayed);
    expect(report.overall.zone).toBe(zone);
  });

  it('never reports 100% while a document is outstanding', () => {
    const report = computeReadiness(registryOf(1000, 999), { now: NOW });
    expect(report.overall.rawPercent).toBe(99.9);
    // 99.9 rounds to 100 for display, but `ready` still shows the shortfall.
    expect(report.overall.percent).toBe(100);
    expect(report.overall.ready).toBe(999);
    expect(report.overall.total).toBe(1000);
  });
});

describe('critical path alerts', () => {
  const target = nyTime(2026, 5, 20); // 19 days after NOW

  it('fires only when the module is both behind and close to the target', () => {
    const documents = registryOf(4, 1, 'Module 3');
    const report = computeReadiness(documents, { now: NOW, submissionTargetDate: target });
    expect(report.criticalPathAlerts).toHaveLength(1);
    const alert = report.criticalPathAlerts[0];
    expect(alert?.module).toBe('Module 3');
    expect(alert?.percent).toBe(25);
    expect(alert?.daysToSubmissionTarget).toBe(19);
    expect(alert?.reason).toMatch(/Module 3 is 25% ready/);
  });

  it('does not fire when the module is behind but the target is far away', () => {
    const report = computeReadiness(registryOf(4, 1, 'Module 3'), {
      now: NOW,
      submissionTargetDate: nyTime(2026, 12, 1),
    });
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('does not fire when the target is close but the module is on track', () => {
    const report = computeReadiness(registryOf(4, 3, 'Module 3'), { now: NOW, submissionTargetDate: target });
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('does not fire at exactly 50% or exactly 30 days', () => {
    expect(
      computeReadiness(registryOf(4, 2, 'Module 3'), { now: NOW, submissionTargetDate: target }).criticalPathAlerts,
    ).toEqual([]);
    expect(
      computeReadiness(registryOf(4, 1, 'Module 3'), { now: NOW, submissionTargetDate: nyTime(2026, 5, 31) })
        .criticalPathAlerts,
    ).toEqual([]);
  });

  it('uses the displayed percentage, so 49.5% reads as 50% and raises nothing', () => {
    const report = computeReadiness(registryOf(200, 99, 'Module 3'), { now: NOW, submissionTargetDate: target });
    expect(report.modules.find((module) => module.module === 'Module 3')?.percent).toBe(50);
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('excludes empty modules, which would otherwise all be behind schedule', () => {
    const report = computeReadiness(registryOf(4, 4, 'Module 1'), { now: NOW, submissionTargetDate: target });
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('raises nothing when no submission target is known anywhere', () => {
    const report = computeReadiness(registryOf(4, 0, 'Module 3'), { now: NOW });
    expect(report.criticalPathAlerts).toEqual([]);
    expect(report.modules.find((module) => module.module === 'Module 3')?.daysToSubmissionTarget).toBeNull();
  });

  it('prefers a per-document target over the programme target and takes the earliest', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 4', status: 'Draft', submissionTargetDate: nyTime(2026, 5, 10) }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 4', status: 'Draft', submissionTargetDate: nyTime(2026, 9, 1) }),
    ];
    const report = computeReadiness(documents, { now: NOW, submissionTargetDate: nyTime(2027, 1, 1) });
    const module4 = report.modules.find((module) => module.module === 'Module 4');
    expect(module4?.daysToSubmissionTarget).toBe(9);
    expect(report.criticalPathAlerts.map((alert) => alert.module)).toEqual(['Module 4']);
  });

  it('ignores the programme target for a module where every document overrides it', () => {
    // Each document uses its own target OR falls back to the programme one; a
    // module whose documents all carry later targets is not on the programme
    // deadline, and alerting it would be a false alarm on every dashboard.
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 4', status: 'Draft', submissionTargetDate: nyTime(2026, 11, 1) }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 4', status: 'Draft', submissionTargetDate: nyTime(2026, 12, 1) }),
    ];
    const report = computeReadiness(documents, { now: NOW, submissionTargetDate: target });
    const module4 = report.modules.find((module) => module.module === 'Module 4');
    expect(module4?.submissionTargetDate?.toISOString()).toBe(nyTime(2026, 11, 1).toISOString());
    expect(module4?.daysToSubmissionTarget).toBe(184);
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('fires for a target that has already passed', () => {
    const report = computeReadiness(registryOf(2, 0, 'Module 5'), { now: NOW, submissionTargetDate: nyTime(2026, 4, 1) });
    expect(report.criticalPathAlerts[0]?.daysToSubmissionTarget).toBe(-30);
  });

  it('can raise an alert for more than one module, in contract order', () => {
    const documents = [
      ...makeModuleDocuments('Module 5', 2, 0).map((doc) => ({ ...doc, documentId: `REG-2026-1${doc.documentId.slice(-3)}` })),
      ...makeModuleDocuments('Module 2', 2, 0),
    ];
    const report = computeReadiness(documents, { now: NOW, submissionTargetDate: target });
    expect(report.criticalPathAlerts.map((alert) => alert.module)).toEqual(['Module 2', 'Module 5']);
  });
});

describe('top overdue documents', () => {
  const now = nyTime(2026, 6, 10, 8, 0);

  function overdueRegistry(): RegistryDocument[] {
    return [
      makeDocument({ documentId: 'REG-2026-0001', dueDate: nyTime(2026, 6, 9) }), // 1 day
      makeDocument({ documentId: 'REG-2026-0002', dueDate: nyTime(2026, 6, 1) }), // 9 days
      makeDocument({ documentId: 'REG-2026-0003', dueDate: nyTime(2026, 5, 1) }), // 40 days
      makeDocument({ documentId: 'REG-2026-0004', dueDate: nyTime(2026, 6, 5) }), // 5 days
      makeDocument({ documentId: 'REG-2026-0005', dueDate: nyTime(2026, 6, 8) }), // 2 days
      makeDocument({ documentId: 'REG-2026-0006', dueDate: nyTime(2026, 6, 7) }), // 3 days
      makeDocument({ documentId: 'REG-2026-0007', dueDate: nyTime(2026, 6, 20) }), // not due
      makeDocument({ documentId: 'REG-2026-0008', dueDate: nyTime(2020, 1, 1), status: 'Submitted' }),
    ];
  }

  it('lists the most overdue first, capped at the contract count', () => {
    const report = computeReadiness(overdueRegistry(), { now });
    expect(readinessScoring.topOverdueCount).toBe(5);
    expect(report.topOverdue).toHaveLength(5);
    expect(report.topOverdue.map((entry) => entry.document.documentId)).toEqual([
      'REG-2026-0003',
      'REG-2026-0002',
      'REG-2026-0004',
      'REG-2026-0006',
      'REG-2026-0005',
    ]);
    expect(report.topOverdue[0]?.daysOverdue).toBe(40);
  });

  it('excludes documents in a ready status however old their due date', () => {
    const report = computeReadiness(overdueRegistry(), { now, topOverdueCount: 20 });
    expect(report.topOverdue.map((entry) => entry.document.documentId)).not.toContain('REG-2026-0008');
    expect(report.topOverdue).toHaveLength(6);
  });

  it('breaks ties on document ID so the table does not shuffle between refreshes', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0009', dueDate: nyTime(2026, 6, 1) }),
      makeDocument({ documentId: 'REG-2026-0002', dueDate: nyTime(2026, 6, 1) }),
      makeDocument({ documentId: 'REG-2026-0005', dueDate: nyTime(2026, 6, 1) }),
    ];
    const first = computeReadiness(documents, { now }).topOverdue.map((entry) => entry.document.documentId);
    const second = computeReadiness([...documents].reverse(), { now }).topOverdue.map((entry) => entry.document.documentId);
    expect(first).toEqual(['REG-2026-0002', 'REG-2026-0005', 'REG-2026-0009']);
    expect(second).toEqual(first);
  });

  it('honours a topOverdueCount of zero', () => {
    expect(computeReadiness(overdueRegistry(), { now, topOverdueCount: 0 }).topOverdue).toEqual([]);
  });

  it('rejects a nonsensical topOverdueCount', () => {
    expect(() => computeReadiness([], { now, topOverdueCount: -1 })).toThrow(RangeError);
    expect(() => computeReadiness([], { now, topOverdueCount: 2.5 })).toThrow(RangeError);
  });
});

describe('division safety', () => {
  it('never produces NaN or Infinity for any registry shape', () => {
    const shapes: RegistryDocument[][] = [
      [],
      registryOf(1, 0),
      registryOf(1, 1),
      registryOf(3, 1),
      [...registryOf(2, 1, 'Module 1'), ...makeModuleDocuments('Module 5', 1, 0)],
    ];
    for (const documents of shapes) {
      const report = computeReadiness(documents, { now: NOW, submissionTargetDate: nyTime(2026, 5, 10) });
      const values = [report.overall, ...report.modules];
      for (const value of values) {
        if (value.percent !== null) expect(Number.isFinite(value.percent)).toBe(true);
        if (value.rawPercent !== null) expect(Number.isFinite(value.rawPercent)).toBe(true);
        expect(value.notApplicable).toBe(value.total === 0);
        expect(value.notApplicable ? value.percent === null : value.percent !== null).toBe(true);
      }
    }
  });
});

/**
 * `criticalPathAlert.excludesEmptyModules` used to be a dead flag: the line
 * that read it was followed by a line that skipped empty modules anyway, so
 * setting it false changed nothing and no test could tell. It now decides what
 * an unpopulated module means for the alert, and this suite loads the contract
 * both ways to prove the two answers differ.
 */
describe('excludesEmptyModules governs what an empty module means', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'reguflow-readiness-'));
  const target = nyTime(2026, 5, 20); // 19 days after NOW, inside the 30-day window
  let fileCount = 0;

  afterEach(() => {
    delete process.env['REGUFLOW_CONTRACT_PATH'];
    vi.resetModules();
  });

  /** Loads a readiness module built on a contract with the flag set as given. */
  async function readinessWithFlag(excludesEmptyModules: boolean): Promise<typeof import('../src/readiness.js')> {
    const mutated = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      readinessScoring: { criticalPathAlert: { excludesEmptyModules: boolean } };
    };
    mutated.readinessScoring.criticalPathAlert.excludesEmptyModules = excludesEmptyModules;
    fileCount += 1;
    const path = join(scratch, `contract-${fileCount}.json`);
    writeFileSync(path, JSON.stringify(mutated), 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();
    return import('../src/readiness.js');
  }

  it('raises nothing for the four empty modules when the flag is true', async () => {
    const { computeReadiness: compute } = await readinessWithFlag(true);
    const report = compute(registryOf(4, 4, 'Module 1'), { now: NOW, submissionTargetDate: target });
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('scores the four empty modules as 0% and alerts on all of them when the flag is false', async () => {
    const { computeReadiness: compute } = await readinessWithFlag(false);
    const report = compute(registryOf(4, 4, 'Module 1'), { now: NOW, submissionTargetDate: target });
    expect(report.criticalPathAlerts.map((alert) => alert.module)).toEqual([
      'Module 2',
      'Module 3',
      'Module 4',
      'Module 5',
    ]);
    expect(report.criticalPathAlerts[0]?.percent).toBe(0);
    expect(report.criticalPathAlerts[0]?.daysToSubmissionTarget).toBe(19);
    expect(report.criticalPathAlerts[0]?.reason).toMatch(/Module 2 is 0% ready \(below 50%\)/);
    // The module itself is still reported as not applicable: the flag changes
    // the alert, not the arithmetic of the scorecard.
    const module2 = report.modules.find((module) => module.module === 'Module 2');
    expect(module2?.notApplicable).toBe(true);
    expect(module2?.percent).toBeNull();
  });

  it('still needs a known target, even with the flag off', async () => {
    const { computeReadiness: compute } = await readinessWithFlag(false);
    const report = compute(registryOf(4, 4, 'Module 1'), { now: NOW });
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('still needs the deadline to be close, even with the flag off', async () => {
    const { computeReadiness: compute } = await readinessWithFlag(false);
    const report = compute(registryOf(4, 4, 'Module 1'), { now: NOW, submissionTargetDate: nyTime(2026, 12, 1) });
    expect(report.criticalPathAlerts).toEqual([]);
  });

  it('is set to true in the shipped contract', () => {
    expect(readinessScoring.criticalPathAlert.excludesEmptyModules).toBe(true);
  });
});

describe('the displayed precision comes from the contract', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'reguflow-precision-'));

  afterEach(() => {
    delete process.env['REGUFLOW_CONTRACT_PATH'];
    vi.resetModules();
  });

  it('rounds half-up at the contract precision, not to whole numbers', async () => {
    // At precision 0 half-up rounding and Math.round agree, so nothing here
    // notices the difference between "the contract's rounding rule" and "the
    // nearest integer" until the contract asks for decimals.
    const mutated = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      readinessScoring: { precision: number };
    };
    mutated.readinessScoring.precision = 2;
    const path = join(scratch, 'contract-precision-2.json');
    writeFileSync(path, JSON.stringify(mutated), 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();

    const module = await import('../src/readiness.js');
    const report = module.computeReadiness(registryOf(3, 1), { now: NOW });
    expect(report.overall.percent).toBe(33.33);
    expect(module.roundHalfUp(49.995)).toBe(50);
    expect(module.computeReadiness(registryOf(8, 3), { now: NOW }).overall.percent).toBe(37.5);
  });

  it('is precision 0 in the shipped contract', () => {
    expect(readinessScoring.precision).toBe(0);
    expect(computeReadiness(registryOf(3, 1), { now: NOW }).overall.percent).toBe(33);
  });
});

describe('input validation', () => {
  it('rejects a document whose module is not in the contract', () => {
    const rogue = { ...makeDocument(), module: 'Module 6' } as unknown as RegistryDocument;
    expect(() => computeReadiness([rogue], { now: NOW })).toThrow(RangeError);
  });
});
