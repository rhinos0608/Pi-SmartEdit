import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert";
import {
  parseTscOutput,
  parsePyrightOutput,
  getCompilerForLanguage,
  checkTscDiagnostics
} from "../src/lsp/diagnostic-dispatcher.js";
import { runSingleFileFinalLanes } from "../src/extension/final-lanes.js";

const tscAvailable = (() => {
  try {
    execSync("npx tsc --version", { encoding: "utf-8", timeout: 10000, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const testTsc: typeof it = tscAvailable ? it : (it.skip as typeof it);

describe("Diagnostic Dispatcher", () => {
  describe("parseTscOutput", () => {
    it("correctly parses single TypeScript error", () => {
      const output = "file.ts(10,5): error TS2322: Type 'number' is not assignable to type 'string'.";
      const diagnostics = parseTscOutput(output);
      
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].message, "Type 'number' is not assignable to type 'string'.");
      assert.strictEqual(diagnostics[0].severity, 1);
      assert.strictEqual(diagnostics[0].range.start.line, 9);
      assert.strictEqual(diagnostics[0].range.start.character, 4);
      assert.strictEqual(diagnostics[0].source, "tsc");
    });

    it("correctly parses multiple errors", () => {
      const output = [
        "file1.ts(1,1): error TS1005: ';' expected.",
        "file2.ts(5,10): warning TS0001: some warning"
      ].join("\n");
      const diagnostics = parseTscOutput(output);
      
      assert.strictEqual(diagnostics.length, 2);
      assert.strictEqual(diagnostics[0].severity, 1);
      assert.strictEqual(diagnostics[1].severity, 2);
    });

    it("returns empty array for non-matching output", () => {
      const output = "some random build message";
      const diagnostics = parseTscOutput(output);
      assert.strictEqual(diagnostics.length, 0);
    });
  });

  describe("parsePyrightOutput", () => {
    it("correctly parses pyright JSON output", () => {
      const jsonOutput = JSON.stringify({
        generalDiagnostics: [
          {
            file: "test.py",
            severity: "error",
            message: "Expression of type 'int' cannot be assigned to declared type 'str'",
            range: {
              start: { line: 0, character: 4 },
              end: { line: 0, character: 7 }
            }
          }
        ]
      });
      
      const diagnostics = parsePyrightOutput(jsonOutput);
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].severity, 1);
      assert.strictEqual(diagnostics[0].message, "Expression of type 'int' cannot be assigned to declared type 'str'");
      assert.strictEqual(diagnostics[0].source, "pyright");
    });

    it("handles invalid JSON gracefully", () => {
      const diagnostics = parsePyrightOutput("not json");
      assert.strictEqual(diagnostics.length, 0);
    });
  });

  describe("getCompilerForLanguage", () => {
    it("returns runners for supported languages", () => {
      assert.notStrictEqual(getCompilerForLanguage("typescript"), null);
      assert.notStrictEqual(getCompilerForLanguage("python"), null);
      assert.notStrictEqual(getCompilerForLanguage("go"), null);
      assert.notStrictEqual(getCompilerForLanguage("rust"), null);
    });

    it("returns null for unsupported languages", () => {
      assert.strictEqual(getCompilerForLanguage("coffeescript"), null);
    });
  });

  describe("checkTscDiagnostics", () => {
    testTsc("runs and returns proper DiagnosticResult", async () => {
      const result = await checkTscDiagnostics("test.ts", process.cwd());
      assert.ok(result && typeof result === "object");
      assert.ok(Array.isArray(result.diagnostics));
      assert.strictEqual(typeof result.source, "string");
    });

    function writeTscFixture(): { rootDir: string; targetFile: string } {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-tsc-"));
      const srcDir = join(rootDir, "src");
      mkdirSync(srcDir, { recursive: true });

      writeFileSync(
        join(rootDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "ESNext",
              strict: true,
              noEmit: true,
            },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        ),
      );

      const targetFile = join(srcDir, "bad.ts");
      writeFileSync(targetFile, "function echo(value) {\n  return value;\n}\n");

      const noisyFile = join(srcDir, "noisy.ts");
      writeFileSync(noisyFile, "const shouldBeNumber: number = 'x';\n");

      return { rootDir, targetFile };
    }

    testTsc("uses the nearest tsconfig and filters unrelated project diagnostics", async () => {
      const { rootDir, targetFile } = writeTscFixture();

      const result = await checkTscDiagnostics(targetFile, rootDir);
      const messages = result.diagnostics.map((diagnostic) => diagnostic.message);

      assert.ok(
        messages.some((message) =>
          message.includes("Parameter 'value' implicitly has an 'any' type.")
        ),
        messages.join("\n"),
      );
      assert.ok(
        !messages.some((message) => message.includes("noisy.ts")),
        messages.join("\n"),
      );
      assert.ok(
        !messages.some((message) => message.includes("tsconfig.json is present but will not be loaded")),
        messages.join("\n"),
      );
    });

    testTsc("finds tsc without PATH lookup (CI has no global tsc)", async () => {
      const { rootDir, targetFile } = writeTscFixture();

      const savedPath = process.env.PATH;
      process.env.PATH = "";
      try {
        const result = await checkTscDiagnostics(targetFile, rootDir);
        const messages = result.diagnostics.map((diagnostic) => diagnostic.message);

        assert.ok(
          messages.some((message) =>
            message.includes("Parameter 'value' implicitly has an 'any' type.")
          ),
          messages.join("\n"),
        );
      } finally {
        process.env.PATH = savedPath;
      }
    });
  });

  // The scoped fallback resolves the repo-local `typescript` package directly,
  // independent of any globally installed tsc.
  const typescriptResolvable = (() => {
    try {
      createRequire(import.meta.url).resolve("typescript");
      return true;
    } catch {
      return false;
    }
  })();
  const testFallback: typeof it = typescriptResolvable ? it : (it.skip as typeof it);

  /**
   * Mixed fixture mirroring the live-verify calibration: one file with a
   * parse error (which halts project semantic checking), one file with a pure
   * type error, one clean file.
   */
  function writeMixedFixture(): { rootDir: string; brokenFile: string; cleanFile: string; syntaxFile: string } {
    const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-scoped-"));
    writeFileSync(
      join(rootDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext" },
        include: ["*.ts"],
      }),
    );
    const brokenFile = join(rootDir, "broken.ts");
    writeFileSync(brokenFile, 'export const count: number = "bad";\n');
    const cleanFile = join(rootDir, "clean.ts");
    writeFileSync(cleanFile, "export const answer: number = 1;\n");
    const syntaxFile = join(rootDir, "syntax.ts");
    writeFileSync(syntaxFile, "export const syntax: number = (1 + );\n");
    return { rootDir, brokenFile, cleanFile, syntaxFile };
  }

  describe("checkTscDiagnostics scoped fallback (parse-error masking)", () => {
    testFallback("recovers the target type error when an unrelated file has a parse error", async () => {
      const { rootDir, brokenFile } = writeMixedFixture();

      const result = await checkTscDiagnostics(brokenFile, rootDir);
      const messages = result.diagnostics.map((diagnostic) => diagnostic.message);

      assert.strictEqual(result.status, "confirmed");
      assert.strictEqual(result.source, "tsc");
      assert.ok(
        messages.some((message) => message.includes("Type 'string' is not assignable to type 'number'")),
        messages.join("\n"),
      );
      // No leakage: every returned diagnostic belongs to the target file.
      for (const diagnostic of result.diagnostics) {
        assert.strictEqual(resolve(diagnostic.filePath ?? brokenFile), resolve(brokenFile));
      }
    });

    testFallback("clean target in a parse-error project stays confirmed-clean (no noise)", async () => {
      const { rootDir, cleanFile } = writeMixedFixture();

      const result = await checkTscDiagnostics(cleanFile, rootDir);

      assert.strictEqual(result.status, "confirmed");
      assert.strictEqual(result.diagnostics.length, 0);
      assert.strictEqual(result.source, "none");
    });

    testFallback("syntax error in the target itself is reported by the project lane", async () => {
      const { rootDir, syntaxFile } = writeMixedFixture();

      const result = await checkTscDiagnostics(syntaxFile, rootDir);

      assert.strictEqual(result.status, "confirmed");
      assert.strictEqual(result.source, "tsc");
      assert.ok(
        result.diagnostics.some((diagnostic) => diagnostic.message.includes("Expression expected")),
        result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
      );
      for (const diagnostic of result.diagnostics) {
        assert.strictEqual(resolve(diagnostic.filePath ?? syntaxFile), resolve(syntaxFile));
      }
    });

    testFallback("unparseable tsconfig yields unconfirmed, never a false pass", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-badcfg-"));
      writeFileSync(join(rootDir, "tsconfig.json"), "{invalid");
      const targetFile = join(rootDir, "a.ts");
      writeFileSync(targetFile, "export const x = 1;\n");

      const result = await checkTscDiagnostics(targetFile, rootDir);

      assert.strictEqual(result.status, "unconfirmed");
      assert.strictEqual(result.diagnostics.length, 0);
    });

    testFallback("invalid compiler options are unconfirmed, not clean", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-bad-option-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noSuchOption: true } }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const x = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
        assert.strictEqual(result.diagnostics.length, 0);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("revalidates a newly created invalid tsconfig after a successful check", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-late-config-"));
      try {
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const count: number = 1;\n");
        const beforeConfig = await checkTscDiagnostics(targetFile, rootDir);
        assert.strictEqual(beforeConfig.status, "confirmed");

        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { strict: true, noSuchOption: true },
          include: ["*.ts"],
        }));
        writeFileSync(targetFile, 'export const count: number = "bad";\n');
        const afterConfig = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(afterConfig.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("a newly nearer invalid tsconfig takes precedence over the outer config", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-nearer-config-"));
      try {
        const nestedDir = join(rootDir, "nested");
        mkdirSync(nestedDir, { recursive: true });
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true }, include: ["nested/*.ts"] }));
        const targetFile = join(nestedDir, "a.ts");
        writeFileSync(targetFile, 'export const count: number = "bad";\n');
        const beforeConfig = await checkTscDiagnostics(targetFile, rootDir);
        assert.strictEqual(beforeConfig.status, "confirmed");

        writeFileSync(join(nestedDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noSuchOption: true } }));
        const afterConfig = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(afterConfig.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("incompatible compiler options are unconfirmed, not clean", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-incompatible-option-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { declarationMap: true, declaration: false, noEmit: true },
          include: ["*.ts"],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const x = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
        assert.strictEqual(result.diagnostics.length, 0);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("noCheck projects are unconfirmed rather than accepting suppressed semantics", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-no-check-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { noCheck: true, noEmit: true },
          include: ["*.ts"],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, 'export const count: number = "bad";\n');

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
        assert.strictEqual(result.diagnostics.length, 0);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("excluded target is checked directly instead of accepting a clean project", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-excluded-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({ include: ["included.ts"] }));
        writeFileSync(join(rootDir, "included.ts"), "export const ok = true;\n");
        const targetFile = join(rootDir, "excluded.ts");
        writeFileSync(targetFile, 'export const count: number = "bad";\n');

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "confirmed");
        assert.ok(result.diagnostics.some((diagnostic) => diagnostic.message.includes("Type 'string' is not assignable to type 'number'")),
          result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("invalid JavaScript syntax is not accepted as a clean tsc result", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-invalid-js-"));
      try {
        const targetFile = join(rootDir, "invalid.mjs");
        writeFileSync(targetFile, "export const = ;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.ok(result.status === "unconfirmed" || result.diagnostics.some((diagnostic) => /expression|expected|semicolon/i.test(diagnostic.message)),
          `${result.status}: ${result.diagnostics.map((diagnostic) => diagnostic.message).join(" | ")}`);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("candidate content remains unconfirmed with incompatible project options", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-candidate-bad-config-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { declarationMap: true, declaration: false, noEmit: true },
          include: ["*.ts"],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const value = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir, "export const value = 2;\n");

        assert.strictEqual(result.status, "unconfirmed");
        assert.strictEqual(result.diagnostics.length, 0);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("candidate JavaScript syntax is checked without trusting valid disk content", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-js-candidate-"));
      const targetFile = join(rootDir, "candidate.js");
      writeFileSync(targetFile, "export const value = 1;\n");

      const result = await checkTscDiagnostics(targetFile, rootDir, "export const = ;\n");

      assert.strictEqual(result.status, "confirmed");
      assert.ok(result.diagnostics.some((diagnostic) => /expression|expected|semicolon/i.test(diagnostic.message)),
        result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
    });

    testFallback("CLI-invalid top-level compiler options cannot confirm a clean target", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-top-level-option-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({ strict: true, include: ["*.ts"] }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const value = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("missing project inputs stay unconfirmed before excluded-target fallback", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-missing-input-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { strict: true },
          files: ["missing.ts"],
          include: [],
        }));
        const targetFile = join(rootDir, "excluded.ts");
        writeFileSync(targetFile, "export const value = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("nearest jsconfig JSX settings apply without invented defaults", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-jsconfig-"));
      try {
        writeFileSync(join(rootDir, "jsconfig.json"), JSON.stringify({
          compilerOptions: { allowJs: true, checkJs: true, jsx: "preserve", noEmit: true },
          include: ["*.jsx", "*.d.ts"],
        }));
        const targetFile = join(rootDir, "component.jsx");
        writeFileSync(join(rootDir, "jsx.d.ts"), "declare namespace JSX { interface IntrinsicElements { div: {}; } }\n");
        writeFileSync(targetFile, "export const component = <div />;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "confirmed");
        assert.strictEqual(result.diagnostics.length, 0);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("valid composite configuration remains checkable", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-composite-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { composite: true, declaration: true, noEmit: true },
          include: ["*.ts"],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const value: number = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "confirmed");
        assert.strictEqual(result.diagnostics.length, 0);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("declaration diagnostics are included for isolated declarations", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-isolated-declarations-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { declaration: true, emitDeclarationOnly: true, isolatedDeclarations: true },
          include: ["*.ts"],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export function getDate() { return new Date(); }\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "confirmed");
        assert.ok(result.diagnostics.some((diagnostic) => diagnostic.message.includes("isolatedDeclarations")),
          result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("type-check suppression is unconfirmed while target syntax is still checked", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-nocheck-pragma-"));
      try {
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "// @ts-nocheck\nexport const value: number = 'bad';\n");

        const cleanResult = await checkTscDiagnostics(targetFile, rootDir);
        const candidateNoCheck = await checkTscDiagnostics(targetFile, rootDir, "// @ts-nocheck\nexport const value: number = 'bad';\n");
        const syntaxResult = await checkTscDiagnostics(targetFile, rootDir, "// @ts-nocheck\nexport const = ;\n");

        assert.strictEqual(cleanResult.status, "unconfirmed");
        assert.strictEqual(candidateNoCheck.status, "unconfirmed");
        assert.ok(syntaxResult.diagnostics.some((diagnostic) => /expression|expected|semicolon/i.test(diagnostic.message)),
          syntaxResult.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("allowJs without checkJs does not confirm semantic cleanliness", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-allow-js-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { allowJs: true, noEmit: true },
          include: ["*.js"],
        }));
        const targetFile = join(rootDir, "a.js");
        writeFileSync(targetFile, "export const value = /** @type {number} */ ('bad');\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("skipLibCheck declaration targets are unconfirmed", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-skip-lib-check-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { skipLibCheck: true },
          include: ["*.d.ts"],
        }));
        const targetFile = join(rootDir, "types.d.ts");
        writeFileSync(targetFile, "export declare const x: MissingType;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("candidate is included in project roots for duplicate declarations", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-new-candidate-root-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
        writeFileSync(join(rootDir, "base.ts"), "let candidateConflict = 1;\n");
        const targetFile = join(rootDir, "new.ts");

        const result = await checkTscDiagnostics(targetFile, rootDir, "let candidateConflict = 2;\n");

        assert.ok(result.diagnostics.some((diagnostic) => diagnostic.message.includes("Cannot redeclare")),
          `${result.status}: ${result.diagnostics.map((diagnostic) => diagnostic.message).join(" | ")}`);
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("allowImportingTsExtensions incompatibility is checked before noEmit override", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-invalid-import-extension-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { allowImportingTsExtensions: true },
          include: ["*.ts"],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const value = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("missing triple-slash dependency makes target verdict unconfirmed", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-missing-reference-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
        const targetFile = join(rootDir, "target.ts");
        writeFileSync(targetFile, "/// <reference path=\"missing.d.ts\" />\nexport const value: number = 1;\n");
        writeFileSync(join(rootDir, "dep.ts"), "export const dependency = 1;\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("noCheck project references remain unconfirmed", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-nocheck-references-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { noCheck: true },
          references: [{ path: "./dep" }],
        }));
        const targetFile = join(rootDir, "a.ts");
        writeFileSync(targetFile, "export const value: number = 'bad';\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "unconfirmed");
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    testFallback("@ts-check overrides checkJs false for an excluded JavaScript target", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-js-directive-"));
      try {
        writeFileSync(join(rootDir, "tsconfig.json"), JSON.stringify({
          compilerOptions: { allowJs: true, checkJs: false },
          include: ["included.ts"],
        }));
        writeFileSync(join(rootDir, "included.ts"), "export const value = 1;\n");
        const targetFile = join(rootDir, "excluded.js");
        writeFileSync(targetFile, "// @ts-check\n/** @type {number} */ const value = 'bad';\n");

        const result = await checkTscDiagnostics(targetFile, rootDir);

        assert.strictEqual(result.status, "confirmed");
        assert.ok(result.diagnostics.some((diagnostic) => diagnostic.message.includes("not assignable")),
          result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });
  });

  describe("final-lanes compiler check honors diagnostic status", () => {
    async function runLane(filePath: string, cwd: string) {
      const ctx = {
        cwd,
        diagnostics: [] as string[],
        checks: [] as Array<{ id: string; outcome: "pass" | "fail" | "skipped" | "timeout"; detail?: string }>,
        evidence: [] as unknown[],
        editedPaths: [filePath],
        lspManager: null,
        diagnosticsClient: null,
      };
      await runSingleFileFinalLanes(
        { path: filePath, content: readFileSync(filePath, "utf-8"), oldContent: "", changedLineRanges: [] },
        ctx,
      );
      return ctx;
    }

    testFallback("type error masked by another file's parse error fails the compiler lane", async () => {
      const { rootDir, brokenFile } = writeMixedFixture();

      const ctx = await runLane(brokenFile, rootDir);
      const compilerCheck = ctx.checks.find((check) => check.id === `compiler:${brokenFile}`);

      assert.ok(compilerCheck, JSON.stringify(ctx.checks));
      assert.strictEqual(compilerCheck.outcome, "fail");
      assert.ok(
        ctx.diagnostics.some((line) => line.includes("Type 'string' is not assignable to type 'number'")),
        ctx.diagnostics.join("\n"),
      );
    });

    testFallback("unconfirmable provider yields skipped, not pass", async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "smart-edit-lane-badcfg-"));
      writeFileSync(join(rootDir, "tsconfig.json"), "{invalid");
      const targetFile = join(rootDir, "a.ts");
      writeFileSync(targetFile, "export const x = 1;\n");

      const ctx = await runLane(targetFile, rootDir);
      const compilerCheck = ctx.checks.find((check) => check.id === `compiler:${targetFile}`);

      assert.ok(compilerCheck, JSON.stringify(ctx.checks));
      assert.strictEqual(compilerCheck.outcome, "skipped");
      assert.ok(compilerCheck.detail?.includes("unconfirmed"), compilerCheck.detail);
    });
  });
});
