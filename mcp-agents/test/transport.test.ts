import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import contract from "../../contracts/mcp.json" with { type: "json" };
import { createMcp, type McpOptions } from "../src/http.ts";
import type { CommerceService, ErrorBody } from "../src/tools.ts";
import { readCommerceFixture } from "./fake-commerce.ts";

const token = fixtures.Token.access_token;
const otherToken = "fixture-other-eval-token";
const owner = fixtures.Account.user_id;
const otherUser = "00000000-0000-4000-8000-000000000009";
const otherOrderRef = { order_id: "00000000-0000-4000-8000-000000000011" };
const origin = "https://twiggy.example.invalid:8443";
const protocolVersion = contract.transport.protocol_version;
let now: number;
let expiry: number;

function mockError(code: ErrorBody["error"]["code"], message: string): ErrorBody {
  return { error: { code, message, request_id: "mock-request-id" } };
}

const authenticateBearer = vi.fn<McpOptions["authenticateBearer"]>(async (value) => {
  if (value === token) {
    if (now >= expiry) {
      throw mockError("UNAUTHENTICATED", "The fixture token expired.");
    }
    return { user_id: owner, scope: "commerce", request_id: "mock-request-id" };
  }
  if (value === otherToken) {
    return { user_id: otherUser, scope: "eval", request_id: "mock-request-id" };
  }
  if (value === "browser-scope-token") {
    return { user_id: owner, scope: "browser", request_id: "mock-request-id" };
  }
  return null;
});

const execute = vi.fn<CommerceService["execute"]>((operationId, auth, input) => {
  if (operationId === "trackOrder") {
    const orderRef = auth.user_id === owner ? fixtures.OrderRef : otherOrderRef;
    if (input.order_id !== orderRef.order_id) {
      return mockError("NOT_FOUND", "The order was not found.");
    }
    return { ...fixtures.Order, ...orderRef };
  }
  return readCommerceFixture(operationId);
});

const commerce: CommerceService = { execute };
const mcp = createMcp({ commerce, authenticateBearer, allowedOrigins: [origin] });
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let endpoint: URL;

beforeAll(async () => {
  const app = express();
  app.use(mcp.router);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a loopback HTTP listener.");
  }
  endpoint = new URL(contract.transport.path, `http://127.0.0.1:${address.port}`);
});

beforeEach(() => {
  now = Date.now();
  expiry = now + 60000;
  delete commerce.searchWithDiagnostics;
  execute.mockClear();
  authenticateBearer.mockClear();
});

afterAll(async () => {
  if (server?.listening) {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

function rawPost(body: BodyInit, overrides: Record<string, string> = {}) {
  return fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": protocolVersion,
      ...overrides,
    },
    body,
  });
}

function rpc(method: string, params?: object) {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
}

