import { test } from "node:test";
import assert from "node:assert/strict";
import { emitMutationReceipt, emitTrustedMutationReceipt } from "../src/mutation/receipt.js";

test("mutation receipt emits only validated applied changed-resource metadata", () => {
  const emitted: Array<{ channel: string; payload: unknown }> = [];
  const bus = { emit: (channel: string, payload: unknown) => emitted.push({ channel, payload }) };
  const details = {
    tool: "edit",
    status: { kind: "applied" },
    toolCallId: "host-call-1",
    evidenceRef: { inspectionId: "a".repeat(64), resourceIds: ["resource-1"] },
    usedEvidence: ["resource-1"],
    changedResources: [{ resourceId: "resource-1", canonicalPath: "/repo/a.ts", fullFileSha256: "a".repeat(64), coverage: "full-file" }],
    checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] },
    diagnostics: [],
  };
  emitMutationReceipt(bus, "host-call-1", "edit", details);
  assert.deepEqual(emitted, [{
    channel: "workspace:repository:v1:mutation",
    payload: { version: 1, toolCallId: "host-call-1", tool: "edit", changedResources: [details.changedResources[0]] },
  }]);
});

test("trusted registered receipts allow prior-authorized commits without manufacturing evidence", () => {
  const emitted: Array<{ channel: string; payload: unknown }> = [];
  const bus = { emit: (channel: string, payload: unknown) => emitted.push({ channel, payload }) };
  const resource = { resourceId: "a".repeat(64), canonicalPath: "/repo/a.ts", fullFileSha256: "b".repeat(64), newFullFileSha256: "c".repeat(64), coverage: "full-file" };
  const details = {
    tool: "edit", status: { kind: "applied" }, toolCallId: "registered-call",
    evidenceRef: { inspectionId: "", resourceIds: [] }, usedEvidence: [], changedResources: [resource],
    checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] }, diagnostics: [],
  };
  emitTrustedMutationReceipt(bus, "registered-call", "edit", details);
  assert.deepEqual(emitted[0]?.payload, {
    version: 1, toolCallId: "registered-call", tool: "edit", changedResources: [resource],
  });
  assert.equal(emitted.length, 1);
  assert.deepEqual(details.evidenceRef, { inspectionId: "", resourceIds: [] });
  assert.doesNotThrow(() => emitTrustedMutationReceipt({ emit() { throw new Error("subscriber failed"); } }, "registered-call", "edit", details));

  emitMutationReceipt(bus, "registered-call", "edit", details);
  emitTrustedMutationReceipt(bus, "registered-call", "transfer", details);
  emitTrustedMutationReceipt(bus, "other-call", "edit", details);
  emitTrustedMutationReceipt(bus, "registered-call", "edit", { ...details, status: { kind: "failed", phase: "write" } });
  emitTrustedMutationReceipt(bus, "registered-call", "edit", { ...details, changedResources: [] });
  emitTrustedMutationReceipt(bus, "registered-call", "edit", { ...details, changedResources: [{ ...resource, resourceId: "" }] });
  emitTrustedMutationReceipt(bus, "registered-call", "edit", { ...details, changedResources: [{ ...resource, canonicalPath: "/repo/with\0nul" }] });
  const sparseResources: unknown[] = [];
  sparseResources.length = 1;
  emitTrustedMutationReceipt(bus, "registered-call", "edit", { ...details, changedResources: sparseResources });
  assert.equal(emitted.length, 1);
});

test("trusted registered receipt payload is immutable across synchronous subscribers", () => {
  const resource = { resourceId: "a".repeat(64), canonicalPath: "/repo/a.ts", fullFileSha256: "b".repeat(64), coverage: "line-range" };
  const details = {
    tool: "transfer", status: { kind: "applied" }, toolCallId: "registered-call",
    evidenceRef: { inspectionId: "", resourceIds: [] }, usedEvidence: [], changedResources: [resource],
    checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] }, diagnostics: [],
  };
  let mutationRejected = false;
  let secondSubscriberPath: string | undefined;
  const subscribers: Array<(payload: unknown) => void> = [
    (payload) => {
      const receipt = payload as { changedResources: Array<{ canonicalPath: string; resourceId: string }> };
      try {
        receipt.changedResources[0].canonicalPath = "/corrupted";
      } catch {
        mutationRejected = true;
      }
      try {
        receipt.changedResources[0].resourceId = "corrupted";
      } catch {
        mutationRejected = true;
      }
    },
    (payload) => {
      secondSubscriberPath = (payload as { changedResources: Array<{ canonicalPath: string }> }).changedResources[0].canonicalPath;
    },
  ];
  emitTrustedMutationReceipt({ emit: (_channel, payload) => subscribers.forEach((subscriber) => subscriber(payload)) }, "registered-call", "transfer", details);
  assert.equal(mutationRejected, true);
  assert.equal(secondSubscriberPath, "/repo/a.ts");
  assert.deepEqual(details.changedResources, [resource]);
});

test("mutation receipt suppresses rejected, noop, invalid, and throwing reports", () => {
  const emitted: unknown[] = [];
  const bus = { emit: (_channel: string, payload: unknown) => { emitted.push(payload); } };
  const base = {
    tool: "edit", status: { kind: "applied" }, toolCallId: "host-call-1",
    evidenceRef: { inspectionId: "inspect-1", resourceIds: ["resource-1"] }, usedEvidence: [],
    changedResources: [], checks: { blocking: [], completed: [], advisory: [], skipped: [], timedOut: [] }, diagnostics: [],
  };
  emitMutationReceipt(bus, "host-call-1", "edit", { ...base, status: { kind: "rejected", reason: "stale" } });
  emitMutationReceipt(bus, "host-call-1", "edit", base);
  emitMutationReceipt(bus, "different-call", "edit", { ...base, changedResources: [{ secret: "no" }] });
  emitMutationReceipt({ emit: () => { throw new Error("reporting failed"); } }, "host-call-1", "edit", {
    ...base,
    changedResources: [{ resourceId: "resource-1", canonicalPath: "/repo/a.ts", fullFileSha256: "a".repeat(64), coverage: "full-file" }],
  });
  assert.deepEqual(emitted, []);
});
