/**
 * Token-aware source scanner for patch-correctness checks.
 *
 * Single-pass state machine that understands (per language config):
 *  - line / block comments,
 *  - single/double-quoted strings (with escapes),
 *  - template literals including `${ ... }` interpolation (braces inside
 *    interpolation count as real code delimiters),
 *  - regex literals (TS-like languages with `regexLiterals: true`), using a
 *    prev-token heuristic so `["']` inside a regex never toggles string state.
 *
 * It produces, in one pass:
 *  - delimiter counts in *code context only* (strings/comments/templates/regex
 *    excluded),
 *  - unclosed-literal flags at EOF,
 *  - a "code view" with all non-code regions blanked (newlines preserved) for
 *    import/call extraction.
 *
 * Pure character scanning — O(n), no regex per character in the hot path.
 */
import type { LangConfig } from "./patch-correctness-config.js";

export interface ScanResult {
  /** Per delimiter character: code-context open/close counts. */
  delimiters: Map<string, { open: number; close: number }>;
  /** True when a single-quoted string is open at EOF. */
  unclosedSingle: boolean;
  /** True when a double-quoted string is open at EOF. */
  unclosedDouble: boolean;
  /** True when a template literal (or its interpolation) is open at EOF. */
  unclosedTemplate: boolean;
  /** Code-only view: comments/strings/templates/regex blanked, newlines kept. */
  code: string;
}

/**
 * Characters after which a `/` starts a regex literal (not division).
 * Deliberately excludes `<`/`>` so JSX text (`<div>a / b</div>`) is not
 * misread as regex starts.
 */
const REGEX_ALLOWED_AFTER = new Set([
  "=", "(", ",", "[", ":", "!", "&", "|", "?", "+", "{", "}", ";",
]);

/** Keywords after which a `/` starts a regex literal. */
const REGEX_KEYWORDS = new Set([
  "return", "typeof", "case", "in", "of", "instanceof", "do", "else",
  "yield", "new", "delete", "void", "await", "throw",
]);

function isWordChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") || ch === "_" || ch === "$";
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

/**
 * Lookahead for a regex literal starting at `start` (the `/`).
 * Returns the index of the closing `/`, or -1 when the `/` is more likely
 * division (newline before the close, or no close found).
 */
function findRegexEnd(content: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < content.length) {
    const c = content[j];
    if (c === "\\") { j += 2; continue; }
    if (c === "\n") return -1;
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "/") {
      return j;
    } else if (c === "[") {
      inClass = true;
    }
    j++;
  }
  return -1;
}

interface TemplateFrame {
  kind: "template" | "interp";
  /** Brace depth inside an interpolation frame. */
  brace: number;
  /** Start index of the enclosing template literal (code-view blanking). */
  start: number;
}

/**
 * Scan `content` with the given language config, producing code-context
 * delimiter counts, unclosed-literal flags, and a blanked code view.
 */
