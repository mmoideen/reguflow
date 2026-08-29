/**
 * Module completion celebration (PRD 3.2.5 / 3.3.3).
 *
 * The flow trigger is "when any document status is updated", so this predicate
 * runs constantly and must be exact in three ways:
 *
 * - An empty module is not complete. PRD 3.3.3 counts documents that are *not*
 *   ready and posts when the count is zero, which is trivially true for a
 *   module nobody has populated yet. Celebrating Module 4 before a single
 *   document exists would destroy the feature's credibility on day one.
 * - Every document in the module must be in a ready status.
 * - The celebration must not have been posted already, or every subsequent edit
 *   to any document in a finished module reposts it.
 */
import { ectdModules, isReadyStatus } from './contract.js';
import type { ECTDModule } from './contract.js';
import { personKey } from './types.js';
import type { Person, RegistryDocument } from './types.js';

/** Why a module did or did not earn a celebration. */
export type ModuleCompletionReason =
  | 'complete'
  | 'noDocuments'
  | 'documentsOutstanding'
  | 'alreadyPosted';

export interface ModuleCompletionResult {
  readonly module: ECTDModule;
  readonly shouldPost: boolean;
  readonly reason: ModuleCompletionReason;
  readonly total: number;
  readonly ready: number;
  /** Documents still short of a ready status, in registry order. */
  readonly outstanding: readonly RegistryDocument[];
  /** Distinct owners of the module's documents, deduplicated by UPN. */
  readonly owners: readonly Person[];
}

/**
 * Decides whether the celebration message should be posted for `module`.
 *
 * @param documents      the whole registry, or any superset of the module
 * @param module         the module to evaluate
 * @param alreadyPosted  whether a celebration has already been posted for this
 *                       module in the current completion episode
 */
export function evaluateModuleCompletion(
  documents: readonly RegistryDocument[],
  module: ECTDModule,
  alreadyPosted: boolean,
): ModuleCompletionResult {
  if (!ectdModules.includes(module)) {
    throw new RangeError(`"${module}" is not one of the contract's eCTD modules.`);
  }
  const moduleDocuments = documents.filter((doc) => doc.module === module);
  const outstanding = moduleDocuments.filter((doc) => !isReadyStatus(doc.status));
  const ready = moduleDocuments.length - outstanding.length;

  const owners: Person[] = [];
  const seen = new Set<string>();
  for (const doc of moduleDocuments) {
    if (doc.owner === null) continue;
    // Case-insensitive: Entra UPNs are, so one owner never appears twice.
    const key = personKey(doc.owner);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    owners.push(doc.owner);
  }

  const base = { module, total: moduleDocuments.length, ready, outstanding, owners } as const;

  if (moduleDocuments.length === 0) {
    return { ...base, shouldPost: false, reason: 'noDocuments' };
  }
  if (outstanding.length > 0) {
    return { ...base, shouldPost: false, reason: 'documentsOutstanding' };
  }
  if (alreadyPosted) {
    return { ...base, shouldPost: false, reason: 'alreadyPosted' };
  }
  return { ...base, shouldPost: true, reason: 'complete' };
}

/** Evaluates every module in contract order. */
export function evaluateAllModules(
  documents: readonly RegistryDocument[],
  alreadyPosted: ReadonlySet<ECTDModule> = new Set<ECTDModule>(),
): readonly ModuleCompletionResult[] {
  return ectdModules.map((module) => evaluateModuleCompletion(documents, module, alreadyPosted.has(module)));
}
