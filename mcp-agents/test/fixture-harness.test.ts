import { once } from "node:events";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import contract from "../../contracts/mcp.json" with { type: "json" };
import { startFixtureHarness } from "./fixture-harness.ts";

const fixtureUrl = "http://127.0.0.1:8081/fixtures";
const authorized = { Authorization: `Bearer ${fixtures.Token.access_token}` };
let server: ReturnType<typeof startFixtureHarness>;

beforeAll(async () => {
  server = startFixtureHarness();
  await once(server, "listening");
});

afterAll(async () => {
  if (server.listening) {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

test("listens only on the specified loopback address and port", () => {
  expect(server.address()).toMatchObject({ address: "127.0.0.1", port: 8081 });
});

test.each(contract.tools)("returns the fixture for $operation_id", async (tool) => {
  const schema = tool.output_schema.replace("./schemas.json#/$defs/", "");
  const response = await fetch(`${fixtureUrl}/${tool.operation_id}`, { headers: authorized });

  expect(response.status).toBe(200);
  expect(response.headers.get("x-request-id")).toBeTruthy();
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);
  expect(fixtures).toHaveProperty(schema);
  expect(await response.json()).toEqual(fixtures[schema as keyof typeof fixtures]);
});

test.each([
  { name: "missing", headers: new Headers() },
  { name: "wrong token", headers: new Headers({ Authorization: "Bearer invalid-fixture-token" }) },
  { name: "wrong scheme", headers: new Headers({ Authorization: `Basic ${fixtures.Token.access_token}` }) },
])("rejects bearer authentication with $name credentials", async ({ headers }) => {
  const response = await fetch(`${fixtureUrl}/searchRestaurants`, { headers });

  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
  expect(await response.json()).toEqual({
    error: {
      code: "UNAUTHENTICATED",
      message: "Supply a valid fixture bearer token.",
      request_id: response.headers.get("x-request-id"),
    },
  });
});

test("returns a typed 404 for an unknown operation", async () => {
  const response = await fetch(`${fixtureUrl}/unknown`, { headers: authorized });

  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({
    error: { code: "NOT_FOUND", request_id: response.headers.get("x-request-id") },
  });
});

test("the SDK supports the planned protocol and transport APIs", async () => {
  expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(contract.transport.protocol_version);
  const http = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const [client, localServer] = InMemoryTransport.createLinkedPair();

  expect(http.sessionId).toBeUndefined();
  expect(http.handleRequest).toBeTypeOf("function");
  expect(client).toBeInstanceOf(InMemoryTransport);
  expect(localServer).toBeInstanceOf(InMemoryTransport);
  await Promise.all([http.close(), client.close(), localServer.close()]);
});
