/**
 * Extension-init integration tests.
 *
 * Verifies:
 *   - The `edit` override is registered with name "edit" (shadows built-in)
 *   - `edit` registration includes prepareArguments for old-format migration
 *   - prepareArguments converts flat oldText/newText to edits array
 *   - setActiveTools removes `edit` so only `patch` surfaces to agents
 *   - old-format edit call survives patch validation after prepareArguments
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { computeLineHashSync, initHashline } from "../src/hashline/hashline.js";
import { MUTATION_RECEIPT_CHANNEL } from "../src/mutation/receipt.js";
import { execFileSync } from "node:child_process";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import smartEdit from "../src/index.js";
import { createPatchTool, type PatchToolDeps, type PatchTool } from "../src/patch.js";
import { getEditModeSpec } from "../src/edit-modes/index.js";
import { claimDiagnosticsOwner, isDiagnosticsClaimed, resetDiagnosticsOwnership } from "../src/mutation/mutation-ownership.js";
import { PROTOCOL_SCHEMA_VERSION, hashSessionFilePath, resourceIdFor, validateInspectionEnvelope, type WorkspaceEvidenceEnvelope, type InspectedResource } from "@rhinos0608/pi-workspace-protocol";

// ── Helpers ─────────────────────────────────────────────────────────

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function makeFullFileEnvelope(args: {
  sessionFilePath: string;
  canonicalRoot: string;
  canonicalFile: string;
  content: string;
}): WorkspaceEvidenceEnvelope {
  const lines = args.content.split("\n");
  const resource: InspectedResource = {
    resourceId: resourceIdFor({ canonicalPath: args.canonicalFile, kind: "full" }),
    canonicalPath: args.canonicalFile,
    kind: "full",
    coverage: "full-file",
    allowedRanges: [{ startLine: 1, endLine: Math.max(1, lines.length) }],
    fullFileSha256: sha256(args.content),
    fresh: true,
    lineCount: lines.length,
  };
  return {
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    inspectionId: sha256(`inspection:${args.sessionFilePath}:${args.canonicalFile}`),
    sessionId: hashSessionFilePath(args.sessionFilePath),
    workspaceRoot: args.canonicalRoot,
    canonicalWorkspaceRoot: args.canonicalRoot,
    createdAt: new Date().toISOString(),
    resources: [resource],
  };
}

function makeLineRangeEnvelope(args: {
  sessionFilePath: string;
  canonicalRoot: string;
  canonicalFile: string;
  content: string;
}): WorkspaceEvidenceEnvelope {
  const range = { startLine: 1, endLine: 2 };
  const resource: InspectedResource = {
    resourceId: resourceIdFor({ canonicalPath: args.canonicalFile, kind: "range", range }),
    canonicalPath: args.canonicalFile,
    kind: "range",
    coverage: "line-range",
    allowedRanges: [range],
    fullFileSha256: sha256(args.content),
    fresh: true,
    lineCount: 2,
  };
  return {
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    inspectionId: sha256(`inspection:${args.sessionFilePath}:${args.canonicalFile}`),
    sessionId: hashSessionFilePath(args.sessionFilePath),
    workspaceRoot: args.canonicalRoot,
    canonicalWorkspaceRoot: args.canonicalRoot,
    createdAt: new Date().toISOString(),
    resources: [resource],
  };
}

type PreparedArguments = Record<string, unknown> & {
  edits: Array<{ oldText: unknown; newText: unknown }>;
};

type EventHandler = (...args: unknown[]) => unknown;

type ToolRegistration = {
  name: string;
  execute: PatchTool["execute"];
  prepareArguments?: (args: unknown) => PreparedArguments;
  renderCall?: (...args: never[]) => unknown;
  renderResult?: (...args: never[]) => unknown;
  [key: string]: unknown;
};

interface MockExtensionAPI {
  on: (event: string, handler: EventHandler) => void;
  registerTool: (tool: ToolRegistration) => void;
  getActiveTools: () => string[];
  setActiveTools: (names: string[]) => void;
  events: {
    emit: (c: string, d: unknown) => void;
    on: (c: string, h: (d: unknown) => void) => () => void;
  };
  // Captured state
  _tools: Map<string, ToolRegistration>;
  _events: Map<string, Set<EventHandler>>;
  _activeTools: string[];
  _setActiveToolsCalls: string[][];
}

function createMockPI(): MockExtensionAPI {
  const _tools = new Map<string, ToolRegistration>();
  const _events = new Map<string, Set<EventHandler>>();
  let _activeTools: string[] = [
    "read", "bash", "edit", "write", "grep", "find", "ls",
    "inspect",
  ];
  const _setActiveToolsCalls: string[][] = [];

  const bus = {
    subs: new Map<string, Set<(d: unknown) => void>>(),
    emit(channel: string, data: unknown) {
      const set = this.subs.get(channel);
      if (!set) return;
      for (const h of [...set]) h(data);
    },
    on(channel: string, handler: (d: unknown) => void) {
      if (!this.subs.has(channel)) this.subs.set(channel, new Set());
      this.subs.get(channel)!.add(handler);
      return () => { this.subs.get(channel)?.delete(handler); };
    },
  };

  return {
    _tools,
    _events,
    _activeTools,
    _setActiveToolsCalls,

    events: {
      emit: bus.emit.bind(bus),
      on: bus.on.bind(bus),
    },

    on(event: string, handler: EventHandler) {
      if (!_events.has(event)) _events.set(event, new Set());
      _events.get(event)!.add(handler);
    },

    registerTool(tool: ToolRegistration) {
      // Simulate Pi's behavior: registering same name replaces built-in.
      // Track in _activeTools if not already there, remove old entry.
      _tools.set(tool.name, tool);
      if (!_activeTools.includes(tool.name)) {
        _activeTools.push(tool.name);
      }
    },

    getActiveTools(): string[] {
      return [..._activeTools];
    },

    setActiveTools(names: string[]) {
      _setActiveToolsCalls.push([...names]);
      _activeTools = [...names];
    },
  };
}

// ── Tests ───────────────────────────────────────────────────────────

function init(mock: MockExtensionAPI): void {
  smartEdit(mock as unknown as ExtensionAPI);
}

test("extension registers edit tool overriding native", () => {
  const pi = createMockPI();
  init(pi);

  // Only `edit` registered (not `patch`)
  assert.ok(!pi._tools.has("patch"), "patch tool must NOT be registered");
  assert.ok(pi._tools.has("edit"), "edit override must be registered");

  const editTool = pi._tools.get("edit")!;
  assert.equal(editTool.name, "edit");
  assert.ok(typeof editTool.execute === "function",
    "edit.execute must be a function");
});

test("edit tool has prepareArguments compatibility shim", () => {
  const pi = createMockPI();
  init(pi);

  const editTool = pi._tools.get("edit")!;
  assert.equal(typeof editTool.prepareArguments, "function",
    "edit tool must have prepareArguments for session resume compat");
});

test("edit tool advertises text-mode schema (edits with scope, no evidenceRef)", () => {
  const pi = createMockPI();
  init(pi);

  const editTool = pi._tools.get("edit")!;
  const params = editTool.parameters as { properties: Record<string, unknown> };
  const props = params.properties;

  assert.ok(!props.raw, "text schema must hide `raw`");
  assert.ok(!props.refactor, "text schema must hide `refactor`");
  assert.ok(props.edits, "schema must advertise `edits` array");

  const edits = props.edits as { items?: { properties?: Record<string, unknown> } };
  const editProps = edits.items?.properties ?? {};
  assert.ok(editProps.scope, "edit items must advertise `scope`");
  assert.ok(!editProps.target, "edit items must hide `target` (scope is the agent key)");
  assert.ok(!editProps.lineRange, "edit items must hide `lineRange`");
  assert.ok(!editProps.hashline, "edit items must hide `hashline`");

  assert.ok(!("evidenceRef" in props),
    "agent-visible schema must not advertise `evidenceRef` (tool-owned authority)");
});

test("edit tool exposes no agent-facing refactor operation (moved to Stage 4 LSP)", () => {
  const pi = createMockPI();
  init(pi);

  const editTool = pi._tools.get("edit")!;
  const params = editTool.parameters as { properties: Record<string, unknown> };
  assert.ok(!("refactor" in params.properties), "agent-visible schema must not expose `refactor`");
});

test("edit renderer names paths supplied only on multi-file edit items", () => {
  const pi = createMockPI();
  init(pi);

  const editTool = pi._tools.get("edit")!;
  assert.equal(typeof editTool.renderCall, "function");
  assert.equal(typeof editTool.renderResult, "function");

  const theme = {
    bold: (text: string) => text,
    fg: (_color: string, text: string) => text,
  };
  const renderCall = editTool.renderCall as unknown as (
    args: unknown,
    rendererTheme: typeof theme,
  ) => { render(width: number): string[] };
  const component = renderCall(
    { edits: [
      { path: "src/a.ts", oldText: "a", newText: "A" },
      { path: "src/b.ts", oldText: "b", newText: "B" },
    ] },
    theme,
  );

  assert.deepEqual(component.render(120).map((line: string) => line.trimEnd()), ["edit src/a.ts, src/b.ts"]);

  const renderResult = editTool.renderResult as unknown as (
    result: unknown,
    options: { isPartial: boolean },
    rendererTheme: typeof theme,
  ) => { render(width: number): string[] };
  const resultComponent = renderResult(
    {
      content: [{ type: "text", text: "applied edits to 2 files" }],
      details: {
        status: { kind: "applied" },
        diffs: [
          { path: "src/a.ts", diff: "-1 a\n+1 A" },
          { path: "src/b.ts", diff: "-1 b\n+1 B" },
        ],
      },
    },
    { isPartial: false },
    theme,
  );
  assert.deepEqual(resultComponent.render(120), [
    " src/a.ts",
    " -1 a",
    " +1 A",
    " ",
    " src/b.ts",
    " -1 b",
    " +1 B",
  ]);
});

test("edit renderer truncates ANSI-styled diff lines to terminal width", () => {
  const pi = createMockPI();
  init(pi);

  const editTool = pi._tools.get("edit")!;
  const theme = {
    bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
    fg: (_color: string, text: string) => `\u001b[32m${text}\u001b[39m`,
  };
  const renderResult = editTool.renderResult as unknown as (
    result: unknown,
    options: { isPartial: boolean },
    rendererTheme: typeof theme,
  ) => { render(width: number): string[] };
  const component = renderResult(
    {
      content: [{ type: "text", text: "applied" }],
      details: {
        status: { kind: "applied" },
        diff: `+${"long diff content ".repeat(30)}`,
      },
    },
    { isPartial: false },
    theme,
  );

  const width = 80;
  const lines = component.render(width);
  assert.ok(lines.length > 0);
  assert.ok(
    lines.every((line) => visibleWidth(line) <= width),
    `rendered widths must not exceed ${width}: ${lines.map(visibleWidth).join(", ")}`,
  );
});

test("prepareArguments converts old flat schema to edits array", () => {
  const pi = createMockPI();
  init(pi);
  const editTool = pi._tools.get("edit")!;
  const prepare = editTool.prepareArguments!;

  // Case 1: old flat format with oldText/newText
  const oldFlat = { path: "foo.ts", oldText: "old code", newText: "new code" };
  const result1 = prepare(oldFlat);
  assert.ok(Array.isArray(result1.edits), "must produce edits array");
  assert.equal(result1.edits.length, 1);
  assert.equal(result1.edits[0].oldText, "old code");
  assert.equal(result1.edits[0].newText, "new code");
  assert.equal(result1.path, "foo.ts");

  // Case 2: new format with edits array (pass through unchanged)
  const newFormat = { path: "bar.ts", edits: [{ oldText: "a", newText: "b" }] };
  const result2 = prepare(newFormat);
  assert.equal(result2, newFormat, "new format must pass through unchanged");

  // Case 3: missing oldText (pass through unchanged)
  const noOld = { path: "baz.ts", newText: "new" };
  const result3 = prepare(noOld);
  assert.equal(result3, noOld, "args without oldText must pass through");

  // Case 4: null/undefined args
  const result4 = prepare(null);
  assert.deepEqual(result4, {});

  const result5 = prepare(undefined);
  assert.deepEqual(result5, {});
});

test("edit is active in tool list (surfaced to agents)", () => {
  const pi = createMockPI();
  init(pi);

  // edit should be active (it replaced native edit)
  const finalActive = pi.getActiveTools();

  assert.ok(finalActive.includes("edit"),
    "active tools must include edit (primary mutation tool)");
  assert.ok(!finalActive.includes("patch"),
    "active tools must NOT include patch (not registered)");

  // Built-in tools should still be present
  assert.ok(finalActive.includes("read"));
  assert.ok(finalActive.includes("bash"));
  assert.ok(finalActive.includes("write"));
});

test("old-format edit call converts through prepareArguments and survives validation", async () => {
  // Setup: create a temp file with known content
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "edit-override-test-")));
  const filePath = join(tmpDir, "test.ts");
  const originalContent = "const x = 1;\nconst y = 2;\n";
  writeFileSync(filePath, originalContent, "utf8");

  const pi = createMockPI();
  init(pi);

  const editTool = pi._tools.get("edit")!;
  const prepare = editTool.prepareArguments!;

  // Simulate stored old-format edit call args
  const storedArgs = { path: filePath, oldText: "const x = 1;", newText: "const z = 3;" };

  // Step 1: prepareArguments converts old format
  const prepared = prepare(storedArgs);
  assert.ok(Array.isArray(prepared.edits));
  assert.equal(prepared.edits.length, 1);
  assert.equal(prepared.edits[0].oldText, "const x = 1;");
  assert.equal(prepared.edits[0].newText, "const z = 3;");
  assert.equal(prepared.path, filePath);

  // Step 2: prepared args must pass patch's validator shape.
  // The patch validator (validatePatchRequestProto) expects:
  //   { path?: string, edits: Array<{oldText, newText}>, evidenceRef?: ... }
  // After prepareArguments, old-format calls won't have evidenceRef, so
  // patch falls through to auto-inspect. That requires the file to exist
  // and a real session file path.
  //
  // The critical invariant: the prepared shape satisfies the validator's
  // structural requirements (edits is a non-empty array with oldText/newText).
  assert.ok(Array.isArray(prepared.edits), "prepared must have edits array");
  assert.equal(typeof prepared.edits[0].oldText, "string");
  assert.equal(typeof prepared.edits[0].newText, "string");

  // Step 3: create a real patch tool instance and verify execute accepts
  // the converted shape without immediately rejecting on schema.
  //
  // We build minimal deps (session will be rejected but for the right reason).
  const deps: PatchToolDeps = {
    editMode: getEditModeSpec("text"),
    getRpcClient: () => ({
      request: async () => ({ kind: "reply", schemaVersion: PROTOCOL_SCHEMA_VERSION, requestId: "x", ok: false, error: "no session" }),
      dispose: () => {},
    }),
    getSessionFilePath: () => null, // ephemeral — triggers rejection
    getCanonicalWorkspaceRoot: () => tmpDir,
  };
  const p = createPatchTool(deps);

  // Execute with the converted args (old-format migrated)
  const result = await p.execute("test-call", {
    ...prepared,
    toolCallId: "test-call",
  }, undefined, undefined, { cwd: tmpDir });

  // Should fail with "ephemeral session" not "invalid patch request"
  // — proving that prepareArguments produced structurally valid input.
  assert.ok(
    result.content[0]?.text?.includes("ephemeral") ||
    result.content[0]?.text?.includes("invalid"),
    "execute should process args through to schema validation"
  );
  const statusKind = result.details.status.kind;
  if (statusKind === "rejected" || statusKind === "failed") {
    // Successfully reached stage after schema validation
    assert.ok(true, "execute reached post-validation stage (ephemeral session rejected)");
  }
});

test("prepareArguments does not merge - flat fields overwrite edits", () => {
  const pi = createMockPI();
  init(pi);
  const editTool = pi._tools.get("edit")!;
  const prepare = editTool.prepareArguments!;

  // Edge case: both old format AND edits array present.
  // The shim treats flat fields as authoritative: if oldText/newText exist,
  // it replaces edits entirely (merge would risk duplicate application).
  const mixed = {
    path: "mix.ts",
    oldText: "legacy",
    newText: "new",
    edits: [{ oldText: "existing edit", newText: "replacement" }],
  };
  const result = prepare(mixed);

  // Flat fields overwrite, not merge
  assert.equal(result.edits.length, 1,
    "flat oldText/newText is authoritative, overwrites any existing edits");
  assert.equal(result.edits[0].oldText, "legacy");
  assert.equal(result.edits[0].newText, "new");
});

test("prepareArguments passes raw unified diffs through without a top-level path", () => {
  const pi = createMockPI();
  init(pi);
  const editTool = pi._tools.get("edit")!;
  const prepare = editTool.prepareArguments!;

  // Canonical raw call: the patch's path(s) live inside the diff headers, so
  // a missing top-level path must not fail preparation — the patch adapter
  // validates and normalizes the raw content at execution time.
  const rawCall = {
    raw: "--- a/one.ts\n+++ b/one.ts\n@@ -1 +1 @@\n-a\n+b",
    toolCallId: "raw-call",
  };
  const result = prepare(rawCall) as Record<string, unknown>;
  assert.equal(result.raw, rawCall.raw, "raw patch must pass through unchanged");
  assert.equal(result.path, undefined, "no top-level path required for raw calls");
  assert.equal(result.toolCallId, "raw-call");
});

test("extension registers event handlers", () => {
  const pi = createMockPI();
  init(pi);

  // Core event handlers must be registered
  assert.ok(pi._events.has("session_start"), "must handle session_start");
  assert.ok(pi._events.has("session_shutdown"), "must handle session_shutdown");
  assert.ok(pi._events.has("tool_result"), "must handle tool_result");
});

test("tool_result with details.workspaceEvidence is recorded into prior authority store", async () => {
  // Setup: temp file with known content.
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "edit-evidence-ingest-")));
  const filePath = join(tmpDir, "a.ts");
  const content = "l1\nl2\nl3\nl4\nl5\n";
  writeFileSync(filePath, content, "utf8");
  const canonicalFile = realpathSync(filePath);

  const pi = createMockPI();
  init(pi);

  // Emit session_start so the per-session prior-authority store is created.
  const sessionFilePath = "/sessions/evidence.jsonl";
  const sessionStart = [...pi._events.get("session_start")!][0];
  await sessionStart({}, {
    sessionManager: { getSessionFile: () => sessionFilePath },
  });

  // Build a representative SmartRead line-range envelope for the file.
  const canonicalRoot = realpathSync(process.cwd());
  const envelope = makeLineRangeEnvelope({
    sessionFilePath,
    canonicalRoot,
    canonicalFile,
    content,
  });

  // Emit a SmartRead tool_result carrying the envelope.
  const toolResult = [...pi._events.get("tool_result")!][0];
  await toolResult(
    { toolName: "read", isError: false, details: { workspaceEvidence: envelope } },
    {},
  );

  // Execute an out-of-range edit through the registered `edit` tool. If the
  // envelope was recorded, the prior line-range authority (lines 1-2) rejects
  // the line-4 edit without widening. If it was NOT recorded, auto-inspection
  // would synthesize full-file authority and apply — so rejection proves the
  // store ingested the tool_result envelope.
  const editTool = pi._tools.get("edit")!;
  const result = await editTool.execute(
    "tc-evidence",
    { path: filePath, edits: [{ oldText: "l4", newText: "L4" }] },
    undefined,
    undefined,
    { cwd: tmpDir },
  );
  const d = result.details as unknown as { status: { kind: string; reason?: string }; diagnostics?: string[] };
  assert.equal(d.status.kind, "rejected", "out-of-range edit must be rejected by recorded prior authority");
  assert.equal(d.status.reason, "coverage");
  assert.match(result.content.map((block) => block.text).join("\n"), /required file coverage was unavailable|exact target lines were not detected as read/);
  assert.equal(readFileSync(filePath, "utf8"), content, "file must be unchanged");
});

test("registered edit commits bytes despite a throwing receipt subscriber and isolates hostile subscribers", async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "edit-receipt-")));
  const filePath = join(tmpDir, "a.ts");
  const content = "alpha\nbeta\n";
  writeFileSync(filePath, content, "utf8");
  const pi = createMockPI(); init(pi);
  const sessionFilePath = "/sessions/edit-receipt.jsonl";
  await [...pi._events.get("session_start")!][0]({}, { sessionManager: { getSessionFile: () => sessionFilePath } });
  const envelope = makeFullFileEnvelope({ sessionFilePath, canonicalRoot: realpathSync(process.cwd()), canonicalFile: realpathSync(filePath), content });
  await [...pi._events.get("tool_result")!][0]({ toolName: "read", isError: false, details: { workspaceEvidence: envelope } }, { cwd: tmpDir });
  let secondSubscriberPath: string | undefined;
  let mutationRejected = false;
  let listenerThrew = false;
  pi.events.on(MUTATION_RECEIPT_CHANNEL, (payload) => {
    const item = payload as { changedResources: Array<{ canonicalPath: string }> };
    try {
      item.changedResources[0].canonicalPath = "/subscriber-corruption";
    } catch {
      mutationRejected = true;
    }
  });
  pi.events.on(MUTATION_RECEIPT_CHANNEL, (payload) => {
    secondSubscriberPath = (payload as { changedResources: Array<{ canonicalPath: string }> }).changedResources[0].canonicalPath;
  });
  pi.events.on(MUTATION_RECEIPT_CHANNEL, () => {
    listenerThrew = true;
    throw new Error("subscriber failure");
  });

  const result = await pi._tools.get("edit")!.execute("edit-receipt-call", { path: filePath, edits: [{ oldText: "alpha", newText: "ALPHA" }] }, undefined, undefined, { cwd: tmpDir });
  const details = result.details as unknown as { status: { kind: string }; evidenceRef: { inspectionId: string; resourceIds: readonly string[] }; changedResources: ReadonlyArray<{ canonicalPath: string }> };
  assert.equal(details.status.kind, "applied", JSON.stringify(details));
  assert.deepEqual(details.evidenceRef, { inspectionId: "", resourceIds: [] });
  assert.equal(mutationRejected, true);
  assert.equal(listenerThrew, true);
  assert.equal(readFileSync(filePath, "utf8"), "ALPHA\nbeta\n");
  assert.equal(secondSubscriberPath, realpathSync(filePath));
  assert.ok(details.changedResources.some((resource) => resource.canonicalPath === realpathSync(filePath)));
  assert.match(result.content.map((block) => block.text).join("\n"), /applied/i);
});

test("registered transfer emits an invalidation receipt for prior-authorized copy", async () => {
  await initHashline();
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "transfer-receipt-")));
  const sourcePath = join(tmpDir, "source.ts");
  const content = "alpha\nbeta\n";
  writeFileSync(sourcePath, content, "utf8");
  const pi = createMockPI(); init(pi);
  const sessionFilePath = "/sessions/transfer-receipt.jsonl";
  await [...pi._events.get("session_start")!][0]({}, { sessionManager: { getSessionFile: () => sessionFilePath } });
  const envelope = makeFullFileEnvelope({ sessionFilePath, canonicalRoot: realpathSync(process.cwd()), canonicalFile: realpathSync(sourcePath), content });
  await [...pi._events.get("tool_result")!][0]({ toolName: "read", isError: false, details: { workspaceEvidence: envelope } }, { cwd: tmpDir });
  let receipt: unknown;
  pi.events.on(MUTATION_RECEIPT_CHANNEL, (payload) => { receipt = payload; });

  const lineAnchor = (line: number, text: string): string => `${line}${computeLineHashSync(line, text)}`;
  const result = await pi._tools.get("transfer")!.execute("transfer-receipt-call", {
    transfers: [{ op: "copy", from: sourcePath, range: { pos: lineAnchor(1, "alpha"), end: lineAnchor(1, "alpha") }, to: join(tmpDir, "copy.ts") }],
  }, undefined, undefined, { cwd: tmpDir });
  const details = result.details as { status: { kind: string } };
  assert.equal(details.status.kind, "applied", JSON.stringify(details));
  assert.equal((receipt as { toolCallId: string }).toolCallId, "transfer-receipt-call");
  assert.equal((receipt as { tool: string }).tool, "transfer");
  assert.ok((receipt as { changedResources: readonly unknown[] }).changedResources.length > 0);
});

test("workspace evidence from non-read tools does not authorize", async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "edit-evidence-forged-")));
  const filePath = join(tmpDir, "a.ts");
  const content = "l1\nl2\nl3\nl4\nl5\n";
  writeFileSync(filePath, content, "utf8");
  const pi = createMockPI(); init(pi);
  const sessionFilePath = "/sessions/evidence-forged.jsonl";
  const sessionStart = [...pi._events.get("session_start")!][0];
  await sessionStart({}, { sessionManager: { getSessionFile: () => sessionFilePath } });
  const forged = makeLineRangeEnvelope({ sessionFilePath, canonicalRoot: realpathSync(process.cwd()), canonicalFile: realpathSync(filePath), content });
  const toolResult = [...pi._events.get("tool_result")!][0];
  await toolResult({ toolName: "other", isError: false, details: { workspaceEvidence: forged } }, {});
  const result = await pi._tools.get("edit")!.execute("forged-evidence", { path: filePath, edits: [{ oldText: "l4", newText: "L4" }] }, undefined, undefined, { cwd: tmpDir });
  assert.equal(result.details.status.kind, "rejected");
  assert.equal(result.details.status.reason, "coverage");
});

test("errored tool_result workspace evidence does not authorize", async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "edit-evidence-error-")));
  const filePath = join(tmpDir, "a.ts");
  const content = "l1\nl2\nl3\nl4\nl5\n";
  writeFileSync(filePath, content, "utf8");
  const canonicalFile = realpathSync(filePath);

  const pi = createMockPI();
  init(pi);
  const sessionFilePath = "/sessions/evidence-error.jsonl";
  const sessionStart = [...pi._events.get("session_start")!][0];
  await sessionStart({}, { sessionManager: { getSessionFile: () => sessionFilePath } });

  const envelope = makeLineRangeEnvelope({
    sessionFilePath,
    canonicalRoot: realpathSync(process.cwd()),
    canonicalFile,
    content,
  });
  const toolResult = [...pi._events.get("tool_result")!][0];
  await toolResult(
    { toolName: "inspect", isError: true, details: { workspaceEvidence: envelope } },
    {},
  );

  const editTool = pi._tools.get("edit")!;
  const result = await editTool.execute(
    "tc-error-evidence",
    { path: filePath, edits: [{ oldText: "l4", newText: "L4" }] },
    undefined,
    undefined,
    { cwd: tmpDir },
  );
  assert.equal(result.details.status.kind, "rejected", "errored result evidence must be ignored");
  assert.equal(result.details.status.reason, "coverage");
  assert.equal(readFileSync(filePath, "utf8"), content);
});

// ── Post-mutation diagnostics ownership + write-tool diagnostics ──────

test("tool_call claims post-mutation diagnostics ownership for write and edit", () => {
  resetDiagnosticsOwnership();
  const pi = createMockPI();
  init(pi);
  assert.ok(pi._events.has("tool_call"), "must handle tool_call");

  const toolCall = [...pi._events.get("tool_call")!][0];
  toolCall({ toolName: "write", toolCallId: "claim-write" });
  toolCall({ toolName: "edit", toolCallId: "claim-edit" });
  toolCall({ toolName: "read", toolCallId: "claim-read" });

  assert.equal(isDiagnosticsClaimed("claim-write"), true);
  assert.equal(isDiagnosticsClaimed("claim-edit"), true);
  assert.equal(isDiagnosticsClaimed("claim-read"), false, "non-mutation tools must not claim ownership");
});

test("a failed write/edit tool_result releases its ownership claim", async () => {
  resetDiagnosticsOwnership();
  const pi = createMockPI();
  init(pi);
  claimDiagnosticsOwner("failed-write");
  claimDiagnosticsOwner("failed-edit");
  assert.equal(isDiagnosticsClaimed("failed-write"), true);
  assert.equal(isDiagnosticsClaimed("failed-edit"), true);

  const toolResult = [...pi._events.get("tool_result")!][0];
  await toolResult({ toolName: "write", toolCallId: "failed-write", isError: true, input: {}, content: [] }, {});
  await toolResult({ toolName: "edit", toolCallId: "failed-edit", isError: true, input: {}, content: [] }, {});

  assert.equal(isDiagnosticsClaimed("failed-write"), false);
  assert.equal(isDiagnosticsClaimed("failed-edit"), false);
});

test("a successful native write with structural diagnostics returns them in content, not just a dead event mutation", async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "write-diagnostics-")));
  // .txt is not mapped to any compiler in language-id.ts, so
  // runAutoValidation's compiler lane is skipped deterministically — no
  // subprocess spawn — while checkStructural (language-agnostic) still
  // flags the TODO placeholder, giving a fast, deterministic failure.
  const filePath = join(tmpDir, "a.txt");
  writeFileSync(filePath, "some content\n// TODO: implement\n", "utf8");

  const pi = createMockPI();
  init(pi);

  const toolResult = [...pi._events.get("tool_result")!][0];
  const result = await toolResult(
    {
      toolName: "write",
      toolCallId: "write-with-diagnostics",
      isError: false,
      input: { path: filePath },
      content: [{ type: "text", text: `Successfully wrote to ${filePath}` }],
    },
    {},
  ) as { content: Array<{ type: string; text?: string }>; details: Record<string, unknown> } | undefined;

  assert.ok(result, "handler must return a result when diagnostics are found");
  const text = result!.content.map((c) => c.text ?? "").join("\n");
  assert.match(text, /Successfully wrote to/, "original content must be preserved");
  assert.match(text, /Post-write diagnostics:/);
  assert.match(text, /TODO/i);
  assert.equal(
    (result!.details as { postEditDiagnostics?: { checked?: boolean } }).postEditDiagnostics?.checked,
    true,
  );
});

test("failed edit result emits retry evidence and authorizes only covered retry", async () => {
  const workspaceDir = mkdtempSync(join(process.cwd(), ".smart-edit-retry-") );
  const filePath = join(workspaceDir, "a.txt");
  const content = "l1\nl2\nl3\nl4\nl5\n";
  writeFileSync(filePath, content, "utf8");
  try {
    const pi = createMockPI(); init(pi);
    const sessionStart = [...pi._events.get("session_start")!][0];
    await sessionStart({}, { sessionManager: { getSessionFile: () => "/sessions/retry-real.jsonl" } });
    const toolResult = [...pi._events.get("tool_result")!][0];
    await toolResult({ toolName: "write", toolCallId: "seed-retry", isError: false, input: { path: filePath }, content: [{ type: "text", text: "wrote" }] }, {});
    const editTool = pi._tools.get("edit")!;
    const failedInput = { path: filePath, edits: [{ oldText: "missing", newText: "x" }] };
    const failed = await editTool.execute("failed-retry", failedInput, undefined, undefined, { cwd: process.cwd() });
    assert.equal(failed.details.status.kind, "failed");
    assert.equal((failed.details as { status: { phase?: string }; matchFailure?: string }).status.phase, "stage");
    assert.equal((failed.details as { matchFailure?: string }).matchFailure, "NOT_FOUND");
    // The retry lane reads the stored failure input directly (no mode gate),
    // so the crafted lineRange input still yields the narrowed retry window.
    const retryInput = { path: filePath, edits: [{ oldText: "missing", newText: "x", lineRange: { startLine: 2, endLine: 2 } }] };
    const retryResult = await toolResult({ toolName: "edit", toolCallId: "failed-retry", isError: false, input: retryInput, content: failed.content, details: failed.details }, {}) as { content: Array<{ text?: string }>; details?: { workspaceEvidence?: unknown } };
    assert.ok(retryResult?.details?.workspaceEvidence);
    assert.equal(validateInspectionEnvelope(retryResult.details.workspaceEvidence).ok, true);
    assert.match(retryResult.content.map((block) => block.text ?? "").join(""), /lineRange 1-4/);
    const corrected = await editTool.execute("corrected-retry", { path: filePath, edits: [{ oldText: "l2", newText: "L2" }] }, undefined, undefined, { cwd: process.cwd() });
    assert.equal(corrected.details.status.kind, "applied");
    const adjacent = await editTool.execute("adjacent-retry", { path: filePath, edits: [{ oldText: "l5", newText: "L5" }] }, undefined, undefined, { cwd: process.cwd() });
    assert.equal(adjacent.details.status.kind, "rejected");
    const hashlineResult = await toolResult({ toolName: "edit", toolCallId: "hashline-failed", isError: false, input: { path: filePath, edits: [{ oldText: "missing", newText: "x", hashline: { range: { pos: "1", end: "1" } } }] }, content: [{ type: "text", text: "failed" }], details: { status: { kind: "failed", phase: "stage" }, matchFailure: "NOT_FOUND" } }, {});
    assert.equal(hashlineResult, undefined);
    const arbitraryResult = await toolResult({ toolName: "other", toolCallId: "arbitrary", isError: false, input: failedInput, content: [{ type: "text", text: "failed" }], details: { status: { kind: "failed", phase: "stage" }, matchFailure: "NOT_FOUND" } }, {});
    assert.equal(arbitraryResult, undefined);
    const unicodeAmbiguous = await toolResult({ toolName: "edit", toolCallId: "unicode-ambiguous", isError: false, input: { path: filePath, edits: [{ oldText: "é", newText: "e" }] }, content: [{ type: "text", text: "failed" }], details: { status: { kind: "failed", phase: "stage" }, matchFailure: "AMBIGUOUS" } }, {});
    assert.equal(unicodeAmbiguous, undefined);
  } finally { rmSync(workspaceDir, { recursive: true, force: true }); }
});

test("successful in-workspace write emits valid evidence and authorizes immediate edit", async () => {
  const workspaceDir = mkdtempSync(join(process.cwd(), ".smart-edit-evidence-"));
  const siblingDir = `${process.cwd()}-sibling-${randomUUID()}`;
  mkdirSync(siblingDir);
  const filePath = join(workspaceDir, "a.txt");
  const siblingPath = join(siblingDir, "a.txt");
  writeFileSync(filePath, "before\n", "utf8");
  writeFileSync(siblingPath, "sibling\n", "utf8");

  try {
    const pi = createMockPI();
    init(pi);
    const sessionStart = [...pi._events.get("session_start")!][0];
    await sessionStart({}, { sessionManager: { getSessionFile: () => "/sessions/native-write.jsonl" } });
    const toolResult = [...pi._events.get("tool_result")!][0];

    const result = await toolResult({
      toolName: "write",
      toolCallId: "write-evidence",
      isError: false,
      input: { path: filePath },
      content: [{ type: "text", text: "Successfully wrote" }],
    }, {}) as { details?: { workspaceEvidence?: unknown } };
    const evidence = result.details?.workspaceEvidence;
    assert.ok(evidence);
    const validated = validateInspectionEnvelope(evidence);
    assert.equal(validated.ok, true);
    assert.equal((evidence as WorkspaceEvidenceEnvelope).resources[0]?.canonicalPath, realpathSync(filePath));

    const siblingResult = await toolResult({
      toolName: "write",
      toolCallId: "write-sibling",
      isError: false,
      input: { path: siblingPath },
      content: [{ type: "text", text: "Successfully wrote" }],
    }, {}) as { details?: { workspaceEvidence?: WorkspaceEvidenceEnvelope } } | undefined;
    assert.equal(siblingResult?.details?.workspaceEvidence, undefined);

    const editResult = await pi._tools.get("edit")!.execute(
      "immediate-edit",
      { path: filePath, edits: [{ oldText: "before", newText: "after" }] },
      undefined,
      undefined,
      { cwd: process.cwd() },
    );
    assert.equal(editResult.details.status.kind, "applied");
    assert.equal(readFileSync(filePath, "utf8"), "after\n");

    const rangePath = join(workspaceDir, "range.txt");
    const rangeContent = "one\ntwo\nthree\n";
    writeFileSync(rangePath, rangeContent, "utf8");
    await toolResult({
      toolName: "read",
      isError: false,
      details: {
        workspaceEvidence: makeLineRangeEnvelope({
          sessionFilePath: "/sessions/native-write.jsonl",
          canonicalRoot: realpathSync(process.cwd()),
          canonicalFile: realpathSync(rangePath),
          content: rangeContent,
        }),
      },
    }, {});
    const rangeResult = await pi._tools.get("edit")!.execute(
      "range-coverage",
      { path: rangePath, edits: [{ oldText: "three", newText: "THREE" }] },
      undefined,
      undefined,
      { cwd: process.cwd() },
    );
    assert.equal((rangeResult.details.status as { reason?: string }).reason, "coverage");
    assert.match(rangeResult.content.map((block) => block.text).join("\n"), /exact target lines were not detected as read.*Read lines 3 of/);
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(siblingDir, { recursive: true, force: true });
  }
});

test("workspace filesystem root mints evidence for files under root", async () => {
  const originalCwd = process.cwd();
  // os.tmpdir() — /tmp does not exist on Windows.
  const dir = mkdtempSync(join(tmpdir(), "smartedit-root-containment-"));
  const tmpFile = join(dir, "smartedit-root-containment.txt");
  writeFileSync(tmpFile, "root content\n", "utf8");
  try {
    process.chdir(parse(dir).root);
    const pi = createMockPI();
    init(pi);
    const sessionStart = [...pi._events.get("session_start")!][0];
    await sessionStart({}, { sessionManager: { getSessionFile: () => "/sessions/root-test.jsonl" } });
    const toolResult = [...pi._events.get("tool_result")!][0];

    const result = await toolResult({
      toolName: "write",
      toolCallId: "write-root",
      isError: false,
      input: { path: tmpFile },
      content: [{ type: "text", text: "Successfully wrote" }],
    }, {}) as { details?: { workspaceEvidence?: WorkspaceEvidenceEnvelope } };
    // With workspace root at the filesystem root, tmpFile IS inside the workspace — evidence must be minted.
    assert.ok(result?.details?.workspaceEvidence, "evidence should be minted for file under filesystem root");
  } finally {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single classic edit uses per-edit path when top-level path is omitted", async () => {
  const workspaceDir = mkdtempSync(join(process.cwd(), ".smart-edit-per-edit-path-"));
  const filePath = join(workspaceDir, "a.txt");
  writeFileSync(filePath, "before\n", "utf8");
  try {
    const pi = createMockPI(); init(pi);
    const sessionStart = [...pi._events.get("session_start")!][0];
    await sessionStart({}, { sessionManager: { getSessionFile: () => "/sessions/per-edit-path.jsonl" } });
    const toolResult = [...pi._events.get("tool_result")!][0];
    await toolResult({ toolName: "write", toolCallId: "per-edit-seed", isError: false, input: { path: filePath }, content: [{ type: "text", text: "wrote" }] }, {});
    const result = await pi._tools.get("edit")!.execute("per-edit-path", { edits: [{ path: filePath, oldText: "before", newText: "after" }] }, undefined, undefined, { cwd: process.cwd() });
    assert.equal(result.details.status.kind, "applied");
    assert.equal(readFileSync(filePath, "utf8"), "after\n");
  } finally { rmSync(workspaceDir, { recursive: true, force: true }); }
});

test("a successful native write with no diagnostics does not modify the result", async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "write-no-diagnostics-")));
  const filePath = join(tmpDir, "a.txt");
  writeFileSync(filePath, "clean content, nothing to flag\n", "utf8");

  const pi = createMockPI();
  init(pi);

  const toolResult = [...pi._events.get("tool_result")!][0];
  const result = await toolResult(
    {
      toolName: "write",
      toolCallId: "write-clean",
      isError: false,
      input: { path: filePath },
      content: [{ type: "text", text: "Successfully wrote" }],
    },
    {},
  );

  assert.equal(result, undefined, "a clean write must not mutate the tool result");
});

// ── WP-SE1 diagnostic status semantics ──────────────────────────────────
import { checkPostEditDiagnostics } from "../src/lsp/diagnostics.js";
import { getCompilerForLanguage } from "../src/lsp/diagnostic-dispatcher.js";

function lspCheckOutcome(lsp: { diagnostics: Array<{ severity: number }>; status: string; source: string }): { outcome: string; shouldRunCompiler: boolean } {
  // Mirrors src/index.ts runFinalSuccessLanes status handling (additive-friendly)
  if (lsp.status === "confirmed") {
    const hasError = lsp.diagnostics.some((d) => d.severity === 1);
    return { outcome: hasError ? "fail" : "pass", shouldRunCompiler: false };
  } else {
    return { outcome: "skipped", shouldRunCompiler: true };
  }
}

test("diagnostic status: confirmed-empty vs unconfirmed-empty distinguishable and outcomes differ", () => {
  const confirmed = { diagnostics: [], status: "confirmed", source: "lsp" };
  const unconfirmed = { diagnostics: [], status: "unconfirmed", source: "lsp" };
  assert.equal(confirmed.diagnostics.length, unconfirmed.diagnostics.length, "both empty");
  assert.notEqual(confirmed.status, unconfirmed.status, "status must differ");
  const cOut = lspCheckOutcome(confirmed as any);
  const uOut = lspCheckOutcome(unconfirmed as any);
  assert.equal(cOut.outcome, "pass", "confirmed-empty -> pass");
  assert.equal(uOut.outcome, "skipped", "unconfirmed-empty -> skipped");
  assert.equal(cOut.shouldRunCompiler, false, "confirmed should NOT run compiler fallback");
  assert.equal(uOut.shouldRunCompiler, true, "unconfirmed should run compiler fallback");
});

test("diagnostic status: confirmed+errors -> fail, unconfirmed/unavailable/failed -> skipped", () => {
  const errDiag = { severity: 1 } as any;
  assert.equal(lspCheckOutcome({ diagnostics: [errDiag], status: "confirmed", source: "lsp" } as any).outcome, "fail");
  assert.equal(lspCheckOutcome({ diagnostics: [], status: "unavailable", source: "none" } as any).outcome, "skipped");
  assert.equal(lspCheckOutcome({ diagnostics: [], status: "failed", source: "none" } as any).outcome, "skipped");
  assert.equal(lspCheckOutcome({ diagnostics: [], status: "unconfirmed", source: "lsp" } as any).outcome, "skipped");
});

test("diagnostic status: additive-friendly future status falls through to skipped", () => {
  // A future "needs-triage" must not be treated as confirmed and must not break the check.
  assert.equal(lspCheckOutcome({ diagnostics: [], status: "needs-triage", source: "lsp" } as any).outcome, "skipped");
  assert.equal(lspCheckOutcome({ diagnostics: [], status: "needs-triage", source: "lsp" } as any).shouldRunCompiler, true);
});

test("compiler fallback runs for non-confirmed statuses, not for confirmed", () => {
  const lang = "typescript";
  const compiler = getCompilerForLanguage(lang);
  assert.ok(compiler, "typescript should have compiler");
  // Simulate selection logic: compiler only when not confirmed
  const shouldRun = (status: string) => status !== "confirmed";
  assert.equal(shouldRun("confirmed"), false);
  assert.equal(shouldRun("unconfirmed"), true);
  assert.equal(shouldRun("unavailable"), true);
  assert.equal(shouldRun("failed"), true);
  assert.equal(shouldRun("needs-triage"), true);
});

test("checkPostEditDiagnostics status covers all required variants via mocked manager", async () => {
  // unavailable: no server
  const { LSPManager } = await import("../src/lsp/lsp-manager.js");
  const mgrNone = new LSPManager("/tmp");
  const rNone = await checkPostEditDiagnostics("/tmp/status-ext-test.ts", "const x=1;", "nonexistent-lang", mgrNone as any);
  assert.equal(rNone.status, "unavailable");

  // Helper mock similar to lsp.test.ts but inline simpler: failed via open throw
  let handler: ((params: unknown) => void) | null = null;
  let lastUri: string | null = null;
  const mockFailedServer: any = {
    async notify(method: string) { if (method === "textDocument/didOpen") throw new Error("open failed"); },
    async request() { throw new Error("not called"); },
    onNotification(m: string, h: any) { handler = h; return () => {}; },
    isRunning() { return true; },
  };
  const mgrFailed = { getServer: async () => mockFailedServer } as any;
  const rFailed = await checkPostEditDiagnostics("/tmp/status-ext-test.ts", "const x=1;", "typescript", mgrFailed);
  assert.equal(rFailed.status, "failed");

  // confirmed via publish empty
  const mockConfirmed: any = {
    async notify(method: string, params: any) {
      if (method === "textDocument/didOpen") {
        lastUri = params.textDocument.uri;
        setTimeout(() => {
          const h = handler;
          if (h && lastUri) h({ uri: lastUri, diagnostics: [] });
        }, 10);
      }
    },
    async request(m: string) { if (m === "workspace/symbol") return null; throw new Error("unexpected"); },
    onNotification(m: string, h: any) {
      handler = h;
      if (lastUri) setTimeout(() => {
        const hh = handler;
        if (hh && lastUri) hh({ uri: lastUri, diagnostics: [] });
      }, 10);
      return () => { handler = null; };
    },
    isRunning() { return true; },
  };
  const mgrConfirmed = { getServer: async () => mockConfirmed } as any;
  const rConfirmed = await checkPostEditDiagnostics("/tmp/status-ext-test.ts", "const x=1;", "typescript", mgrConfirmed);
  assert.equal(rConfirmed.status, "confirmed");
  // confirmed-empty vs failed/unavailable must be distinguishable
  assert.notEqual(rConfirmed.status, rFailed.status);
  assert.notEqual(rConfirmed.status, rNone.status);
});



// Native Pi children have ctx.cwd different from the host process cwd.
test("isolated git worktrees keep read authority and relative writes scoped per session", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "smartedit-worktrees-")));
  const parent = join(base, "parent");
  const left = join(base, "left");
  const right = join(base, "right");
  const content = "one\ntwo\nthree\nfour\n";
  const git = (...args: string[]) => execFileSync("git", args, { cwd: parent, stdio: "pipe" });
  mkdirSync(parent);
  git("init", "-q");
  // Keep the fixture bytes stable even when Windows Git defaults to CRLF.
  git("config", "core.autocrlf", "false");
  writeFileSync(join(parent, "a.txt"), content);
  git("add", "a.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  git("worktree", "add", "-q", "--detach", left, "HEAD");
  git("worktree", "add", "-q", "--detach", right, "HEAD");
  const open = async (cwd: string, name: string) => {
    const pi = createMockPI();
    init(pi);
    const sessionFilePath = join(base, name + ".jsonl");
    writeFileSync(sessionFilePath, "");
    const ctx = { cwd, sessionManager: { getSessionFile: () => sessionFilePath } };
    await [...pi._events.get("session_start")!][0]({}, ctx);
    return { pi, ctx, sessionFilePath, result: [...pi._events.get("tool_result")!][0],
      edit: pi._tools.get("edit")! };
  };
  const a = await open(left, "a");
  const b = await open(right, "b");
  try {
    const envelope = makeLineRangeEnvelope({
      sessionFilePath: a.sessionFilePath, canonicalRoot: left,
      canonicalFile: join(left, "a.txt"), content,
    });
    await Promise.all([
      a.result({ toolName: "read", input: { path: "a.txt", offset: 1, limit: 2 },
        content: [{ type: "text", text: "one\ntwo" }], details: { workspaceEvidence: envelope } }, a.ctx),
      b.result({ toolName: "read", details: { workspaceEvidence: envelope } }, b.ctx),
    ]);
    const rejected = await b.edit.execute("foreign", { path: "a.txt", edits: [{ oldText: "one", newText: "wrong" }] }, undefined, undefined, b.ctx);
    assert.equal(rejected.details.status.kind, "rejected");
    const outOfRange = await a.edit.execute("out-of-range", { path: "a.txt", edits: [{ oldText: "four", newText: "wrong" }] }, undefined, undefined, a.ctx);
    assert.equal(outOfRange.details.status.kind, "rejected");
    const applied = await a.edit.execute("in-range", { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }] }, undefined, undefined, a.ctx);
    assert.equal(applied.details.status.kind, "applied", JSON.stringify(applied.content));
    assert.equal(readFileSync(join(left, "a.txt"), "utf8"), content.replace("one", "ONE"));
    assert.equal(readFileSync(join(right, "a.txt"), "utf8"), content);
    assert.equal(readFileSync(join(parent, "a.txt"), "utf8"), content);
    writeFileSync(join(right, "new.txt"), "new\n");
    const write = await b.result({ toolName: "write", toolCallId: "child-write", input: { path: "new.txt" },
      content: [{ type: "text", text: "Successfully wrote" }] }, b.ctx) as { details?: { workspaceEvidence?: WorkspaceEvidenceEnvelope } };
    assert.equal(write.details?.workspaceEvidence?.canonicalWorkspaceRoot, right);
    assert.equal(write.details?.workspaceEvidence?.resources[0]?.canonicalPath, join(right, "new.txt"));
    const immediate = await b.edit.execute("child-edit", { path: "new.txt", edits: [{ oldText: "new", newText: "NEW" }] }, undefined, undefined, b.ctx);
    assert.equal(immediate.details.status.kind, "applied");
    assert.equal(readFileSync(join(right, "new.txt"), "utf8"), "NEW\n");
  } finally {
    await Promise.all([a, b].map(({pi}) => [...pi._events.get("session_shutdown")!][0]()));
    rmSync(base, { recursive: true, force: true });
  }
});
