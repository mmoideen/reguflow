/** Escalation tiers, the idempotency rule, and the daily reminder planner. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractPath, escalation } from '../src/contract.js';
import {
  applyReminderWriteBacks,
  computeEscalationTier,
  isExcludedFromEscalation,
  planDailyReminders,
  resolveTierRecipients,
  shouldNotify,
  tierByLevel,
} from '../src/escalation.js';
import type { Directory } from '../src/escalation.js';
import type { Person, RegistryDocument } from '../src/types.js';
import { alice, bob, dana, makeDocument, mallory, nyTime, person } from './fixtures.js';

/** dana is the director; only alice has a manager on file. */
const directory: Directory = {
  regulatoryDirector: dana,
  managerOf(owner: Person): Person | null {
    return owner.upn === alice.upn ? mallory : null;
  },
};

const DUE = nyTime(2026, 6, 1); // local midnight, 1 June 2026 (EDT)
const upns = (people: readonly Person[]): string[] => people.map((person) => person.upn);

describe('computeEscalationTier', () => {
  const doc = makeDocument({ dueDate: DUE });

  it('is 0 before the due day starts', () => {
    expect(computeEscalationTier(doc, nyTime(2026, 5, 31, 23, 59))).toBe(0);
  });

  it('is 1 from the first moment of the due day', () => {
    expect(computeEscalationTier(doc, nyTime(2026, 6, 1, 0, 0))).toBe(1);
    expect(computeEscalationTier(doc, nyTime(2026, 6, 1, 8, 0))).toBe(1);
  });

  it('is exactly at the boundary at 48 hours', () => {
    expect(computeEscalationTier(doc, new Date('2026-06-03T03:59:00Z'))).toBe(1);
    expect(computeEscalationTier(doc, new Date('2026-06-03T04:00:00Z'))).toBe(2);
  });

  it('is exactly at the boundary at 168 hours', () => {
    expect(computeEscalationTier(doc, new Date('2026-06-08T03:59:00Z'))).toBe(2);
    expect(computeEscalationTier(doc, new Date('2026-06-08T04:00:00Z'))).toBe(3);
  });

  it('stays at the top tier beyond 168 hours', () => {
    expect(computeEscalationTier(doc, nyTime(2027, 1, 1))).toBe(3);
  });

  it('measures real hours across a DST transition, not nominal days', () => {
    const springDoc = makeDocument({ dueDate: nyTime(2026, 3, 7) });
    // Local midnight on 9 March is two calendar days later but only 47 real
    // hours, because the clocks jumped forward on the 8th.
    expect(computeEscalationTier(springDoc, new Date('2026-03-09T04:00:00Z'))).toBe(1);
    expect(computeEscalationTier(springDoc, new Date('2026-03-09T05:00:00Z'))).toBe(2);
  });

  it('is 0 for every excluded status, however overdue', () => {
    for (const status of escalation.excludedStatuses) {
      const ready = makeDocument({ status, dueDate: nyTime(2020, 1, 1) });
      expect(isExcludedFromEscalation(ready)).toBe(true);
      expect(computeEscalationTier(ready, nyTime(2026, 6, 1))).toBe(0);
    }
  });

  it('chases every non-excluded status', () => {
    for (const status of ['Draft', 'In Review', 'QC Pending', 'Rejected'] as const) {
      expect(computeEscalationTier(makeDocument({ status, dueDate: DUE }), nyTime(2026, 6, 1))).toBe(1);
    }
  });
});

describe('shouldNotify', () => {
  it('fires only when the computed tier exceeds the stored level', () => {
    expect(shouldNotify(makeDocument({ escalationLevel: 0 }), 1)).toBe(true);
    expect(shouldNotify(makeDocument({ escalationLevel: 1 }), 1)).toBe(false);
    expect(shouldNotify(makeDocument({ escalationLevel: 1 }), 2)).toBe(true);
    expect(shouldNotify(makeDocument({ escalationLevel: 3 }), 2)).toBe(false);
  });

  it('never fires at tier 0, whatever the stored level says', () => {
    expect(shouldNotify(makeDocument({ escalationLevel: 0 }), 0)).toBe(false);
    // A negative stored level is corrupt data, not a licence to notify at a
    // tier the contract does not define.
    expect(shouldNotify(makeDocument({ escalationLevel: -1 }), 0)).toBe(false);
    expect(shouldNotify(makeDocument({ escalationLevel: Number.NaN }), 0)).toBe(false);
    expect(shouldNotify(makeDocument({ escalationLevel: 0 }), -1)).toBe(false);
  });

  it('treats a corrupt stored level as 0 rather than suppressing everything', () => {
    expect(shouldNotify(makeDocument({ escalationLevel: Number.NaN }), 1)).toBe(true);
  });
});

