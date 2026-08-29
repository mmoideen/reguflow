/**
 * Check 6 - the rules engine run over the real seed data.
 *
 * The engine's unit tests prove the rules are self-consistent against
 * fixtures. This check proves they are consistent with the dataset every other
 * artifact ships: it hydrates the seed into the engine's own domain types,
 * scores it, and compares the result against what the seed's stored fields
 * imply.
 *
 * The escalation comparison is deliberately one-sided. `EscalationLevel` is a
 * record of what has already been *sent*, so the computed tier must be greater
 * than or equal to it - a document can be further overdue than the last
 * notification it received, but it can never have received a notification for a
 * tier it has not reached.
 */
import type { DocumentStatus, ECTDModule, RegistryDocument } from '../../../engine/src/index.js';
import type { Collector, FindingDetail } from '../framework.js';
import type { RepoContext } from '../context.js';

const REGISTRY_FILE = 'data/seed/document-registry.seed.json';

export const id = 'engine';
export const title = 'Rules engine agreement with seed data';

/**
 * The engine is imported lazily and by dynamic specifier.
 *
 * `engine/src/contract.ts` validates the contract at module load and throws if
 * it is malformed. A static import would therefore crash the whole validator
 * before the contract check could explain what is wrong with the contract - the
 * exact situation this tool exists to diagnose. Deferring the import keeps the
 * failure local to this one check.
 */
export async function run(ctx: RepoContext, out: Collector): Promise<void> {
  let engine: typeof import('../../../engine/src/index.js');
  try {
    engine = await import('../../../engine/src/index.js');
  } catch (error: unknown) {
    out.error('engine.import', `The rules engine could not be loaded, usually because it rejected the contract: ${error instanceof Error ? error.message : String(error)}`, {
      file: 'engine/src/index.ts',
    });
    return;
  }
  const { classifyDueDate, computeEscalationTier, computeReadiness, isDocumentStatus, isECTDModule, isReadyStatus } = engine;

  let rows: Record<string, unknown>[];
  try {
    rows = ctx.readJson<Record<string, unknown>[]>(REGISTRY_FILE);
  } catch (error: unknown) {
    out.error('engine.seedParse', `Could not read the registry seed: ${String(error)}`, { file: REGISTRY_FILE });
    return;
  }

  const documents: RegistryDocument[] = [];
  for (const [index, row] of rows.entries()) {
    const document = hydrate(out, row, index, isDocumentStatus, isECTDModule);
    if (document !== null) documents.push(document);
  }
  if (documents.length === 0) {
    out.error('engine.noDocuments', 'No registry documents could be hydrated into the engine domain types.', { file: REGISTRY_FILE });
    return;
  }

  const now = new Date();
  out.note(`evaluated as of ${now.toISOString()} in ${ctx.contract.escalation.timezone}.`);

  const report = computeReadiness(documents, { now });
  const overall = report.overall;
  out.note(
    `overall readiness: ${overall.percent ?? 'n/a'}% (${overall.ready}/${overall.total} ready, gauge zone "${overall.zone ?? 'n/a'}").`,
  );
  for (const module of report.modules) {
    out.note(
      module.notApplicable
        ? `  ${module.module}: notApplicable (0 documents).`
        : `  ${module.module}: ${module.percent ?? 'n/a'}% (${module.ready}/${module.total}, zone "${module.zone ?? 'n/a'}", ${module.daysToSubmissionTarget ?? 'n/a'} days to target).`,
    );
  }
  out.note(`critical-path alerts: ${report.criticalPathAlerts.length === 0 ? 'none' : report.criticalPathAlerts.map((alert) => `${alert.module} (${alert.percent}%, ${alert.daysToSubmissionTarget}d)`).join('; ')}`);
  out.note(`top overdue: ${report.topOverdue.length === 0 ? 'none' : report.topOverdue.map((entry) => `${entry.document.documentId} (${entry.daysOverdue}d)`).join(', ')}`);

  // Cross-check the engine's own readiness arithmetic against a direct count of
  // the seed, so a bug in either side of the pair is visible rather than
  // cancelling out.
  const readyBySeed = documents.filter((document) => isReadyStatus(document.status)).length;
  out.expectEqual('engine.readyCount', 'ready document count', readyBySeed, overall.ready, { file: REGISTRY_FILE });

  const bandCounts = new Map<string, number>();
  let tierMismatches = 0;
  for (const [index, document] of documents.entries()) {
    const where: FindingDetail = { file: REGISTRY_FILE, location: document.documentId };
    const band = classifyDueDate(document, now);
    bandCounts.set(band.label, (bandCounts.get(band.label) ?? 0) + 1);

    // A ready document must never be banded as overdue.
    if (isReadyStatus(document.status) && band.overdue) {
      out.error('engine.readyOverdue', `Document is in ready status "${document.status}" but the engine bands it as overdue.`, {
        ...where,
        expected: `band "${ctx.contract.dueDateBands.excludedStatusLabel}"`,
        actual: `band "${band.label}"`,
      });
    }

    const computedTier = computeEscalationTier(document, now);
    const storedTier = document.escalationLevel;
    if (computedTier < storedTier) {
      tierMismatches += 1;
      out.error('engine.escalationTier', `The seeded EscalationLevel records a notification for a tier the document has not reached. EscalationLevel is a record of what was already sent, so the computed tier can never be lower.`, {
        ...where,
        expected: `computed tier >= stored EscalationLevel (${storedTier})`,
        actual: `computed tier ${computedTier}, status "${document.status}", ${band.daysOverdue} days overdue`,
      });
    }
    void index;
  }
  out.note(`due-date bands: ${[...bandCounts.entries()].map(([label, count]) => `${label}=${count}`).join(', ')}.`);
  if (tierMismatches === 0) {
    out.note('escalation: every document’s computed tier is >= its stored EscalationLevel.');
  }
}

