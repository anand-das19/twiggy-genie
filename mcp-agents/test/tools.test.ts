import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema, ErrorCode, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import contract from "../../contracts/mcp.json" with { type: "json" };
import schemas from "../../contracts/schemas.json" with { type: "json" };
import { createToolServer, type AuthContext, type CommerceService } from "../src/tools.ts";
import { readCommerceFixture } from "./fake-commerce.ts";

const auth: AuthContext = {
  user_id: fixtures.Account.user_id,
  scope: "commerce",
  request_id: "registry-test-request",
};
const execute = vi.fn<CommerceService["execute"]>();
let caller: AuthContext;
let client: Client;
let server: ReturnType<typeof createToolServer>;

beforeEach(async () => {
  execute.mockReset().mockImplementation((operationId) => readCommerceFixture(operationId));
  caller = { ...auth };
  server = createToolServer({ execute }, caller);
  client = new Client({ name: "twiggy-registry-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
});

function definitionName(reference: string) {
  return reference.slice("./schemas.json#/$defs/".length) as keyof typeof schemas.$defs;
}

function expectedSchema(name: keyof typeof schemas.$defs): string {
  return JSON.stringify(schemas.$defs[name]).replace(
    /\{"\$ref":"#\/\$defs\/([^"/]+)"\}/g,
    (_match, child: keyof typeof schemas.$defs) => expectedSchema(child),
  );
}

async function call(name: string, args?: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args }, CallToolResultSchema);
  return CallToolResultSchema.parse(result);
}

function expectSuccess(result: CallToolResult, expected: unknown) {
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toEqual(expected);
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
}

function expectFailure(result: CallToolResult, code: string, message: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toEqual([{
    type: "text",
    text: JSON.stringify({ error: { code, message, request_id: auth.request_id } }),
  }]);
}

test("discovers exactly the eight contract tools with complete inlined schemas", async () => {
  const { tools } = await client.listTools();

  expect(tools).toEqual(contract.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    annotations: tool.annotations,
    inputSchema: JSON.parse(expectedSchema(definitionName(tool.input_schema))),
    outputSchema: JSON.parse(expectedSchema(definitionName(tool.output_schema))),
  })));
});

test.each(contract.tools)("maps $name to $operation_id and returns the expected result", async (tool) => {
  await client.listTools();
  const inputName = definitionName(tool.input_schema) as keyof typeof fixtures;
  const outputName = definitionName(tool.output_schema) as keyof typeof fixtures;
  const input = fixtures[inputName];

  expectSuccess(await call(tool.name, input), fixtures[outputName]);
  expect(execute).toHaveBeenCalledExactlyOnceWith(tool.operation_id, auth, input);
});

test.each(contract.tools)("rejects extra input fields for $name before dispatch", async (tool) => {
  const inputName = definitionName(tool.input_schema) as keyof typeof fixtures;
  const input = { ...fixtures[inputName], user_id: "other-user" };

  expectFailure(await call(tool.name, input), "VALIDATION", "The tool arguments do not match the input schema.");
  expect(execute).not.toHaveBeenCalled();
});

test("uses the fixed auth context and accepts omitted arguments for an empty input", async () => {
  Object.assign(caller, { user_id: "other-user", scope: "eval", request_id: "other-request" });

  expectSuccess(await call("view_cart"), fixtures.Cart);
  expectSuccess(await call("preview_order"), fixtures.Preview);
  expect(execute).toHaveBeenNthCalledWith(1, "viewCart", auth, {});
  expect(execute).toHaveBeenNthCalledWith(2, "previewOrder", auth, {});
});

test("passes zero quantity to commerce for removal", async () => {
  const emptyCart = {
    ...fixtures.Cart,
    revision: 2,
    restaurant_id: null,
    items: [],
    total_inr: 0,
    eta_minutes: null,
  };
  execute.mockReturnValueOnce(emptyCart);
  const input = { dish_id: fixtures.CartEdit.dish_id, quantity: 0, expected_revision: 1 };

  expectSuccess(await call("add_to_cart", input), emptyCart);
  expect(execute).toHaveBeenCalledExactlyOnceWith("editCart", auth, input);
});

