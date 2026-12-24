/**
 * Auto-validation hook for write/edit tool outputs.
 *
 * SmallCode-inspired pipeline:
 *   1. Structural check (placeholders, truncation, unbalanced braces)
 *   2. Compile/lint via diagnostic dispatcher
 *   3. Feed errors back as structured result
 *   4. Track retry counts per file
 *   5. When retries exhausted → signal decomposition
 *
 * The hook is advisory: validation failures produce notes in the result
 * but never block the write/edit from succeeding (the file is already on disk).
 * The consumer (model) receives the diagnostics and decides whether to retry.
 */

import { resolve } from "path";
import { detectLanguageFromExtension } from "../lsp/language-id";
import { getCompilerForLanguage, getLinterForLanguage } from "../lsp/diagnostic-dispatcher";
import type { Diagnostic, DiagnosticResult } from "../lsp/diagnostic-dispatcher";
import type Parser from "web-tree-sitter";
import { computeStructuralDiff, hasStructuralAnomalies, type StructuralDiffResult } from "./structural-diff.js";
import { runFormatEquivalenceCheck, type FormatEquivalenceResult } from "./format-equivalence.js";
import { checkFakeLogic, type FakeLogicResult } from "./fake-logic.js";
import { defaultStaticCheckConfig } from "./config.js";
import { getLangConfig } from "./patch-correctness-config.js";
import { scanContent } from "./patch-correctness-scanner.js";

export {
  detectFormatter,
  computeIndentScore,
  generateEquivalenceDiff,
  runFormatEquivalenceCheck,
  type FormatEquivalenceResult,
} from "./format-equivalence.js";

// ─── Types ───────────────────────────────────────────────────────────

export interface StructuralCheckResult {
  passed: boolean;
  errors: string[];
}

export interface ValidationResult {
  /** Whether all checks passed */
  passed: boolean;
  /** Structural issues (placeholders, truncation, unbalanced braces) */
  structural: StructuralCheckResult;
  /** Compiler/linter diagnostics */
  diagnostics: Diagnostic[];
  /** Source of diagnostics (e.g., "tsc", "pyright", "none") */
  diagnosticSource: string;
  /** Retry count for this file in the current session */
  retryCount: number;
  /** Whether max retries have been exhausted */
  shouldDecompose: boolean;
  /** Human-readable summary for the model */
  summary: string;
  /** Format equivalence check result */
  formatEquivalence?: FormatEquivalenceResult;
  /** Structural diff verification (GumTree-Simplified on tree-sitter CSTs) */
  structuralDiff?: StructuralDiffResult;
  /** Fake-logic findings (stub bodies, tautological conditions, empty catches) */
  fakeLogic?: FakeLogicResult;
  /** Linter (eslint) diagnostics — always advisory, never affects `passed` */
  lintDiagnostics?: Diagnostic[];
  /** Source of lint diagnostics (e.g., "eslint", "none") */
  lintSource?: string;
  /** Reliability of the compiler verdict for the candidate content */
  diagnosticStatus?: "confirmed" | "unconfirmed";
}

export interface AutoValidateOptions {
  /** Working directory */
  cwd?: string;
  /** Max retries before decomposition signal */
  maxRetries?: number;
  /** Whether to run the full pipeline (default: true) */
  enabled?: boolean;
  /** Optional previous parse tree for incremental syntax validation */
  oldTree?: Parser.Tree | null;
  /** Optional previous content matching the oldTree */
  oldContent?: string;
  /** Whether to run fake-logic detection (default: read from SMART_EDIT_FAKE_LOGIC_ENABLED) */
  fakeLogicEnabled?: boolean;
  /** Whether to run lint (eslint) diagnostics (default: read from SMART_EDIT_LINT_ENABLED) */
  lintEnabled?: boolean;
}

// ─── Per-session retry tracking ──────────────────────────────────────

interface RetryEntry {
  count: number;
  lastUpdate: number;
}

const retryCounts = new Map<string, RetryEntry>();
const RETRY_COUNTS_MAX = 200;

function evictStaleRetryCounts(): void {
  if (retryCounts.size <= RETRY_COUNTS_MAX) return;
  const entries = [...retryCounts.entries()];
  entries.sort((a, b) => a[1].lastUpdate - b[1].lastUpdate);
  const toRemove = entries.slice(0, retryCounts.size - RETRY_COUNTS_MAX);
  for (const [key] of toRemove) {
    retryCounts.delete(key);
  }
}

