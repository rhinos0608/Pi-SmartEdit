/**
 * Optional tree-sitter (AST) analysis for patch-correctness checks.
 *
 * Uses `@ast-grep/napi` (an optional runtime dependency) when installed and
 * the content is within a bounded size cap. Everything degrades gracefully:
 * if the module is missing, the native binding fails, the language is not
 * supported, or the content is too large, functions return null/empty and
 * callers fall back to the regex/scanner heuristics.
 *
 * Nothing here may throw into the caller — the facade relies on that.
 */
import { createRequire } from "node:module";

// ─── Minimal structural types (avoid a type-level hard dependency) ───

export interface TsNode {
  kind(): string;
  text(): string;
  children(): TsNode[];
  namedChildren(): TsNode[];
  field(name: string): TsNode | null;
  parent(): TsNode | null;
  findAll(rule: unknown): TsNode[];
}

export interface TsRoot {
  root(): TsNode;
}

interface AstGrepModule {
  ts: { parse(content: string): TsRoot };
  tsx: { parse(content: string): TsRoot };
  js: { parse(content: string): TsRoot };
  jsx: { parse(content: string): TsRoot };
}

/** Top-level declaration info per name. */
export interface TopLevelDeclInfo {
  /** Every top-level declaration occurrence (incl. interfaces, overloads). */
  count: number;
  /** Conflict score: declarations that would be a genuine redeclaration. */
  score: number;
}

// ─── Module loading (cached, never throws) ───────────────────────────

const nodeRequire = createRequire(import.meta.url);

let cachedModule: AstGrepModule | null | undefined;

function getModule(): AstGrepModule | null {
  if (cachedModule === undefined) {
    try {
      cachedModule = nodeRequire("@ast-grep/napi") as AstGrepModule;
      // Sanity-check the expected entry points.
      if (!cachedModule || typeof cachedModule.ts?.parse !== "function") {
        cachedModule = null;
      }
    } catch {
      cachedModule = null;
    }
  }
  return cachedModule;
}

/** True when @ast-grep/napi is usable. Exported for tests/reporting. */
export function isAstAvailable(): boolean {
  return getModule() !== null;
}

/**
 * Size cap for AST analysis. Above this, checks fall back to the bounded
 * scanner/regex heuristics to keep large-file latency predictable
 * (perf-regression budget).
 */
export const AST_MAX_CHARS = 40_000;

const PARSER_FOR_LANG: Record<string, "ts" | "tsx" | "js" | "jsx"> = {
  typescript: "ts",
  tsx: "tsx",
  javascript: "js",
  jsx: "jsx",
};

export function isTsLike(languageId: string): boolean {
  const lang = languageId.toLowerCase();
  return lang in PARSER_FOR_LANG;
}

/**
 * Parse content with tree-sitter when available and within the size cap.
 * Returns the root node, or null when AST analysis is not applicable.
 */
export function parseTsLike(content: string, languageId: string): TsNode | null {
  if (!isTsLike(languageId) || content.length > AST_MAX_CHARS) return null;
  const mod = getModule();
  if (!mod) return null;
  try {
    return mod[PARSER_FOR_LANG[languageId.toLowerCase()]].parse(content).root();
  } catch {
    return null;
  }
}

// ─── Syntax-error detection ──────────────────────────────────────────

function snippet(text: string): string {
  const trimmed = text.trim();
  const short = trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed;
  return short || "(empty)";
}

/**
 * Count parser-detected syntax errors (tree-sitter ERROR nodes). The facade
 * compares old vs new counts so pre-existing broken syntax is not re-flagged
 * as a new problem.
 */
export function countParserSyntaxErrors(root: TsNode): number {
  try {
    return root.findAll({ rule: { kind: "ERROR" } }).length;
  } catch {
    return 0;
  }
}

/**
 * Short snippets of parser-detected syntax errors (tree-sitter ERROR nodes).
 * Catches genuinely malformed code the scanner cannot see (stray closers,
 * unexpected tokens, truncated structures). Bounded to the first few.
 */
export function findParserSyntaxErrors(root: TsNode): string[] {
  try {
    const errors = root.findAll({ rule: { kind: "ERROR" } });
    return errors.slice(0, 5).map((e) => snippet(e.text()));
  } catch {
    return [];
  }
}

/** Cap on binary expressions inspected for malformed operands. */
const BINARY_SCAN_CAP = 1500;

/**
 * The TS grammar recovers some malformed expressions silently (e.g.
 * `(1 + )` parses as a binary_expression with an empty operand and no ERROR
 * node). Detect that recovery artifact: a binary_expression child with empty
 * text. Only invoked when a cheap trigger fired on the code view.
 */
export function findMalformedBinaryOperands(root: TsNode): string[] {
  try {
    const bins = root.findAll({ rule: { kind: "binary_expression" } });
    const limit = Math.min(bins.length, BINARY_SCAN_CAP);
    for (let i = 0; i < limit; i++) {
      for (const child of bins[i].children()) {
        if (child.text() === "") {
          return [snippet(bins[i].text())];
        }
      }
    }
    return [];
  } catch {
    return [];
  }
}

// ─── Top-level declaration analysis ──────────────────────────────────

const DECLARATION_KINDS = new Set([
  "lexical_declaration",
  "variable_declaration",
  "function_declaration",
  "function_signature",
  "generator_function_declaration",
  "class_declaration",
  "abstract_class_declaration",
  "interface_declaration",
  "type_alias_declaration",
  "enum_declaration",
]);

function unwrapExport(node: TsNode): TsNode | null {
  if (node.kind() !== "export_statement") return node;
  for (const child of node.children()) {
    if (DECLARATION_KINDS.has(child.kind())) return child;
  }
  return null;
}

