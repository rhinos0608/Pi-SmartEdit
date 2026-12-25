import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleSingleReadResult, handleMultiReadResult, handleIntentReadResult, ingestWorkspaceEvidence } from "../src/extension/read-events.js";
import { getSnapshot, getAllSessionPaths } from "../src/context/read-cache.js";
import { createPriorAuthorityStore } from "../src/context/evidence-authority.js";
import { PROTOCOL_SCHEMA_VERSION, hashSessionFilePath, inspectionIdFor, resourceIdFor, sha256OfString, type WorkspaceEvidenceEnvelope, type InspectedResource } from "@rhinos0608/pi-workspace-protocol";
import { fastHash } from "../src/core/types.js";

function textRows(lines: string[], start = 1): string {
    return lines.map((line, i) => `${start + i}|${line}`).join("\n");
}

test("full text-mode N| read records complete authority", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "smartedit-read-text-")));
    const path = join(root, "a.ts");
    const raw = "alpha\nbeta\ngamma";
    writeFileSync(path, raw, "utf8");
    const rendered = textRows(raw.split("\n"));

    const handled = await handleSingleReadResult({
        toolName: "read",
        isError: false,
        input: { path: "a.ts" },
        content: [{ type: "text", text: rendered }],
    }, root);
    assert.equal(handled, true);

    const snapshot = getSnapshot("a.ts", root);
    assert.ok(snapshot, "snapshot must exist after text-mode read");
    assert.equal(snapshot.partial, false);
    assert.equal(snapshot.contentHash, fastHash(raw));
});

test("offset/limit text-mode N| read records partial authority from the offset", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "smartedit-read-text-partial-")));
    const path = join(root, "a.ts");
    const raw = "one\ntwo\nthree\nfour\nfive";
    writeFileSync(path, raw, "utf8");
    const rendered = textRows(["three", "four"], 3);

    await handleSingleReadResult({
        toolName: "read",
        isError: false,
        input: { path: "a.ts", offset: 3, limit: 2 },
        content: [{ type: "text", text: rendered }],
    }, root);

    const snapshot = getSnapshot("a.ts", root);
    assert.ok(snapshot, "snapshot must exist after partial text-mode read");
    assert.equal(snapshot.partial, true);
    assert.equal(snapshot.contentHash, fastHash(raw));
});


function evidenceFixture(root: string, relative: string, content: string, range?: { startLine: number; endLine: number }): WorkspaceEvidenceEnvelope {
    const canonicalPath = join(root, relative);
    const sessionId = hashSessionFilePath(join(root, "session.jsonl"));
    const allowedRanges = [range ?? { startLine: 1, endLine: content.split("\n").length }];
    const resource: InspectedResource = {
        resourceId: resourceIdFor(range ? { canonicalPath, kind: "range", range } : { canonicalPath, kind: "full" }),
        canonicalPath,
        kind: range ? "range" : "full",
        coverage: range ? "line-range" : "full-file",
        allowedRanges,
        fullFileSha256: sha256OfString(content),
        fresh: true,
        lineCount: allowedRanges[0]!.endLine - allowedRanges[0]!.startLine + 1,
    };
    return {
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        inspectionId: inspectionIdFor({ sessionId, workspaceRoot: root, resources: [{ canonicalPath, ...(range ? { range } : {}) }] }),
        sessionId,
        workspaceRoot: root,
        canonicalWorkspaceRoot: root,
        createdAt: new Date().toISOString(),
        resources: [resource],
    };
}