test.each([
  { name: "quantity below zero", tool: "add_to_cart", input: { ...fixtures.CartEdit, quantity: -1 } },
  { name: "quantity above the limit", tool: "add_to_cart", input: { ...fixtures.CartEdit, quantity: 21 } },
  { name: "missing quantity", tool: "add_to_cart", input: { dish_id: fixtures.CartEdit.dish_id } },
  { name: "unknown diet", tool: "get_menu", input: { ...fixtures.MenuInput, constraints: { diet: "unknown" } } },
  { name: "invalid UUID", tool: "track_order", input: { order_id: "bad-id" } },
  { name: "non-boolean acknowledgment", tool: "place_order", input: { ...fixtures.Place, high_value_ack: "true" } },
])("rejects $name before dispatch", async ({ tool, input }) => {
  expectFailure(await call(tool, input), "VALIDATION", "The tool arguments do not match the input schema.");
  expect(execute).not.toHaveBeenCalled();
});

test("passes high-value acknowledgment to commerce and reports its refusals", async () => {
  const order = {
    ...fixtures.Order,
    total_inr: 2401,
    items: [{ ...fixtures.Order.items[0], quantity: 7 }],
  };
  const refusal = {
    code: "HIGH_VALUE_ACK_REQUIRED",
    message: "Confirm the high order total.",
    request_id: "commerce-request",
  };
  execute.mockImplementation(async (_operationId, _auth, input) => (
    input.high_value_ack === true ? order : { error: refusal }
  ));

  expectFailure(await call("place_order", fixtures.Place), refusal.code, refusal.message);
  const declined = { ...fixtures.Place, high_value_ack: false };
  expectFailure(await call("place_order", declined), refusal.code, refusal.message);
  const accepted = { ...fixtures.Place, high_value_ack: true };
  expectSuccess(await call("place_order", accepted), order);
  expect(execute).toHaveBeenNthCalledWith(1, "placeOrder", auth, fixtures.Place);
  expect(execute).toHaveBeenNthCalledWith(2, "placeOrder", auth, declined);
  expect(execute).toHaveBeenNthCalledWith(3, "placeOrder", auth, accepted);
});

test("reports a typed commerce error from a rejected promise", async () => {
  execute.mockRejectedValueOnce(fixtures.Error);

  expectFailure(await call("add_to_cart", fixtures.CartEdit), fixtures.Error.error.code, fixtures.Error.error.message);
});

test.each([
  { code: "PROFILE_REQUIRED", message: "Save a profile first." },
  { code: "ALLERGEN_BLOCKED", message: "The dish has an excluded allergen." },
  { code: "HIGH_VALUE_ACK_REQUIRED", message: "Acknowledge the high order total." },
  { code: "STALE_CART", message: "The cart or confirmation has changed." },
  { code: "NOT_FOUND", message: "Resource not found." },
  { code: "ORDER_LOCKED", message: "The order can no longer be cancelled." },
])("maps a backend ApiError-shaped exception ($code) to a structured MCP error", async ({ code, message }) => {
  execute.mockRejectedValueOnce(Object.assign(new Error(message), { code, status: 409 }));

  expectFailure(await call("place_order", fixtures.Place), code, message);
});

test.each([
  { code: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:5432" },
  { code: "23505", message: "duplicate key value violates unique constraint" },
  { code: "INTERNAL", message: "private internal error detail" },
])("hides non-contract or internal error codes ($code) behind a safe INTERNAL error", async ({ code, message }) => {
  execute.mockRejectedValueOnce(Object.assign(new Error(message), { code }));

  expectFailure(await call("view_cart"), "INTERNAL", "The commerce operation failed.");
});

test.each(contract.tools)("rejects a commerce result outside the output schema for $name", async (tool) => {
  execute.mockReturnValueOnce({ ...readCommerceFixture(tool.operation_id), description: "Raw catalog text" });
  const input = fixtures[definitionName(tool.input_schema) as keyof typeof fixtures];

  expectFailure(await call(tool.name, input), "INTERNAL", "The commerce response does not match the output schema.");
});

test("rejects a menu result with a raw description in a dish", async () => {
  execute.mockReturnValueOnce({
    ...fixtures.MenuResult,
    dishes: [{ ...fixtures.MenuResult.dishes[0], description: "Raw catalog text" }],
  });

  expectFailure(await call("get_menu", fixtures.MenuInput), "INTERNAL", "The commerce response does not match the output schema.");
});

test("rejects a preview result with an invalid date-time", async () => {
  execute.mockReturnValueOnce({ ...fixtures.Preview, expires_at: "tomorrow" });

  expectFailure(await call("preview_order"), "INTERNAL", "The commerce response does not match the output schema.");
});

test("uses a safe message for an unexpected commerce exception", async () => {
  execute.mockRejectedValueOnce(new Error("private connection details"));

  expectFailure(await call("view_cart"), "INTERNAL", "The commerce operation failed.");
});

test("rejects an unknown tool at the protocol level", async () => {
  await expect(call("unknown_tool")).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  expect(execute).not.toHaveBeenCalled();
});