async function openExternalClient(accessToken = token) {
  const client = new Client({ name: "transport-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  return client;
}

test("initializes and accepts a notification without an HTTP session", async () => {
  const initialized = await rawPost(rpc("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "raw-test", version: "1.0.0" },
  }), { Origin: origin, Accept: "Application/JSON, Text/Event-Stream", "Content-Type": "application/json; charset=UTF-8" });

  expect(initialized.status).toBe(200);
  expect(initialized.headers.get("content-type")).toMatch(/^application\/json/);
  expect(initialized.headers.get("mcp-session-id")).toBeNull();
  expect(await initialized.json()).toMatchObject({ id: 1, result: { protocolVersion, capabilities: { tools: {} } } });

  const notification = await rawPost(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  expect(notification.status).toBe(202);
  expect(await notification.text()).toBe("");
  expect(notification.headers.get("mcp-session-id")).toBeNull();
  expect(notification.headers.get("x-request-id")).not.toBe(initialized.headers.get("x-request-id"));
  expect(authenticateBearer.mock.calls).toEqual([
    [token, "commerce", initialized.headers.get("x-request-id")],
    [token, "commerce", notification.headers.get("x-request-id")],
  ]);
});

test("returns the eight typed results through HTTP and the in-process client", async () => {
  const remote = await openExternalClient();
  const local = await mcp.openToolClient({ user_id: owner, scope: "browser", request_id: "local-turn" });
  const calls = [
    ["search_restaurants", fixtures.Search, fixtures.SearchResult],
    ["get_menu", fixtures.MenuInput, fixtures.MenuResult],
    ["add_to_cart", fixtures.CartEdit, fixtures.Cart],
    ["view_cart", fixtures.Empty, fixtures.Cart],
    ["preview_order", fixtures.Empty, fixtures.Preview],
    ["place_order", fixtures.Place, fixtures.Order],
    ["track_order", fixtures.OrderRef, fixtures.Order],
    ["cancel_order", fixtures.OrderRef, fixtures.Order],
  ] as const;

  try {
    const { tools } = await remote.listTools();
    expect(tools.map(({ name }) => name)).toEqual(contract.tools.map(({ name }) => name));
    for (const [name, input, expected] of calls) {
      const result = await remote.callTool({ name, arguments: input }, CallToolResultSchema);
      expect(result.structuredContent).toEqual(expected);
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
      expect(await local.call(name, input)).toEqual(expected);
    }
    expect(authenticateBearer).toHaveBeenCalledTimes(11);
    expect(authenticateBearer.mock.calls.every(([value, scope]) => value === token && scope === "commerce")).toBe(true);
  } finally {
    await Promise.all([remote.close(), local.close()]);
  }
  await local.close();
  await expect(local.call("view_cart", {})).rejects.toThrow("Not connected");
  expect(execute).toHaveBeenCalledTimes(16);
});

test.each(["", "Basic wrong-token", "Bearer wrong-token"])("returns a 401 for absent or invalid bearer credentials (%#)", async (authorization) => {
  const response = await rawPost(rpc("tools/list"), { Authorization: authorization, Cookie: "session=example" });

  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
  expect(await response.json()).toMatchObject({
    error: { code: "UNAUTHENTICATED", request_id: response.headers.get("x-request-id") },
  });
  expect(execute).not.toHaveBeenCalled();
});

test("rejects a POST without an Authorization header", async () => {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: rpc("tools/list"),
  });

  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  expect(authenticateBearer).not.toHaveBeenCalled();
});

test("accepts a supported request with the protocol header omitted", async () => {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: rpc("tools/list"),
  });

  expect(response.status).toBe(200);
  expect((await response.json()).result.tools).toHaveLength(8);
});

test("checks expiry again for a later request with the same token", async () => {
  const request = rpc("tools/call", { name: "view_cart" });
  const first = await rawPost(request);
  expect(first.status).toBe(200);
  await first.json();
  now = expiry;

  const expired = await rawPost(request);
  expect(expired.status).toBe(401);
  expect(await expired.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
  expect(authenticateBearer.mock.calls).toEqual([
    [token, "commerce", first.headers.get("x-request-id")],
    [token, "commerce", expired.headers.get("x-request-id")],
  ]);
  expect(execute).toHaveBeenCalledTimes(1);
});

test("maps a backend auth exception to a safe 401 with the same request ID", async () => {
  authenticateBearer.mockRejectedValueOnce(Object.assign(new Error("private details"), { code: "UNAUTHENTICATED" }));
  const response = await rawPost(rpc("tools/list"));
  const requestId = response.headers.get("x-request-id");

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({
    error: { code: "UNAUTHENTICATED", message: "Supply a valid bearer token.", request_id: requestId },
  });
  expect(authenticateBearer).toHaveBeenCalledExactlyOnceWith(token, "commerce", requestId);
  expect(execute).not.toHaveBeenCalled();
});

test("checks the fixture order flow and a separate high-value cart over HTTP", async () => {
  const normal = await openExternalClient();
  const highValue = await openExternalClient(otherToken);
  const cancelled = { ...fixtures.Order, status: "CANCELLED" };
  const highCart = {
    ...fixtures.Cart,
    items: [{ ...fixtures.Cart.items[0], quantity: 7 }],
    total_inr: 2401,
  };
  const highPreview = {
    ...fixtures.Preview,
    confirmation_id: "00000000-0000-4000-8000-000000000010",
    high_value: true,
    cart: highCart,
  };
  const highEdit = { ...fixtures.CartEdit, quantity: 7 };
  const highPlace = { confirmation_id: highPreview.confirmation_id };
  const refusal = mockError("HIGH_VALUE_ACK_REQUIRED", "Confirm the high order total.");
  const steps = [
    [normal, owner, "search_restaurants", "searchRestaurants", fixtures.Search, fixtures.SearchResult],
    [normal, owner, "get_menu", "getMenu", fixtures.MenuInput, fixtures.MenuResult],
    [normal, owner, "add_to_cart", "editCart", fixtures.CartEdit, fixtures.Cart],
    [normal, owner, "view_cart", "viewCart", {}, fixtures.Cart],
    [normal, owner, "preview_order", "previewOrder", {}, fixtures.Preview],
    [normal, owner, "place_order", "placeOrder", fixtures.Place, fixtures.Order],
    [normal, owner, "track_order", "trackOrder", fixtures.OrderRef, fixtures.Order],
    [normal, owner, "cancel_order", "cancelOrder", fixtures.OrderRef, cancelled],
    [highValue, otherUser, "add_to_cart", "editCart", highEdit, highCart],
    [highValue, otherUser, "preview_order", "previewOrder", {}, highPreview],
    [highValue, otherUser, "place_order", "placeOrder", highPlace, refusal],
  ] as const;

  try {
    await Promise.all([normal.listTools(), highValue.listTools()]);
    for (const [client, userId, name, operation, input, output] of steps) {
      execute.mockReturnValueOnce(output);
      const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: input }));
      expect(execute).toHaveBeenLastCalledWith(operation, expect.objectContaining({ user_id: userId }), input);
      if (output === refusal) {
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("HIGH_VALUE_ACK_REQUIRED") }]);
      } else {
        expect(result.structuredContent).toEqual(output);
        if (name === "get_menu") {
          expect(JSON.stringify(result)).not.toContain("description");
        }
      }
    }
    expect(execute).toHaveBeenCalledTimes(steps.length);
  } finally {
    await Promise.all([normal.close(), highValue.close()]);
  }
});