describe('tier recipients and channels', () => {
  it('resolves tier 1 to the owner on an adaptive card', () => {
    const tier = tierByLevel(1);
    expect(upns(resolveTierRecipients(tier, alice, directory))).toEqual([alice.upn]);
    expect(tier.channels).toEqual(['teamsAdaptiveCard']);
  });

  it('resolves tier 2 to the owner and the director, adding the channel post', () => {
    const tier = tierByLevel(2);
    expect(upns(resolveTierRecipients(tier, alice, directory))).toEqual([alice.upn, dana.upn]);
    expect(tier.channels).toEqual(['teamsAdaptiveCard', 'teamsChannelPost']);
  });

  it('resolves tier 3 to the owner, their manager and the director, adding email', () => {
    const tier = tierByLevel(3);
    expect(upns(resolveTierRecipients(tier, alice, directory))).toEqual([alice.upn, mallory.upn, dana.upn]);
    expect(tier.channels).toContain('email');
  });

  it('drops an unknown manager instead of emitting an empty recipient', () => {
    expect(upns(resolveTierRecipients(tierByLevel(3), bob, directory))).toEqual([bob.upn, dana.upn]);
  });

  it('deduplicates when the owner is also the director', () => {
    expect(upns(resolveTierRecipients(tierByLevel(2), dana, directory))).toEqual([dana.upn]);
  });

  it('deduplicates when the owner is the director spelled in a different case', () => {
    // Entra UPNs are case-insensitive: Dana@... and dana@... are one person.
    // Comparing them as raw strings sends the same person two cards and posts
    // to the channel about their own document as if it had been escalated.
    const shouty = person('DANA@Contoso.com', 'Dana Director');
    expect(upns(resolveTierRecipients(tierByLevel(2), shouty, directory))).toEqual([shouty.upn]);
    expect(resolveTierRecipients(tierByLevel(2), shouty, directory)).toHaveLength(1);
  });

  it('deduplicates a manager who is also the director, in any case', () => {
    const caseInsensitiveDirectory: Directory = {
      regulatoryDirector: dana,
      managerOf(): Person {
        return person('Dana@CONTOSO.COM', 'Dana Director');
      },
    };
    expect(resolveTierRecipients(tierByLevel(3), alice, caseInsensitiveDirectory)).toHaveLength(2);
    expect(upns(resolveTierRecipients(tierByLevel(3), alice, caseInsensitiveDirectory))).toEqual([
      alice.upn,
      'Dana@CONTOSO.COM',
    ]);
  });

  it('drops a whitespace-only recipient rather than addressing a card to nobody', () => {
    const blankDirectory: Directory = {
      regulatoryDirector: person('   ', 'Vacant'),
      managerOf(): Person | null {
        return null;
      },
    };
    expect(upns(resolveTierRecipients(tierByLevel(2), alice, blankDirectory))).toEqual([alice.upn]);
  });

  it('rejects an unknown tier level at either end', () => {
    expect(() => tierByLevel(4)).toThrow(RangeError);
    // There is no tier 0: "not being chased" is the absence of a tier, and a
    // lookup that quietly answered with tier 1 would notify the owner.
    expect(() => tierByLevel(0)).toThrow(RangeError);
    expect(() => tierByLevel(-1)).toThrow(RangeError);
    expect(() => tierByLevel(1.5)).toThrow(RangeError);
  });
});

