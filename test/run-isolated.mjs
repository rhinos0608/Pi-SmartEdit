// Keep test fixtures separate from real agent recovery journals. Never read or
// clean up an operator's existing recovery directory during the test suite.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const recoveryDir = mkdtempSync(join(tmpdir(), "smartedit-test-recovery-"));
try {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run the suite via npm test");
  const result = spawnSync(process.execPath, [npm, "run", "test:unit"], {
    stdio: "inherit",
    env: { ...process.env, PI_SMARTEDIT_RECOVERY_DIR: recoveryDir },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(recoveryDir, { recursive: true, force: true });
}
