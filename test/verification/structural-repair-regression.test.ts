/**
 * Regressions for destructive false-positive structural repair.
 *
 * Covers:
 *  - token-aware structural diagnostics for Python/JSON/C-style literals & comments
 *  - preservation of real malformed-code diagnostics
 *  - conservative handling of unknown file types
 *  - safe delimiter repair accepted only after actual candidate validation
 *  - staged in-memory candidate vs on-disk original compiler validation
 *  - repeated repair idempotence and no unwanted mutation
 */
import assert from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";

import {
  checkStructural,
  resetRetryCounts,
  runAutoValidation,
} from "../../src/verification/auto-validate";
import { autoRepair, runRepairLoop } from "../../src/verification/repair-loop";

function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "structural-repair-regression-"));
}

beforeEach(() => {
  resetRetryCounts();
});

describe("checkStructural language-aware delimiter balance", () => {
  it("ignores unmatched braces/brackets in valid Python strings, bytes, triple-quoted strings, and comments", () => {
    const content = [
      "def test_corruption():",
      '    broken = "{corrupt"',
      "    torn = b'{\"type\":\"batch\"'",
      "    brackets = \"[unclosed\"",
      '    triple = """doc { and [ still text"""',
      "    # comment with { } [ ] and an apostrophe don't",
      "    return broken and torn and brackets and triple",
      "",
    ].join("\n");
    const result = checkStructural(content, "/tmp/test_corrupt.py");
    assert.strictEqual(result.passed, true, result.errors.join("; "));
    assert.deepStrictEqual(result.errors, []);
  });

  it("ignores literal braces in JSON strings but still flags malformed JSON", () => {
    const valid = '{"a": "{{{", "b": "]]]", "c": "}"}\n';
    assert.strictEqual(checkStructural(valid, "/tmp/data.json").passed, true);

    const malformed = '{"a": "ok"\n';
    const result = checkStructural(malformed, "/tmp/data.json");
    assert.strictEqual(result.passed, false);
    assert.ok(result.errors.some((e) => e.includes("Unbalanced braces")));
  });

  it("ignores C-style strings/comments/templates while preserving real malformed syntax", () => {
    const valid = [
      'export const obj = {',
      '  s: "{{{",',
      "  t: ']]]',",
      "  u: `{{ template }}`,",
      "  arr: [1, 2],",
      "};",
      "/* { [ unmatched in comment */",
      "// ] } unmatched in line comment",
      "",
    ].join("\n");
    const ok = checkStructural(valid, "/tmp/valid.ts");
    assert.strictEqual(ok.passed, true, ok.errors.join("; "));

    const missingBrace = checkStructural("function broken() {\n  return 1;\n", "/tmp/broken.ts");
    assert.strictEqual(missingBrace.passed, false);
    assert.ok(missingBrace.errors.some((e) => e.includes("Unbalanced braces")));

    const missingBracket = checkStructural("const arr = [1, 2, [3, 4];\n", "/tmp/broken.ts");
    assert.strictEqual(missingBracket.passed, false);
    assert.ok(missingBracket.errors.some((e) => e.includes("Unbalanced brackets")));

    const malformedPython = checkStructural("def f():\n    x = {\n", "/tmp/broken.py");
    assert.strictEqual(malformedPython.passed, false);
    assert.ok(malformedPython.errors.some((e) => e.includes("Unbalanced braces")));
  });

  it("is conservative for unknown file types (no heuristic delimiter errors)", () => {
    const result = checkStructural("notes mention { and [ without closers\n", "/tmp/notes.txt");
    assert.strictEqual(result.passed, true);
    assert.ok(!result.errors.some((e) => e.includes("Unbalanced")));
  });
});

