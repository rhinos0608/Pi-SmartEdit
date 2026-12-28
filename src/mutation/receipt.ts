import { validateMutationDetails, type MutationDetails, type MutationTool } from "@rhinos0608/pi-workspace-protocol";

export const MUTATION_RECEIPT_CHANNEL = "workspace:repository:v1:mutation";

export interface MutationReceiptBus {
    emit(channel: string, payload: unknown): void;
}

/** Reports committed, protocol-valid mutation metadata for invalidation only. */
export function emitMutationReceipt(
    bus: MutationReceiptBus,
    trustedToolCallId: string,
    tool: MutationTool,
    input: unknown,
): void {
    try {
        const validated = validateMutationDetails(input);
        if (!validated.ok) return;
        const details: MutationDetails = validated.value;
        if (details.status.kind !== "applied" || details.changedResources.length === 0) return;
        if (details.tool !== tool || details.toolCallId !== trustedToolCallId) return;
        emitAllowlisted(bus, trustedToolCallId, tool, details.changedResources);
    } catch {
        // Reporting is advisory and must never affect a committed mutation.
    }
}

/** Registered tools own the commit result; prior-authorized edits may have no evidenceRef. */
export function emitTrustedMutationReceipt(
    bus: MutationReceiptBus,
    trustedToolCallId: string,
    tool: MutationTool,
    input: unknown,
): void {
    try {
        if (!isRecord(input) || input.tool !== tool || input.toolCallId !== trustedToolCallId) return;
        if (!isRecord(input.status) || input.status.kind !== "applied") return;
        const changedResources = input.changedResources;
        if (!isDenseChangedResources(changedResources)) return;
        emitAllowlisted(bus, trustedToolCallId, tool, changedResources);
    } catch {
        // Reporting is advisory and must never affect a committed mutation.
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDenseChangedResources(value: unknown): value is MutationDetails["changedResources"] {
    if (!Array.isArray(value) || value.length === 0) return false;
    for (let index = 0; index < value.length; index++) {
        if (!(index in value) || !isChangedResource(value[index])) return false;
    }
    return true;
}

function isChangedResource(value: unknown): value is MutationDetails["changedResources"][number] {
    if (!isRecord(value)) return false;
    return typeof value.resourceId === "string" && value.resourceId.length > 0
        && typeof value.canonicalPath === "string" && value.canonicalPath.length > 0 && !value.canonicalPath.includes("\0")
        && typeof value.fullFileSha256 === "string" && /^[0-9a-f]{64}$/.test(value.fullFileSha256)
        && (value.coverage === "full-file" || value.coverage === "line-range" || value.coverage === "search-match" || value.coverage === "metadata-only")
        && (value.newFullFileSha256 === undefined || (typeof value.newFullFileSha256 === "string" && /^[0-9a-f]{64}$/.test(value.newFullFileSha256)));
}

function emitAllowlisted(
    bus: MutationReceiptBus,
    toolCallId: string,
    tool: MutationTool,
    changedResources: MutationDetails["changedResources"],
): void {
    const payload = Object.freeze({
        version: 1,
        toolCallId,
        tool,
        changedResources: Object.freeze(changedResources.map(({ resourceId, canonicalPath, fullFileSha256, newFullFileSha256, coverage }) => Object.freeze({
            resourceId,
            canonicalPath,
            fullFileSha256,
            ...(newFullFileSha256 === undefined ? {} : { newFullFileSha256 }),
            coverage,
        }))),
    });
    bus.emit(MUTATION_RECEIPT_CHANNEL, payload);
}
