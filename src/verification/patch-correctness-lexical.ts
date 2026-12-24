/**
 * Delimiter-balance and syntax-sanity checks for patch correctness.
 *
 * Delimiter counting is token-aware (via the scanner): delimiters inside
 * strings, comments, template literals, and regex literals are not counted,
 * and an edit is only flagged when it *worsens* the pre-edit balance — so
 * repairing a pre-existing imbalance is not reported, and pre-existing
 * imbalance is not re-flagged.
 */
import { STANDARD_DELIMITERS } from "./patch-correctness-config.js";
import type { LangConfig } from "./patch-correctness-config.js";
import { scanContent, type ScanResult } from "./patch-correctness-scanner.js";

export interface PatchCheck {
  passed: boolean;
  details: string;
}

/**
 * 1. Unbalanced delimiters: token-aware code-context counts in old vs new.
 *    Flag only when the edit makes the imbalance strictly worse
 *    (|new imbalance| > |old imbalance|). Delimiters inside strings,
 *    comments, templates, and regex literals are excluded, and a pre-existing
 *    imbalance that the edit repairs is not reported.
 */
export function checkUnbalancedDelimiters(
  oldContent: string,
  newContent: string,
  config: LangConfig,
  preScanned?: { oldScan: ScanResult; newScan: ScanResult },
): PatchCheck {
  const issues: string[] = [];

  const oldScan = preScanned?.oldScan ?? scanContent(oldContent, config);
  const newScan = preScanned?.newScan ?? scanContent(newContent, config);

  for (const pair of STANDARD_DELIMITERS) {
    const oldOpen = oldScan.delimiters.get(pair.open)?.open ?? 0;
    const oldClose = oldScan.delimiters.get(pair.close)?.close ?? 0;
    const newOpen = newScan.delimiters.get(pair.open)?.open ?? 0;
    const newClose = newScan.delimiters.get(pair.close)?.close ?? 0;
    const oldImb = oldOpen - oldClose;
    const newImb = newOpen - newClose;

    if (Math.abs(newImb) > Math.abs(oldImb)) {
      const label = pair.open + pair.close;
      issues.push(
        `${label}: post-edit content is unbalanced by ${Math.abs(newImb)} (pre-edit ${oldImb === 0 ? "was balanced" : `was unbalanced by ${Math.abs(oldImb)}`})`,
      );
    }
  }

  // Keyword-based delimiters (begin/end etc.) on the code-only view so
  // prose in comments/strings cannot masquerade as keywords.
  for (const pair of config.keywordPairs) {
    const oldOpen = countWord(oldScan.code, pair.open);
    const oldClose = countWord(oldScan.code, pair.close);
    const newOpen = countWord(newScan.code, pair.open);
    const newClose = countWord(newScan.code, pair.close);

    const oldImb = oldOpen - oldClose;
    const newImb = newOpen - newClose;

    if (Math.abs(newImb) > Math.abs(oldImb)) {
      issues.push(
        `${pair.open}/${pair.close}: post-edit content is unbalanced by ${Math.abs(newImb)} (pre-edit ${oldImb === 0 ? "was balanced" : `was unbalanced by ${Math.abs(oldImb)}`})`,
      );
    }
  }

  if (issues.length > 0) {
    return { passed: false, details: issues.join("; ") };
  }
  return { passed: true, details: "All delimiters balanced" };
}

/**
 * Strip comments from source content, preserving string/template literals.
 *
 * Comment characters are replaced with spaces (newlines preserved so line
 * numbering stays intact). String and template literals are tracked with a
 * state machine so quotes inside strings (e.g. "https://..." or "don't")
 * are never mistaken for comment starts. When the language config carries no
 * comment tokens, the content is returned unchanged.
 *
 * Known limitation: regex literals containing `//` or quote characters can
 * still confuse the scanner — the checks built on this are advisory only.
 */
export function stripComments(content: string, config: LangConfig): string {
  const line = config.lineComment;
  const blockOpen = config.blockCommentOpen;
  const blockClose = config.blockCommentClose;
  if (!line && !blockOpen && !blockClose) return content;

  const out = content.split("");
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let i = 0;

  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k++) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };

  while (i < content.length) {
    const ch = content[i];

    if (inSingle || inDouble || inTemplate) {
      if (ch === "\\") { i += 2; continue; }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === "`") inTemplate = false;
      i++;
      continue;
    }

    if (ch === "'") { inSingle = true; i++; continue; }
    if (ch === '"') { inDouble = true; i++; continue; }
    if (ch === "`") { inTemplate = true; i++; continue; }

    if (line && content.startsWith(line, i)) {
      let end = content.indexOf("\n", i);
      if (end === -1) end = content.length;
      blank(i, end);
      i = end;
      continue;
    }
    if (blockOpen && content.startsWith(blockOpen, i)) {
      const closeIdx = blockClose ? content.indexOf(blockClose, i + blockOpen.length) : -1;
      const end = closeIdx === -1 || !blockClose ? content.length : closeIdx + blockClose.length;
      blank(i, end);
      i = end;
      continue;
    }
    i++;
  }

  return out.join("");
}

/**
 * 5. Syntax sanity: token-aware unclosed-literal detection plus optional
 *    parser-derived findings (tree-sitter ERROR nodes / malformed operands)
 *    supplied by the facade when AST analysis is available.
 */
