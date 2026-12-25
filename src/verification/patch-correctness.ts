/**
 * Lightweight static analysis pre-verification that catches common edit errors
 * before running expensive LSP diagnostics. Runs as a pre-filter in the
 * evidence pipeline.
 *
 * All checks are O(n) single-pass where possible. Never throws — returns
 * a safe default on any error.
 *
 * For TS-like languages within the AST size cap, an optional tree-sitter
 * pass (@ast-grep/napi, optional dependency) supplies parser-derived syntax
 * findings and authoritative top-level declaration/reference analysis;
 * beyond the cap or when the dependency is unavailable, the bounded
 * scanner/regex heuristics apply.
 *
 * Facade: owns checkPatchCorrectness, warning order, result assembly, and
 * the never-throw fallback. Family logic lives in sibling modules.
 */
import { getLangConfig, STANDARD_DELIMITERS } from "./patch-correctness-config.js";
import {
  checkUnbalancedDelimiters,
  checkSyntaxSanity,
} from "./patch-correctness-lexical.js";
import {
  checkDuplicateDeclarations,
  checkOrphanedReferences,
  checkImportConsistency,
} from "./patch-correctness-symbols.js";
import { checkZeroValuePlaceholders } from "./patch-correctness-placeholders.js";
import { scanContent } from "./patch-correctness-scanner.js";
import {
  isTsLike,
  parseTsLike,
  collectTopLevelDeclarations,
  countParserSyntaxErrors,
  findParserSyntaxErrors,
  findMalformedBinaryOperands,
  type TsNode,
  type TopLevelDeclInfo,
} from "./patch-correctness-ast.js";

/**
 * Cheap trigger for the malformed-expression AST confirmation: a binary
 * operator immediately followed by a closer can only occur in malformed code
 * (valid operands are never empty). Tested against the code-only view so
 * strings/comments/regex cannot trigger it.
 */
const MALFORMED_OPERATOR_TRIGGER_RE = /[+\-*\/%]\s*[)\]]/;

// ─── Exported types ──────────────────────────────────────────────────

export interface PatchCorrectnessResult {
  passed: boolean;
  warnings: string[];
  checks: {
    unbalancedDelimiters: { passed: boolean; details: string };
    duplicateDeclarations: { passed: boolean; details: string };
    orphanedReferences: { passed: boolean; details: string };
    importConsistency: { passed: boolean; details: string };
    syntaxSanity: { passed: boolean; details: string };
    zeroValuePlaceholders: { passed: boolean; details: string };
  };
}

// ─── Public entry point ──────────────────────────────────────────────

/**
 * Run all patch correctness checks on an edit.
 *
 * Safe to call at any point — never throws. On error, returns a
 * passed=true result so the edit pipeline is not blocked.
 *
 * @param oldContent Pre-edit file content
 * @param newContent Post-edit file content
 * @param languageId Language identifier for language-specific checks
 * @param changedSymbols Names of symbols changed by the edit (from AST resolution)
 * @returns PatchCorrectnessResult with pass/fail and warnings
 */
