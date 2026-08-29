/**
 * The readiness scorecard (PRD 3.2.3).
 *
 * Readiness is the share of registry documents in a ready status. The subtle
 * parts, all of which the contract pins down:
 *
 * - A module with zero documents is `notApplicable`, not 0% and not 100%. An
 *   unpopulated Module 4 must neither drag the programme down nor flatter it.
 * - Rounding is half-up at the contract's precision, and the gauge zone is
 *   derived from the *rounded* number, so the badge always agrees with the
 *   figure printed next to it. 49.5% displays as 50% and is therefore yellow.
 * - A critical-path alert needs BOTH conditions: module readiness below the
 *   threshold AND fewer than the threshold days to the submission target.
 * - `criticalPathAlert.excludesEmptyModules` decides what an empty module means
 *   for the alert, and it is a real switch rather than a comment: when true, a
 *   module with no documents raises nothing, because "0 of 0 done" is not a
 *   schedule risk; when false, it is scored as 0% ready and can raise an alert
 *   on the strength of its deadline alone, because an unpopulated module three
 *   weeks from a submission target is the most alarming state a module can be
 *   in. Flipping the flag in the contract changes the output either way.
 * - Every division is guarded. There is no input, including an empty registry,
 *   for which this module divides by zero.
 */
import { ectdModules, isReadyStatus, readinessScoring, timeZone as contractTimeZone } from './contract.js';
import type { ECTDModule, GaugeZoneLabel } from './contract.js';
import { wholeDaysBetween } from './dates.js';
import { classifyDueDate } from './dueDates.js';
import type { RegistryDocument } from './types.js';

/** Options for `computeReadiness`. */
export interface ReadinessOptions {
  /** Evaluation instant. Drives the overdue list and the days-to-target countdown. */
  readonly now: Date;
  /**
   * Programme-level submission target, used for any document whose own
   * `submissionTargetDate` is empty. Without it, and without per-document
   * overrides, no critical-path alert can be raised.
   */
  readonly submissionTargetDate?: Date | null | undefined;
  /** Overrides the contract's `topOverdueCount`. */
  readonly topOverdueCount?: number | undefined;
  readonly timeZone?: string | undefined;
}

/** A readiness figure with its gauge zone. */
export interface ReadinessBreakdown {
  readonly total: number;
  readonly ready: number;
  /** True when there is nothing to score. `percent` and `zone` are then `null`. */
  readonly notApplicable: boolean;
  /** Rounded half-up to the contract precision, or `null` when not applicable. */
  readonly percent: number | null;
  /** The same figure before rounding, for callers that need to sort or compare. */
  readonly rawPercent: number | null;
  readonly zone: GaugeZoneLabel | null;
}

/** Per-module readiness plus its schedule position. */
export interface ModuleReadiness extends ReadinessBreakdown {
  readonly module: ECTDModule;
  /** Earliest effective submission target across the module's documents. */
  readonly submissionTargetDate: Date | null;
  /** Whole days from today to that target; negative once it has passed. */
  readonly daysToSubmissionTarget: number | null;
}

/** A module that is both behind and close to its target. */
export interface CriticalPathAlert {
  readonly module: ECTDModule;
  readonly percent: number;
  readonly daysToSubmissionTarget: number;
  readonly submissionTargetDate: Date;
  readonly reason: string;
}

/** An overdue document, most overdue first in `topOverdue`. */
export interface OverdueDocument {
  readonly document: RegistryDocument;
  readonly daysOverdue: number;
}

/** The full scorecard. */
export interface ReadinessReport {
  readonly overall: ReadinessBreakdown;
  /** One entry per module declared in the contract, in contract order. */
  readonly modules: readonly ModuleReadiness[];
  readonly criticalPathAlerts: readonly CriticalPathAlert[];
  readonly topOverdue: readonly OverdueDocument[];
}

/**
 * Half-up rounding at a given decimal precision.
 *
 * `Math.round` is half-up only for positive numbers and JavaScript has no
 * decimal type, so the percentage is always computed as `ready * 100 / total`
 * (not `ready / total * 100`). Multiplying first keeps exact halves such as
 * 99/200 exactly representable, which is what makes the 49.5 and 79.5 boundary
 * cases deterministic instead of a coin toss on the last bit.
 */