function getRetryKey(cwd: string, filePath: string): string {
  return resolve(cwd, filePath);
}

export function incrementRetryCount(cwd: string, filePath: string): number {
  const key = getRetryKey(cwd, filePath);
  const entry = retryCounts.get(key);
  const count = (entry?.count ?? 0) + 1;
  retryCounts.set(key, { count, lastUpdate: Date.now() });
  evictStaleRetryCounts();
  return count;
}

function getRetryCount(cwd: string, filePath: string): number {
  return retryCounts.get(getRetryKey(cwd, filePath))?.count ?? 0;
}

/**
 * Reset retry counters — called on session start.
 */
export function resetRetryCounts(): void {
  retryCounts.clear();
}

// ─── Structural checks ───────────────────────────────────────────────

const PLACEHOLDERS = [
  "// TODO",
  "// ...",
  "/* ... */",
  "// TODO:",
  "// FIXME: (placeholder)",
  "// implement later",
  "pass  # placeholder",
  "raise NotImplementedError",
  "# TODO",
  "# ...",
  "// stub",
  "/* stub */",
  "... existing code ...",
  "// rest of the",
  "# rest of the",
  "/* rest of the",
  "remains the same",
  "implementation goes here",
  "your code here",
  "<placeholder>",
  "lorem ipsum",
];

const DELIMITER_CHECK_LANGUAGES = new Set([
  "typescript",
  "typescriptreact",
  "tsx",
  "javascript",
  "javascriptreact",
  "jsx",
  "json",
  "python",
  "go",
  "rust",
  "ruby",
  "java",
  "c",
  "cpp",
  "csharp",
]);

export interface DelimiterBalance {
  /** Whether the file type has a trustworthy lexical scanner here. */
  supported: boolean;
  braces: { open: number; close: number };
  brackets: { open: number; close: number };
  /** Code-only view with strings/comments blanked (same indices as content). */
  code?: string;
}

/**
 * Token-aware delimiter balance for source code. Strings, comments, templates,
 * and regex literals are ignored. Unsupported/unknown file types are reported
 * as unsupported so callers stay conservative instead of guessing.
 */
export function getDelimiterBalance(content: string, filePath: string): DelimiterBalance {
  const languageId = detectLanguageFromExtension(filePath);
  if (!languageId || !DELIMITER_CHECK_LANGUAGES.has(languageId)) {
    return {
      supported: false,
      braces: { open: 0, close: 0 },
      brackets: { open: 0, close: 0 },
    };
  }
  const config = getLangConfig(languageId);
  const scan = scanContent(content, config);
  const brace = scan.delimiters.get("{");
  const bracket = scan.delimiters.get("[");
  return {
    supported: true,
    braces: {
      open: brace?.open ?? 0,
      close: scan.delimiters.get("}")?.close ?? 0,
    },
    brackets: {
      open: bracket?.open ?? 0,
      close: scan.delimiters.get("]")?.close ?? 0,
    },
    code: scan.code,
  };
}

const TRUNCATION_MARKERS = [
  "// ... rest of",
  "// ... remaining",
  "# ... more",
  "# ... rest",
  "// truncated",
  "/* truncated */",
];

/**
 * Check for structural issues: placeholders, truncation, unbalanced braces.
 */
export function checkStructural(content: string, _filePath: string): StructuralCheckResult {
  const errors: string[] = [];

  // Check for placeholders (case-insensitive — phrases like "Your Code Here"
  // are commonly emitted by LLMs in mixed case)
  const lowerContent = content.toLowerCase();
  for (const p of PLACEHOLDERS) {
    if (lowerContent.includes(p.toLowerCase())) {
      errors.push(`Contains placeholder: "${p}"`);
    }
  }

  // Check for truncation markers
  for (const marker of TRUNCATION_MARKERS) {
    if (content.includes(marker)) {
      errors.push(`Appears truncated: "${marker}"`);
    }
  }

  // Check balanced braces/brackets in code context only (strings, comments,
  // templates, regex literals are ignored). Unknown language types are skipped
  // conservatively.
  const balance = getDelimiterBalance(content, _filePath);
  if (balance.supported) {
    const { open: openBraces, close: closeBraces } = balance.braces;
    if (openBraces !== closeBraces) {
      errors.push(`Unbalanced braces: ${openBraces} open, ${closeBraces} close`);
    }
    const { open: openBrackets, close: closeBrackets } = balance.brackets;
    if (openBrackets !== closeBrackets) {
      errors.push(`Unbalanced brackets: ${openBrackets} open, ${closeBrackets} close`);
    }
  }

  return { passed: errors.length === 0, errors };
}