describe('planDailyReminders', () => {
  const now = nyTime(2026, 6, 1, 8, 0);

  function registry(): RegistryDocument[] {
    return [
      makeDocument({ documentId: 'REG-2026-0001', owner: alice, dueDate: DUE }),
      makeDocument({ documentId: 'REG-2026-0002', owner: alice, dueDate: nyTime(2026, 5, 1) }),
      makeDocument({ documentId: 'REG-2026-0003', owner: bob, dueDate: DUE }),
      makeDocument({ documentId: 'REG-2026-0004', owner: bob, dueDate: nyTime(2026, 7, 1) }),
      makeDocument({ documentId: 'REG-2026-0005', owner: alice, dueDate: nyTime(2020, 1, 1), status: 'Approved' }),
      makeDocument({ documentId: 'REG-2026-0006', owner: null, dueDate: nyTime(2026, 5, 1) }),
    ];
  }

  it('groups by owner and stamps the run instant', () => {
    const plan = planDailyReminders(registry(), now, directory);
    expect(plan.generatedAt).toBe(now.toISOString());
    expect(plan.plans.map((entry) => entry.owner.upn)).toEqual([alice.upn, bob.upn]);
  });

  it('orders each owner by tier, then by how overdue, then by ID', () => {
    const plan = planDailyReminders(registry(), now, directory);
    const alicePlan = plan.plans.find((entry) => entry.owner.upn === alice.upn);
    expect(alicePlan?.items.map((item) => item.document.documentId)).toEqual(['REG-2026-0002', 'REG-2026-0001']);
    expect(alicePlan?.highestTier).toBe(3);
    expect(upns(alicePlan?.recipients ?? [])).toEqual([alice.upn, mallory.upn, dana.upn]);
    expect(alicePlan?.channels).toEqual(['teamsAdaptiveCard', 'email']);
  });

  it('skips excluded statuses entirely, with a reason', () => {
    const plan = planDailyReminders(registry(), now, directory);
    const skipped = plan.skipped.find((entry) => entry.document.documentId === 'REG-2026-0005');
    expect(skipped?.reason).toBe('excludedStatus');
    expect(skipped?.computedTier).toBe(0);
    for (const ownerPlan of plan.plans) {
      expect(ownerPlan.items.map((item) => item.document.documentId)).not.toContain('REG-2026-0005');
    }
  });

  it('skips documents that are not due yet', () => {
    const plan = planDailyReminders(registry(), now, directory);
    expect(plan.skipped.find((entry) => entry.document.documentId === 'REG-2026-0004')?.reason).toBe('notDue');
  });

  it('skips ownerless documents rather than inventing a recipient', () => {
    const plan = planDailyReminders(registry(), now, directory);
    const skipped = plan.skipped.find((entry) => entry.document.documentId === 'REG-2026-0006');
    expect(skipped?.reason).toBe('noOwner');
    expect(skipped?.computedTier).toBeGreaterThan(0);
  });

  it.each(['', '   ', '\t', '\n '])('skips an owner whose UPN is %p, exactly as it skips none at all', (upn) => {
    // A whitespace UPN is not a person. Treating it as one addresses a card to
    // nobody, writes the escalation level back as though it had been sent, and
    // so guarantees the real owner is never chased for this episode.
    const documents = [
      makeDocument({ documentId: 'REG-2026-0100', owner: person(upn, 'Ghost'), dueDate: nyTime(2026, 5, 1) }),
    ];
    const plan = planDailyReminders(documents, now, directory);
    expect(plan.plans).toEqual([]);
    expect(plan.writeBacks).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]?.reason).toBe('noOwner');
    expect(plan.skipped[0]?.computedTier).toBe(3);
  });

  it('groups one owner spelled in two cases into a single plan', () => {
    // Two owners means two independent escalation episodes for one person: the
    // second one starts at tier 1 again and the director hears about a document
    // that was already escalated.
    const documents = [
      makeDocument({ documentId: 'REG-2026-0101', owner: person('Alice@Contoso.com', 'Alice'), dueDate: DUE }),
      makeDocument({ documentId: 'REG-2026-0102', owner: person('alice@contoso.com', 'Alice'), dueDate: DUE }),
      makeDocument({ documentId: 'REG-2026-0103', owner: person('  ALICE@CONTOSO.COM  ', 'Alice'), dueDate: DUE }),
    ];
    const plan = planDailyReminders(documents, now, directory);
    expect(plan.plans).toHaveLength(1);
    expect(plan.plans[0]?.items.map((item) => item.document.documentId)).toEqual([
      'REG-2026-0101',
      'REG-2026-0102',
      'REG-2026-0103',
    ]);
    expect(plan.plans[0]?.owner.upn).toBe('Alice@Contoso.com');
    expect(plan.writeBacks).toHaveLength(3);
  });

  it('keeps genuinely different owners apart', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0104', owner: alice, dueDate: DUE }),
      makeDocument({ documentId: 'REG-2026-0105', owner: bob, dueDate: DUE }),
    ];
    expect(planDailyReminders(documents, now, directory).plans).toHaveLength(2);
  });

  it('reports the real hours overdue on each item', () => {
    // The card says "2 days overdue"; the tier that produced it was chosen on
    // hours. An item that reports 0 hours cannot be reconciled with its tier,
    // and the ordering within a tier silently collapses.
    const plan = planDailyReminders(registry(), now, directory);
    const alicePlan = plan.plans.find((entry) => entry.owner.upn === alice.upn);
    const byId = new Map(alicePlan?.items.map((item) => [item.document.documentId, item]) ?? []);
    // REG-2026-0001 is due today at 00:00 local; the run is at 08:00 local.
    expect(byId.get('REG-2026-0001')?.hoursOverdue).toBe(8);
    expect(byId.get('REG-2026-0001')?.daysOverdue).toBe(0);
    expect(byId.get('REG-2026-0001')?.overdue).toBe(false);
    // REG-2026-0002 was due on 1 May: 31 days plus the 8 hours of today.
    expect(byId.get('REG-2026-0002')?.hoursOverdue).toBe(31 * 24 + 8);
    expect(byId.get('REG-2026-0002')?.daysOverdue).toBe(31);
    expect(byId.get('REG-2026-0002')?.overdue).toBe(true);
  });

  it('orders two documents in the same tier by how overdue they are', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0201', owner: alice, dueDate: nyTime(2026, 5, 31) }),
      makeDocument({ documentId: 'REG-2026-0202', owner: alice, dueDate: nyTime(2026, 5, 30) }),
      makeDocument({ documentId: 'REG-2026-0203', owner: alice, dueDate: DUE }),
    ];
    const plan = planDailyReminders(documents, now, directory);
    const items = plan.plans[0]?.items ?? [];
    expect(items.map((item) => item.document.documentId)).toEqual([
      'REG-2026-0202',
      'REG-2026-0201',
      'REG-2026-0203',
    ]);
    expect(items.map((item) => item.hoursOverdue)).toEqual([56, 32, 8]);
  });

  it('produces one write-back per notified document', () => {
    const plan = planDailyReminders(registry(), now, directory);
    expect(plan.writeBacks).toEqual([
      { documentId: 'REG-2026-0001', escalationLevel: 1, lastReminderSent: now },
      { documentId: 'REG-2026-0002', escalationLevel: 3, lastReminderSent: now },
      { documentId: 'REG-2026-0003', escalationLevel: 1, lastReminderSent: now },
    ]);
  });

  it('returns nothing at all for an empty registry', () => {
    const plan = planDailyReminders([], now, directory);
    expect(plan.plans).toEqual([]);
    expect(plan.writeBacks).toEqual([]);
    expect(plan.skipped).toEqual([]);
  });
});