test.each(["http://twiggy.example.invalid:8443", "https://twiggy.example.invalid", `${origin}/path`, "null"])(
  "rejects an origin outside the exact allowlist (%s)", async (value) => {
    const response = await rawPost(rpc("tools/list"), { Origin: value });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(authenticateBearer).not.toHaveBeenCalled();
  },
);

test("rejects a browser-scope credential on HTTP", async () => {
  const response = await rawPost(rpc("tools/call", { name: "view_cart" }), { Authorization: "Bearer browser-scope-token" });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
  expect(execute).not.toHaveBeenCalled();
});

test("passes each caller's identity and scope to commerce for order isolation", async () => {
  const body = rpc("tools/call", { name: "track_order", arguments: fixtures.OrderRef });
  const own = await rawPost(body);
  const other = await rawPost(body, { Authorization: `Bearer ${otherToken}` });
  const local = await mcp.openToolClient({ user_id: otherUser, scope: "browser", request_id: "local-other-user" });
  try {
    const ownId = own.headers.get("x-request-id");
    const otherId = other.headers.get("x-request-id");
    expect(await own.json()).toMatchObject({ result: { structuredContent: fixtures.Order } });
    expect(other.status).toBe(200);
    const refusal = CallToolResultSchema.parse((await other.json()).result);
    expect(refusal).toMatchObject({ isError: true, content: [{ type: "text", text: JSON.stringify({
      error: { code: "NOT_FOUND", message: "The order was not found.", request_id: otherId },
    }) }] });
    expect(refusal.structuredContent).toBeUndefined();
    await expect(local.call("track_order", fixtures.OrderRef)).rejects.toMatchObject({
      name: "ToolCallError", error: { code: "NOT_FOUND", request_id: "local-other-user" },
    });
    expect(execute).toHaveBeenNthCalledWith(1, "trackOrder", { user_id: owner, scope: "commerce", request_id: ownId }, fixtures.OrderRef);
    expect(execute).toHaveBeenNthCalledWith(2, "trackOrder", { user_id: otherUser, scope: "eval", request_id: otherId }, fixtures.OrderRef);
    expect(execute).toHaveBeenNthCalledWith(3, "trackOrder", { user_id: otherUser, scope: "browser", request_id: "local-other-user" }, fixtures.OrderRef);

    const otherOrder = rpc("tools/call", { name: "track_order", arguments: otherOrderRef });
    const otherOwn = await rawPost(otherOrder, { Authorization: `Bearer ${otherToken}` });
    const ownerReadsOther = await rawPost(otherOrder);
    expect(await otherOwn.json()).toMatchObject({ result: { structuredContent: otherOrderRef } });
    const ownerRefusal = CallToolResultSchema.parse((await ownerReadsOther.json()).result);
    expect(ownerRefusal.isError).toBe(true);
    expect(ownerRefusal.structuredContent).toBeUndefined();
    expect(ownerRefusal.content).toEqual([{ type: "text", text: expect.stringContaining("NOT_FOUND") }]);
  } finally {
    await local.close();
  }
});

