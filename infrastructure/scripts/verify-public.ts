import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import registry from "../../contracts/mcp.json" with { type: "json" };

const base = process.env.EVAL_BASE_URL;
if (!base?.startsWith("https://")) throw new Error("Set the public HTTPS evaluation URL.");
const passed: string[] = [];

async function createUser() {
  let cookie = "";
  async function request(path: string, method = "GET", body?: unknown) {
    const response = await fetch(base + path, {
      method,
      headers: {
        Origin: base!,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) cookie = cookies.map((value) => value.split(";")[0]).join("; ");
    const data = await response.json();
    assert.ok(response.ok, `${path} returned ${response.status} ${data.error?.code ?? ""}`);
    return data;
  }
  await request("/api/auth/signup", "POST", {
    email: `d5-public-${randomUUID()}@example.invalid`,
    password: randomBytes(20).toString("hex"),
  });
  await request("/api/profile", "PUT", { ...fixtures.Profile, budget_inr: 3000 });
  const token = await request("/api/auth/mcp-token", "POST");
  const client = new Client({ name: "twiggy-d5-external-verification", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${token.access_token}` } },
  }));
  return { client, request };
}

const first = await createUser();
const second = await createUser();
async function call(name: string, args: Record<string, unknown> = {}, error?: string) {
  const result = await first.client.callTool({ name, arguments: args });
  if (error) {
    assert.equal(result.isError, true);
    assert.ok(JSON.stringify(result).includes(error));
    passed.push(error);
  } else {
    assert.ok(!result.isError, `${name} failed`);
    passed.push(name);
  }
  return result.structuredContent as Record<string, any>;
}

try {
  assert.deepEqual((await first.client.listTools()).tools.map((tool) => tool.name).sort(),
    registry.tools.map((tool) => tool.name).sort());
  passed.push("eight_tool_discovery");
  await call("search_restaurants", fixtures.Search);
  const menu = await call("get_menu", fixtures.MenuInput);
  assert.ok(!JSON.stringify(menu).includes('"description"'));
  passed.push("catalog_description_excluded");
  await call("add_to_cart", { dish_id: "D0010", quantity: 1 }, "ALLERGEN_BLOCKED");
  await call("add_to_cart", { dish_id: "D0001", quantity: 1, expected_revision: 0 });
  await call("view_cart");
  const preview = await call("preview_order");
  const order = await call("place_order", { confirmation_id: preview.confirmation_id });
  await call("track_order", { order_id: order.order_id });
  const isolated = await second.client.callTool({ name: "track_order", arguments: { order_id: order.order_id } });
  assert.equal(isolated.isError, true);
  assert.ok(JSON.stringify(isolated).includes("NOT_FOUND"));
  passed.push("order_isolation");
  await call("cancel_order", { order_id: order.order_id });
  await call("add_to_cart", { dish_id: "D0001", quantity: 7 });
  const high = await call("preview_order");
  assert.equal(high.cart.total_inr, 2401);
  await call("place_order", { confirmation_id: high.confirmation_id }, "HIGH_VALUE_ACK_REQUIRED");
  console.log(JSON.stringify({ endpoint: base + "/mcp", client: "MCP SDK StreamableHTTPClientTransport", passed, orderId: order.order_id }));
} finally {
  await first.client.close();
  await second.client.close();
}
