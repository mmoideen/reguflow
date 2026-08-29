/** The Audit Log diff: what is logged, how it renders, and what is truncated. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditValueMaxLength, auditing, contractPath } from '../src/contract.js';
import {
  actionForTrackedField,
  diffDeletion,
  diffDocument,
  documentCreatedEntry,
  truncateAuditValue,
} from '../src/auditDiff.js';
import type { AuditEntry } from '../src/types.js';
import { alice, bob, dana, makeDocument, nyTime, person } from './fixtures.js';

const NOW = new Date('2026-05-20T13:45:30.500Z');
const ACTOR = dana;

describe('no change', () => {
  it('produces no entries when nothing changed', () => {
    const doc = makeDocument();
    expect(diffDocument(doc, doc, ACTOR, NOW)).toEqual([]);
    expect(diffDocument(doc, { ...doc }, ACTOR, NOW)).toEqual([]);
  });

  it('ignores changes to untracked fields', () => {
    const previous = makeDocument();
    const next = makeDocument({
      documentName: 'Renamed',
      section: '2.7.3',
      docVersion: 'v9.9',
      escalationLevel: 3,
      lastReminderSent: nyTime(2026, 5, 19),
    });
    expect(diffDocument(previous, next, ACTOR, NOW)).toEqual([]);
  });

  it('ignores a due-date edit that lands on the same local day', () => {
    const previous = makeDocument({ dueDate: nyTime(2026, 6, 1, 0, 0) });
    const next = makeDocument({ dueDate: nyTime(2026, 6, 1, 23, 59) });
    expect(diffDocument(previous, next, ACTOR, NOW)).toEqual([]);
  });

  it('ignores an approval-date edit that lands on the same local day', () => {
    const previous = makeDocument({ approvalDate: nyTime(2026, 5, 20, 1, 0) });
    const next = makeDocument({ approvalDate: nyTime(2026, 5, 20, 22, 0) });
    expect(diffDocument(previous, next, ACTOR, NOW)).toEqual([]);
  });
});

describe('the tracked field set', () => {
  it('emits an entry for each of the eight tracked columns, with its own Action', () => {
    const previous = makeDocument({
      status: 'Draft',
      owner: alice,
      reviewer: null,
      dueDate: nyTime(2026, 6, 1),
      module: 'Module 2',
      sharePointDocumentLink: 'https://contoso.sharepoint.com/eCTDDocuments/overview.docx',
      approvalDate: null,
      comments: null,
    });
    const next = makeDocument({
      status: 'Approved',
      owner: bob,
      reviewer: dana,
      dueDate: nyTime(2026, 6, 30),
      module: 'Module 3',
      sharePointDocumentLink: 'https://contoso.sharepoint.com/eCTDDocuments/overview-v2.docx',
      approvalDate: nyTime(2026, 5, 20),
      comments: 'Approved after CMC update.',
    });
    const entries = diffDocument(previous, next, ACTOR, NOW);
    expect(entries.map((entry) => entry.action)).toEqual([
      'StatusChange',
      'OwnerChange',
      'ReviewerChange',
      'DueDateChange',
      'ModuleChange',
      'DocumentLinkChange',
      'ApprovalDateChange',
      'CommentsChange',
    ]);
    expect(entries).toHaveLength(8);
  });

  it('emits nothing for a column that is not tracked, however it changes', () => {
    // DocumentName, Section, DocVersion, EscalationLevel and LastReminderSent
    // have no Action in the contract, so there is nothing to write.
    const trackedColumns = auditing.trackedFields.map((rule) => rule.column);
    expect([...trackedColumns].sort()).toEqual([
      'ApprovalDate',
      'Comments',
      'DueDate',
      'Owner',
      'Reviewer',
      'SharePointDocumentLink',
      'Status',
      'eCTDModule',
    ]);
  });

  it('maps each tracked column to the Action the contract names', () => {
    expect(actionForTrackedField('Status')).toBe('StatusChange');
    expect(actionForTrackedField('eCTDModule')).toBe('ModuleChange');
    expect(actionForTrackedField('SharePointDocumentLink')).toBe('DocumentLinkChange');
    expect(actionForTrackedField('ApprovalDate')).toBe('ApprovalDateChange');
    expect(actionForTrackedField('Comments')).toBe('CommentsChange');
  });
});

describe('single-field changes', () => {
  it('logs a status change with the contract action', () => {
    const previous = makeDocument({ status: 'Draft' });
    const next = makeDocument({ status: 'In Review' });
    const entries = diffDocument(previous, next, ACTOR, NOW);
    expect(entries).toEqual<AuditEntry[]>([
      {
        eventTimestamp: '2026-05-20T13:45:30.500Z',
        actorUser: ACTOR,
        action: 'StatusChange',
        registryDocumentId: 'REG-2026-0001',
        documentIdText: 'REG-2026-0001',
        oldValue: 'Draft',
        newValue: 'In Review',
        clientIpAddress: null,
      },
    ]);
  });

  it('renders person fields as UPNs, not display names', () => {
    const previous = makeDocument({ owner: alice });
    const next = makeDocument({ owner: person('alice@contoso.com', 'Alice A. Associate') });
    // Same UPN, different display name: not a change.
    expect(diffDocument(previous, next, ACTOR, NOW)).toEqual([]);

    const reassigned = diffDocument(previous, makeDocument({ owner: bob }), ACTOR, NOW);
    expect(reassigned[0]?.action).toBe('OwnerChange');
    expect(reassigned[0]?.oldValue).toBe(alice.upn);
    expect(reassigned[0]?.newValue).toBe(bob.upn);
  });

  it('renders a due date as the local calendar day', () => {
    const previous = makeDocument({ dueDate: nyTime(2026, 6, 1) });
    const next = makeDocument({ dueDate: nyTime(2026, 6, 15) });
    const entries = diffDocument(previous, next, ACTOR, NOW);
    expect(entries[0]?.action).toBe('DueDateChange');
    expect(entries[0]?.oldValue).toBe('2026-06-01');
    expect(entries[0]?.newValue).toBe('2026-06-15');
  });

  it('logs a reviewer change', () => {
    const entries = diffDocument(makeDocument({ reviewer: bob }), makeDocument({ reviewer: dana }), ACTOR, NOW);
    expect(entries[0]?.action).toBe('ReviewerChange');
  });

  it('logs a module change with both module names', () => {
    const entries = diffDocument(
      makeDocument({ module: 'Module 2' }),
      makeDocument({ module: 'Module 5' }),
      ACTOR,
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe('ModuleChange');
    expect(entries[0]?.oldValue).toBe('Module 2');
    expect(entries[0]?.newValue).toBe('Module 5');
  });

  it('logs a document-link change with both links', () => {
    const entries = diffDocument(
      makeDocument({ sharePointDocumentLink: 'https://contoso.sharepoint.com/eCTDDocuments/a.docx' }),
      makeDocument({ sharePointDocumentLink: 'ms-word:ofe|u|https://contoso.sharepoint.com/eCTDDocuments/b.docx' }),
      ACTOR,
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe('DocumentLinkChange');
    expect(entries[0]?.oldValue).toBe('https://contoso.sharepoint.com/eCTDDocuments/a.docx');
    expect(entries[0]?.newValue).toBe('ms-word:ofe|u|https://contoso.sharepoint.com/eCTDDocuments/b.docx');
  });

  it('logs an approval date as the local calendar day', () => {
    const entries = diffDocument(
      makeDocument({ approvalDate: null }),
      makeDocument({ approvalDate: nyTime(2026, 5, 20) }),
      ACTOR,
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe('ApprovalDateChange');
    expect(entries[0]?.oldValue).toBe('');
    expect(entries[0]?.newValue).toBe('2026-05-20');
  });

  it('logs an approval date being cleared, which is how a reopen is evidenced', () => {
    const entries = diffDocument(
      makeDocument({ approvalDate: nyTime(2026, 5, 20) }),
      makeDocument({ approvalDate: null }),
      ACTOR,
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe('ApprovalDateChange');
    expect(entries[0]?.oldValue).toBe('2026-05-20');
    expect(entries[0]?.newValue).toBe('');
  });

  it('logs a comments change', () => {
    const entries = diffDocument(
      makeDocument({ comments: null }),
      makeDocument({ comments: 'Rework section 3.2.P.1.' }),
      ACTOR,
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe('CommentsChange');
    expect(entries[0]?.oldValue).toBe('');
    expect(entries[0]?.newValue).toBe('Rework section 3.2.P.1.');
  });
});

describe('empty is a value', () => {
  it('logs assigning a reviewer where there was none', () => {
    const entries = diffDocument(makeDocument({ reviewer: null }), makeDocument({ reviewer: bob }), ACTOR, NOW);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.oldValue).toBe('');
    expect(entries[0]?.newValue).toBe(bob.upn);
  });

  it('logs clearing a reviewer', () => {
    const entries = diffDocument(makeDocument({ reviewer: bob }), makeDocument({ reviewer: null }), ACTOR, NOW);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.oldValue).toBe(bob.upn);
    expect(entries[0]?.newValue).toBe('');
  });

  it('logs clearing an owner', () => {
    const entries = diffDocument(makeDocument({ owner: alice }), makeDocument({ owner: null }), ACTOR, NOW);
    expect(entries[0]?.action).toBe('OwnerChange');
    expect(entries[0]?.newValue).toBe('');
  });

  it('logs clearing a document link', () => {
    const entries = diffDocument(
      makeDocument({ sharePointDocumentLink: 'https://contoso.sharepoint.com/eCTDDocuments/a.docx' }),
      makeDocument({ sharePointDocumentLink: null }),
      ACTOR,
      NOW,
    );
    expect(entries[0]?.action).toBe('DocumentLinkChange');
    expect(entries[0]?.newValue).toBe('');
  });

  it('renders an invalid due date as empty rather than "Invalid Date"', () => {
    const entries = diffDocument(
      makeDocument({ dueDate: new Date(Number.NaN) }),
      makeDocument({ dueDate: nyTime(2026, 6, 1) }),
      ACTOR,
      NOW,
    );
    expect(entries[0]?.oldValue).toBe('');
    expect(entries[0]?.newValue).toBe('2026-06-01');
  });

  it('renders an invalid approval date as empty rather than "Invalid Date"', () => {
    const entries = diffDocument(
      makeDocument({ approvalDate: new Date(Number.NaN) }),
      makeDocument({ approvalDate: nyTime(2026, 6, 1) }),
      ACTOR,
      NOW,
    );
    expect(entries[0]?.action).toBe('ApprovalDateChange');
    expect(entries[0]?.oldValue).toBe('');
    expect(entries[0]?.newValue).toBe('2026-06-01');
  });
});

describe('multi-field changes', () => {
  it('produces one entry per changed field, in tracked-field order', () => {
    const previous = makeDocument({ status: 'Draft', owner: alice, reviewer: null, dueDate: nyTime(2026, 6, 1) });
    const next = makeDocument({ status: 'In Review', owner: bob, reviewer: dana, dueDate: nyTime(2026, 6, 30) });
    const entries = diffDocument(previous, next, ACTOR, NOW);
    expect(entries.map((entry) => entry.action)).toEqual([
      'StatusChange',
      'OwnerChange',
      'ReviewerChange',
      'DueDateChange',
    ]);
  });

  it('stamps every entry from one change with the same timestamp and document ID', () => {
    const previous = makeDocument({ status: 'Draft', owner: alice });
    const next = makeDocument({ status: 'Rejected', owner: bob });
    const entries = diffDocument(previous, next, ACTOR, NOW);
    expect(new Set(entries.map((entry) => entry.eventTimestamp)).size).toBe(1);
    expect(entries.every((entry) => entry.registryDocumentId === 'REG-2026-0001')).toBe(true);
    expect(entries.every((entry) => entry.documentIdText === 'REG-2026-0001')).toBe(true);
  });

  it('uses the new document ID when the row was renamed', () => {
    const previous = makeDocument({ documentId: 'REG-2026-0001', status: 'Draft' });
    const next = makeDocument({ documentId: 'REG-2026-0002', status: 'In Review' });
    const entry = diffDocument(previous, next, ACTOR, NOW)[0];
    expect(entry?.registryDocumentId).toBe('REG-2026-0002');
    expect(entry?.documentIdText).toBe('REG-2026-0002');
  });
});

describe('DocumentIDText', () => {
  it('carries the ID as text alongside the lookup', () => {
    // The lookup renders blank once its target row is deleted; the text copy is
    // what still names the document in the entry that records the deletion.
    const entry = diffDocument(makeDocument({ status: 'Draft' }), makeDocument({ status: 'In Review' }), ACTOR, NOW)[0];
    expect(entry?.documentIdText).toBe('REG-2026-0001');
  });

  it('fits the narrower DocumentIDText column', () => {
    const long = `REG-2026-0001${'X'.repeat(40)}`;
    const entries = diffDocument(
      makeDocument({ documentId: long, status: 'Draft' }),
      makeDocument({ documentId: long, status: 'In Review' }),
      ACTOR,
      NOW,
    );
    expect(entries[0]?.documentIdText).toHaveLength(16);
    expect(entries[0]?.documentIdText).toBe('REG-2026-0001XXX');
    // The lookup value itself is not truncated: SharePoint resolves it by ID.
    expect(entries[0]?.registryDocumentId).toBe(long);
  });
});

describe('timestamps and IP', () => {
  it('writes an ISO-8601 UTC timestamp, whatever the local zone', () => {
    const entries = diffDocument(makeDocument({ status: 'Draft' }), makeDocument({ status: 'In Review' }), ACTOR, nyTime(2026, 6, 1, 9, 30));
    expect(entries[0]?.eventTimestamp).toBe('2026-06-01T13:30:00.000Z');
    expect(entries[0]?.eventTimestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('carries a supplied client IP and defaults to null', () => {
    const change: [ReturnType<typeof makeDocument>, ReturnType<typeof makeDocument>] = [
      makeDocument({ status: 'Draft' }),
      makeDocument({ status: 'In Review' }),
    ];
    expect(diffDocument(change[0], change[1], ACTOR, NOW)[0]?.clientIpAddress).toBeNull();
    expect(
      diffDocument(change[0], change[1], ACTOR, NOW, { clientIpAddress: '2001:db8::1' })[0]?.clientIpAddress,
    ).toBe('2001:db8::1');
  });

  it('rejects an invalid instant rather than writing "Invalid Date"', () => {
    expect(() =>
      diffDocument(makeDocument({ status: 'Draft' }), makeDocument({ status: 'In Review' }), ACTOR, new Date(Number.NaN)),
    ).toThrow(TypeError);
  });

  it('honours a timezone override for the DateOnly columns', () => {
    // 02:00Z on 21 May is still 20 May in New York.
    const previous = makeDocument({ approvalDate: null });
    const next = makeDocument({ approvalDate: new Date('2026-05-21T02:00:00Z') });
    expect(diffDocument(previous, next, ACTOR, NOW)[0]?.newValue).toBe('2026-05-20');
    expect(diffDocument(previous, next, ACTOR, NOW, { timeZone: 'UTC' })[0]?.newValue).toBe('2026-05-21');
  });
});

describe('truncation to the column limit', () => {
  it('knows the limit from the contract', () => {
    expect(auditValueMaxLength).toBe(255);
    expect(auditing.valueMaxLength).toBe(255);
  });

  it('leaves short values alone', () => {
    expect(truncateAuditValue('short')).toBe('short');
    expect(truncateAuditValue('x'.repeat(255))).toHaveLength(255);
  });

  it('truncates an over-long value', () => {
    expect(truncateAuditValue('x'.repeat(300))).toHaveLength(255);
  });

  it('truncates both old and new values in a real diff', () => {
    const longUpn = `${'u'.repeat(300)}@contoso.com`;
    const entries = diffDocument(
      makeDocument({ owner: person(longUpn) }),
      makeDocument({ owner: person(`${'v'.repeat(400)}@contoso.com`) }),
      ACTOR,
      NOW,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.oldValue).toHaveLength(255);
    expect(entries[0]?.newValue).toHaveLength(255);
    expect(entries[0]?.oldValue.startsWith('uuu')).toBe(true);
  });

  it('truncates a long Comments edit, which is the field most likely to overflow', () => {
    const essay = 'C'.repeat(1000);
    const entries = diffDocument(makeDocument({ comments: null }), makeDocument({ comments: essay }), ACTOR, NOW);
    expect(entries[0]?.action).toBe('CommentsChange');
    expect(entries[0]?.newValue).toHaveLength(255);
  });

  it('rejects a negative limit', () => {
    expect(() => truncateAuditValue('x', -1)).toThrow(RangeError);
  });
});

describe('the value limit comes from the contract, not from a constant', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'reguflow-audit-'));

  afterEach(() => {
    delete process.env['REGUFLOW_CONTRACT_PATH'];
    vi.resetModules();
  });

  it('truncates to whatever the contract says, not to 255', async () => {
    const mutated = JSON.parse(readFileSync(contractPath, 'utf8')) as {
      auditing: { valueMaxLength: number };
      lists: { key: string; columns: { name: string; maxLength?: number }[] }[];
    };
    mutated.auditing.valueMaxLength = 64;
    for (const column of mutated.lists.find((list) => list.key === 'AuditLog')?.columns ?? []) {
      if (column.name === 'OldValue' || column.name === 'NewValue') column.maxLength = 64;
    }
    const path = join(scratch, 'contract-64.json');
    writeFileSync(path, JSON.stringify(mutated), 'utf8');
    process.env['REGUFLOW_CONTRACT_PATH'] = path;
    vi.resetModules();

    const audit = await import('../src/auditDiff.js');
    expect(audit.truncateAuditValue('z'.repeat(300))).toHaveLength(64);
    const entries = audit.diffDocument(
      makeDocument({ comments: null }),
      makeDocument({ comments: 'C'.repeat(300) }),
      ACTOR,
      NOW,
    );
    expect(entries[0]?.newValue).toHaveLength(64);
  });
});

describe('documentCreatedEntry', () => {
  it('records the creation with an empty old value', () => {
    const entry = documentCreatedEntry(makeDocument(), ACTOR, NOW);
    expect(entry.action).toBe('DocumentCreated');
    expect(entry.oldValue).toBe('');
    expect(entry.newValue).toBe('Draft');
    expect(entry.registryDocumentId).toBe('REG-2026-0001');
    expect(entry.documentIdText).toBe('REG-2026-0001');
    expect(entry.eventTimestamp).toBe('2026-05-20T13:45:30.500Z');
  });
});

describe('diffDeletion', () => {
  it('records a deletion with the status the row died in', () => {
    // A row removed from the registry leaves the readiness denominator. Without
    // this entry the score goes up and nothing records why.
    const entry = diffDeletion(makeDocument({ status: 'In Review' }), ACTOR, NOW);
    expect(entry).not.toBeNull();
    expect(entry?.action).toBe('DocumentDeleted');
    expect(entry?.oldValue).toBe('In Review');
    expect(entry?.newValue).toBe('');
    expect(entry?.registryDocumentId).toBe('REG-2026-0001');
    expect(entry?.documentIdText).toBe('REG-2026-0001');
    expect(entry?.actorUser).toBe(ACTOR);
    expect(entry?.eventTimestamp).toBe('2026-05-20T13:45:30.500Z');
    expect(entry?.clientIpAddress).toBeNull();
  });

  it('records a deletion of an approved document, which is the alarming case', () => {
    const entry = diffDeletion(makeDocument({ status: 'Approved', documentId: 'REG-2026-0042' }), ACTOR, NOW);
    expect(entry?.oldValue).toBe('Approved');
    expect(entry?.documentIdText).toBe('REG-2026-0042');
  });

  it('carries a supplied client IP', () => {
    expect(diffDeletion(makeDocument(), ACTOR, NOW, { clientIpAddress: '203.0.113.7' })?.clientIpAddress).toBe(
      '203.0.113.7',
    );
  });

  it('is enabled by the contract', () => {
    expect(auditing.recordDeletions).toBe(true);
  });

  it('rejects an invalid instant rather than writing "Invalid Date"', () => {
    expect(() => diffDeletion(makeDocument(), ACTOR, new Date(Number.NaN))).toThrow(TypeError);
  });
});
