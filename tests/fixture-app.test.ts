import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, test } from "node:test";
import fixtures from "../contracts/fixtures.json" with { type: "json" };
import { createApp } from "../infrastructure/src/app.ts";

let ready = true;
let baseUrl: string;
const server = createApp({ isReady: () => ready }).listen(0, "127.0.0.1");

before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

function jsonRequest(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const requestId = response.headers.get("X-Request-Id");
  assert.ok(requestId);
  const { error } = await response.json();
  assert.equal(error.code, code);
  assert.equal(error.request_id, requestId);
}

test("health responds while readiness reports an unavailable service", async () => {
  const initial = await fetch(`${baseUrl}/readyz`);
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), fixtures.Health);

  ready = false;
  try {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.ok(health.headers.get("X-Request-Id"));
    assert.deepEqual(await health.json(), fixtures.Health);
    await expectError(await fetch(`${baseUrl}/readyz`), 503, "UNAVAILABLE");
  } finally {
    ready = true;
  }
});

test("the fixture routes return shared profile, catalog, cart, and preview examples", async () => {
  const samples = [
    ["/api/profile", fixtures.ProfileResult],
    ["/api/restaurants/search", fixtures.SearchResult, jsonRequest("POST", fixtures.Search)],
    ["/api/restaurants/menu", fixtures.MenuResult, jsonRequest("POST", fixtures.MenuInput)],
    ["/api/cart", fixtures.Cart],
    ["/api/cart/items", fixtures.Cart, jsonRequest("PUT", fixtures.CartEdit)],
    ["/api/orders/preview", fixtures.Preview, { method: "POST" }],
  ] as const;

  for (const [path, example, request] of samples) {
    const response = await fetch(baseUrl + path, request);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
    assert.deepEqual(await response.json(), example, path);
  }
});

test("a chat message returns a fixture preview with the request turn ID", async () => {
  const turnId = randomUUID();
  const response = await fetch(
    `${baseUrl}/api/chat/turn`,
    jsonRequest("POST", { ...fixtures.ChatTurn, turn_id: turnId }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...fixtures.ChatResult, turn_id: turnId });
});

test("the fixture app refuses confirmation and has no order placement route", async () => {
  const response = await fetch(
    `${baseUrl}/api/chat/turn`,
    jsonRequest("POST", {
      turn_id: randomUUID(),
      action: "confirm",
      chat_id: fixtures.ChatResult.chat_id,
      confirmation_id: fixtures.Preview.confirmation_id,
    }),
  );
  await expectError(response, 503, "UNAVAILABLE");
  await expectError(
    await fetch(`${baseUrl}/api/orders`, jsonRequest("POST", fixtures.Place)),
    404,
    "NOT_FOUND",
  );
});

test("invalid request fields and an unexpected preview body return validation errors", async () => {
  for (const [path, request] of [
    ["/api/restaurants/search", jsonRequest("POST", { ...fixtures.Search, extra: true })],
    ["/api/chat/turn", jsonRequest("POST", { ...fixtures.ChatTurn, turn_id: "invalid" })],
    ["/api/orders/preview", jsonRequest("POST", {})],
    ["/api/orders/preview", { method: "POST", body: "unexpected" }],
  ] as const) {
    await expectError(await fetch(baseUrl + path, request), 400, "VALIDATION");
  }
});

test("malformed JSON and bodies above 16 KiB return validation errors", async () => {
  for (const body of ["{", JSON.stringify({ query: "x".repeat(16 * 1024) })]) {
    const response = await fetch(`${baseUrl}/api/restaurants/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    await expectError(response, 400, "VALIDATION");
  }
});