describe('idempotency', () => {
  const now = nyTime(2026, 6, 1, 8, 0);
  const documents = [makeDocument({ documentId: 'REG-2026-0001', owner: alice, dueDate: DUE })];

  it('re-notifies when the write-back is never persisted', () => {
    const first = planDailyReminders(documents, now, directory);
    expect(first.plans).toHaveLength(1);

    // The flow sent the card but never updated EscalationLevel.
    const second = planDailyReminders(documents, now, directory);
    expect(second.plans).toHaveLength(1);
    expect(second.plans[0]?.items[0]?.tier.level).toBe(1);
  });

  it('is silent on the second run once the write-back is applied', () => {
    const first = planDailyReminders(documents, now, directory);
    const persisted = applyReminderWriteBacks(documents, first);
    expect(persisted[0]?.escalationLevel).toBe(1);
    expect(persisted[0]?.lastReminderSent?.toISOString()).toBe(now.toISOString());

    const second = planDailyReminders(persisted, now, directory);
    expect(second.plans).toEqual([]);
    expect(second.writeBacks).toEqual([]);
    expect(second.skipped[0]?.reason).toBe('alreadyNotified');
  });

  it('stays silent on every run until the tier actually increases', () => {
    let state = applyReminderWriteBacks(documents, planDailyReminders(documents, now, directory));

    // Three more daily runs, all still inside tier 1.
    for (const hour of [32, 40, 47]) {
      const later = new Date(DUE.getTime() + hour * 3_600_000);
      const plan = planDailyReminders(state, later, directory);
      expect(plan.plans, `run at +${hour}h`).toEqual([]);
      state = applyReminderWriteBacks(state, plan);
    }

    // The moment tier 2 is reached, the director is brought in, exactly once.
    const atFortyEight = new Date(DUE.getTime() + 48 * 3_600_000);
    const escalated = planDailyReminders(state, atFortyEight, directory);
    expect(escalated.plans).toHaveLength(1);
    expect(escalated.plans[0]?.highestTier).toBe(2);
    expect(upns(escalated.plans[0]?.recipients ?? [])).toEqual([alice.upn, dana.upn]);

    state = applyReminderWriteBacks(state, escalated);
    expect(planDailyReminders(state, atFortyEight, directory).plans).toEqual([]);
    expect(planDailyReminders(state, new Date(DUE.getTime() + 100 * 3_600_000), directory).plans).toEqual([]);

    // And again, once, at tier 3.
    const atOneSixtyEight = new Date(DUE.getTime() + 168 * 3_600_000);
    const managerRun = planDailyReminders(state, atOneSixtyEight, directory);
    expect(managerRun.plans[0]?.highestTier).toBe(3);
    state = applyReminderWriteBacks(state, managerRun);
    expect(planDailyReminders(state, atOneSixtyEight, directory).plans).toEqual([]);
    // Tier 3 is the top: nothing more is ever sent for this episode.
    expect(planDailyReminders(state, nyTime(2027, 1, 1), directory).plans).toEqual([]);
  });

  it('leaves documents outside the plan untouched when applying write-backs', () => {
    const others = [
      ...documents,
      makeDocument({ documentId: 'REG-2026-0099', owner: bob, dueDate: nyTime(2026, 12, 1), escalationLevel: 0 }),
    ];
    const plan = planDailyReminders(others, now, directory);
    const persisted = applyReminderWriteBacks(others, plan);
    expect(persisted.find((doc) => doc.documentId === 'REG-2026-0099')?.lastReminderSent).toBeNull();
  });

  it('starts a fresh episode after a document is reopened and the level reset', () => {
    const notified = applyReminderWriteBacks(documents, planDailyReminders(documents, now, directory));
    expect(planDailyReminders(notified, now, directory).plans).toEqual([]);

    // Reaching a ready status resets EscalationLevel (see statusMachine), and a
    // later reopen therefore starts chasing again from tier 1.
    const reopened = notified.map((doc) => ({ ...doc, escalationLevel: 0 }));
    expect(planDailyReminders(reopened, now, directory).plans).toHaveLength(1);
  });
});

