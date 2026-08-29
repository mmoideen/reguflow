/**
 * Shared repo access for every check: file loading with a cache, a repo walker
 * that honours the ignore list, and the parsed contract.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep, posix } from 'node:path';
import type { Contract, ContractColumn, ContractList } from './contract-types.js';

/** Directories never walked. `dist`/`coverage` are build output; `.git` is not source. */
const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.vitest', 'obj', 'bin']);

export class RepoContext {
  readonly repoRoot: string;
  readonly contract: Contract;
  /** Repo-relative, POSIX-separated paths of every tracked-looking file. */
  readonly files: readonly string[];
  private readonly textCache = new Map<string, string>();

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
    this.files = walk(repoRoot, repoRoot);
    this.contract = JSON.parse(this.read('contracts/reguflow.contract.json')) as Contract;
  }

  abs(relativePath: string): string {
    return join(this.repoRoot, ...relativePath.split('/'));
  }

  exists(relativePath: string): boolean {
    return existsSync(this.abs(relativePath));
  }

  read(relativePath: string): string {
    const cached = this.textCache.get(relativePath);
    if (cached !== undefined) return cached;
    const text = readFileSync(this.abs(relativePath), 'utf8');
    this.textCache.set(relativePath, text);
    return text;
  }

  readJson<T>(relativePath: string): T {
    return JSON.parse(this.read(relativePath)) as T;
  }

  /** Every repo-relative path under `prefix` whose name ends with `suffix`. */
  glob(prefix: string, suffix: string): string[] {
    return this.files.filter((file) => file.startsWith(prefix) && file.endsWith(suffix)).sort();
  }

  /** Every list and library, in contract order. Libraries carry `isLibrary`. */
  allLists(): { list: ContractList; isLibrary: boolean }[] {
    return [
      ...this.contract.lists.map((list) => ({ list, isLibrary: false })),
      ...this.contract.libraries.map((list) => ({ list, isLibrary: true })),
    ];
  }

  listByKey(key: string): ContractList | undefined {
    return this.allLists().find((entry) => entry.list.key === key)?.list;
  }

  listByTitle(title: string): ContractList | undefined {
    return this.allLists().find((entry) => entry.list.title === title)?.list;
  }

  columnOf(list: ContractList, name: string): ContractColumn | undefined {
    return list.columns.find((column) => column.name === name);
  }

  /** 1-based line number of the first occurrence of `needle`, or undefined. */
  lineOf(relativePath: string, needle: string): string | undefined {
    const text = this.textCache.get(relativePath) ?? this.read(relativePath);
    const index = text.indexOf(needle);
    if (index < 0) return undefined;
    return `line ${text.slice(0, index).split('\n').length}`;
  }
}

function walk(dir: string, root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRECTORIES.has(entry)) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      out.push(...walk(full, root));
    } else if (stats.isFile()) {
      out.push(relative(root, full).split(sep).join(posix.sep));
    }
  }
  return out.sort();
}
