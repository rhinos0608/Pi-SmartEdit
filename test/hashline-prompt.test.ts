import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config/schema.js";
import { hashlinePrompt } from "../src/extension/hashline-prompt.js";

test("text schema can display anchors without enabling hashline edits", () => {
  const config = loadConfig({ PI_EDIT_MODE: "text", PI_HASHLINE_ANCHORS: "1" });
  assert.equal(config.editMode, "text");
  assert.equal(config.useHashlineEditing, false);
  assert.equal(config.hashlineAnchors, true);
  const prompt = hashlinePrompt(config)!;
  assert.match(prompt, /not file content/);
  assert.match(prompt, /oldText\/newText/);
  assert.match(prompt, /transfer.*range.pos\/range.end/);
});
test("no guidance when disabled in text mode", () => {
  assert.equal(hashlinePrompt(loadConfig({ PI_EDIT_MODE: "text", PI_HASHLINE_ANCHORS: "0" })), undefined);
});
test("hashline schema keeps anchors and receives schema-specific guidance", () => {
  const config = loadConfig({ PI_EDIT_MODE: "hashline", PI_HASHLINE_ANCHORS: "0" });
  assert.equal(config.hashlineAnchors, true);
  assert.match(hashlinePrompt(config)!, /edit hashline fields/);
  assert.doesNotMatch(hashlinePrompt(config)!, /oldText/);
});
