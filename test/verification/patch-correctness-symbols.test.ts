import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { extractImports } from "../../src/verification/patch-correctness-symbols.js";

test("Rust imports retain final binding and aliases", () => {
  assert.deepEqual([...extractImports("use foo::bar::baz;\nuse std::sync::Mutex as Lock;", "rust")], ["baz", "Lock"]);
});

test("Rust import extraction bounds malformed colon paths", () => {
  const source = `import * as mod from "./src/verification/patch-correctness-symbols.ts"; const extractImports = mod.extractImports ?? mod.default?.extractImports;
    extractImports("use " + "::".repeat(30) + "!", "rust");`;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    cwd: process.cwd(), timeout: 1500, encoding: "utf8",
  });
  assert.strictEqual(result.error, undefined, String(result.error));
  assert.strictEqual(result.status, 0, result.stderr);
});