test("nested read and read aliases never mint strong authority or populate model-visible read caches", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "smartedit-nested-read-")));
    try {
        const store = createPriorAuthorityStore({ sessionFilePath: join(root, "session.jsonl"), canonicalWorkspaceRoot: root });
        const raw = "alpha\nbeta\ngamma";
        for (const toolName of ["read", "read_files", "read_multiple_files", "intent_read"] as const) {
            const relative = `${toolName}.txt`;
            const canonical = join(root, relative);
            writeFileSync(canonical, raw);
            const event = {
                toolName, isError: false, parentToolCallId: "codemode-parent",
                input: { path: relative, files: [{ path: relative }] },
                content: [{ type: "text", text: textRows(raw.split("\n")) }],
                details: { workspaceEvidence: evidenceFixture(root, relative, raw), files: [{ path: relative, ok: true, inclusion: "full" }] },
            };
            ingestWorkspaceEvidence(event, store);
            await handleSingleReadResult(event, root);
            await handleMultiReadResult(event, root);
            await handleIntentReadResult(event, root);
            assert.equal(store.select(canonical), null, `${toolName}: nested grant must be ignored`);
            assert.equal(getSnapshot(relative, root), null, `${toolName}: nested snapshot must not be created`);
            assert.ok(!getAllSessionPaths().includes(canonical), `${toolName}: nested read history must not be created`);
        }
        const partialPath = "partial.txt";
        writeFileSync(join(root, partialPath), raw);
        const partial = {
            toolName: "read", isError: false, parentToolCallId: "codemode-parent",
            input: { path: partialPath, offset: 2, limit: 1 },
            content: [{ type: "text", text: textRows(["beta"], 2) }],
            details: { workspaceEvidence: evidenceFixture(root, partialPath, raw, { startLine: 2, endLine: 2 }) },
        };
        ingestWorkspaceEvidence(partial, store);
        await handleSingleReadResult(partial, root);
        assert.equal(store.select(join(root, partialPath)), null);
        assert.equal(getSnapshot(partialPath, root), null);
        assert.ok(!getAllSessionPaths().includes(join(root, partialPath)));
        // A real, top-level read of those exact lines restores line-range authority.
        const { parentToolCallId: _parent, ...direct } = partial;
        ingestWorkspaceEvidence(direct, store);
        await handleSingleReadResult(direct, root);
        assert.deepEqual(store.select(join(root, partialPath))?.allowedRanges, [{ startLine: 2, endLine: 2 }]);
        assert.ok(getSnapshot(partialPath, root)?.partial);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("nested reads neither widen existing top-level range authority nor refresh stale snapshots", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "smartedit-nested-preserve-")));
    try {
        const store = createPriorAuthorityStore({ sessionFilePath: join(root, "session.jsonl"), canonicalWorkspaceRoot: root });
        const relative = "prior.txt", canonical = join(root, relative), before = "alpha\nbeta\ngamma";
        writeFileSync(canonical, before);
        const direct = {
            toolName: "read", isError: false, input: { path: relative, offset: 2, limit: 1 },
            content: [{ type: "text", text: textRows(["beta"], 2) }],
            details: { workspaceEvidence: evidenceFixture(root, relative, before, { startLine: 2, endLine: 2 }) },
        };
        ingestWorkspaceEvidence(direct, store);
        await handleSingleReadResult(direct, root);
        const prior = store.select(canonical), snapshot = getSnapshot(relative, root);
        assert.ok(prior);
        assert.ok(snapshot);
        const nested = (content: string) => ({
            toolName: "read", isError: false, parentToolCallId: "codemode-parent", input: { path: relative },
            content: [{ type: "text", text: textRows(content.split("\n")) }],
            details: { workspaceEvidence: evidenceFixture(root, relative, content) },
        });
        ingestWorkspaceEvidence(nested(before), store);
        await handleSingleReadResult(nested(before), root);
        assert.deepEqual(store.select(canonical), prior, "same-file nested read may not widen direct authority");
        assert.deepEqual(getSnapshot(relative, root), snapshot, "nested read may not replace direct hashline/snapshot");
        const after = "alpha\nchanged\ngamma";
        writeFileSync(canonical, after);
        ingestWorkspaceEvidence(nested(after), store);
        await handleSingleReadResult(nested(after), root);
        assert.deepEqual(store.select(canonical), prior, "nested read may not refresh authority after mutation");
        assert.deepEqual(getSnapshot(relative, root), snapshot, "nested read may not refresh stale direct snapshot");
        const directAfter = { ...direct, content: [{ type: "text", text: textRows(["changed"], 2) }], details: { workspaceEvidence: evidenceFixture(root, relative, after, { startLine: 2, endLine: 2 }) } };
        ingestWorkspaceEvidence(directAfter, store);
        await handleSingleReadResult(directAfter, root);
        assert.equal(store.select(canonical)?.fullFileSha256, sha256OfString(after));
        assert.equal(getSnapshot(relative, root)?.contentHash, fastHash(after));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
