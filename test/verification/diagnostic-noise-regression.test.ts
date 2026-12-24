/**
 * Regression tests for post-patch diagnostic noise calibration
 * (smartedit-diagnostic-calibration-20261223).
 *
 * Session-evidence-driven fixes:
 *  - Anonymous `<range ...>` traceability targets are structurally unmatchable
 *    by name → recorded not-applicable instead of guaranteed "missing" noise.
 *  - Comment stripping before unclosed-string / call / import heuristics so
 *    apostrophes in prose ("don't") stop producing false syntax warnings.
 *  - Member-expression calls (`obj.method()`) are not missing imports.
 *  - Duplicate-declaration check is top-level only (scoped shadowing is legal).
 *  - Plain "was changed in commit X" history notes suppressed (risky-only);
 *    concurrency advisory suppressed for anonymous targets.
 *
 * True positives are preserved: unclosed strings, unbalanced delimiters,
 * orphaned references, top-level duplicates, missing imports, real provider
 * diagnostics, risky-history warnings.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { checkPatchCorrectness } from "../../src/verification/patch-correctness.js";
import { stripComments, findUnclosedStrings, checkSyntaxSanity } from "../../src/verification/patch-correctness-lexical.js";
import { extractFunctionCalls, countTopLevelDeclarations } from "../../src/verification/patch-correctness-symbols.js";
import { getLangConfig } from "../../src/verification/patch-correctness-config.js";
import { analyzeTraceability } from "../../src/verification/traceability.js";
import { defaultTraceabilityConfig } from "../../src/verification/config.js";
import { runPostEditEvidencePipeline } from "../../src/verification/post-edit-evidence.js";
import type { ChangedTarget } from "../../src/verification/types.js";

const REPAIR_OFF = { repair: { enabled: false, maxRetries: 0, autoRepair: false, notifyOnRetry: false } };

function tempWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "noise-regress-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return dir;
}

function lineSpans(content: string, lines: number[]): Array<{ startIndex: number; endIndex: number }> {
  const offsets = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === "\n") offsets.push(i + 1);
  return lines.map((line) => ({
    startIndex: offsets[Math.min(line - 1, offsets.length - 1)] ?? 0,
    endIndex: Math.min((offsets[Math.min(line, offsets.length - 1)] ?? content.length) - 1, content.length),
  }));
}

describe("stripComments", () => {
  it("removes line and block comments but preserves strings", () => {
    const config = getLangConfig("typescript");
    const content = `// don't touch this\nconst url = "https://example.com"; /* don't either */\nconst s = 'ok';\n`;
    const stripped = stripComments(content, config);
    assert.ok(!stripped.includes("don't touch"), "line comment should be stripped");
    assert.ok(!/\/\*[^*]*\*\//.test(stripped) || !stripped.includes("don't either"), "block comment should be stripped");
    assert.ok(stripped.includes('"https://example.com"'), "string with // must survive");
    assert.ok(stripped.includes("'ok'"), "single-quoted string must survive");
    assert.strictEqual(stripped.split("\n").length, content.split("\n").length, "line count preserved");
  });

  it("returns content unchanged when language has no comment tokens", () => {
    const config = getLangConfig("markdown-unknown");
    const content = "// not a comment here\n";
    assert.strictEqual(stripComments(content, config), content);
  });

  it("handles python line comments", () => {
    const config = getLangConfig("python");
    const stripped = stripComments("# don't panic\nvalue = 1\n", config);
    assert.ok(!stripped.includes("don't"));
    assert.ok(stripped.includes("value = 1"));
  });
});

describe("syntax sanity: comment apostrophes are not unclosed strings", () => {
  it("passes for JS file whose comment contains an apostrophe", () => {
    const config = getLangConfig("javascript");
    const result = checkSyntaxSanity("// don't stress\nexport const x = 1;\n", config);
    assert.strictEqual(result.passed, true);
  });

  it("passes for apostrophe inside a template literal", () => {
    const config = getLangConfig("typescript");
    const result = checkSyntaxSanity("const t = `don't stress`;\n", config);
    assert.strictEqual(result.passed, true);
  });

  it("still flags a genuinely unclosed string", () => {
    const config = getLangConfig("typescript");
    const result = checkSyntaxSanity("const a = \"oops;\n", config);
    assert.strictEqual(result.passed, false);
    assert.match(result.details, /Unclosed string literals/);
  });

  it("still flags an odd backtick template", () => {
    const config = getLangConfig("typescript");
    const result = checkSyntaxSanity("const t = `open template\n", config);
    assert.strictEqual(result.passed, false);
    assert.match(result.details, /Unclosed template literal/);
  });

  it("findUnclosedStrings ignores quotes inside templates", () => {
    assert.deepStrictEqual(findUnclosedStrings("const t = `it's fine`;"), []);
    assert.deepStrictEqual(findUnclosedStrings("const s = 'abc;"), ["single-quoted (')"]);
  });
});