function isIdentifier(node: TsNode | null): node is TsNode {
  // Declaration names parse as `identifier` (values) or `type_identifier`
  // (interfaces, type aliases) depending on context.
  return (
    node !== null &&
    (node.kind() === "identifier" || node.kind() === "type_identifier") &&
    /^\w+$/.test(node.text())
  );
}

/**
 * Collect top-level declarations with conflict scoring.
 *
 * Scoring rules (conservative, TS semantics):
 *  - `const`/`let`/`class`/`enum`/`type` declarations are strict: two with
 *    the same name are genuine redeclarations.
 *  - `var` never conflicts (redeclaration is legal).
 *  - `interface` never conflicts (declaration merging is legal).
 *  - Function declarations conflict only when ≥2 have bodies (overload
 *    signatures without a body are legal alongside one implementation).
 */
export function collectTopLevelDeclarations(root: TsNode): Map<string, TopLevelDeclInfo> {
  const decls = new Map<string, TopLevelDeclInfo>();
  const bump = (name: string, strict: boolean): void => {
    let info = decls.get(name);
    if (!info) {
      info = { count: 0, score: 0 };
      decls.set(name, info);
    }
    info.count++;
    if (strict) info.score++;
  };

  for (const child of root.namedChildren()) {
    const decl = unwrapExport(child);
    if (!decl || !DECLARATION_KINDS.has(decl.kind())) continue;

    switch (decl.kind()) {
      case "lexical_declaration": {
        const keyword = decl.children()[0]?.text();
        const strict = keyword === "const" || keyword === "let";
        for (const declarator of decl.children()) {
          if (declarator.kind() !== "variable_declarator") continue;
          const nameNode = declarator.field("name");
          if (isIdentifier(nameNode)) bump(nameNode.text(), strict);
        }
        break;
      }
      case "variable_declaration":
        // `var` — legal redeclaration; counted for presence only.
        for (const declarator of decl.children()) {
          if (declarator.kind() !== "variable_declarator") continue;
          const nameNode = declarator.field("name");
          if (isIdentifier(nameNode)) bump(nameNode.text(), false);
        }
        break;
      case "function_declaration":
      case "generator_function_declaration": {
        const nameNode = decl.field("name");
        if (!isIdentifier(nameNode)) break;
        const hasBody = decl.children().some((c) => c.kind() === "statement_block");
        // Only implementations are strict; signatures are overload-legal.
        bump(nameNode.text(), hasBody);
        break;
      }
      case "function_signature": {
        // Overload signature (no body) — presence only, never strict.
        const nameNode = decl.field("name");
        if (isIdentifier(nameNode)) bump(nameNode.text(), false);
        break;
      }
      case "class_declaration":
      case "abstract_class_declaration":
      case "enum_declaration":
      case "type_alias_declaration": {
        const nameNode = decl.field("name");
        if (isIdentifier(nameNode)) bump(nameNode.text(), true);
        break;
      }
      case "interface_declaration": {
        // Declaration merging is legal — presence only.
        const nameNode = decl.field("name");
        if (isIdentifier(nameNode)) bump(nameNode.text(), false);
        break;
      }
    }
  }

  return decls;
}

// ─── Identifier reference analysis (lazy — full tree walk) ───────────

/** Parents whose identifier children are declaration positions, not uses. */
const DECL_POSITION_PARENTS = new Set([
  "variable_declarator",
  "object_pattern",
  "formal_parameters",
]);

/**
 * Collect identifier nodes that denote *uses* of a name. Property accesses
 * are naturally excluded: `obj.value` parses `value` as `property_identifier`,
 * not `identifier`. Declaration positions are excluded via parent kinds.
 */
export function collectReferencedIdentifiers(root: TsNode): Set<string> {
  const refs = new Set<string>();
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as TsNode;
    if (node.kind() === "identifier") {
      const parent = node.parent();
      const parentKind = parent ? parent.kind() : "";
      if (!DECL_POSITION_PARENTS.has(parentKind) && !parentKind.endsWith("_declaration")) {
        const text = node.text();
        if (/^\w+$/.test(text)) refs.add(text);
      }
    }
    for (const child of node.children()) stack.push(child);
  }
  return refs;
}

/** Parents whose identifier children are binding positions (params/destructuring). */
const BOUND_PARENTS = new Set([
  "formal_parameters",
  "required_parameter",
  "object_pattern",
  "pair_pattern",
  "rest_pattern",
]);

/**
 * Collect names bound in parameter/destructuring positions (lazy — full tree
 * walk). Used to avoid false "missing import" warnings for callback params
 * (`cb()`), destructured bindings (`const { f } = data; f()`), etc.
 */
export function collectBoundNames(root: TsNode): Set<string> {
  const names = new Set<string>();
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as TsNode;
    const kind = node.kind();
    if (kind === "identifier") {
      const parent = node.parent();
      const parentKind = parent ? parent.kind() : "";
      if (BOUND_PARENTS.has(parentKind)) {
        const text = node.text();
        if (/^\w+$/.test(text)) names.add(text);
      }
    } else if (kind === "shorthand_property_identifier_pattern") {
      // `const { f } = data` / `function h({ f })` — the binding name is the
      // pattern node itself.
      const parent = node.parent();
      const parentKind = parent ? parent.kind() : "";
      if (parentKind === "object_pattern" || parentKind === "required_parameter") {
        const text = node.text();
        if (/^\w+$/.test(text)) names.add(text);
      }
    }
    for (const child of node.children()) stack.push(child);
  }
  return names;
}