describe("autoRepair delimiter safety", () => {
  it("does not mutate valid Python containing unmatched literal braces (repro)", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "test_corrupt.py");
    const old = "def test_corruption():\n    assert True\n";
    const raw = [
      "def test_corruption():",
      '    broken = "{corrupt"',
      "    torn = b'{\"type\":\"batch\"'",
      "    assert broken and torn",
      "",
    ].join("\n");
    writeFileSync(file, old);

    const result = await autoRepair(old, raw, file, { maxRetries: 3 }, dir);
    assert.strictEqual(result.repaired, false);
    assert.strictEqual(result.content, raw);
    assert.strictEqual(result.validation?.structural.passed, true);
    assert.strictEqual(readFileSync(file, "utf8"), old, "disk original must stay untouched");
  });

  it("does not mutate valid C-style/JSON source whose strings contain unmatched delimiters", async () => {
    const dir = makeWorkspace();
    const tsFile = join(dir, "valid.ts");
    const tsContent = 'export const obj = { s: "{{{", arr: ["]]]"] };\n';
    writeFileSync(tsFile, tsContent);
    const tsResult = await autoRepair(tsContent, tsContent, tsFile, { maxRetries: 1 }, dir);
    assert.strictEqual(tsResult.repaired, false);
    assert.strictEqual(tsResult.content, tsContent);

    const jsonFile = join(dir, "valid.json");
    const jsonContent = '{"a": "{{{", "b": "]]]"}\n';
    writeFileSync(jsonFile, jsonContent);
    const jsonResult = await autoRepair(jsonContent, jsonContent, jsonFile, { maxRetries: 1 }, dir);
    assert.strictEqual(jsonResult.repaired, false);
    assert.strictEqual(jsonResult.content, jsonContent);
  });

  it("accepts a legitimate safe brace repair only after validating the candidate, and is idempotent", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "unbalanced.ts");
    const bad = "function broken() {\n";
    writeFileSync(file, bad);

    const first = await autoRepair(bad, bad, file, { maxRetries: 1 }, dir);
    assert.strictEqual(first.repaired, true);
    assert.strictEqual(first.content, "function broken() {\n}\n");
    assert.strictEqual(first.validation?.passed, true);

    writeFileSync(file, first.content);
    const second = await autoRepair(first.content, first.content, file, { maxRetries: 1 }, dir);
    assert.strictEqual(second.repaired, false);
    assert.strictEqual(second.content, first.content);
  });

  it("does not accept a repair whose candidate still fails validation", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "unbalanced.ts");
    const bad = "function broken() {\n  // TODO: placeholder remains\n";
    writeFileSync(file, bad);

    const result = await autoRepair(bad, bad, file, { maxRetries: 1 }, dir);
    assert.strictEqual(result.validation?.passed, false);
    assert.strictEqual(result.repaired, false);
    assert.strictEqual(result.content, bad, "failed candidate must never be returned as repaired content");
  });
});

describe("staged candidate vs on-disk original validation", () => {
  it("runAutoValidation compiles the candidate, not the disk original", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "a.ts");

    // Disk is clean; candidate has a real type error.
    writeFileSync(file, "export const x: number = 1;\n");
    const badCandidate = await runAutoValidation(file, "export const x: number = 'bad';\n", {
      cwd: dir,
      maxRetries: 1,
      fakeLogicEnabled: false,
      lintEnabled: false,
    });
    assert.strictEqual(badCandidate.passed, false);
    assert.ok(
      badCandidate.diagnostics.some((d) => /not assignable/.test(d.message)),
      badCandidate.diagnostics.map((d) => d.message).join("\n"),
    );
    assert.strictEqual(readFileSync(file, "utf8"), "export const x: number = 1;\n");

    // Disk is broken; candidate is clean.
    writeFileSync(file, "export const x: number = 'bad';\n");
    const goodCandidate = await runAutoValidation(file, "export const x: number = 1;\n", {
      cwd: dir,
      maxRetries: 1,
      fakeLogicEnabled: false,
      lintEnabled: false,
    });
    assert.strictEqual(goodCandidate.passed, true, goodCandidate.summary);
  });

  it("runRepairLoop does not accept a staged candidate masked by clean disk content", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "staged.ts");
    const disk = "export const x: number = 1;\n";
    const candidate = "export const x: number = 'bad';\n";
    writeFileSync(file, disk);

    const result = await runRepairLoop(file, candidate, { maxRetries: 1 }, dir);
    assert.strictEqual(result.passed, false);
    assert.strictEqual(result.repairedContent, null);
    assert.strictEqual(readFileSync(file, "utf8"), disk);
  });
});

describe("candidate syntax fallback independent of pyright and braces", () => {
  it("rejects balanced but invalid Python and preserves disk", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "test.py");
    const disk = "x = 1\n";
    writeFileSync(file, disk);
    const candidate = "def f( :\n    pass\n";
    const v = await runAutoValidation(file, candidate, { cwd: dir, fakeLogicEnabled: false, lintEnabled: false });
    assert.equal(v.passed, false);
    assert.notEqual(v.diagnosticSource, "none");
    assert.ok(v.diagnostics.some(d => d.severity === 1) || v.diagnosticStatus === "unconfirmed");
    const r = await autoRepair(disk, candidate, file, { maxRetries: 1 }, dir);
    assert.equal(r.repaired, false);
    assert.equal(r.content, candidate);
    assert.equal(readFileSync(file, "utf8"), disk);
  });
  it("rejects balanced but invalid JSON and never accepts it merely because brace counts match", async () => {
    const dir = makeWorkspace();
    const file = join(dir, "data.json");
    writeFileSync(file, "{}\n");
    const candidate = '{"key":"value",}\n';
    const v = await runAutoValidation(file, candidate, { cwd: dir, fakeLogicEnabled: false, lintEnabled: false });
    assert.equal(v.passed, false);
    assert.equal(v.diagnosticSource, "json-parse");
    const r = await autoRepair("{}\n", candidate, file, { maxRetries: 1 }, dir);
    assert.equal(r.repaired, false);
    assert.equal(r.content, candidate);
    assert.equal(readFileSync(file, "utf8"), "{}\n");
  });
});
