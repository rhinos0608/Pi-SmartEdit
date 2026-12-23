import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const separator of ["/", "\\\\"]) test(`Go race diagnostics bound malformed ${JSON.stringify(separator)} filename prefixes`, { skip: process.platform === "win32" ? "POSIX fake-go executable fixture" : undefined }, () => {
  const dir = mkdtempSync(join(tmpdir(), "smartedit-go-race-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "go.mod"), "module example.test/racefixture\n\ngo 1.22\n");
    writeFileSync(join(dir, "race.go"), "package racefixture\n");
    const go = join(dir, "bin", "go");
    writeFileSync(go, "#!/bin/sh\nif [ \"$1\" = version ]; then echo 'go version go1.22 fixture'; exit 0; fi\nprintf 'race: '; i=0; while [ \"$i\" -lt 60 ]; do printf '%s' \"$SEPARATOR\"; i=$((i+1)); done; printf 'x\\npkg/sub/file.go:42:10: data race\\n'; exit 1\n");
    chmodSync(go, 0o700);
    const source = `import * as mod from "./src/verification/concurrency-tools.ts"; const GoRaceTool = mod.GoRaceTool ?? mod.default?.GoRaceTool;
      const filePath = process.env.FIXTURE + "/race.go";
      const input = { cwd: process.env.FIXTURE, filePath, languageId: "go", timeoutMs: 2000,
        changedTargets: [{ path: filePath, languageId: "go", kind: "function", name: "race",
          lineRange: {startLine:1,endLine:1}, byteRange: {startIndex:0,endIndex:1},
          editKind: "logic", concurrencySignals: [] }] };
      const tool = new GoRaceTool();
      if (!(await tool.canRun(input))) throw Error("Go fixture was not selected");
      const results = await tool.run(input);
      if (results[0].status !== "failed" || results[0].diagnostics[0]?.range?.start.line !== 41 ||
          results[0].diagnostics[0]?.range?.start.character !== 9) throw Error("Missing Go failure range");`;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: process.cwd(), timeout: 1500, encoding: "utf8",
      env: { ...process.env, FIXTURE: dir, SEPARATOR: separator, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}` },
    });
    assert.strictEqual(result.error, undefined, String(result.error));
    assert.strictEqual(result.status, 0, result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