export function checkPatchCorrectness(
  oldContent: string,
  newContent: string,
  languageId: string,
  changedSymbols?: string[],
): PatchCorrectnessResult {
  try {
    // Markdown/text is prose, not a programming grammar: apostrophes, fenced
    // snippets and unmatched punctuation are legal. Provider diagnostics remain
    // available independently; do not run generic code heuristics on prose.
    if (["markdown", "plaintext", "text"].includes(languageId.toLowerCase())) {
      return safePass("Code heuristics not applicable to prose");
    }
    const config = getLangConfig(languageId);
    const warnings: string[] = [];

    // Token-aware scan (comments/strings/templates/regex aware) — shared by
    // the delimiter, syntax, and import/call checks.
    const oldScan = scanContent(oldContent, config);
    const newScan = scanContent(newContent, config);

    // Optional AST analysis for TS-like languages within the size cap.
    let astRootNew: TsNode | null = null;
    let astRootOld: TsNode | null = null;
    let astOld: Map<string, TopLevelDeclInfo> | undefined = undefined;
    let astNew: Map<string, TopLevelDeclInfo> | undefined = undefined;

    // Structural breakage signal: an edit that worsens delimiter balance
    // leaves the tree with unrecovered/nested declarations, making
    // declaration/reference analysis unreliable. The unbalanced-delimiters
    // check surfaces the problem directly in that case.
    let structureWorsened = false;
    for (const pair of STANDARD_DELIMITERS) {
      const oldImb =
        (oldScan.delimiters.get(pair.open)?.open ?? 0) -
        (oldScan.delimiters.get(pair.close)?.close ?? 0);
      const newImb =
        (newScan.delimiters.get(pair.open)?.open ?? 0) -
        (newScan.delimiters.get(pair.close)?.close ?? 0);
      if (Math.abs(newImb) > Math.abs(oldImb)) {
        structureWorsened = true;
        break;
      }
    }

    if (isTsLike(languageId) && !structureWorsened) {
      astRootNew = parseTsLike(newContent, languageId);
      astRootOld = parseTsLike(oldContent, languageId);
      if (astRootNew) astNew = collectTopLevelDeclarations(astRootNew);
      if (astRootOld) astOld = collectTopLevelDeclarations(astRootOld);
    }

    // Parser-derived syntax findings (only when the AST path is active).
    // ERROR-node findings are gated on the count growing vs the pre-edit
    // content so pre-existing broken syntax is not re-flagged as noise.
    const parserIssues: string[] = [];
    let parserClean = true;
    if (astRootNew) {
      const errNew = countParserSyntaxErrors(astRootNew);
      const errOld = astRootOld ? countParserSyntaxErrors(astRootOld) : 0;
      if (errNew > errOld) {
        parserIssues.push(...findParserSyntaxErrors(astRootNew));
      }
      if (MALFORMED_OPERATOR_TRIGGER_RE.test(newScan.code)) {
        parserIssues.push(...findMalformedBinaryOperands(astRootNew));
      }
      // Declaration/reference analysis is only reliable on a clean tree:
      // tree-sitter error recovery can drop or nest declarations, which would
      // produce misleading duplicate/orphan findings. When the post-edit tree
      // has parser errors, the syntax check above already surfaces the problem.
      parserClean = errNew === 0;
      if (!parserClean) {
        astOld = undefined;
        astNew = undefined;
      }
    }

    const checkUnbalanced = checkUnbalancedDelimiters(oldContent, newContent, config, { oldScan, newScan });
    const checkDuplicate = checkDuplicateDeclarations(oldContent, newContent, config, changedSymbols, astOld, astNew);
    const checkOrphaned = checkOrphanedReferences(oldContent, newContent, config, changedSymbols, astOld, astNew, astRootNew ?? undefined);
    const checkImports = checkImportConsistency(oldContent, newContent, languageId, config, { oldScan, newScan }, parserClean ? astRootNew ?? undefined : undefined);
    const checkSyntax = checkSyntaxSanity(newContent, config, { scanned: newScan, parserIssues });
    const checkZeroValues = checkZeroValuePlaceholders(oldContent, newContent, config);

    const checks = {
      unbalancedDelimiters: checkUnbalanced,
      duplicateDeclarations: checkDuplicate,
      orphanedReferences: checkOrphaned,
      importConsistency: checkImports,
      syntaxSanity: checkSyntax,
      zeroValuePlaceholders: checkZeroValues,
    };

    for (const [name, result] of Object.entries(checks)) {
      if (!result.passed) {
        warnings.push(`[${name}] ${result.details}`);
      }
    }

    return {
      passed: warnings.length === 0,
      warnings,
      checks,
    };
  } catch {
    // Never throw — return safe default on any error
    return safePass();
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

/**
 * Safe default returned on any error.
 */
function safePass(detail = "Check skipped due to error"): PatchCorrectnessResult {
  return {
    passed: true,
    warnings: [],
    checks: {
      unbalancedDelimiters: { passed: true, details: detail },
      duplicateDeclarations: { passed: true, details: detail },
      orphanedReferences: { passed: true, details: detail },
      importConsistency: { passed: true, details: detail },
      syntaxSanity: { passed: true, details: detail },
      zeroValuePlaceholders: { passed: true, details: detail },
    },
  };
}