export function roundHalfUp(value: number, precision: number = readinessScoring.precision): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot round a non-finite value (${value}).`);
  }
  const factor = 10 ** precision;
  const scaled = value * factor;
  const rounded = value < 0 ? -Math.floor(-scaled + 0.5) : Math.floor(scaled + 0.5);
  return rounded / factor;
}

/** The gauge zone a percentage falls in, per the contract's zone table. */
export function gaugeZoneFor(percent: number): GaugeZoneLabel {
  for (const zone of readinessScoring.gaugeZones) {
    if (percent < zone.minInclusive) continue;
    if (zone.maxExclusive !== null && percent < zone.maxExclusive) return zone.label;
    if (zone.maxInclusive !== null && percent <= zone.maxInclusive) return zone.label;
  }
  throw new RangeError(
    `No gauge zone in the contract covers ${percent}%. The zone table must span the whole 0-100 range.`,
  );
}

function summarise(documents: readonly RegistryDocument[]): ReadinessBreakdown {
  const total = documents.length;
  const ready = documents.reduce((count, doc) => (isReadyStatus(doc.status) ? count + 1 : count), 0);
  if (total === 0) {
    // The only division in this module is below, and it is unreachable here.
    return { total: 0, ready: 0, notApplicable: true, percent: null, rawPercent: null, zone: null };
  }
  const rawPercent = (ready * 100) / total;
  const percent = roundHalfUp(rawPercent);
  return { total, ready, notApplicable: false, percent, rawPercent, zone: gaugeZoneFor(percent) };
}

/**
 * Effective submission target for a module: the earliest target across its
 * documents, where each document uses its own override or falls back to the
 * programme target. Earliest rather than latest, because the module is at risk
 * as soon as its most urgent document is at risk.
 *
 * A module with no documents still has the programme deadline. Its countdown is
 * real - the date arrives whether or not anyone has created the documents - and
 * without it `criticalPathAlert.excludesEmptyModules` could not mean anything,
 * because an empty module would have no target to be measured against either
 * way.
 */
function moduleSubmissionTarget(
  documents: readonly RegistryDocument[],
  programmeTarget: Date | null,
): Date | null {
  let earliest: Date | null =
    documents.length === 0 && programmeTarget !== null && !Number.isNaN(programmeTarget.getTime())
      ? programmeTarget
      : null;
  for (const doc of documents) {
    const target = doc.submissionTargetDate ?? programmeTarget;
    if (target === null) continue;
    if (Number.isNaN(target.getTime())) continue;
    if (earliest === null || target.getTime() < earliest.getTime()) earliest = target;
  }
  return earliest;
}

/**
 * Builds the readiness scorecard.
 *
 * Modules always appear in contract order and always all five appear, even when
 * empty, so the dashboard's five progress bars never reflow.
 */
export function computeReadiness(
  documents: readonly RegistryDocument[],
  options: ReadinessOptions,
): ReadinessReport {
  const zone = options.timeZone ?? contractTimeZone;
  const programmeTarget = options.submissionTargetDate ?? null;
  const requestedTop = options.topOverdueCount ?? readinessScoring.topOverdueCount;
  if (!Number.isInteger(requestedTop) || requestedTop < 0) {
    throw new RangeError(`topOverdueCount must be a non-negative integer, got ${String(options.topOverdueCount)}.`);
  }

  const byModule = new Map<ECTDModule, RegistryDocument[]>();
  for (const module of ectdModules) byModule.set(module, []);
  for (const doc of documents) {
    const bucket = byModule.get(doc.module);
    if (bucket === undefined) {
      throw new RangeError(
        `Document ${doc.documentId} declares module "${doc.module}", which is not in the contract's eCTD module list.`,
      );
    }
    bucket.push(doc);
  }

  const modules: ModuleReadiness[] = ectdModules.map((module) => {
    const moduleDocuments = byModule.get(module) ?? [];
    const breakdown = summarise(moduleDocuments);
    const target = moduleSubmissionTarget(moduleDocuments, programmeTarget);
    return {
      ...breakdown,
      module,
      submissionTargetDate: target,
      daysToSubmissionTarget: target === null ? null : wholeDaysBetween(options.now, target, zone),
    };
  });

  const alert = readinessScoring.criticalPathAlert;
  const criticalPathAlerts: CriticalPathAlert[] = [];
  for (const module of modules) {
    if (module.notApplicable && alert.excludesEmptyModules) continue;
    if (module.daysToSubmissionTarget === null || module.submissionTargetDate === null) continue;
    // An empty module has no percentage. It reaches this line only when the
    // contract says empty modules are NOT excluded, and it is then scored as 0%
    // ready: nothing in it is done, which is precisely the alert's concern.
    const percent = module.percent ?? 0;
    // Compared on the rounded (displayed) percentage, so the scorecard never
    // shows "50% ready" next to an alert that says the module is below 50%.
    const behind = percent < alert.moduleReadinessBelowPercent;
    const urgent = module.daysToSubmissionTarget < alert.daysToSubmissionTargetBelow;
    const triggered = alert.requiresBothConditions ? behind && urgent : behind || urgent;
    if (!triggered) continue;
    criticalPathAlerts.push({
      module: module.module,
      percent,
      daysToSubmissionTarget: module.daysToSubmissionTarget,
      submissionTargetDate: module.submissionTargetDate,
      reason:
        `${module.module} is ${percent}% ready (below ${alert.moduleReadinessBelowPercent}%) ` +
        `with ${module.daysToSubmissionTarget} days to the submission target ` +
        `(below ${alert.daysToSubmissionTargetBelow}).`,
    });
  }

  const overdue: OverdueDocument[] = [];
  for (const doc of documents) {
    const classification = classifyDueDate(doc, options.now, zone);
    if (!classification.overdue) continue;
    overdue.push({ document: doc, daysOverdue: classification.daysOverdue });
  }
  overdue.sort((a, b) => {
    if (b.daysOverdue !== a.daysOverdue) return b.daysOverdue - a.daysOverdue;
    return a.document.documentId < b.document.documentId ? -1 : a.document.documentId > b.document.documentId ? 1 : 0;
  });

  return {
    overall: summarise(documents),
    modules,
    criticalPathAlerts,
    topOverdue: overdue.slice(0, requestedTop),
  };
}