export function scanContent(content: string, config: LangConfig): ScanResult {
  const lineComment = config.lineComment;
  const blockOpen = config.blockCommentOpen;
  const blockClose = config.blockCommentClose;
  const regexLiterals = config.regexLiterals === true;
  const tripleQuotes = config.tripleQuotes === true;

  const out = content.split("");
  const delimiters = new Map<string, { open: number; close: number }>();
  const bump = (ch: string, isOpen: boolean): void => {
    let entry = delimiters.get(ch);
    if (!entry) {
      entry = { open: 0, close: 0 };
      delimiters.set(ch, entry);
    }
    if (isOpen) entry.open++;
    else entry.close++;
  };
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k++) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };

  let inSingle = false;
  let inDouble = false;
  let singleStart = 0;
  let doubleStart = 0;
  let inTriple: "'" | '"' | null = null;
  let tripleStart = 0;
  const stack: TemplateFrame[] = [];

  // Prev meaningful code char / word — used for the regex-vs-division call.
  let lastMeaningful = "";
  let lastWord = "";

  const topFrame = (): TemplateFrame | undefined => stack[stack.length - 1];

  let i = 0;
  while (i < content.length) {
    const ch = content[i];

    // ── inside a triple-quoted string (Python) ──
    if (inTriple) {
      if (ch === "\\") { i += 2; continue; }
      const delimiter = inTriple.repeat(3);
      if (content.startsWith(delimiter, i)) {
        inTriple = null;
        blank(tripleStart, i + 3);
        lastMeaningful = "'";
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    // ── inside a quoted string ──
    if (inSingle || inDouble) {
      if (ch === "\\") { i += 2; continue; }
      if (inSingle && ch === "'") {
        inSingle = false;
        blank(singleStart, i + 1); // code view: string contents blanked
        lastMeaningful = "'";
      } else if (inDouble && ch === '"') {
        inDouble = false;
        blank(doubleStart, i + 1);
        lastMeaningful = '"';
      }
      i++;
      continue;
    }

    const frame = topFrame();
    if (frame && frame.kind === "template") {
      if (ch === "\\") { i += 2; continue; }
      if (ch === "`") {
        stack.pop();
        blank(frame.start, i + 1); // code view: template contents blanked
        lastMeaningful = "`";
        i++;
        continue;
      }
      if (ch === "$" && content[i + 1] === "{") {
        stack.push({ kind: "interp", brace: 0, start: frame.start });
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // ── code context (stack empty, or top frame is an interpolation) ──
    const inInterp = frame !== undefined && frame.kind === "interp";

    if (ch === "{") {
      if (inInterp && frame) frame.brace++;
      bump("{", true);
      lastMeaningful = "{";
      i++;
      continue;
    }
    if (ch === "}") {
      if (inInterp && frame) {
        if (frame.brace === 0) {
          stack.pop(); // back to template text
          lastMeaningful = "}";
          i++;
          continue;
        }
        frame.brace--;
      }
      bump("}", false);
      lastMeaningful = "}";
      i++;
      continue;
    }
    if (ch === "(") { bump("(", true); lastMeaningful = "("; i++; continue; }
    if (ch === ")") { bump(")", false); lastMeaningful = ")"; i++; continue; }
    if (ch === "[") { bump("[", true); lastMeaningful = "["; i++; continue; }
    if (ch === "]") { bump("]", false); lastMeaningful = "]"; i++; continue; }

    if (tripleQuotes && content.startsWith("'''", i)) {
      inTriple = "'";
      tripleStart = i;
      i += 3;
      continue;
    }
    if (tripleQuotes && content.startsWith('"""', i)) {
      inTriple = '"';
      tripleStart = i;
      i += 3;
      continue;
    }
    if (ch === "'") { inSingle = true; singleStart = i; i++; continue; }
    if (ch === '"') { inDouble = true; doubleStart = i; i++; continue; }
    if (ch === "`") { stack.push({ kind: "template", brace: 0, start: i }); i++; continue; }

    // Comments are checked before regex so `= // comment` is not read as a
    // regex literal.
    if (lineComment && content.startsWith(lineComment, i)) {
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
      lastMeaningful = " ";
      i = end;
      continue;
    }

    if (ch === "/" && regexLiterals) {
      const regexAllowed =
        lastMeaningful === "" ||
        REGEX_ALLOWED_AFTER.has(lastMeaningful) ||
        REGEX_KEYWORDS.has(lastWord);
      if (regexAllowed) {
        const end = findRegexEnd(content, i);
        if (end > 0) {
          blank(i, end + 1);
          lastMeaningful = "/";
          i = end + 1;
          continue;
        }
      }
    }

    if (isWhitespace(ch)) { i++; continue; }

    if (isWordChar(ch)) {
      let j = i;
      while (j < content.length && isWordChar(content[j])) j++;
      lastWord = content.slice(i, j);
      lastMeaningful = ch; // identifier start → a following `/` is division
      i = j;
      continue;
    }

    lastMeaningful = ch;
    i++;
  }

  return {
    delimiters,
    unclosedSingle: inSingle,
    unclosedDouble: inDouble,
    unclosedTemplate: stack.length > 0,
    code: out.join(""),
  };
}