// Format-equivalence verification lives in ./format-equivalence.js
// (re-exported above for backward compatibility).

// ─── Auto-validation pipeline ────────────────────────────────────────

/**
 * Run the full auto-validation pipeline after a write/edit.
 *
 * This is designed to be called from the write tool's result handler
 * and from the edit tool's post-edit diagnostics section.
 *
 * Returns a ValidationResult with structured diagnostics suitable for
 * feeding back to the model as part of the tool result.
 */
export async function runAutoValidation(
  filePath: string,
  content: string,
  options: AutoValidateOptions = {},
): Promise<ValidationResult> {
  const {
    cwd = process.cwd(),
    maxRetries = 3,
    enabled = true,
    oldTree,
    oldContent,
    fakeLogicEnabled,
    lintEnabled,
  } = options;

  if (!enabled) {
    return {
      passed: true,
      structural: { passed: true, errors: [] },
      diagnostics: [],
      diagnosticSource: "disabled",
      retryCount: 0,
      shouldDecompose: false,
      summary: "",
      structuralDiff: undefined,
      formatEquivalence: { equivalent: true, indentScore: 0 },
      fakeLogic: undefined,
      lintDiagnostics: [],
      lintSource: "disabled",
    };
  }

  // Get initial retry count before running validation
  const currentCount = getRetryCount(cwd, filePath);
  const absolutePath = resolve(cwd, filePath);

  // Run the structural check (may return errors)
  const structural = checkStructural(content, absolutePath);

  // Run incremental syntax validation if old tree is available
  let syntaxError: string | null = null;
  if (oldTree && oldContent) {
    try {
      // Dynamic import to avoid circular dependency
      const { validateSyntax } = await import("../ast/ast-resolver.js");
      const syntaxResult = await validateSyntax(content, filePath, oldTree, oldContent);
      if (!syntaxResult.valid) {
        syntaxError = syntaxResult.error;
      }
    } catch {
      // Syntax validation failed — continue with other checks
    }
  }

  // Run compiler/linter diagnostics against the actual candidate content
  // (not a stale on-disk original in a staged pre-write context).
  let diagnostics: Diagnostic[] = [];
  let diagnosticSource = "none";
  let diagnosticStatus: "confirmed" | "unconfirmed" | undefined;

  // Run format equivalence check
  let formatEquivalence: FormatEquivalenceResult = {
    equivalent: true,
    indentScore: 0,
  };
  try {
    formatEquivalence = await runFormatEquivalenceCheck(content, absolutePath, cwd);
  } catch {
    // Format check failed — skip silently
  }

  const languageId = detectLanguageFromExtension(filePath);
  if (languageId) {
    const compilerRunner = getCompilerForLanguage(languageId);
    if (compilerRunner) {
      try {
        const result: DiagnosticResult = await compilerRunner(absolutePath, cwd, content);
        diagnostics = result.diagnostics;
        diagnosticSource = result.source;
        diagnosticStatus = result.status;
      } catch {
        // Compiler not available or failed — skip silently
      }
    }
  }

  // Run structural diff verification if old tree is available
  let structuralDiff: StructuralDiffResult | undefined;
  if (oldTree && oldContent) {
    try {
      const { parseFile } = await import("../ast/ast-resolver.js");
      const parseResult = await parseFile(content, filePath);
      if (parseResult) {
        try {
          structuralDiff = computeStructuralDiff(oldTree, parseResult.tree, "unknown", languageId ?? undefined);
          if (hasStructuralAnomalies(structuralDiff)) {
            structuralDiff = { ...structuralDiff, passed: false };
            structural.errors.push(...structuralDiff.errors);
          }
        } finally {
          // Clean up the new tree to avoid memory leaks
          parseResult.tree.delete();
          parseResult.parser.delete();
        }
      }
    } catch {
      // Structural diff is advisory — continue with other checks
    }
  }

  // Static-check configuration is the single source of truth for fake-logic
  // and lint enablement, and carries the per-check max-findings limit.
  const staticConfig = defaultStaticCheckConfig();

  // Run fake-logic detection (stub bodies, tautological conditions, empty catches)
  const runFakeLogic = fakeLogicEnabled ?? (staticConfig.enabled && staticConfig.fakeLogic);
  let fakeLogic: FakeLogicResult | undefined;
  if (runFakeLogic) {
    try {
      fakeLogic = await checkFakeLogic(content, filePath, languageId, {
        oldContent,
        maxFindings: staticConfig.maxFindingsPerCheck,
      });
    } catch {
      // Fake-logic detection is advisory — continue with other checks
    }
  }

  // Run linter (eslint) diagnostics — always advisory, kept separate from
  // compiler diagnostics so lint findings never affect `passed`.
  const runLint = lintEnabled ?? (staticConfig.enabled && staticConfig.lint);
  let lintDiagnostics: Diagnostic[] = [];
  let lintSource = "none";
  if (runLint && languageId) {
    const linterRunner = getLinterForLanguage(languageId);
    if (linterRunner) {
      try {
        const result: DiagnosticResult = await linterRunner(absolutePath, cwd);
        lintDiagnostics = result.diagnostics;
        lintSource = result.source;
      } catch {
        // Linter not available or failed — skip silently
      }
    }
  }

  // Determine if validation passed
  const hasStructuralErrors = !structural.passed;
  const hasSyntaxErrors = syntaxError !== null;
  const hasFormatErrors = !formatEquivalence.equivalent;
  const hasCompilerErrors = diagnostics.filter((d) => d.severity === 1).length > 0;
  const hasUnconfirmedCompiler = diagnosticStatus === "unconfirmed";
  const hasStructuralDiffErrors = structuralDiff ? !structuralDiff.passed : false;
  const hasFakeLogicFindings = fakeLogic ? fakeLogic.findings.length > 0 : false;
  const passed = !hasStructuralErrors && !hasSyntaxErrors && !hasCompilerErrors && !hasUnconfirmedCompiler && !hasStructuralDiffErrors && !hasFakeLogicFindings;

  // Only increment retry count on actual failure (matches index.ts pattern)
  const retryCount = (passed || (hasUnconfirmedCompiler && !hasStructuralErrors && !hasSyntaxErrors && !hasCompilerErrors && !hasStructuralDiffErrors && !hasFakeLogicFindings))
    ? currentCount
    : incrementRetryCount(cwd, filePath);

  const shouldDecompose = retryCount >= maxRetries;

  // Build summary
  const parts: string[] = [];
  if (hasStructuralErrors) {
    parts.push(`Structural: ${structural.errors.join("; ")}`);
  }
  if (hasSyntaxErrors && syntaxError) {
    parts.push(`Syntax: ${syntaxError}`);
  }
  if (structuralDiff && !structuralDiff.passed) {
    parts.push(`Structural diff: ${structuralDiff.errors.join("; ")}`);
  }
  if (hasFormatErrors) {
    parts.push(
      `Format: indentation divergence ${(formatEquivalence.indentScore * 100).toFixed(0)}%`,
    );
  }
  if (diagnostics.length > 0 && diagnosticSource !== "none") {
    const errors = diagnostics.filter((d) => d.severity === 1);
    const warnings = diagnostics.filter((d) => d.severity === 2);
    if (errors.length > 0) {
      parts.push(`${diagnosticSource}: ${errors.length} error(s)`);
    }
    if (warnings.length > 0) {
      parts.push(`${diagnosticSource}: ${warnings.length} warning(s)`);
    }
  }
  if (hasUnconfirmedCompiler) {
    parts.push(`Compiler could not confirm candidate diagnostics (${diagnosticSource})`);
  }
  if (hasFakeLogicFindings && fakeLogic) {
    parts.push(`Fake logic: ${fakeLogic.findings.length} finding(s)`);
  }
  if (lintDiagnostics.length > 0 && lintSource !== "none") {
    parts.push(`${lintSource} (advisory): ${lintDiagnostics.length} finding(s)`);
  }
  if (shouldDecompose) {
    parts.push(`Max retries (${maxRetries}) reached — consider decomposing the task`);
  }

  const summary = passed
    ? `✓ Auto-validation passed`
    : `⚠ Auto-validation: ${parts.join("; ")}`;

  return {
    passed,
    structural,
    diagnostics,
    diagnosticSource,
    diagnosticStatus,
    retryCount,
    shouldDecompose,
    summary,
    structuralDiff,
    formatEquivalence,
    fakeLogic,
    lintDiagnostics,
    lintSource,
  };
}