test.each(["GET", "DELETE"])("returns 405 for unsupported %s requests", async (method) => {
  const response = await fetch(endpoint, { method, headers: { Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("POST");
  expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
});

test.each([
  { headers: { Accept: "application/json" }, status: 406 },
  { headers: { Accept: "application/json, text/event-stream;q=0" }, status: 406 },
  { headers: { "Content-Type": "text/plain" }, status: 415 },
  { headers: { "Content-Type": "application/json; charset=utf-16" }, status: 415 },
  { headers: { "MCP-Protocol-Version": "invalid-version" }, status: 400 },
])("returns HTTP $status for invalid MCP input headers (%#)", async ({ headers, status }) => {
  const response = await rawPost(rpc("tools/list"), Object.fromEntries(Object.entries(headers)));
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32000 } });
  expect(execute).not.toHaveBeenCalled();
});

test.each([
  { body: "{", status: 400, code: ErrorCode.ParseError },
  { body: "{}", status: 400, code: ErrorCode.ParseError },
  { body: new Uint8Array([0x22, 0xff, 0x22]), status: 400, code: ErrorCode.ParseError },
  { body: `[${rpc("tools/list")}]`, status: 400, code: ErrorCode.InvalidRequest },
  { body: `"${"a".repeat(16 * 1024)}"`, status: 413, code: -32000 },
  { body: rpc("unknown/method"), status: 200, code: ErrorCode.MethodNotFound },
  { body: rpc("tools/call", { name: "unknown_tool" }), status: 200, code: ErrorCode.InvalidParams },
])("returns MCP error $code with HTTP $status (%#)", async ({ body, status, code }) => {
  const response = await rawPost(body);
  expect(response.status).toBe(status);
  expect(response.headers.get("x-request-id")).toBeTruthy();
  expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code } });
  expect(execute).not.toHaveBeenCalled();
});

test.each(["valid", "missing", "malformed"])("handles %s search diagnostics over HTTP and in process", async (mode) => {
  const diagnostics = {
    candidate_count: 2, eligible_count: 1, rejected_count: 1,
    multiple_restriction_count: 0, rejected_counts: { DIET_BLOCKED: 1 },
  };
  const search = vi.fn<NonNullable<CommerceService["searchWithDiagnostics"]>>((auth) => ({
    matches: auth.user_id === owner ? fixtures.SearchResult.matches : [],
    diagnostics: mode === "valid" ? diagnostics : mode === "malformed"
      ? { ...diagnostics, rejected_counts: { DIET_BLOCKED: 1, private_id: 1 } }
      : undefined,
  }));
  commerce.searchWithDiagnostics = search;
  const external = await openExternalClient();
  const other = await openExternalClient(otherToken);
  const local = await mcp.openToolClient({ user_id: owner, scope: "commerce", request_id: "local" });
  const request = { name: "search_restaurants", arguments: fixtures.Search };
  try {
    expect((await external.listTools()).tools).toHaveLength(8);
    const result = await external.callTool(request);
    expect(result.structuredContent).toEqual(fixtures.SearchResult);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(fixtures.SearchResult) }]);
    expect(result._meta?.["twiggy/search-diagnostics"]).toEqual(mode === "valid" ? diagnostics : undefined);
    const localResult = await local.call("search_restaurants", fixtures.Search);
    expect(localResult).toEqual(mode === "valid" ? { ...fixtures.SearchResult, diagnostics } : fixtures.SearchResult);
    expect((await other.callTool(request)).structuredContent).toEqual({ matches: [] });
    expect(search.mock.calls.map(([auth]) => auth.user_id)).toEqual([owner, owner, otherUser]);
    expect(execute).not.toHaveBeenCalled();
    const unauthorized = await rawPost(rpc("tools/call", request), { Authorization: "" });
    expect(unauthorized.status).toBe(401);
    expect(search).toHaveBeenCalledTimes(3);
  } finally {
    await Promise.all([external.close(), other.close(), local.close()]);
  }
});
