/** The module completion celebration predicate. */
import { describe, expect, it } from 'vitest';
import { ectdModules } from '../src/contract.js';
import type { ECTDModule } from '../src/contract.js';
import { evaluateAllModules, evaluateModuleCompletion } from '../src/moduleCompletion.js';
import { alice, bob, makeDocument, makeModuleDocuments, person } from './fixtures.js';

describe('evaluateModuleCompletion', () => {
  it('posts when every document in the module is ready', () => {
    const documents = makeModuleDocuments('Module 3', 3, 3);
    const result = evaluateModuleCompletion(documents, 'Module 3', false);
    expect(result.shouldPost).toBe(true);
    expect(result.reason).toBe('complete');
    expect(result.total).toBe(3);
    expect(result.ready).toBe(3);
    expect(result.outstanding).toEqual([]);
  });

  it('accepts a mix of Approved and Submitted as complete', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 1', status: 'Approved' }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 1', status: 'Submitted' }),
    ];
    expect(evaluateModuleCompletion(documents, 'Module 1', false).shouldPost).toBe(true);
  });

  it('does not post for an empty module', () => {
    const result = evaluateModuleCompletion([], 'Module 4', false);
    expect(result.shouldPost).toBe(false);
    expect(result.reason).toBe('noDocuments');
    expect(result.total).toBe(0);
  });

  it('does not post for a module that has no documents in a populated registry', () => {
    const documents = makeModuleDocuments('Module 1', 3, 3);
    expect(evaluateModuleCompletion(documents, 'Module 5', false).reason).toBe('noDocuments');
  });

  it('does not post while any document is outstanding', () => {
    const documents = makeModuleDocuments('Module 2', 4, 3);
    const result = evaluateModuleCompletion(documents, 'Module 2', false);
    expect(result.shouldPost).toBe(false);
    expect(result.reason).toBe('documentsOutstanding');
    expect(result.ready).toBe(3);
    expect(result.outstanding).toHaveLength(1);
  });

  it.each(['Draft', 'In Review', 'QC Pending', 'Rejected'] as const)('treats %s as outstanding', (status) => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 1', status: 'Approved' }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 1', status }),
    ];
    expect(evaluateModuleCompletion(documents, 'Module 1', false).shouldPost).toBe(false);
  });

  it('does not repost once the celebration has been sent', () => {
    const documents = makeModuleDocuments('Module 3', 2, 2);
    const result = evaluateModuleCompletion(documents, 'Module 3', true);
    expect(result.shouldPost).toBe(false);
    expect(result.reason).toBe('alreadyPosted');
    // The module is still complete; only the posting is suppressed.
    expect(result.ready).toBe(result.total);
  });

  it('ignores documents in other modules', () => {
    const documents = [
      ...makeModuleDocuments('Module 1', 2, 2),
      makeDocument({ documentId: 'REG-2026-9999', module: 'Module 2', status: 'Draft' }),
    ];
    expect(evaluateModuleCompletion(documents, 'Module 1', false).shouldPost).toBe(true);
  });

  it('collects the distinct owners for the shout-out', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 1', status: 'Approved', owner: alice }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 1', status: 'Approved', owner: bob }),
      makeDocument({ documentId: 'REG-2026-0003', module: 'Module 1', status: 'Approved', owner: alice }),
      makeDocument({ documentId: 'REG-2026-0004', module: 'Module 1', status: 'Approved', owner: null }),
    ];
    const owners = evaluateModuleCompletion(documents, 'Module 1', false).owners;
    expect(owners.map((owner) => owner.upn)).toEqual([alice.upn, bob.upn]);
  });

  it('counts one owner once however their UPN is capitalised', () => {
    // Entra UPNs are case-insensitive; a shout-out that thanks the same person
    // three times reads as a bug to everyone who sees it.
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 1', status: 'Approved', owner: person('Alice@Contoso.com', 'Alice') }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 1', status: 'Approved', owner: person('alice@contoso.com', 'Alice') }),
      makeDocument({ documentId: 'REG-2026-0003', module: 'Module 1', status: 'Approved', owner: person(' ALICE@CONTOSO.COM ', 'Alice') }),
      makeDocument({ documentId: 'REG-2026-0004', module: 'Module 1', status: 'Approved', owner: bob }),
    ];
    const owners = evaluateModuleCompletion(documents, 'Module 1', false).owners;
    expect(owners.map((owner) => owner.upn)).toEqual(['Alice@Contoso.com', bob.upn]);
  });

  it('skips an owner whose UPN is blank rather than listing an empty name', () => {
    const documents = [
      makeDocument({ documentId: 'REG-2026-0001', module: 'Module 1', status: 'Approved', owner: person('   ', 'Ghost') }),
      makeDocument({ documentId: 'REG-2026-0002', module: 'Module 1', status: 'Approved', owner: alice }),
    ];
    expect(evaluateModuleCompletion(documents, 'Module 1', false).owners.map((owner) => owner.upn)).toEqual([
      alice.upn,
    ]);
  });

  it('rejects a module the contract does not declare', () => {
    expect(() => evaluateModuleCompletion([], 'Module 6' as ECTDModule, false)).toThrow(RangeError);
  });
});

describe('evaluateAllModules', () => {
  it('returns one result per module in contract order', () => {
    const results = evaluateAllModules([]);
    expect(results.map((result) => result.module)).toEqual([...ectdModules]);
    expect(results.every((result) => result.reason === 'noDocuments')).toBe(true);
  });

  it('honours the already-posted set per module', () => {
    const documents = [...makeModuleDocuments('Module 1', 1, 1), ...makeModuleDocuments('Module 2', 1, 1)];
    const results = evaluateAllModules(documents, new Set<ECTDModule>(['Module 1']));
    expect(results.find((result) => result.module === 'Module 1')?.shouldPost).toBe(false);
    expect(results.find((result) => result.module === 'Module 2')?.shouldPost).toBe(true);
  });
});
