/**
 * A tiny Power Fx lexer, good enough for static analysis.
 *
 * It exists for one reason: a naive regex over `.fx.yaml` cannot tell an
 * executable formula from a comment or a string literal, and both of the
 * things this validator looks for - non-delegable calls and status/module
 * string literals - live on exactly that boundary. `// CountRows(DocumentRegistry)`
 * in an explanatory comment must not be flagged, and `"In review"` inside a
 * formula must be.
 *
 * `maskNonCode` keeps offsets stable (everything it removes is replaced by
 * spaces of the same length) so a match index in the masked text still maps to
 * the right line in the original.
 */

export interface StringLiteral {
  readonly value: string;
  /** Byte offset of the opening quote in the original text. */
  readonly index: number;
}

export interface MaskedSource {
  /** Same length as the input; comments and string bodies blanked out. */
  readonly code: string;
  readonly strings: readonly StringLiteral[];
}

export interface MaskOptions {
  /** Leave string literal bodies in place; only comments are blanked. */
  readonly keepStrings?: boolean;
}

/**
 * Blanks out `//` line comments, block comments and the contents of double
 * quoted strings, and returns the string literals it found.
 */
export function maskNonCode(text: string, options: MaskOptions = {}): MaskedSource {
  const chars = text.split('');
  const strings: StringLiteral[] = [];
  let i = 0;
  const length = chars.length;

  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < length; k += 1) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  };

  while (i < length) {
    const c = text[i];
    const next = text[i + 1];

    // YAML comments (`# ...`) wrap the Power Fx, and Power Fx itself uses `//`.
    // Both are stripped; a `#` inside a string literal is protected because the
    // string branch below consumes the whole literal first.
    if (c === '#') {
      let end = text.indexOf('\n', i);
      if (end < 0) end = length;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '/' && next === '/') {
      let end = text.indexOf('\n', i);
      if (end < 0) end = length;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close < 0 ? length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '"') {
      const start = i;
      let j = i + 1;
      let value = '';
      while (j < length) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            value += '"';
            j += 2;
            continue;
          }
          break;
        }
        value += text[j] ?? '';
        j += 1;
      }
      const end = Math.min(j + 1, length);
      if (options.keepStrings !== true) blank(start + 1, end - 1);
      strings.push({ value, index: start });
      i = end;
      continue;
    }
    i += 1;
  }

  return { code: chars.join(''), strings };
}

/** 1-based line number of a byte offset. */
export function lineAt(text: string, index: number): number {
  return text.slice(0, Math.max(0, index)).split('\n').length;
}

/**
 * Given the offset of a `(`, returns the offset of its matching `)`, ignoring
 * brackets inside strings. Returns -1 when unbalanced.
 */
export function matchParen(code: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(' || c === '{' || c === '[') depth += 1;
    else if (c === ')' || c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits an argument list on top-level commas. */
export function splitTopLevel(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const c of args) {
    if (c === '(' || c === '{' || c === '[') depth += 1;
    if (c === ')' || c === '}' || c === ']') depth -= 1;
    if (c === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

export interface CallSite {
  readonly name: string;
  /** Offset of the function name. */
  readonly index: number;
  /** The raw argument text between the parentheses. */
  readonly args: string;
  readonly argList: readonly string[];
}

/** Every `Name(...)` call of one of `names`, with balanced argument text. */
export function findCalls(code: string, names: readonly string[]): CallSite[] {
  const found: CallSite[] = [];
  for (const name of names) {
    let from = 0;
    for (;;) {
      const index = code.indexOf(name, from);
      if (index < 0) break;
      from = index + name.length;
      const before = index === 0 ? '' : (code[index - 1] ?? '');
      if (/[A-Za-z0-9_.]/.test(before)) continue;
      let open = index + name.length;
      while (open < code.length && /\s/.test(code[open] ?? '')) open += 1;
      if (code[open] !== '(') continue;
      const close = matchParen(code, open);
      if (close < 0) continue;
      const args = code.slice(open + 1, close);
      found.push({ name, index, args, argList: splitTopLevel(args) });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

/** Top-level `Key:` names of a record literal `{ a: 1, b: 2 }`. */
export function recordKeys(literal: string): string[] {
  const trimmed = literal.trim();
  if (!trimmed.startsWith('{')) return [];
  const inner = trimmed.slice(1, trimmed.lastIndexOf('}'));
  const keys: string[] = [];
  for (const part of splitTopLevel(inner)) {
    const match = part.trim().match(/^'?([A-Za-z_][A-Za-z0-9_ ]*)'?\s*:/);
    const key = match?.[1];
    if (key !== undefined) keys.push(key.trim());
  }
  return keys;
}
