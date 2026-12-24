import type { SmartEditConfig } from "../config/schema.js";

/** Stable, compact guidance for the active read and edit dialects. */
export function hashlinePrompt(config: Pick<SmartEditConfig, "hashlineAnchors" | "editMode">): string | undefined {
  if (!config.hashlineAnchors) return undefined;
  const common = "Read prefixes like 42ab| are hashline anchors (line number + hash), not file content. Never include these prefixes in source text or generated content. Copy anchor tokens exactly, without the |, from the latest read; never invent them.";
  const transfer = "For moving/copying existing code, use transfer with range.pos/range.end and destination after anchors.";
  return config.editMode === "text"
    ? common + " For edit.oldText/newText, use only the literal text after the prefix, preserving indentation. " + transfer
    : common + " Use anchors in edit hashline fields, not replacement content. " + transfer;
}
