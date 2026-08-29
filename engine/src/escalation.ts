/**
 * Tiered reminders and escalation for the daily flow (PRD 3.2.4 / 3.3.1).
 *
 * The contract calls the tiers "cumulative and monotonic": the flow acts only
 * when the computed tier *exceeds* the `EscalationLevel` already stored on the
 * item. That single rule is what makes a daily schedule safe. Without it, a
 * document that is four days late would email the owner's manager every
 * morning; with it, each tier fires exactly once per overdue episode, and
 * reaching a ready status resets the level so a reopened document starts over.
 *
 * The write-back is therefore part of the plan, not an afterthought. A caller
 * that sends the notifications but never persists `escalationLevel` will send
 * them all again tomorrow, which is exactly what `planDailyReminders` +
 * `applyReminderWriteBacks` is designed to make testable.
 *
 * Tier thresholds are measured by `hoursOverdue`, which counts from the start
 * of the due day. That is why level 1 (`overdueHoursAtLeast: 0`) also catches
 * documents due today, as the contract's own note on that tier says.
 */
import { escalation, timeZone as contractTimeZone } from './contract.js';
import type { EscalationTier, RecipientToken } from './contract.js';
import { hoursOverdue as hoursOverdueInZone, toIsoUtc } from './dates.js';
import { classifyDueDate } from './dueDates.js';
import { isPersonEmpty, personKey } from './types.js';
import type { Person, RegistryDocument } from './types.js';

/** Resolves the people behind the contract's recipient tokens. */
export interface Directory {
  /** The single regulatory director notified at tiers 2 and 3. */
  readonly regulatoryDirector: Person;
  /** The owner's line manager from Entra, or `null` when unknown. */
  managerOf(owner: Person): Person | null;
}

/** One document's place in a notification plan. */
export interface ReminderItem {
  readonly document: RegistryDocument;
  readonly tier: EscalationTier;
  /** Hours since the start of the due day. Negative before the due day begins. */
  readonly hoursOverdue: number;
  /** Whole days past due, 0 when merely due today. */
  readonly daysOverdue: number;
  readonly overdue: boolean;
  readonly recipients: readonly Person[];
  readonly channels: readonly string[];
}

/** Everything one owner should be told about in a single run. */
export interface OwnerNotificationPlan {
  readonly owner: Person;
  readonly items: readonly ReminderItem[];
  readonly highestTier: number;
  /** Union of the per-item recipients, deduplicated by UPN, owner first. */
  readonly recipients: readonly Person[];
  /** Union of the per-item channels, deduplicated, in contract order. */
  readonly channels: readonly string[];
}

/** The persistence half of the idempotency rule. */
export interface EscalationWriteBack {
  readonly documentId: string;
  readonly escalationLevel: number;
  readonly lastReminderSent: Date;
}

/** Why a document produced no notification. */
export type SkipReason =
  /** Status is in the contract's `escalation.excludedStatuses`. */
  | 'excludedStatus'
  /** Not yet due: the due day has not started. */
  | 'notDue'
  /** The computed tier does not exceed the stored EscalationLevel. */
  | 'alreadyNotified'
  /** No owner to notify. */
  | 'noOwner';

export interface SkippedDocument {
  readonly document: RegistryDocument;
  readonly reason: SkipReason;
  readonly computedTier: number;
}

/** The output of one daily run. */
export interface DailyReminderPlan {
  /** ISO-8601 UTC instant the plan was computed for. */
  readonly generatedAt: string;
  /** One plan per owner, ordered by owner UPN for deterministic output. */
  readonly plans: readonly OwnerNotificationPlan[];
  readonly writeBacks: readonly EscalationWriteBack[];
  readonly skipped: readonly SkippedDocument[];
}

export interface ReminderOptions {
  readonly timeZone?: string | undefined;
}

/** True when the status stops the document being chased at all. */
export function isExcludedFromEscalation(doc: RegistryDocument): boolean {
  return escalation.excludedStatuses.includes(doc.status);
}

/**
 * The tier a document currently qualifies for: the highest tier whose
 * `overdueHoursAtLeast` it has reached. Returns 0 for documents that are not
 * chased (excluded status) or not yet at tier 1.
 */
export function computeEscalationTier(doc: RegistryDocument, now: Date, zone: string = contractTimeZone): number {
  if (isExcludedFromEscalation(doc)) return 0;
  const elapsed = hoursOverdueInZone(doc.dueDate, now, zone);
  let tier = 0;
  for (const candidate of escalation.tiers) {
    if (elapsed >= candidate.overdueHoursAtLeast) tier = candidate.level;
  }
  return tier;
}

/**
 * The idempotency rule. Notify only when the computed tier is strictly greater
 * than the level already recorded on the item.
 */
export function shouldNotify(doc: RegistryDocument, computedTier: number): boolean {
  if (computedTier <= 0) return false;
  const stored = Number.isFinite(doc.escalationLevel) ? doc.escalationLevel : 0;
  return computedTier > stored;
}

/** Looks up a tier by level. */
export function tierByLevel(level: number): EscalationTier {
  const tier = escalation.tiers.find((candidate) => candidate.level === level);
  if (tier === undefined) {
    throw new RangeError(`No escalation tier with level ${level} is defined in the contract.`);
  }
  return tier;
}

