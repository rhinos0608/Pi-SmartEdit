/**
 * Regression tests for the follow-up independent review of post-patch
 * diagnostics (smartedit-diagnostic-calibration-20261223/independent).
 *
 * Goals covered here:
 *  - Token-aware delimiter/literal scanning: delimiters inside strings,
 *    comments, template literals, and regex literals are not counted;
 *    repairing a pre-existing imbalance is not flagged; pre-existing broken
 *    syntax is not re-flagged.
 *  - AST-preferred checks (@ast-grep/napi optional dependency): legal
 *    overloads, interface merging, `var` redeclaration, and scoped shadowing
 *    are quiet; genuine duplicate bindings (including both-new duplicates),
 *    malformed balanced syntax, orphaned references, and unknown calls still
 *    warn.
 *  - Property references (`obj.value`) are not orphan references of a
 *    removed `value` declaration.
 *  - Callback parameters and destructured bindings are not missing imports.
 *  - Zero-value policy: changing a value to 0 (including `return 0`) is not
 *    a warning.
 *  - Bounded fallback behavior when the AST path is unavailable.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { checkPatchCorrectness } from "../../src/verification/patch-correctness.js";
import { scanContent } from "../../src/verification/patch-correctness-scanner.js";
import {
  checkDuplicateDeclarations,
  checkOrphanedReferences,
  symbolIsReferenced,
} from "../../src/verification/patch-correctness-symbols.js";
import { getLangConfig } from "../../src/verification/patch-correctness-config.js";
import {
  isAstAvailable,
  parseTsLike,
  collectTopLevelDeclarations,
  collectReferencedIdentifiers,
  collectBoundNames,
  findMalformedBinaryOperands,
  AST_MAX_CHARS,
} from "../../src/verification/patch-correctness-ast.js";
import { runPostEditEvidencePipeline } from "../../src/verification/post-edit-evidence.js";

const REPAIR_OFF = { repair: { enabled: false, maxRetries: 0, autoRepair: false, notifyOnRetry: false } };

function warningsFor(oldContent: string, newContent: string, lang = "typescript"): string[] {
  return checkPatchCorrectness(oldContent, newContent, lang).warnings;
}

describe("scanner: token-aware delimiter and literal scanning", () => {
  const config = getLangConfig("typescript");

  it("does not count delimiters inside strings, comments, or templates", () => {
    const scanned = scanContent("const a = '}])';\n// }])\nconst t = `}])`;\n", config);
    for (const entry of scanned.delimiters.values()) {
      assert.strictEqual(entry.open, 0);
      assert.strictEqual(entry.close, 0);
    }
    assert.strictEqual(scanned.unclosedSingle, false);
    assert.strictEqual(scanned.unclosedDouble, false);
    assert.strictEqual(scanned.unclosedTemplate, false);
  });

  it("regex literals with quotes and brackets do not toggle string state", () => {
    const scanned = scanContent('const p = /["\'(){}[]]/;\n', config);
    assert.strictEqual(scanned.unclosedSingle, false);
    assert.strictEqual(scanned.unclosedDouble, false);
    for (const entry of scanned.delimiters.values()) {
      assert.strictEqual(entry.open, 0);
      assert.strictEqual(entry.close, 0);
    }
  });

  it("treats division as division, not regex", () => {
    const scanned = scanContent("const x = a / b / c;\n", config);
    assert.strictEqual(scanned.unclosedDouble, false);
    assert.strictEqual(scanned.unclosedSingle, false);
  });

  it("counts braces inside template interpolations as real code", () => {
    const scanned = scanContent("const t = `a${ {b: 1} }c`;\n", config);
    const open = scanned.delimiters.get("{")?.open ?? 0;
    const close = scanned.delimiters.get("}")?.close ?? 0;
    assert.strictEqual(open, 1);
    assert.strictEqual(close, 1);
  });

  it("flags unterminated literals at EOF", () => {
    assert.strictEqual(scanContent("const s = 'abc\n", config).unclosedSingle, true);
    assert.strictEqual(scanContent("const s = \"abc\n", config).unclosedDouble, true);
    assert.strictEqual(scanContent("const t = `abc\n", config).unclosedTemplate, true);
  });

  it("blanks non-code regions in the code view", () => {
    const scanned = scanContent("// don't\nconst s = 'x';\n", config);
    assert.ok(!scanned.code.includes("don't"));
    assert.ok(!scanned.code.includes("'x'"));
    assert.strictEqual(scanned.code.split("\n").length, 3);
  });
});

describe("facade: noise cases stay quiet", () => {
  it("comment with delimiters and apostrophes is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export const n = 1;\n", "export const n = 1;\n// } ] ) don't\n"),
      [],
    );
  });

  it("string containing delimiters is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export const n = 'okay';\n", "export const n = '}' ;\n"),
      [],
    );
  });

  it("regex with quotes and brackets is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export const p = /a/;\n", 'export const p = /["\']/;\n'),
      [],
    );
  });

  it("multiline template with braces and quotes is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export const t = `hi`;\n", "export const t = `hi } ' \nworld`;\n"),
      [],
    );
  });

  it("repairing a pre-existing imbalance is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export function f() { return 1;\n", "export function f() { return 1; }\n"),
      [],
    );
  });

  it("pre-existing broken syntax unchanged by the edit is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export function bad( {\nexport const n=1;\n", "export function bad( {\nexport const n=2;\n"),
      [],
    );
  });

  it("legal overload addition is quiet", () => {
    assert.deepStrictEqual(
      warningsFor(
        "function f(x: string): string { return x; }\n",
        "function f(x: string): string;\nfunction f(x: string): string { return x; }\n",
      ),
      [],
    );
  });

  it("interface declaration merging is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("interface T { a: string }\n", "interface T { a: string }\ninterface T { b: number }\n"),
      [],
    );
  });

  it("var redeclaration is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("var v = 1;\n", "var v = 1;\nvar v = 2;\n"),
      [],
    );
  });

  it("property name matching a removed declaration is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("const value = 1;\nconst object = {value};\n", "const object = {value: 1};\nconsole.log(object.value);\n"),
      [],
    );
  });

  it("renaming a local (def and uses together) is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("function foo(){return 1;}\nfoo();\n", "function bar(){return 1;}\nbar();\n"),
      [],
    );
  });

  it("changing a value to 0 is not a placeholder warning", () => {
    assert.deepStrictEqual(
      warningsFor("export function count() { return 1; }\n", "export function count() { return 0; }\n"),
      [],
    );
  });

  it("callback parameter invocation is not a missing import", () => {
    assert.deepStrictEqual(
      warningsFor("export function f(cb: () => void) { }\n", "export function f(cb: () => void) { cb(); }\n"),
      [],
    );
  });

  it("destructured binding invocation is not a missing import", () => {
    assert.deepStrictEqual(
      warningsFor("export const data = { f: () => 1 };\n", "export const data = { f: () => 1 };\nconst { f } = data; f();\n"),
      [],
    );
  });

  it("adding an unused valid binding is quiet", () => {
    assert.deepStrictEqual(
      warningsFor("export const x=1;\n", "export const x=1;\nconst y=2;\n"),
      [],
    );
  });
});

describe("facade: genuine defects still warn (recall)", () => {
  it("introduced missing brace warns via unbalancedDelimiters", () => {
    const r = checkPatchCorrectness(
      "export function f() { return 1; }\n",
      "export function f() { return 1;\n",
      "typescript",
    );
    assert.strictEqual(r.checks.unbalancedDelimiters.passed, false);
  });

  it("introduced unclosed quote warns via syntaxSanity", () => {
    const r = checkPatchCorrectness(
      "export const s = 'text';\n",
      "export const s = 'text;\n",
      "typescript",
    );
    assert.strictEqual(r.checks.syntaxSanity.passed, false);
    assert.match(r.checks.syntaxSanity.details, /Unclosed string literals/);
  });

  it("malformed balanced expression warns via parser detection", () => {
    const r = checkPatchCorrectness(
      "export const n = 1;\n",
      "export const n = (1 + );\n",
      "typescript",
    );
    assert.strictEqual(r.checks.syntaxSanity.passed, false);
  });

  it("new duplicate const binding warns", () => {
    const r = checkPatchCorrectness("const x=1;\n", "const x=1;\nconst x=2;\n", "typescript");
    assert.strictEqual(r.checks.duplicateDeclarations.passed, false);
    assert.match(r.checks.duplicateDeclarations.details, /x/);
  });

  it("duplicate binding where both declarations are new warns", () => {
    const r = checkPatchCorrectness("export const y=1;\n", "export const y=1;\nconst z=1;\nconst z=2;\n", "typescript");
    assert.strictEqual(r.checks.duplicateDeclarations.passed, false);
    assert.match(r.checks.duplicateDeclarations.details, /z/);
  });

  it("removed callable still used warns via orphanedReferences", () => {
    const r = checkPatchCorrectness(
      "function foo(){return 1;}\nfoo();\n",
      "foo();\n",
      "typescript",
    );
    assert.strictEqual(r.checks.orphanedReferences.passed, false);
    assert.match(r.checks.orphanedReferences.details, /foo/);
  });

  it("introduced unknown call warns via importConsistency", () => {
    const r = checkPatchCorrectness(
      "export function f(){ return 1; }\n",
      "export function f(){ return missingFunction(); }\n",
      "typescript",
    );
    assert.strictEqual(r.checks.importConsistency.passed, false);
    assert.match(r.checks.importConsistency.details, /missingFunction/);
  });
});

describe("AST module: availability, scoring, references", () => {
  it("reports availability and a bounded size cap", () => {
    assert.strictEqual(typeof isAstAvailable(), "boolean");
    assert.ok(AST_MAX_CHARS > 0);
  });

  it("scoring: var and interfaces are non-strict; function bodies are strict", () => {
    if (!isAstAvailable()) return; // bounded fallback exercised in the next suite
    const root = parseTsLike(
      "var a = 1;\nvar a = 2;\ninterface I { x: number }\ninterface I { y: number }\nfunction f(x: string): string;\nfunction f(x: string): string { return x; }\n",
      "typescript",
    );
    assert.ok(root);
    const decls = collectTopLevelDeclarations(root as NonNullable<typeof root>);
    assert.strictEqual(decls.get("a")?.score, 0);
    assert.strictEqual(decls.get("I")?.score, 0);
    assert.strictEqual(decls.get("f")?.score, 1); // one implementation only
  });

  it("referenced identifiers exclude property access and declaration positions", () => {
    if (!isAstAvailable()) return;
    const root = parseTsLike("const object = {value: 1};\nconsole.log(object.value);\nconst { other } = object;\n", "typescript");
    assert.ok(root);
    const refs = collectReferencedIdentifiers(root as NonNullable<typeof root>);
    assert.ok(!refs.has("value"), "property identifiers are not references");
    assert.ok(refs.has("object"), "member-expression base is a reference");
    assert.ok(refs.has("console"));
    assert.ok(!refs.has("other"), "destructuring pattern position is not a use");
  });

  it("bound names include parameters and destructured bindings", () => {
    if (!isAstAvailable()) return;
    const root = parseTsLike("export function f(cb: () => void) { cb(); }\nconst { g } = {};\n", "typescript");
    assert.ok(root);
    const names = collectBoundNames(root as NonNullable<typeof root>);
    assert.ok(names.has("cb"));
    assert.ok(names.has("g"));
  });

  it("malformed binary operands are detected in recovered trees", () => {
    if (!isAstAvailable()) return;
    const root = parseTsLike("const n = (1 + );\n", "typescript");
    assert.ok(root);
    assert.ok(findMalformedBinaryOperands(root as NonNullable<typeof root>).length > 0);
  });

  it("parse returns null beyond the size cap", () => {
    if (!isAstAvailable()) return;
    const big = "x".repeat(AST_MAX_CHARS + 10);
    assert.strictEqual(parseTsLike(big, "typescript"), null);
  });
});

describe("bounded fallback (no AST input): regex-path guarantees", () => {
  const config = getLangConfig("typescript");

  it("member access is not a reference of a removed name (regex path)", () => {
    assert.strictEqual(symbolIsReferenced("console.log(obj.value);", "value"), false);
    assert.strictEqual(symbolIsReferenced("obj?.value;", "value"), false);
    assert.strictEqual(symbolIsReferenced("value();", "value"), true);
  });

  it("orphan check regex path: removed function with member-only mentions is quiet", () => {
    const r = checkOrphanedReferences(
      "function helper(){ return 1; }\n",
      "console.log(obj.helper);\n",
      config,
    );
    assert.strictEqual(r.passed, true);
  });

  it("duplicate regex path does not flag interface merges", () => {
    const r = checkDuplicateDeclarations(
      "interface T { a: string }\n",
      "interface T { a: string }\ninterface T { b: number }\n",
      config,
    );
    assert.strictEqual(r.passed, true);
  });
});

describe("pipeline: real post-edit pipeline surfaces new syntax defects", () => {
  it("introduced unclosed quote produces a patch-correctness note", async () => {
    const dir = mkdtempSync(join(tmpdir(), "followup-regress-"));
    try {
      const path = join(dir, "src", "broken.ts");
      mkdirSync(dirname(path), { recursive: true });
      const oldContent = "export const message = 'ok';\n";
      writeFileSync(path, "export const message = 'ok;\n", "utf-8");
      const result = await runPostEditEvidencePipeline({
        cwd: dir,
        path,
        content: "export const message = 'ok;\n",
        oldContent,
        languageId: "typescript",
        matchSpans: [{ startIndex: 0, endIndex: oldContent.length }],
        editedPaths: [path],
        lspManager: null,
        config: REPAIR_OFF,
      });
      const correctnessNotes = result.notes.filter((n) => n.includes("[patch-correctness]"));
      assert.ok(
        correctnessNotes.some((n) => n.includes("syntaxSanity")),
        `expected a syntaxSanity note, got: ${JSON.stringify(result.notes)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clean comment edit produces no patch-correctness note", async () => {
    const dir = mkdtempSync(join(tmpdir(), "followup-regress-"));
    try {
      const path = join(dir, "src", "clean.ts");
      mkdirSync(dirname(path), { recursive: true });
      const oldContent = "export const n = 1;\n";
      writeFileSync(path, "export const n = 1;\n// don't touch } ] )\n", "utf-8");
      const result = await runPostEditEvidencePipeline({
        cwd: dir,
        path,
        content: "export const n = 1;\n// don't touch } ] )\n",
        oldContent,
        languageId: "typescript",
        matchSpans: [{ startIndex: 0, endIndex: oldContent.length }],
        editedPaths: [path],
        lspManager: null,
        config: REPAIR_OFF,
      });
      assert.deepStrictEqual(
        result.notes.filter((n) => n.includes("[patch-correctness]")),
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});