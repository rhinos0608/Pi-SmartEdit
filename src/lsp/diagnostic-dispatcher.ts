/**
 * Multi-tier diagnostic dispatcher.
 * Runs LSP, then compiler, then linter in order of priority.
 */

import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "path";
import { checkEslintDiagnostics } from "./eslint-runner.js";
import {
  appendBounded,
  findAncestorDirWithFile,
  safeSpawnAsync,
} from "./spawn-utils.js";

export interface Diagnostic {
  message: string;
  severity: 1 | 2 | 3 | 4; // 1=error, 2=warning, 3=info, 4=hint
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  source: string;
  filePath?: string;
}

export interface DiagnosticResult {
  diagnostics: Diagnostic[];
  source: string;
  /**
   * Reliability of this verdict for the target file:
   * - `"confirmed"`: the compiler genuinely ran against the target, so an
   *   empty diagnostics list means clean.
   * - `"unconfirmed"`: the project compile failed in a way that can mask the
   *   target's diagnostics (e.g. an unrelated parse error halting semantic
   *   checks) AND the bounded scoped fallback could not produce a reliable
   *   verdict. Callers must NOT treat an empty diagnostics list as a pass;
   *   record `skipped` instead of `pass`.
   * Lanes that never set this field leave it `undefined` (unchanged behavior).
   */
  status?: "confirmed" | "unconfirmed";
}

/**
 * Parse tsc output to diagnostics.
 * Format: "file(line,col): error TS####: message"
 */
export function parseTscOutput(output: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  // Regex to match tsc --pretty false output: file.ts(10,5): error TS2322: message
  const regex = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/gm;
  
  let match;
  while ((match = regex.exec(output)) !== null) {
    const [, file, line, col, severity, _code, message] = match;
    diagnostics.push({
      message: message,
      severity: severity === "error" ? 1 : 2,
      range: {
        start: { line: parseInt(line) - 1, character: parseInt(col) - 1 },
        end: { line: parseInt(line) - 1, character: parseInt(col) - 1 },
      },
      source: "tsc",
      filePath: file,
    });
  }
  
  return diagnostics;
}

/**
 * Parse pyright JSON output to diagnostics.
 */
export function parsePyrightOutput(output: string): Diagnostic[] {
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    const diagnostics: Diagnostic[] = [];
    
    for (const diag of (parsed.generalDiagnostics as unknown[] || [])) {
      const d = diag as Record<string, unknown>;
      if (!["error", "warning"].includes(d.severity as string)) continue;
      diagnostics.push({
        message: d.message as string,
        severity: d.severity === "error" ? 1 : 2,
        range: {
          // Pyright uses 0-indexed values in range
          start: { line: ((d.range as Record<string, unknown> | undefined)?.start as Record<string, number> | undefined)?.line ?? 0, character: ((d.range as Record<string, unknown> | undefined)?.start as Record<string, number> | undefined)?.character ?? 0 },
          end: { line: ((d.range as Record<string, unknown> | undefined)?.end as Record<string, number> | undefined)?.line ?? 0, character: ((d.range as Record<string, unknown> | undefined)?.end as Record<string, number> | undefined)?.character ?? 0 },
        },
        source: "pyright",
      });
    }
    
    return diagnostics;
  } catch {
    return [];
  }
}

/**
 * Spawn a command asynchronously with timeout support.
 */