function hydrate(
  out: Collector,
  row: Record<string, unknown>,
  index: number,
  isDocumentStatus: (value: unknown) => value is DocumentStatus,
  isECTDModule: (value: unknown) => value is ECTDModule,
): RegistryDocument | null {
  const documentId = String(row['DocumentID'] ?? `row ${index}`);
  const where: FindingDetail = { file: REGISTRY_FILE, location: documentId };

  const status = row['Status'];
  if (!isDocumentStatus(status)) {
    out.error('engine.badStatus', `Status "${String(status)}" is not a contract status, so the engine cannot score this document.`, where);
    return null;
  }
  const module = row['eCTDModule'];
  if (!isECTDModule(module)) {
    out.error('engine.badModule', `eCTDModule "${String(module)}" is not a contract module.`, where);
    return null;
  }
  const dueDate = dateOnly(row['DueDate']);
  if (dueDate === null) {
    out.error('engine.badDueDate', `DueDate "${String(row['DueDate'])}" does not parse.`, where);
    return null;
  }

  return {
    documentId,
    documentName: String(row['DocumentName'] ?? ''),
    module,
    section: optionalString(row['Section']),
    owner: person(row['Owner']),
    status,
    dueDate,
    reviewer: person(row['Reviewer']),
    reviewDueDate: dateOnly(row['ReviewDueDate']),
    approvalDate: dateOnly(row['ApprovalDate']),
    docVersion: optionalString(row['DocVersion']),
    comments: optionalString(row['Comments']),
    sharePointDocumentLink: optionalString(row['SharePointDocumentLink']),
    submissionTargetDate: dateOnly(row['SubmissionTargetDate']),
    escalationLevel: typeof row['EscalationLevel'] === 'number' ? row['EscalationLevel'] : 0,
    lastReminderSent: instant(row['LastReminderSent']),
  };
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function person(value: unknown): { upn: string; displayName: string | null } | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return { upn: value, displayName: null };
}

/** SharePoint stores DateOnly columns at midnight UTC. */
function dateOnly(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function instant(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
