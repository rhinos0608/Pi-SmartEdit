/**
 * Focused Rust LSP regression tests.
 *
 * Covers:
 * - rust-analyzer default stdio args (no invalid --stdio flag)
 * - honest handling of a present-but-uninstalled rustup shim
 * - failed startup suppression + explicit recovery after component install
 * - real rust-analyzer initialize/documentSymbols on a temporary Cargo fixture
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { LSPManager, type ServerConfig } from "../src/lsp/lsp-manager";
import { getDocumentSymbols, type DocumentSymbol } from "../src/lsp/semantic-nav";
import { withOpenDocument } from "../src/lsp/document-sync";

function findExecutableOnPath(command: string): string | null {
  const suffixes = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = resolve(dir, command + suffix);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Try next candidate.
      }
    }
  }
  return null;
}

function flattenSymbolNames(symbols: DocumentSymbol[]): string[] {
  const names: string[] = [];
  for (const symbol of symbols) {
    names.push(symbol.name);
    if (symbol.children) names.push(...flattenSymbolNames(symbol.children));
  }
  return names;
}

const RUST_SERVER_CONFIGS: ServerConfig[] = (LSPManager as unknown as {
  SERVER_CONFIGS: ServerConfig[];
}).SERVER_CONFIGS;

describe("Rust LSP config", () => {
  it("starts rust-analyzer with default stdio (no invalid --stdio flag) and probes --version", () => {
    const rustConfig = RUST_SERVER_CONFIGS.find((config) => config.command === "rust-analyzer");
    assert.ok(rustConfig, "rust-analyzer config missing");
    assert.deepEqual(rustConfig.args, []);
    assert.deepEqual(rustConfig.probeArgs, ["--version"]);
  });
});

describe("Rust LSP executable probing", () => {
  it("rejects a rustup shim with a missing component, skips startup, and recovers on restart", async () => {
    let probeCalls = 0;
    let connectionAttempts = 0;
    let componentInstalled = false;

    const manager = new LSPManager("/tmp", {
      serverConfigs: [
        {
          command: "rust-analyzer",
          args: [],
          languageIds: ["rust"],
          probeArgs: ["--version"],
        },
      ],
      findExecutable: async () => "/fake/.cargo/bin/rust-analyzer",
      probeExecutable: async (_commandPath, args) => {
        probeCalls++;
        assert.deepEqual(args, ["--version"]);
        if (componentInstalled) return { ok: true };
        return {
          ok: false,
          reason: "probe failed (exit status 1): error: Unknown binary 'rust-analyzer' in official toolchain",
        };
      },
      connectionFactory: () => {
        connectionAttempts++;
        return {
          async initialize() { return {}; },
          async shutdown() {},
          async request() { return null; },
          async notify() {},
          isRunning() { return true; },
        };
      },
      startupFailureCooldownMs: 60_000,
    });

    assert.equal(await manager.hasSuitableServer("rust"), false);
    assert.equal(await manager.getServer("rust"), null);
    assert.equal(connectionAttempts, 0, "broken shim must not be spawned as an LSP server");
    assert.match(
      manager.getServerHealth("rust").lastError ?? "",
      /Unknown binary/,
      "health should explain why the shim is unusable",
    );

    const probeCallsAfterFailure = probeCalls;
    assert.equal(await manager.hasSuitableServer("rust"), false);
    assert.equal(await manager.getServer("rust"), null);
    assert.equal(probeCalls, probeCallsAfterFailure, "failed probe should stay cached during cooldown");
    assert.equal(connectionAttempts, 0, "repeated calls must not retry the failed startup");

    componentInstalled = true;
    const server = await manager.restartServer("rust");
    assert.ok(server, "restart should clear the failure cache and start the now-runnable shim");
    assert.equal(connectionAttempts, 1);
    assert.equal(await manager.hasSuitableServer("rust"), true);
    const health = manager.getServerHealth("rust");
    assert.equal(health.running, true);
    assert.equal(health.lastError, undefined);
    await manager.shutdown();
  });

  it("default probe rejects a nonzero-exit executable and surfaces its stderr", async () => {
    let connectionAttempts = 0;
    const manager = new LSPManager("/tmp", {
      serverConfigs: [
        {
          command: "rust-analyzer",
          args: [],
          languageIds: ["rust"],
          probeArgs: [
            "-e",
            "process.stderr.write(\"error: Unknown binary 'rust-analyzer' in official toolchain\\n\"); process.exit(1)",
          ],
        },
      ],
      findExecutable: async () => process.execPath,
      connectionFactory: () => {
        connectionAttempts++;
        throw new Error("should not spawn a server after a failed probe");
      },
    });

    assert.equal(await manager.hasSuitableServer("rust"), false);
    assert.equal(await manager.getServer("rust"), null);
    assert.equal(connectionAttempts, 0);
    assert.match(manager.getServerHealth("rust").lastError ?? "", /Unknown binary/);
    await manager.shutdown();
  });

  it("caches initialize failures instead of respawning on every request", async () => {
    let attempts = 0;
    const manager = new LSPManager("/tmp", {
      serverConfigs: [{ command: "rust-analyzer", args: [], languageIds: ["rust"] }],
      findExecutable: async () => "/fake/rust-analyzer",
      connectionFactory: () => {
        attempts++;
        return {
          async initialize() { throw new Error("LSP server exited unexpectedly (code=2)"); },
          async shutdown() {},
          async request() { return null; },
          async notify() {},
        };
      },
      startupFailureCooldownMs: 60_000,
    });

    assert.equal(await manager.getServer("rust"), null);
    assert.equal(await manager.getServer("rust"), null);
    assert.equal(attempts, 1, "failed startup should not be retried during cooldown");
    assert.match(manager.getServerHealth("rust").lastError ?? "", /code=2/);
    await manager.shutdown();
  });
});

describe("Rust LSP real rust-analyzer integration", () => {
  const rustAnalyzerPath = findExecutableOnPath("rust-analyzer");

  it(
    "initializes on a temporary Cargo fixture and returns non-empty document symbols",
    async (t) => {
      if (!rustAnalyzerPath) {
        t.skip("rust-analyzer binary not found on PATH");
        return;
      }

      try {
        execFileSync(rustAnalyzerPath, ["--version"], { timeout: 5000, stdio: "pipe" });
      } catch {
        t.skip("rust-analyzer executable is present but not independently runnable");
        return;
      }
      const root = mkdtempSync(join(tmpdir(), "smartedit-rust-lsp-"));
      const manager = new LSPManager(root);
      try {
        mkdirSync(join(root, "src"));
        writeFileSync(
          join(root, "Cargo.toml"),
          [
            "[package]",
            "name = \"smartedit_lsp_fixture\"",
            "version = \"0.1.0\"",
            "edition = \"2021\"",
            "",
            "[dependencies]",
            "",
          ].join("\n"),
        );
        const libPath = join(root, "src", "lib.rs");
        const source = [
          "pub struct Widget {",
          "    pub value: i64,",
          "}",
          "",
          "pub fn make_widget(value: i64) -> Widget {",
          "    Widget { value }",
          "}",
          "",
          "pub fn double_widget(widget: &Widget) -> i64 {",
          "    widget.value * 2",
          "}",
          "",
        ].join("\n");
        writeFileSync(libPath, source);

        const suitable = await manager.hasSuitableServer("rust");
        assert.equal(suitable, true, `runnable rust-analyzer rejected by SmartEdit: ${manager.getServerHealth("rust").lastError ?? "no error recorded"}`);
        const server = await manager.getServer("rust");
        assert.ok(server, "SmartEdit LSPManager should start rust-analyzer");

        const uri = `file://${resolve(libPath)}`;
        const symbols = await withOpenDocument(
          server,
          { uri, languageId: "rust", content: source },
          async () => {
            const deadline = Date.now() + 30_000;
            let current: DocumentSymbol[] = [];
            while (Date.now() < deadline) {
              current = await getDocumentSymbols(libPath, "rust", manager);
              if (current.length > 0) return current;
              await new Promise((r) => setTimeout(r, 250));
            }
            return current;
          },
        );

        assert.ok(symbols.length > 0, "documentSymbols should be non-empty on the Cargo fixture");
        const names = flattenSymbolNames(symbols);
        assert.ok(names.includes("Widget"), `expected Widget in ${names.join(", ")}`);
        assert.ok(names.includes("make_widget"), `expected make_widget in ${names.join(", ")}`);
        assert.ok(names.includes("double_widget"), `expected double_widget in ${names.join(", ")}`);
      } finally {
        await manager.shutdown();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

});


describe("Non-Rust startup retry scope", () => {
  it("does not impose the Rust failure cooldown on an existing TypeScript server", async () => {
    let attempts = 0;
    const manager = new LSPManager("/tmp", {
      serverConfigs: [{ command: "typescript-language-server", args: ["--stdio"], languageIds: ["typescript"] }],
      findExecutable: async () => "/fake/typescript-language-server",
      connectionFactory: () => {
        attempts++;
        return { async initialize() { throw new Error("temporary startup error"); }, async shutdown() {}, async request() { return null; }, async notify() {} };
      },
      startupFailureCooldownMs: 60_000,
    });
    assert.equal(await manager.getServer("typescript"), null);
    assert.equal(await manager.getServer("typescript"), null);
    assert.equal(attempts, 2);
    await manager.shutdown();
  });
});