async function findNearestTsconfig(filePath: string, cwd: string): Promise<string | null> {
  for (const start of [dirname(filePath), cwd]) {
    let dir = resolve(start);
    while (true) {
      if (existsSync(resolve(dir, "tsconfig.json"))) return resolve(dir, "tsconfig.json");
      if (existsSync(resolve(dir, "jsconfig.json"))) return resolve(dir, "jsconfig.json");
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

function resolveDiagnosticPath(candidate: string, cwd: string, _tsconfigPath: string | null): string[] {
  return [resolve(cwd, candidate)];
}

function isRelevantDiagnostic(
  diagnostic: Diagnostic,
  targetPath: string,
  cwd: string,
  tsconfigPath: string | null,
): boolean {
  if (!diagnostic.filePath) {
    return true;
  }

  const target = resolve(targetPath);
  return resolveDiagnosticPath(diagnostic.filePath, cwd, tsconfigPath)
    .some((candidate) => candidate === target);
}

const requireForTsc = createRequire(import.meta.url);

let cachedTscPath: string | null | undefined;

/**
 * Bounded scoped-diagnostic fallback for TypeScript projects.
 *
 * Project compiles (`tsc -p`) can halt semantic checking when ANY file in the
 * program has a parse error (verified on the pinned TypeScript 6.x: a TS1xxx
 * error in one file suppresses semantic diagnostics for every other file,
 * while semantic errors in other files do not mask anything). That silently
 * hides real type errors in the edit target — the target then looks clean.
 *
 * When that masking situation occurs, this fallback runs the SAME locally
 * resolvable `typescript` package in a child process (so the Pi event loop and
 * a hung compiler can never block the extension) with the project's parsed
 * tsconfig options — identical compiler flags, no invented defaults — and asks
 * for diagnostics scoped strictly to the target file via
 * `getSyntacticDiagnostics(target)` / `getSemanticDiagnostics(target)`.
 * Syntactic diagnostics suppress semantic ones for the same file, matching
 * tsc's own behavior, so the same problem is not reported twice.
 *
 * The child reports `{ ok: false, reason }` when a reliable scoped verdict is
 * impossible (unreadable/unparseable tsconfig, project references whose types
 * cannot be resolved without a full build, unreadable target, internal error).
 * Callers must then surface `unconfirmed` rather than a false pass.
 */
const SCOPED_FALLBACK_SCRIPT = `
const [tsPath, targetPath, tsconfigPath, candidatePath] = process.argv.slice(1);
function emit(payload) { process.stdout.write(JSON.stringify(payload)); }
try {
  const ts = require(tsPath);
  const path = require("path");
  let options, fileNames, projectReferences;
  if (tsconfigPath) {
    const configDiagnostics = [];
    const configHost = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => configDiagnostics.push(diagnostic) };
    const parsed = ts.getParsedCommandLineOfConfigFile(tsconfigPath, {}, configHost);
    if (!parsed) { emit({ ok: false, reason: "tsconfig-unreadable" }); process.exit(0); }
    if (configDiagnostics.length > 0 || parsed.errors.length > 0) {
      emit({ ok: false, reason: "tsconfig-parse-error" }); process.exit(0);
    }
    if (parsed.options.noCheck) { emit({ ok: false, reason: "type-checking-disabled" }); process.exit(0); }
    if (parsed.projectReferences && parsed.projectReferences.length > 0) {
      // Referenced projects need a full composite build to type-resolve;
      // a partial program would invent module-resolution errors. No verdict.
      emit({ ok: false, reason: "project-references-unsupported" });
      process.exit(0);
    }
    const validationProgram = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      projectReferences: parsed.projectReferences,
    });
    if (validationProgram.getOptionsDiagnostics().some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)) {
      emit({ ok: false, reason: "compiler-options-invalid" }); process.exit(0);
    }
    options = { ...parsed.options, noEmit: true };
    fileNames = parsed.fileNames;
    if (candidatePath && !fileNames.some((fileName) => path.resolve(fileName) === path.resolve(targetPath))) {
      fileNames.push(targetPath);
    }
    projectReferences = parsed.projectReferences;
  } else {
    // JavaScript files need an explicit opt-in; TypeScript targets retain the
    // primary compiler's default options.
    const extension = path.extname(targetPath).toLowerCase();
    const isJavaScript = [".js", ".jsx", ".mjs", ".cjs"].includes(extension);
    options = isJavaScript ? { allowJs: true, checkJs: true, noEmit: true } : { noEmit: true };
    fileNames = [targetPath];
  }
  let host;
  if (candidatePath) {
    const fs = require("fs");
    const candidateText = fs.readFileSync(candidatePath, "utf8");
    const targetResolved = path.resolve(targetPath);
    host = ts.createCompilerHost(options, true);
    const baseGetSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = function(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      if (path.resolve(fileName) === targetResolved) {
        return ts.createSourceFile(fileName, candidateText, languageVersion, true);
      }
      return baseGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    };
    const baseReadFile = host.readFile.bind(host);
    host.readFile = function(fileName) {
      if (path.resolve(fileName) === targetResolved) return candidateText;
      return baseReadFile(fileName);
    };
    const baseFileExists = host.fileExists.bind(host);
    host.fileExists = function(fileName) {
      if (path.resolve(fileName) === targetResolved) return true;
      return baseFileExists(fileName);
    };
  }
  let program = ts.createProgram({ rootNames: fileNames, options, host, projectReferences });
  const projectSetupErrors = program.getOptionsDiagnostics().concat(program.getGlobalDiagnostics())
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (projectSetupErrors.length > 0) {
    emit({ ok: false, reason: "compiler-global-error" }); process.exit(0);
  }
  let sourceFile = program.getSourceFile(targetPath);
  if (!sourceFile) {
    // Target excluded from the project: check it standalone with applicable
    // JavaScript options so the verdict is still about the real file.
    const extension = path.extname(targetPath).toLowerCase();
    const isJavaScript = [".js", ".jsx", ".mjs", ".cjs"].includes(extension);
    const standaloneOptions = isJavaScript ? { ...options, allowJs: true, checkJs: true } : options;
    program = ts.createProgram([targetPath], standaloneOptions, host);
    sourceFile = program.getSourceFile(targetPath);
    if (!sourceFile) { emit({ ok: false, reason: "target-unreadable" }); process.exit(0); }
  }
  const globalErrors = program.getOptionsDiagnostics().concat(program.getGlobalDiagnostics())
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (globalErrors.length > 0) {
    emit({ ok: false, reason: "compiler-global-error" }); process.exit(0);
  }
  if (program.getSemanticDiagnostics().some((diagnostic) => diagnostic.code === 6053)) {
    emit({ ok: false, reason: "project-input-missing" }); process.exit(0);
  }
  const syntactic = program.getSyntacticDiagnostics(sourceFile);
  // tsc suppresses semantic diagnostics for a file with syntactic errors;
  // mirror that so the same defect is never double-reported.
  const semantic = syntactic.length > 0 ? [] : program.getSemanticDiagnostics(sourceFile);
  const declaration = syntactic.length === 0 && (options.declaration || options.composite || options.isolatedDeclarations)
    ? program.getDeclarationDiagnostics(sourceFile)
    : [];
  const declarationCheckSkipped = sourceFile.isDeclarationFile && options.skipLibCheck === true;
  const diagnostics = syntactic.concat(semantic, declaration).map((d) => {
    const start = d.start !== undefined ? sourceFile.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
    const end = d.end !== undefined ? sourceFile.getLineAndCharacterOfPosition(d.end) : start;
    return {
      message: ts.flattenDiagnosticMessageText(d.messageText, " "),
      code: d.code,
      severity: d.category === ts.DiagnosticCategory.Error ? 1 : 2,
      start: { line: start.line, character: start.character },
      end: { line: end.line, character: end.character },
    };
  });
  const javascript = [".js", ".jsx", ".mjs", ".cjs"].includes(path.extname(targetPath).toLowerCase());
  const semanticsSkipped = sourceFile.checkJsDirective
    ? sourceFile.checkJsDirective.enabled === false
    : javascript && options.allowJs && !options.checkJs;
  emit({ ok: true, checked: !semanticsSkipped && !declarationCheckSkipped, diagnostics });
} catch (err) {
  emit({ ok: false, reason: "fallback-error: " + (err && err.message ? String(err.message) : String(err)) });
}
`;

interface ScopedFallbackDiagnostic {
  message: string;
  code: number;
  severity: 1 | 2;
  start: { line: number; character: number };
  end: { line: number; character: number };
}

type ScopedFallbackResult =
  | { kind: "checked"; diagnostics: Diagnostic[] }
  | { kind: "cli-fallback"; reason: "typescript-unavailable" | "project-references-unsupported" }
  | { kind: "unconfirmed"; reason: string; diagnostics?: Diagnostic[] };

/**
 * Run the bounded scoped check. Only missing TypeScript or project references
 * may defer to the CLI; invalid config, global diagnostics, and process failure
 * remain unconfirmed rather than being overridden by CLI target diagnostics.
 */
async function runScopedTscFallback(
  filePath: string,
  cwd: string,
  tsconfigPath: string | null,
  candidatePath?: string,
): Promise<ScopedFallbackResult> {
  const tsModulePath = resolveLocalTscPath() ? requireForTsc.resolve("typescript") : null;
  if (!tsModulePath) return { kind: "cli-fallback", reason: "typescript-unavailable" };

  const result = await safeSpawnAsync(
    process.execPath,
    ["-e", SCOPED_FALLBACK_SCRIPT, tsModulePath, resolve(filePath), tsconfigPath ?? "", candidatePath ?? ""],
    {
      cwd,
      timeout: 60000,
    },
  );

  if (result.status !== 0) return { kind: "unconfirmed", reason: "scoped-process-failed" };
  try {
    const parsed = JSON.parse(result.stdout) as {
      ok?: boolean;
      reason?: string;
      checked?: boolean;
      diagnostics?: ScopedFallbackDiagnostic[];
    };
    if (!parsed.ok || !Array.isArray(parsed.diagnostics)) {
      if (parsed.reason === "project-references-unsupported") {
        return { kind: "cli-fallback", reason: parsed.reason };
      }
      return { kind: "unconfirmed", reason: parsed.reason ?? "scoped-result-invalid" };
    }
    const diagnostics = parsed.diagnostics.map((diagnostic) => ({
      message: diagnostic.message,
      severity: diagnostic.severity,
      range: { start: diagnostic.start, end: diagnostic.end },
      source: "tsc",
      filePath: resolve(filePath),
    }));
    return parsed.checked === false
      ? { kind: "unconfirmed", reason: "target-semantics-skipped", diagnostics }
      : { kind: "checked", diagnostics };
  } catch {
    return { kind: "unconfirmed", reason: "scoped-result-invalid" };
  }
}

/** True when explicit candidate content differs from the on-disk file. */
function candidateDiffersFromDisk(filePath: string, content?: string): boolean {
  if (content === undefined) return false;
  try {
    return readFileSync(filePath, "utf8") !== content;
  } catch {
    return true;
  }
}

/** Check an in-memory TypeScript/JS candidate without mutating the workspace. */
async function checkTscCandidateContent(
  filePath: string,
  cwd: string,
  content: string,
): Promise<DiagnosticResult> {
  const tsconfigPath = await findNearestTsconfig(filePath, cwd);
  const dir = mkdtempSync(join(tmpdir(), "smart-edit-tsc-candidate-"));
  const candidatePath = join(dir, "candidate" + (extname(filePath) || ".ts"));
  try {
    writeFileSync(candidatePath, content, "utf8");
    const scoped = await runScopedTscFallback(filePath, cwd, tsconfigPath, candidatePath);
    if (scoped.kind === "checked") {
      return {
        diagnostics: scoped.diagnostics,
        source: scoped.diagnostics.length > 0 ? "tsc" : "none",
        status: "confirmed",
      };
    }
    return {
      diagnostics: scoped.kind === "unconfirmed" ? scoped.diagnostics ?? [] : [],
      source: scoped.kind === "unconfirmed" && (scoped.diagnostics?.length ?? 0) > 0 ? "tsc" : "none",
      status: "unconfirmed",
    };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Absolute path to the repo-local tsc entrypoint, or `null` when the
 * `typescript` package cannot be resolved. Spawning tsc by absolute path
 * (via `process.execPath`) keeps diagnostics independent of the spawn
 * `cwd` and `$PATH`: `npx --no-install tsc` run from a directory without
 * `node_modules` (e.g. a tmp fixture dir, or CI with no global tsc)
 * silently finds no compiler and yields zero diagnostics.
 */
function resolveLocalTscPath(): string | null {
  if (cachedTscPath !== undefined) return cachedTscPath;
  try {
    cachedTscPath = requireForTsc.resolve("typescript/bin/tsc");
  } catch {
    cachedTscPath = null;
  }
  return cachedTscPath;
}

/**
 * Run TypeScript compiler and get diagnostics.
 *
 * A target with no CLI diagnostics is only confirmed clean when a bounded
 * scoped fallback can verify that the applicable project options are valid
 * and that the target was actually checked. This also recovers semantic errors
 * masked by parse failures elsewhere in the project. If the fallback cannot
 * produce a reliable verdict, the result is `unconfirmed`, never a false pass.
 */
export async function checkTscDiagnostics(
  filePath: string,
  cwd: string,
  content?: string,
): Promise<DiagnosticResult> {
  if (candidateDiffersFromDisk(filePath, content)) {
    return checkTscCandidateContent(filePath, cwd, content as string);
  }
  const tsconfigPath = await findNearestTsconfig(filePath, cwd);
  const scoped = await runScopedTscFallback(filePath, cwd, tsconfigPath);
  if (scoped.kind === "checked") {
    return {
      diagnostics: scoped.diagnostics,
      source: scoped.diagnostics.length > 0 ? "tsc" : "none",
      status: "confirmed",
    };
  }
  if (scoped.kind === "unconfirmed") {
    return {
      diagnostics: scoped.diagnostics ?? [],
      source: (scoped.diagnostics?.length ?? 0) > 0 ? "tsc" : "none",
      status: "unconfirmed",
    };
  }

  // The CLI cannot reveal whether a declaration target's diagnostics were
  // suppressed by skipLibCheck, so it cannot confirm an empty result here.
  if (extname(filePath).toLowerCase() === ".d.ts") {
    return { diagnostics: [], source: "none", status: "unconfirmed" };
  }

  // Keep the compiler CLI as a best-effort diagnostic source when the scoped
  // API cannot construct a reliable program (for example, project references).
  const tscArgs = tsconfigPath
    ? ["--noEmit", "--pretty", "false", "-p", tsconfigPath]
    : ["--noEmit", "--pretty", "false", filePath];

  const localTscPath = resolveLocalTscPath();
  // Bare `npx`: buildSpawnTargets expands the win32 bare + .cmd + .bat
  // fallback chain (a suffixed `npx.cmd` would yield a single attempt).
  const command = localTscPath ? process.execPath : "npx";
  const args = localTscPath ? [localTscPath, ...tscArgs] : ["--no-install", "tsc", ...tscArgs];

  const result = await safeSpawnAsync(command, args, {
    cwd,
    timeout: 60000,
  });
  
  const output = result.stdout + result.stderr;
  const diagnostics = parseTscOutput(output).filter((diagnostic) =>
    isRelevantDiagnostic(diagnostic, filePath, cwd, tsconfigPath),
  );

  if (diagnostics.length > 0) {
    return { diagnostics, source: "tsc", status: "confirmed" };
  }

  // Provider unavailable/timeout/project parse prevents a reliable check:
  // never a false pass.
  return { diagnostics: [], source: "none", status: "unconfirmed" };
}

/**
 * Run pyright and get diagnostics.
 */
/** Parse Python candidate content without running it, including when pyright
 * is unavailable. This is syntax-only (not a semantic/typecheck verdict).
 * Never place staged files inside the user's workspace. */
async function checkPythonCandidateSyntax(
  filePath: string,
  cwd: string,
  content: string,
): Promise<DiagnosticResult> {
  const dir = mkdtempSync(join(tmpdir(), "smart-edit-python-syntax-"));
  const target = join(dir, "candidate.py");
  const script = [
    "import ast, json, sys",
    "try:",
    "    ast.parse(open(sys.argv[1], encoding='utf-8').read())",
    "    print(json.dumps({'ok': True}))",
    "except SyntaxError as e:",
    "    print(json.dumps({'ok': False, 'message': e.msg, 'line': e.lineno or 1, 'column': e.offset or 1}))",
  ].join("\n");
  try {
    writeFileSync(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    for (const command of ["python3", "python"]) {
      const result = await safeSpawnAsync(command, ["-I", "-c", script, target], { cwd, timeout: 10000 });
      if (result.status !== 0) continue;
      try {
        const parsed = JSON.parse(result.stdout) as { ok: unknown; message?: string; line?: number; column?: number };
        if (parsed.ok === true) return { diagnostics: [], source: "python-ast", status: "confirmed" };
        if (parsed.ok === false && typeof parsed.message === "string") {
          const line = Math.max(0, (parsed.line ?? 1) - 1);
          const character = Math.max(0, (parsed.column ?? 1) - 1);
          return { diagnostics: [{ message: parsed.message, severity: 1, source: "python-ast", filePath,
            range: { start: { line, character }, end: { line, character: character + 1 } } }],
            source: "python-ast", status: "confirmed" };
        }
      } catch { /* no trustworthy parse result */ }
    }
    return { diagnostics: [], source: "python-ast", status: "unconfirmed" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function checkPyrightDiagnostics(
  filePath: string,
  cwd: string,
  content?: string,
): Promise<DiagnosticResult> {
  const syntax = content === undefined ? undefined : await checkPythonCandidateSyntax(filePath, cwd, content);
  if (syntax && (syntax.status !== "confirmed" || syntax.diagnostics.length || candidateDiffersFromDisk(filePath, content))) {
    return syntax; // staged validation is explicitly syntax-only; semantic check can run after write.
  }
  const result = await safeSpawnAsync("pyright", ["--outputjson", filePath], { cwd, timeout: 60000 });
  try {
    const output = JSON.parse(result.stdout || result.stderr || "") as { generalDiagnostics?: unknown[] };
    if ((result.status === 0 || result.status === 1) && Array.isArray(output.generalDiagnostics)) {
      return { diagnostics: parsePyrightOutput(result.stdout || result.stderr || ""), source: "pyright", status: "confirmed" };
    }
  } catch { /* missing pyright, timeout, or malformed output is not confirmation */ }
  return syntax ?? { diagnostics: [], source: "pyright", status: "unconfirmed" };
}

/** Validate JSON's actual in-memory candidate (balanced delimiters alone are not syntax). */
export async function checkJsonDiagnostics(filePath: string, _cwd: string, content?: string): Promise<DiagnosticResult> {
  let text: string;
  try { text = content ?? readFileSync(filePath, "utf8"); }
  catch { return { diagnostics: [], source: "json-parse", status: "unconfirmed" }; }
  try {
    JSON.parse(text);
    return { diagnostics: [], source: "json-parse", status: "confirmed" };
  } catch (error) {
    return { diagnostics: [{ message: String(error), severity: 1, source: "json-parse", filePath,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
      source: "json-parse", status: "confirmed" };
  }
}

/**
 * Run cargo check and get diagnostics for Rust.
 */
export async function checkCargoDiagnostics(
  filePath: string,
  cwd: string,
  content?: string,
): Promise<DiagnosticResult> {
  if (candidateDiffersFromDisk(filePath, content)) {
    return { diagnostics: [], source: "none", status: "unconfirmed" };
  }
  const cargoRoot = (await findAncestorDirWithFile(dirname(filePath), "Cargo.toml")) ?? cwd;
  const result = await safeSpawnAsync("cargo", ["check", "--message-format=json", "--quiet"], {
    cwd: cargoRoot,
    timeout: 120000,
  });

  const diagnostics: Diagnostic[] = [];

  for (const line of `${result.stdout || ""}\n${result.stderr || ""}`.split("\n")) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.reason !== "compiler-message") continue;
      const inner = msg.message as Record<string, unknown>;
      if (!inner || !["error", "warning"].includes(inner.level as string)) continue;

      const spans = Array.isArray(inner.spans) ? inner.spans : [];
      const span = spans[0] as Record<string, number> | undefined;
      const rawMessage = inner.message;
      const message =
        typeof rawMessage === "string"
          ? rawMessage
          : (rawMessage as Record<string, string>)?.text ?? (rawMessage as Record<string, string>)?.rendered ?? "(no message)";
      const range = span
        ? {
            start: {
              line: Math.max((span.line_start ?? 1) - 1, 0),
              character: Math.max((span.column_start ?? 1) - 1, 0),
            },
            end: {
              line: Math.max((span.line_end ?? span.line_start ?? 1) - 1, 0),
              character: Math.max((span.column_end ?? span.column_start ?? 1) - 1, 0),
            },
          }
        : {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 },
          };

      diagnostics.push({
        message,
        severity: inner.level === "error" ? 1 : 2,
        range,
        source: "cargo",
      });
    } catch {
      // Skip invalid lines
    }
  }

  return {
    diagnostics,
    source: diagnostics.length > 0 ? "cargo" : "none",
  };
}

/**
 * Run go vet and get diagnostics for Go.
 */
export async function checkGoVetDiagnostics(
  filePath: string,
  cwd: string,
  content?: string,
): Promise<DiagnosticResult> {
  if (candidateDiffersFromDisk(filePath, content)) {
    return { diagnostics: [], source: "none", status: "unconfirmed" };
  }
  const goPackageDir = dirname(filePath);
  const result = await safeSpawnAsync("go", ["vet", "."], {
    cwd: goPackageDir || cwd,
    timeout: 60000,
  });

  const diagnostics: Diagnostic[] = [];

  // Format: "file.go:line:col: message" or "file.go:line: message"
  const regex = /^(.+?\.go):(\d+)(?::(\d+))?:\s+(.+)$/gm;
  let match;
  const output = (result.stderr || "") + (result.stdout || "");

  while ((match = regex.exec(output)) !== null) {
    const [, file, line, col, message] = match;
    diagnostics.push({
      message: `${file}:${message}`,
      severity: 1, // go vet typically reports actual issues
      range: {
        start: { line: parseInt(line) - 1, character: col ? parseInt(col) - 1 : 0 },
        end: { line: parseInt(line) - 1, character: col ? parseInt(col) - 1 : 0 },
      },
      source: "go vet",
    });
  }

  return {
    diagnostics,
    source: diagnostics.length > 0 ? "go vet" : "none",
  };
}

/**
 * Get compiler runner for a language.
 */
export function getCompilerForLanguage(languageId: string) {
  switch (languageId) {
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return checkTscDiagnostics;
    case "python":
      return checkPyrightDiagnostics;
    case "json":
      return checkJsonDiagnostics;
    case "rust":
      return checkCargoDiagnostics;
    case "go":
      return checkGoVetDiagnostics;
    case "ruby":
      return checkRubocopDiagnostics;
    default:
      return null;
  }
}

/**
 * Get linter runner for a language. Separate tier from the compiler —
 * a linter runner is advisory-only and never gates pass/fail (unlike
 * compiler diagnostics), so callers should keep its output segregated.
 */
export function getLinterForLanguage(languageId: string) {
  switch (languageId) {
    case "typescript":
    case "javascript":
    case "tsx":
    case "jsx":
      return checkEslintDiagnostics;
    default:
      return null;
  }
}

/**
 * Run rubocop and get diagnostics for Ruby.
 */
export async function checkRubocopDiagnostics(
  filePath: string,
  cwd: string,
  content?: string,
): Promise<DiagnosticResult> {
  if (candidateDiffersFromDisk(filePath, content)) {
    return { diagnostics: [], source: "none", status: "unconfirmed" };
  }
  const result = await safeSpawnAsync("rubocop", ["--format", "json", filePath], {
    cwd,
    timeout: 60000,
  });

  const diagnostics: Diagnostic[] = [];

  try {
    const output = JSON.parse(result.stdout || result.stderr || "") as { files?: Array<{ offenses?: Array<{ message: string; severity: string; location: { line: number; column: number; last_line?: number; last_column?: number } }> }> };
    for (const file of output.files || []) {
      for (const offense of file.offenses || []) {
        diagnostics.push({
          message: offense.message,
          severity: offense.severity === "error" || offense.severity === "fatal" ? 1 : 2,
          range: {
            start: { line: offense.location.line - 1, character: offense.location.column - 1 },
            end: { line: (offense.location.last_line ?? offense.location.line) - 1, character: (offense.location.last_column ?? offense.location.column) - 1 },
          },
          source: "rubocop",
        });
      }
    }
  } catch {
    // Not JSON or rubocop not found
  }

  return {
    diagnostics,
    source: diagnostics.length > 0 ? "rubocop" : "none",
  };
}