describe('the owner is always told about their own document', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'reguflow-escalation-'));
  const now = nyTime(2026, 6, 1, 8, 0);

  afterEach(() => {
    delete process.env['REGUFLOW_CONTRACT_PATH'];
    vi.resetModules();
  });

  it('keeps the owner first in the plan even for a tier that does not list them', async () => {
    // The per-item recipients come from the tier; the plan's recipient list is
    // the union WITH the owner. A tier that escalated past the owner would
    // otherwise notify the director about a document and never tell the one
    // person who can actually fix it.
    const mutated = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      escalation: { tiers: { level: number; recipients: string[] }[] };
    };
    for (const tier of mutated.escalation.tiers) {
      if (tier.level === 1) tier.recipients = ['regulatoryDirector'];
    }
    const path = join(scratch, 'contract-director-only.json');
    writeFileSync(path, JSON.stringify(mutated), 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();

    const module = await import('../src/escalation.js');
    const plan = module.planDailyReminders(
      [makeDocument({ documentId: 'REG-2026-0301', owner: alice, dueDate: DUE })],
      now,
      directory,
    );
    expect(plan.plans).toHaveLength(1);
    expect(upns(plan.plans[0]?.items[0]?.recipients ?? [])).toEqual([dana.upn]);
    expect(upns(plan.plans[0]?.recipients ?? [])).toEqual([alice.upn, dana.upn]);
  });
});