/**
 * Format validation diagnostics into a model-friendly message.
 * Used to feed errors back so the model can retry with corrections.
 */
export function formatValidationFeedback(result: ValidationResult): string | null {
  const parts: string[] = [];

  if (!result.structural.passed) {
    parts.push("Structural issues:");
    for (const err of result.structural.errors) {
      parts.push(`  • ${err}`);
    }
  }

  const errors = result.diagnostics.filter((d) => d.severity === 1);
  if (errors.length > 0) {
    parts.push(`\n${result.diagnosticSource} errors (${errors.length}):`);
    for (const diag of errors.slice(0, 10)) {
      const line = diag.range?.start?.line;
      const lineStr = line !== undefined ? `line ${line + 1}` : "";
      parts.push(`  • ${lineStr}: ${diag.message}`.trim());
    }
    if (errors.length > 10) {
      parts.push(`  ... and ${errors.length - 10} more errors`);
    }
  }

  const warnings = result.diagnostics.filter((d) => d.severity === 2);
  if (warnings.length > 0) {
    parts.push(`\n${result.diagnosticSource} warnings (${warnings.length}):`);
    for (const diag of warnings.slice(0, 5)) {
      parts.push(`  • ${diag.message}`);
    }
  }

  if (result.fakeLogic && result.fakeLogic.findings.length > 0) {
    const findings = result.fakeLogic.findings;
    parts.push(`\nFake logic detected (${findings.length}):`);
    for (const finding of findings.slice(0, 10)) {
      parts.push(`  • line ${finding.line}: [${finding.rule}] ${finding.message}`);
    }
    if (findings.length > 10) {
      parts.push(`  ... and ${findings.length - 10} more`);
    }
  }

  if (result.lintDiagnostics && result.lintDiagnostics.length > 0) {
    const lintSource = result.lintSource ?? "Lint";
    const lintErrors = result.lintDiagnostics.filter((d) => d.severity === 1);
    const lintWarnings = result.lintDiagnostics.filter((d) => d.severity === 2);
    if (lintErrors.length > 0 || lintWarnings.length > 0) {
      parts.push(`\n${lintSource} (advisory, does not block):`);
      for (const diag of lintErrors.slice(0, 10)) {
        parts.push(`  • line ${diag.range.start.line + 1}: ${diag.message}`);
      }
      if (lintErrors.length > 10) {
        parts.push(`  ... and ${lintErrors.length - 10} more errors`);
      }
      for (const diag of lintWarnings.slice(0, 5)) {
        parts.push(`  • line ${diag.range.start.line + 1}: ${diag.message}`);
      }
      if (lintWarnings.length > 5) {
        parts.push(`  ... and ${lintWarnings.length - 5} more warnings`);
      }
    }
  }

  if (result.shouldDecompose) {
    parts.push("\n⚠ Max retries reached. The task may be too complex for a single edit.");
    parts.push("Consider breaking it into smaller steps:");
    parts.push("  1. Write one function/section at a time");
    parts.push("  2. Validate each section independently");
    parts.push("  3. Combine only after all sections pass validation");
  }

  if (parts.length === 0) return null;
  return parts.join("\n");
}

/**
 * Generate a decomposition suggestion when max retries are hit.
 * SmallCode pattern: decompose complex tasks into atomic steps.
 */
export function suggestDecomposition(
  originalTask: string,
  diagnostics: Diagnostic[],
): string {
  const errorMessages = diagnostics
    .filter((d) => d.severity === 1)
    .slice(0, 5)
    .map((d) => `  • ${d.message}`)
    .join("\n");

  return [
    `The task "${originalTask}" failed validation after multiple retries.`,
    "",
    "**Decomposition suggestion:**",
    "Break this into smaller, independently-validatable steps:",
    "",
    "1. Extract one function/component at a time into a separate file",
    "2. Fix errors one at a time, validating after each fix",
    "3. Rewrite the entire file section-by-section rather than patching",
    "",
    errorMessages ? `Top errors:\n${errorMessages}` : "",
    "",
    "**Recommended approach:**",
    "- Read the file fully to understand its structure",
    "- Write a corrected version of just the problematic section",
    "- Run validation on the rewritten section before integrating",
  ].filter(Boolean).join("\n");
}