describe("import consistency: member calls are not missing imports", () => {
  it("extractFunctionCalls excludes member-expression method names", () => {
    const calls = extractFunctionCalls("str.toLowerCase(); chain?.trim(); computeTotal(x);", "typescript");
    assert.ok(!calls.has("toLowerCase"));
    assert.ok(!calls.has("trim"));
    assert.ok(calls.has("computeTotal"));
  });

  it("passes when the only new call is a method call", () => {
    const oldContent = "export function normalize(input: string): string {\n  return input;\n}\n";
    const newContent = "export function normalize(input: string): string {\n  return input.toLowerCase();\n}\n";
    const r = checkPatchCorrectness(oldContent, newContent, "typescript");
    assert.strictEqual(r.checks.importConsistency.passed, true);
  });

  it("still flags a genuinely unimported call", () => {
    const oldContent = "export function identity<T>(v: T): T {\n  return v;\n}\n";
    const newContent = "export function identity<T>(v: T): T {\n  return v;\n}\n\nexport function summarize(v: number[]): number {\n  return computeTotal(v);\n}\n";
    const r = checkPatchCorrectness(oldContent, newContent, "typescript");
    assert.strictEqual(r.checks.importConsistency.passed, false);
    assert.match(r.checks.importConsistency.details, /computeTotal/);
  });
});

describe("duplicate declarations: top-level only", () => {
  it("countTopLevelDeclarations ignores indented (scoped) declarations", () => {
    const counts = countTopLevelDeclarations("const a = 1;\nfunction f() {\n  const a = 2;\n  return a;\n}\n");
    assert.strictEqual(counts.get("a"), 1);
  });

  it("passes for legitimate scoped shadowing", () => {
    const oldContent = "export function first(): number[] {\n  const rows = [1];\n  return rows;\n}\n";
    const newContent = "export function first(): number[] {\n  const rows = [1];\n  return rows;\n}\n\nexport function second(): number[] {\n  const rows = [2];\n  return rows;\n}\n";
    const r = checkPatchCorrectness(oldContent, newContent, "typescript");
    assert.strictEqual(r.checks.duplicateDeclarations.passed, true);
  });

  it("still flags top-level redeclaration", () => {
    const oldContent = "export const limit = 10;\n";
    const newContent = "export const limit = 10;\n\nexport const limit = 5;\n";
    const r = checkPatchCorrectness(oldContent, newContent, "typescript");
    assert.strictEqual(r.checks.duplicateDeclarations.passed, false);
    assert.match(r.checks.duplicateDeclarations.details, /limit/);
  });

  it("still flags top-level function redeclaration (existing behavior)", () => {
    const oldContent = "function foo() {\n  return 1;\n}\n";
    const newContent = "function foo() {\n  return 1;\n}\nfunction foo() {\n  return 2;\n}\n";
    const r = checkPatchCorrectness(oldContent, newContent, "typescript");
    assert.strictEqual(r.checks.duplicateDeclarations.passed, false);
    assert.match(r.checks.duplicateDeclarations.details, /foo/);
  });
});