export function checkSyntaxSanity(
  content: string,
  config: LangConfig,
  options?: { scanned?: ScanResult; parserIssues?: string[] },
): PatchCheck {
  const issues: string[] = [];

  const scanned = options?.scanned ?? scanContent(content, config);

  // ── Unclosed string literals (token-aware: comments/templates/regex safe) ──
  const unclosed: string[] = [];
  if (scanned.unclosedSingle) unclosed.push("single-quoted (')");
  if (scanned.unclosedDouble) unclosed.push('double-quoted (")');
  if (unclosed.length > 0) {
    issues.push(`Unclosed string literals: ${unclosed.join(", ")}`);
  }

  // ── Unclosed template literals ──
  if (scanned.unclosedTemplate) {
    issues.push("Unclosed template literal (backtick)");
  }

  // ── Parser-detected syntax errors (AST path, when available) ──
  if (options?.parserIssues && options.parserIssues.length > 0) {
    issues.push(`Parser-detected syntax errors: ${options.parserIssues.join("; ")}`);
  }

  // ── Missing semicolons (for languages that require them) ──
  if (config.requiresSemicolons) {
    const missing = findMissingSemicolons(scanned.code);
    if (missing > 0) {
      issues.push(`Possibly missing semicolons on ${missing} statement(s)`);
    }
  }

  if (issues.length > 0) {
    return { passed: false, details: issues.join("; ") };
  }
  return { passed: true, details: "No obvious syntax errors detected" };
}

/**
 * Count occurrences of a character in a string (O(n) single-pass).
 */
export function countChar(s: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ch) count++;
  }
  return count;
}

/**
 * Count occurrences of a word bounded by non-word characters (O(n)).
 */
export function countWord(s: string, word: string): number {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Word boundary: the word must be preceded/followed by non-word chars or string edges
  const re = new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "g");
  const matches = s.match(re);
  return matches ? matches.length : 0;
}

/**
 * Find unclosed string literals. Returns list of string types that appear
 * unclosed (single-quote, double-quote).
 *
 * Handles escaped quotes, template literals (quotes inside templates are
 * literal characters), and multi-line strings. Uses a simple single-pass
 * state machine.
 *
 * Limitation: `${...}` interpolation nesting inside template literals is not
 * tracked — a quote inside an interpolation is treated as literal template
 * text. Advisory-only heuristic.
 */
export function findUnclosedStrings(content: string): string[] {
  const unclosed: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let i = 0;

  while (i < content.length) {
    const ch = content[i];

    // Inside a literal, a backslash escapes the next character: consume
    // both together so an escaped backslash cannot suppress the quote.
    if ((inSingle || inDouble || inTemplate) && ch === "\\") {
      i += 2;
      continue;
    }

    if (inTemplate) {
      if (ch === "`") inTemplate = false;
      i++;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "`") {
      inTemplate = true;
    }

    i++;
  }

  if (inSingle) unclosed.push("single-quoted (')");
  if (inDouble) unclosed.push('double-quoted (")');
  // NOTE: an open template at EOF is reported separately by checkSyntaxSanity
  // via backtick parity ("Unclosed template literal"), so it is not repeated
  // here.

  return unclosed;
}

/**
 * Count statements that may be missing semicolons.
 * Uses a rough heuristic: non-empty, non-comment lines that end with
 * a statement-ending character or identifier but not a semicolon,
 * brace, or other non-semicolon-requiring token.
 *
 * Returns an approximate count of potentially missing semicolons.
 * Will not flag: for/while/if/switch/function/class declarations,
 * blocks, comments, blank lines.
 */
export function findMissingSemicolons(content: string): number {
  const lines = content.split("\n");
  let count = 0;

  const BLOCK_END_RE = /[{};]$/;
  const DECL_KEYWORD_RE = /\b(if|for|while|switch|catch|function|class|else|try|finally|do)\s*[({:]?\s*$/;
  const COMMENT_OR_BLANK_RE = /^\s*(\/\/|#|\/\*|\*|$)/;
  const OPEN_BLOCK_RE = /\{\s*$/;

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip blank lines, comments, and lines ending with block markers
    if (COMMENT_OR_BLANK_RE.test(trimmed)) continue;
    if (BLOCK_END_RE.test(trimmed)) continue;
    if (DECL_KEYWORD_RE.test(trimmed)) continue;
    if (OPEN_BLOCK_RE.test(trimmed)) continue;
    if (trimmed.endsWith(",") || trimmed.endsWith(":")) continue;

    // Skip continued statements: lines ending with an operator or an open
    // paren are part of a multiline expression, not missing a semicolon.
    if (/[+\-*/%&|^?:<>=.]$/.test(trimmed) || trimmed.endsWith("(")) continue;
    // If the line has a statement-looking pattern (assignment, return, call, expression)
    // and doesn't end with a semicolon, it might be missing one.
    const STATEMENT_RE = /\b(?:return|throw|break|continue|yield)\b/;
    const ASSIGNMENT_RE = /\w\s*=(?![=>])/;
    const EXPRESSION_CALL_RE = /\w+\s*\(/;

    if (
      (STATEMENT_RE.test(trimmed) || ASSIGNMENT_RE.test(trimmed) || EXPRESSION_CALL_RE.test(trimmed)) &&
      !trimmed.endsWith(";")
    ) {
      count++;
    }
  }

  return count;
}
