/**
 * Zero-value placeholder detection for patch correctness.
 *
 * Historical heuristic: `return 0` or `= 0` in new/changed code was treated
 * as a stub placeholder. The follow-up calibration (independent panel,
 * case "zero value intentional") established that changing a valid numeric
 * value to 0 — including `return 0` — is NOT evidence of incomplete code.
 * The heuristic is therefore disabled; the check remains in the facade for
 * result-shape stability and reports this policy explicitly.
 */
import type { LangConfig } from "./patch-correctness-config.js";
import type { PatchCheck } from "./patch-correctness-lexical.js";

/**
 * Zero-value placeholder check — disabled by policy.
 *
 * "return 0" / "= 0" is not evidence of incomplete code; a legitimate count
 * or value change to zero must not produce a warning merely because the
 * number changed. Kept as a pass-through so the facade result shape is
 * stable; genuine incompleteness is the job of syntax/AST checks and the
 * provider (compiler/LSP) diagnostics.
 */
export function checkZeroValuePlaceholders(
  _oldContent: string,
  _newContent: string,
  _config: LangConfig,
): PatchCheck {
  return {
    passed: true,
    details:
      "Zero-value placeholder heuristic disabled: changing a value to 0 is not treated as evidence of incomplete code",
  };
}