describe("traceability: anonymous range targets are not-applicable", () => {
  it("records anonymous targets as not-applicable with full coverage", async () => {
    const dir = tempWorkspace({ "src/a.ts": "export const a = 1;\n" });
    try {
      const target: ChangedTarget = {
        path: join(dir, "src/a.ts"),
        languageId: "typescript",
        kind: "unknown",
        name: "<range 1:1>",
        lineRange: { startLine: 1, endLine: 1 },
        byteRange: { startIndex: 0, endIndex: 10 },
        editKind: "logic",
        concurrencySignals: [],
      };
      const result = await analyzeTraceability({
        cwd: dir,
        path: target.path,
        content: "export const a = 1;\n",
        changedTargets: [target],
        editedPaths: [target.path],
        lspManager: null,
        config: defaultTraceabilityConfig(),
      });
      assert.strictEqual(result.coveragePercent, 100);
      assert.strictEqual(result.targets[0].status, "not-applicable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pipeline: noise suppression with real fixtures", () => {
  it("comment-only edit with apostrophe produces no notes", async () => {
    const dir = tempWorkspace({
      "src/loader.ts": "// NOTE: configure the loader below\nexport function load(path: string): number {\n  return path.length;\n}\n",
    });
    try {
      const newContent = "// NOTE: don't forget to configure the loader below\nexport function load(path: string): number {\n  return path.length;\n}\n";
      const result = await runPostEditEvidencePipeline({
        cwd: dir,
        path: join(dir, "src/loader.ts"),
        content: newContent,
        oldContent: "// NOTE: configure the loader below\nexport function load(path: string): number {\n  return path.length;\n}\n",
        languageId: "typescript",
        matchSpans: lineSpans(newContent, [1]),
        editedPaths: [join(dir, "src/loader.ts")],
        lspManager: null,
        config: REPAIR_OFF,
      });
      assert.deepStrictEqual(result.notes, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("anonymous concurrency targets keep evidence but emit no advisory note", async () => {
    const dir = tempWorkspace({ "src/async.ts": "export const seed = 1;\n" });
    try {
      const newContent = "const promise = Promise.resolve(1);\nconst value = await promise;\n";
      const result = await runPostEditEvidencePipeline({
        cwd: dir,
        path: join(dir, "src/async.ts"),
        content: newContent,
        oldContent: "export const seed = 1;\n",
        languageId: "typescript",
        matchSpans: lineSpans(newContent, [2]),
        editedPaths: [join(dir, "src/async.ts")],
        lspManager: null,
        config: REPAIR_OFF,
      });
      const concurrencyNotes = result.notes.filter((n) => n.includes("Concurrency"));
      assert.strictEqual(concurrencyNotes.length, 0, "anonymous targets must not emit unactionable concurrency notes");
      assert.ok(result.details.concurrency.length > 0, "concurrency evidence must still be recorded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plain history commits emit no note; risky commits still do", async () => {
    const dir = mkdtempSync(join(tmpdir(), "noise-regress-git-"));
    try {
      execSync("git init", { cwd: dir, stdio: "pipe" });
      execSync("git config user.name test", { cwd: dir, stdio: "pipe" });
      execSync("git config user.email test@test.com", { cwd: dir, stdio: "pipe" });
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/service.ts"), "export function processOrder(items: number[]): number[] {\n  return items.slice();\n}\n", "utf-8");
      execSync("git add -A", { cwd: dir, stdio: "pipe" });
      spawnSync("git", ["commit", "-m", "chore: initial structure"], { cwd: dir, stdio: "pipe" });

      const path = join(dir, "src/service.ts");
      const newContent = "export function processOrder(items: number[]): number[] {\n  return items.slice().reverse();\n}\n";
      writeFileSync(path, newContent, "utf-8");

      const result = await runPostEditEvidencePipeline({
        cwd: dir,
        path,
        content: newContent,
        oldContent: "export function processOrder(items: number[]): number[] {\n  return items.slice();\n}\n",
        languageId: "typescript",
        matchSpans: lineSpans(newContent, [2]),
        editedPaths: [path],
        lspManager: null,
        config: REPAIR_OFF,
      });
      const historyNotes = result.notes.filter((n) => n.includes("History"));
      assert.strictEqual(historyNotes.length, 0, "plain recency history must not produce notes");
      assert.ok(result.details.history.length > 0, "history evidence must still be recorded");

      // Risky commit → actionable note survives
      writeFileSync(path, newContent + "\n// touched\n", "utf-8");
      execSync("git add -A", { cwd: dir, stdio: "pipe" });
      spawnSync("git", ["commit", "-m", "fix: correct ordering edge case"], { cwd: dir, stdio: "pipe" });

      const result2 = await runPostEditEvidencePipeline({
        cwd: dir,
        path,
        content: newContent,
        oldContent: "export function processOrder(items: number[]): number[] {\n  return items.slice();\n}\n",
        languageId: "typescript",
        matchSpans: lineSpans(newContent, [2]),
        editedPaths: [path],
        lspManager: null,
        config: REPAIR_OFF,
      });
      const riskyNotes = result2.notes.filter((n) => n.includes("⚠ History"));
      assert.ok(riskyNotes.length > 0, "risky-commit history warning must survive");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});