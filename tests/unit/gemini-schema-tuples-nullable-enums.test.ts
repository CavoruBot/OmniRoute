import test from "node:test";
import assert from "node:assert/strict";

const { cleanJSONSchemaForAntigravity: clean } =
  await import("../../open-sse/translator/helpers/geminiHelper.ts");
const { coerceSchemaValueShapes } =
  await import("../../open-sse/translator/helpers/schemaValueShapes.ts");
const { normalizeCodexTools } = await import("../../open-sse/executors/codex/tools.ts");
const { stripGeminiPlaceholderArgs } =
  await import("../../open-sse/translator/helpers/geminiPlaceholderArgs.ts");

type Schema = {
  type?: string;
  enum?: string[];
  items: { type: string };
  properties: { range: { items: { type: string }; prefixItems?: unknown } };
};

// Count every path through the derived graph, the way a cleaner pass without a
// visited set visits it. A second path to a nested tuple doubles this per level.
const countPaths = (value: unknown): number => {
  if (!value || typeof value !== "object") return 1;
  let count = 0;
  for (const child of Object.values(value)) count += countPaths(child);
  return count;
};

// Claude Code describes `[start_line, end_line]` ranges with prefixItems. Gemini has no tuple
// keyword, so the array must keep the element type instead of becoming an array of strings.
test("prefixItems of one type keeps that element type as items", () => {
  const out = clean({
    type: "object",
    properties: {
      range: { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }] },
    },
  }) as Schema;
  assert.equal(out.properties.range.items.type, "integer");
  assert.equal(out.properties.range.prefixItems, undefined);
});

test("prefixItems of mixed types keeps the most informative element schema", () => {
  const out = clean({
    type: "array",
    prefixItems: [{ type: "string" }, { type: "object", properties: { a: { type: "integer" } } }],
  }) as Schema;
  assert.equal(out.items.type, "object");
});

// Two object variants tie on the selector score; the one with properties must win so
// the placeholder stripper does not mistake a declared `reason` for its synthetic one.
test("a tuple object variant with properties keeps a declared reason through the placeholder stripper", () => {
  const parameters = {
    type: "object",
    properties: {
      pairs: {
        type: "array",
        prefixItems: [
          { type: "object" },
          { type: "object", properties: { reason: { type: "string" } } },
        ],
      },
    },
  };
  const tools = [{ type: "function", function: { name: "tuple_reason", parameters } }];
  const args = { pairs: [{}, { reason: "declared" }] };
  assert.deepEqual(stripGeminiPlaceholderArgs("tuple_reason", args, tools), args);
});

// Only the Gemini cleaner derives `items`: nothing on the Codex path removes `prefixItems` later.
test("guard: the shape coercer leaves prefixItems alone unless the caller asks for items", () => {
  const schema = { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }] };
  assert.equal(coerceSchemaValueShapes(schema), schema);
  const codexOptions = { coerceContainsCounts: true, stripUniqueItems: true };
  assert.equal(coerceSchemaValueShapes(schema, codexOptions), schema);
  const derived = coerceSchemaValueShapes(schema, { derivePrefixItems: true }) as Schema;
  assert.deepEqual(derived.items, { type: "integer" });
});

test("guard: a Codex tool schema with prefixItems and no items comes out unchanged", () => {
  const range = { type: "array", prefixItems: [{ type: "integer" }, { type: "integer" }] };
  const body = {
    tools: [
      {
        type: "function",
        function: { name: "read", parameters: { type: "object", properties: { range } } },
      },
    ],
  };
  normalizeCodexTools(body);
  const parameters = (body.tools[0] as { parameters: { properties: { range: unknown } } })
    .parameters;
  assert.deepEqual(parameters.properties.range, range);
});

test("guard: an explicit items schema wins over prefixItems", () => {
  const out = clean({
    type: "array",
    items: { type: "number" },
    prefixItems: [{ type: "integer" }],
  }) as Schema;
  assert.equal(out.items.type, "number");
});