function resolveRecipient(token: RecipientToken, owner: Person, directory: Directory): Person | null {
  switch (token) {
    case 'owner':
      return owner;
    case 'regulatoryDirector':
      return directory.regulatoryDirector;
    case 'ownerManager':
      return directory.managerOf(owner);
    default: {
      // Unreachable while the contract's recipient tokens match the engine's,
      // which `contract.ts` verifies at import time. Kept as a hard failure so
      // a new token can never be silently dropped from a notification.
      const exhaustive: never = token;
      throw new RangeError(`Unsupported escalation recipient token: ${String(exhaustive)}`);
    }
  }
}

function dedupePeople(people: readonly (Person | null)[]): Person[] {
  const seen = new Set<string>();
  const result: Person[] = [];
  for (const person of people) {
    if (person === null) continue;
    // Entra UPNs are case-insensitive, so Alice@x and alice@x are one person
    // and must not be notified twice.
    const key = personKey(person);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(person);
  }
  return result;
}

/** Resolves one tier's recipient tokens against the directory. */
export function resolveTierRecipients(tier: EscalationTier, owner: Person, directory: Directory): Person[] {
  return dedupePeople(tier.recipients.map((token) => resolveRecipient(token, owner, directory)));
}

/**
 * Groups the registry into one notification plan per owner.
 *
 * Documents in an excluded status are skipped entirely, never merely
 * downgraded. Every other exclusion is reported in `skipped` with its reason,
 * so a flow author can tell "nothing to do" from "silently dropped".
 */
export function planDailyReminders(
  documents: readonly RegistryDocument[],
  now: Date,
  directory: Directory,
  options: ReminderOptions = {},
): DailyReminderPlan {
  const zone = options.timeZone ?? contractTimeZone;
  const skipped: SkippedDocument[] = [];
  const byOwner = new Map<string, { owner: Person; items: ReminderItem[] }>();
  const writeBacks: EscalationWriteBack[] = [];

  for (const doc of documents) {
    if (isExcludedFromEscalation(doc)) {
      skipped.push({ document: doc, reason: 'excludedStatus', computedTier: 0 });
      continue;
    }
    const computedTier = computeEscalationTier(doc, now, zone);
    if (computedTier === 0) {
      skipped.push({ document: doc, reason: 'notDue', computedTier });
      continue;
    }
    if (!shouldNotify(doc, computedTier)) {
      skipped.push({ document: doc, reason: 'alreadyNotified', computedTier });
      continue;
    }
    const owner = doc.owner;
    // A whitespace-only UPN is not a person: notifying it addresses a card to
    // nobody and, worse, reports success.
    if (owner === null || isPersonEmpty(owner)) {
      skipped.push({ document: doc, reason: 'noOwner', computedTier });
      continue;
    }

    const tier = tierByLevel(computedTier);
    const classification = classifyDueDate(doc, now, zone);
    const item: ReminderItem = {
      document: doc,
      tier,
      hoursOverdue: hoursOverdueInZone(doc.dueDate, now, zone),
      daysOverdue: classification.daysOverdue,
      overdue: classification.overdue,
      recipients: resolveTierRecipients(tier, owner, directory),
      channels: [...tier.channels],
    };

    // Grouping is case-insensitive for the same reason deduplication is: one
    // person spelled two ways would open two independent escalation episodes.
    const key = personKey(owner);
    const bucket = byOwner.get(key);
    if (bucket === undefined) {
      byOwner.set(key, { owner, items: [item] });
    } else {
      bucket.items.push(item);
    }
    writeBacks.push({ documentId: doc.documentId, escalationLevel: computedTier, lastReminderSent: new Date(now.getTime()) });
  }

  const plans: OwnerNotificationPlan[] = [...byOwner.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, bucket]) => {
      const items = [...bucket.items].sort((a, b) => {
        if (b.tier.level !== a.tier.level) return b.tier.level - a.tier.level;
        if (b.hoursOverdue !== a.hoursOverdue) return b.hoursOverdue - a.hoursOverdue;
        return a.document.documentId < b.document.documentId ? -1 : a.document.documentId > b.document.documentId ? 1 : 0;
      });
      const channels: string[] = [];
      for (const item of items) {
        for (const channel of item.channels) {
          if (!channels.includes(channel)) channels.push(channel);
        }
      }
      return {
        owner: bucket.owner,
        items,
        highestTier: items.reduce((highest, item) => Math.max(highest, item.tier.level), 0),
        recipients: dedupePeople([bucket.owner, ...items.flatMap((item) => item.recipients)]),
        channels,
      };
    });

  return { generatedAt: toIsoUtc(now), plans, writeBacks, skipped };
}

/**
 * Applies a plan's write-backs to a document set, returning a new array. This
 * is what the Power Automate flow's "Update item" step must do; running the
 * planner twice with this in between is the idempotency test.
 */
export function applyReminderWriteBacks(
  documents: readonly RegistryDocument[],
  plan: DailyReminderPlan,
): RegistryDocument[] {
  const byId = new Map(plan.writeBacks.map((writeBack) => [writeBack.documentId, writeBack]));
  return documents.map((doc) => {
    const writeBack = byId.get(doc.documentId);
    if (writeBack === undefined) return doc;
    return { ...doc, escalationLevel: writeBack.escalationLevel, lastReminderSent: writeBack.lastReminderSent };
  });
}
