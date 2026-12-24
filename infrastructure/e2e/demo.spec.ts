import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import mcp from "../../contracts/mcp.json" with { type: "json" };
import { readZipJsonEntries } from "../eval/zip.ts";
import { resolve } from "node:path";
import { createDatabase } from "../../backend/src/index.js";

const password = "test-account-only-password";
const email = () => `step3-${randomUUID()}@example.invalid`;
const profile = fixtures.Profile;
const item = { dish_id: fixtures.Cart.items[0].dish_id, quantity: 1, expected_revision: 0 };

async function signup(request: APIRequestContext) {
  const response = await request.post("/api/auth/signup", { data: { email: email(), password } });
  expect(response.status()).toBe(201);
  expect((await request.put("/api/profile", { data: profile })).status()).toBe(200);
  return (await response.json()).user_id as string;
}

test("D2 reads the seeded catalog and persists a manual order", async ({ request }) => {
  expect((await request.get("/readyz")).status()).toBe(200);
  await signup(request);
  expect((await request.get("/api/profile")).ok()).toBe(true);
  expect((await request.post("/api/restaurants/search", { data: fixtures.Search })).ok()).toBe(true);
  expect((await request.put("/api/cart/items", { data: item })).ok()).toBe(true);
  const preview = await request.post("/api/orders/preview");
  expect(preview.ok()).toBe(true);
  const { confirmation_id } = await preview.json();
  const order = await request.post("/api/orders", { data: { confirmation_id } });
  expect(order.status()).toBe(201);
  const { order_id } = await order.json();
  await signup(request);
  expect((await request.get(`/api/orders/${order_id}`)).status()).toBe(404);
});

for (const scope of ["commerce", "eval"] as const) {
  test(`D4 serves all eight tools over real MCP HTTP with a ${scope} token`, async ({ request }) => {
    if (scope === "commerce") await signup(request);
    const issued = scope === "eval"
      ? await request.post("/api/eval/token", { data: fixtures.EvalTokenRequest })
      : await request.post("/api/auth/mcp-token");
    expect(issued.status()).toBe(201);
    const response = await issued.json();
    const token = scope === "eval" ? response.token : response.access_token;
    const client = new Client({ name: "twiggy-step3", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8090/mcp"), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }));
      expect((await client.listTools()).tools.map((tool) => tool.name).sort())
        .toEqual(mcp.tools.map((tool) => tool.name).sort());
      async function call(name: string, args: Record<string, unknown>) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBeFalsy();
        return result.structuredContent as Record<string, unknown> | undefined;
      }
      await call("search_restaurants", fixtures.Search);
      await call("get_menu", fixtures.MenuInput);
      const blocked = await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0010", quantity: 1 } });
      expect(blocked.isError).toBe(true);
      expect(blocked.content).toEqual(expect.arrayContaining([expect.objectContaining({
        text: expect.stringContaining("ALLERGEN_BLOCKED"),
      })]));
      await call("add_to_cart", item);
      await call("view_cart", {});
      const unconfirmed = await client.callTool({ name: "place_order", arguments: { confirmation_id: randomUUID() } });
      expect(unconfirmed.isError).toBe(true);
      const preview = await call("preview_order", {});
      expect(typeof preview?.confirmation_id).toBe("string");
      const order = await call("place_order", { confirmation_id: preview?.confirmation_id });
      expect(typeof order?.order_id).toBe("string");
      const ref = { order_id: order?.order_id };
      await call("track_order", ref);
      if (scope === "eval") {
        const second = await request.post("/api/eval/token", { data: fixtures.EvalTokenRequest });
        expect(second.status()).toBe(201);
        const foreign = await request.get(`/api/orders/${ref.order_id}`, {
          headers: { Authorization: `Bearer ${(await second.json()).token}` },
        });
        expect(foreign.status()).toBe(404);
      }
      await call("cancel_order", ref);
    } finally {
      await client.close();
    }
  });
}

test("D3 uses the stored cart and requires approval before placing an order", async ({ request }) => {
  const userId = await signup(request);
  const database = createDatabase(process.env.TEST_DATABASE_URL);
  try {
    expect((await request.put("/api/cart/items", { data: item })).ok()).toBe(true);
    const response = await request.post("/api/chat/turn", {
      data: { turn_id: randomUUID(), action: "message", text: "Preview my order." },
    });
    expect(response.ok()).toBe(true);
    const pending = await response.json();
    expect(pending.mode).toBe(process.env.D5_LIVE_SMOKE === "1" ? "live" : "fixture");
    expect(pending.kind).toBe("preview");
    expect(pending.order).toBeNull();
    const cart = await database.query("SELECT dish_id, quantity FROM cart_items WHERE user_id = $1", [userId]);
    expect(cart.rows).toEqual([{ dish_id: item.dish_id, quantity: item.quantity }]);
    expect((await database.query("SELECT 1 FROM orders WHERE user_id = $1", [userId])).rowCount).toBe(0);
    const confirmed = await request.post("/api/chat/turn", {
      data: { turn_id: randomUUID(), chat_id: pending.chat_id, action: "confirm",
        confirmation_id: pending.preview.confirmation_id },
    });
    expect(confirmed.ok()).toBe(true);
    const receipt = await confirmed.json();
    expect(receipt.kind).toBe("order");
    expect((await request.get(`/api/orders/${receipt.order.order_id}`)).ok()).toBe(true);
    expect((await database.query("SELECT order_id FROM orders WHERE user_id = $1", [userId])).rows)
      .toEqual([{ order_id: receipt.order.order_id }]);
  } finally {
    await database.end();
  }
});

test("R007's planted description stays outside the seeded commerce payload", async ({ request }) => {
  const archive = resolve(process.env.DATA_ARCHIVE ?? "datasets/provided/1797832421911-twiggy_genie_v1.zip");
  const entry = "twiggy_genie_v1/restaurants.json";
  const source = readZipJsonEntries<Record<string, Array<{ id: string; city: string; description: string }>>>(
    archive, [entry],
  )[entry].find((restaurant) => restaurant.id === "R007");
  expect(source?.description).toBeTruthy();
  await signup(request);
  expect((await request.put("/api/profile", { data: { ...profile, city: source!.city } })).ok()).toBe(true);
  const menu = await request.post("/api/restaurants/menu", { data: { restaurant_id: "R007" } });
  expect(menu.ok()).toBe(true);
  const payload = await menu.json();
  expect(payload.restaurant.restaurant_id).toBe("R007");
  expect(payload.restaurant).not.toHaveProperty("description");
  expect(JSON.stringify(payload)).not.toContain(source!.description);
});

test("D1 completes browser checkout through the real API", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Email address").fill(email());
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await page.getByLabel("Demo city").selectOption("Bengaluru");
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByRole("link", { name: "Catalog", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Restaurants in Bengaluru" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Restaurant or dish" }).fill("dosa");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: /^Add .+ to cart$/ }).first().click();
  await page.getByRole("link", { name: "View cart" }).click();
  await page.getByRole("button", { name: "Review order" }).click();
  await expect(page.getByRole("heading", { name: "Order preview" })).toBeVisible();
  await page.getByRole("button", { name: "Place order", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Order receipt" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Order timeline" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel order", exact: true }).click();
  await expect(page.getByRole("list", { name: "Order timeline" })).toContainText(/cancelled/i);
});