// A nested single-element tuple chain must not double the schema at every level.
test("a deep nested prefixItems chain keeps a bounded node count", () => {
  const depth = 18;
  let leaf: Record<string, unknown> = { type: "integer" };
  for (let i = 0; i < depth; i += 1) leaf = { type: "array", prefixItems: [leaf] };
  const countNodes = (value: unknown): number => {
    if (!value || typeof value !== "object") return 0;
    let count = 1;
    for (const child of Object.values(value)) count += countNodes(child);
    return count;
  };
  const shaped = coerceSchemaValueShapes(leaf);
  assert.ok(countNodes(shaped) < depth * depth * 4, `nodes ${countNodes(shaped)}`);
  let node = clean(leaf) as Record<string, unknown>;
  for (let i = 0; i < depth; i += 1) node = node.items as Record<string, unknown>;
  assert.equal(node.type, "integer");
});

// A tuple element that reaches the next tuple through `items` used to share that child with
// the node's retained `prefixItems`, so a cleaner pass without a visited set visited it 2^depth
// times. The derived graph must keep one path per child.
test("an alternating nested prefixItems chain keeps one path per child", () => {
  const depth = 21;
  let leaf: Record<string, unknown> = { type: "integer" };
  for (let i = 0; i < depth; i += 1) {
    leaf = { type: "array", prefixItems: [{ type: "array", items: leaf }] };
  }
  const derived = coerceSchemaValueShapes(leaf, { derivePrefixItems: true });
  const paths = countPaths(derived);
  assert.ok(paths < depth * 20, `derived schema expands to ${paths} paths`);
});

test("a response schema keeps a null enum member as nullable", () => {
  const out = clean({ enum: ["a", null] }, { preserveNullable: true }) as Schema & {
    nullable?: boolean;
  };
  assert.equal(out.nullable, true);
  assert.deepEqual(out.enum, ["a"]);
});

// An explicit non-null type excludes null, so a null enum member must not make the
// response schema nullable and widen it.
test("a response schema with an explicit string type does not gain nullability from a null enum", () => {
  const out = clean({ type: "string", enum: ["a", null] }, { preserveNullable: true }) as Schema & {
    nullable?: boolean;
  };
  assert.equal(out.type, "string");
  assert.deepEqual(out.enum, ["a"]);
  assert.equal(out.nullable, undefined);
});

test("a response schema whose type union includes null still keeps nullability", () => {
  const out = clean(
    { type: ["string", "null"], enum: ["a", null] },
    { preserveNullable: true }
  ) as Schema & { nullable?: boolean };
  assert.equal(out.type, "string");
  assert.deepEqual(out.enum, ["a"]);
  assert.equal(out.nullable, true);
});

test("guard: a tool parameter enum with null gains no nullable flag", () => {
  const out = clean({ type: "string", enum: ["a", null] }) as Schema & { nullable?: boolean };
  assert.equal(out.nullable, undefined);
  assert.deepEqual(out.enum, ["a"]);
});

test("guard: an array with neither items nor prefixItems still gets a string items schema", () => {
  const out = clean({ type: "array" }) as Schema;
  assert.equal(out.items.type, "string");
});

// A nullable enum must not offer the string "null" as a value, nor keep string values on a
// numeric type.
test("nullable integer enum drops null and the string values", () => {
  const out = clean({ type: ["integer", "null"], enum: [1, 2, null] }) as Schema;
  assert.equal(out.type, "integer");
  assert.equal(out.enum, undefined);
});

test("nullable string enum does not gain a literal 'null' value", () => {
  const out = clean({ type: ["string", "null"], enum: ["a", "b", null] }) as Schema;
  assert.equal(out.type, "string");
  assert.deepEqual(out.enum, ["a", "b"]);
});

// pickUnionType keeps the first non-null type, so the enum follows that same type.
test("a string-first type array keeps its string choices as strings", () => {
  const out = clean({ type: ["string", "integer"], enum: ["auto", 1, 2] }) as Schema & {
    minimum?: number;
    maximum?: number;
  };
  assert.equal(out.type, "string");
  assert.deepEqual(out.enum, ["auto", "1", "2"]);
  assert.equal(out.minimum, undefined);
  assert.equal(out.maximum, undefined);
});

test("a null-first integer type array still takes the numeric branch", () => {
  const out = clean({ type: ["null", "integer"], enum: [1, 2, null] }) as Schema & {
    minimum?: number;
    maximum?: number;
  };
  assert.equal(out.type, "integer");
  assert.equal(out.enum, undefined);
  assert.equal(out.minimum, 1);
  assert.equal(out.maximum, 2);
});

test("guard: a plain string enum is unchanged", () => {
  const out = clean({ type: "string", enum: ["a", "b"] }) as Schema;
  assert.deepEqual(out.enum, ["a", "b"]);
});
