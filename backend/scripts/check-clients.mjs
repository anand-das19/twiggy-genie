import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import express from "express";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import contract from "../../contracts/mcp.json" with { type: "json" };
import { createGenie } from "../../ai-engine/src/genie.ts";
import { buildIntentPrompt } from "../../ai-engine/src/prompt.ts";
import { createFixtureModel, dosaIntent } from "../../ai-engine/test/fakes.ts";
import { createMcp } from "../../mcp-agents/src/http.ts";
import backendModule from "../src/index.ts";
import schemas from "../src/schemas.ts";

const { createBackend, createDatabase } = backendModule;
const requireMcp = createRequire(new URL("../../mcp-agents/package.json", import.meta.url));
const { Client } = requireMcp("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = requireMcp("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
if (!DATABASE_URL || !TEST_DATABASE_URL || new URL(DATABASE_URL).pathname === new URL(TEST_DATABASE_URL).pathname) {
  throw new Error("Use a separate local PostgreSQL test database.");
}
const database = createDatabase(TEST_DATABASE_URL);
const clock = () => new Date("2027-01-01T12:00:00Z");
const origin = "https://twiggy.example.invalid";
const users = [];
const backend = createBackend({ database, clock, publicOrigin: origin, logError: () => {},
  runTurn: (auth, turn) => genie.runTurn(auth, turn) });
const mcp = createMcp({ commerce: backend.commerce, authenticateBearer: backend.authenticateBearer, allowedOrigins: [origin] });
const previewRequest = "Preview the fixture cart.";
const prompt = buildIntentPrompt(previewRequest, { suggestionCount: 0, cartLineCount: 1 });
const model = createFixtureModel(new Map([[prompt, { ...dosaIntent,
  action: "preview", query: null, quantity: null, budget_inr: null }]]));
const genie = createGenie({ chatStore: backend.chatStore, openToolClient: mcp.openToolClient, clock: () => clock().getTime(),
  loadProfile: backend.loadProfile, model, mode: "fixture" });
const remote = new Client({ name: "twiggy-backend-verification", version: contract.version });
let server;

function validate(name, value) {
  const check = schemas.getValidator(name);
  assert(check(value), `${name} schema did not validate.`);
  return value;
}

async function account() {
  const { account, token } = await backend.auth.signup({ ...fixtures.Credentials, email: `${randomUUID()}@example.invalid` });
  users.push(account.user_id);
  return { id: account.user_id, token };
}

try {
  assert(await backend.isReady(), "The full test catalog is unavailable.");
  server = express().use(mcp.router).use(backend.router).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await account();
  const external = await account();

  async function browserCall(account, method, path, body, status) {
    const response = await fetch(base + path, { method, headers: {
      Cookie: `twiggy_session=${account.token}`, Origin: origin, "Content-Type": "application/json",
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.status, status, `${method} ${path}`);
    return response.json();
  }

  for (const account of [browser, external]) await browserCall(account, "PUT", "/api/profile", { ...fixtures.Profile, budget_inr: 3000 }, 200);
  const { access_token } = await browserCall(external, "POST", "/api/auth/mcp-token", undefined, 201);
  await remote.connect(new StreamableHTTPClientTransport(new URL(contract.transport.path, base), {
    requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
  }));
  assert.deepEqual((await remote.listTools()).tools.map(({ name }) => name), contract.tools.map(({ name }) => name));
  const verified = new Set();

  async function tool(name, input, expectedError) {
    const result = await remote.callTool({ name, arguments: input });
    if (expectedError) {
      assert.equal(result.isError, true);
      assert.equal(validate("Error", JSON.parse(result.content[0].text)).error.code, expectedError);
      return;
    }
    assert(!result.isError, `${name} failed.`);
    const schema = contract.tools.find((tool) => tool.name === name).output_schema.split("/").at(-1);
    verified.add(name);
    return validate(schema, result.structuredContent);
  }

  await tool("search_restaurants", fixtures.Search);
  const menu = await tool("get_menu", fixtures.MenuInput);
  assert.equal(menu.dishes.find(({ dish_id }) => dish_id === "D0010").blocked_reason, "ALLERGEN_BLOCKED");
  await tool("add_to_cart", { dish_id: "D0010", quantity: 1 }, "ALLERGEN_BLOCKED");
  assert.deepEqual((await tool("view_cart", {})).items, []);
  await tool("add_to_cart", fixtures.CartEdit);
  const quote = await tool("preview_order", {});
  const purchase = await tool("place_order", { confirmation_id: quote.confirmation_id });
  const orderRef = { order_id: purchase.order_id };
  assert.equal((await tool("track_order", orderRef)).status, "PLACED");
  assert.equal((await tool("cancel_order", orderRef)).status, "CANCELLED");
  assert.equal(verified.size, 8);

  const browserAuth = await backend.authenticateBrowser(browser.token, "client-verification");
  const local = await mcp.openToolClient(browserAuth);
  try {
    await assert.rejects(() => local.call("add_to_cart", { dish_id: "D0010", quantity: 1 }),
      (failure) => failure.error?.code === "ALLERGEN_BLOCKED");
    assert.deepEqual((await local.call("view_cart", {})).items, []);
  } finally {
    await local.close();
  }

  await browserCall(browser, "PUT", "/api/cart/items", { dish_id: "D0001", quantity: 7, expected_revision: 0 }, 200);
  const chat = async (body) => validate("ChatResult", await browserCall(browser, "POST", "/api/chat/turn", body, 200));
  const preview = await chat({ action: "message", text: previewRequest, turn_id: randomUUID() });
  assert.equal(preview.kind, "preview");
  const reply = { chat_id: preview.chat_id, confirmation_id: preview.preview.confirmation_id };
  const high = await chat({ ...reply, action: "confirm", turn_id: randomUUID() });
  assert.equal(high.kind, "high_value");
  assert.equal((await database.query("SELECT 1 FROM orders WHERE user_id = $1", [browser.id])).rowCount, 0);
  const finalTurn = { ...reply, action: "confirm_high", turn_id: randomUUID() };
  const placed = await chat(finalTurn);
  assert.equal(placed.kind, "order");
  assert.equal(placed.order.total_inr, 2401);
  assert.deepEqual(await chat(finalTurn), placed);
  assert.equal((await database.query("SELECT 1 FROM orders WHERE user_id = $1", [browser.id])).rowCount, 1);
  await tool("track_order", { order_id: placed.order.order_id }, "NOT_FOUND");
  console.log("External MCP: 8 of 8 operations passed against the full seed.");
  console.log("Genie: both clients blocked D0010; two separate approvals placed one INR 2401 order; turn replay and account isolation passed.");
} finally {
  try {
    await remote.close();
    if (server?.listening) {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
    if (users.length) {
      await database.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [users]);
      await database.query("DELETE FROM chats WHERE user_id = ANY($1::uuid[])", [users]);
      await database.query("DELETE FROM users WHERE user_id = ANY($1::uuid[])", [users]);
    }
  } finally {
    await database.end();
  }
}
