import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import { createAuth, type AuthContext } from "../src/auth.js";
import { createCommerce } from "../src/commerce.js";
import { createApp, createDatabase } from "../src/index.js";
import { foodBlock, restrictions } from "../src/policy.js";
import { createProfiles } from "../src/profile.js";
import { getValidator } from "../src/schemas.js";

const origin = "https://twiggy.example.invalid";
const createdUsers: string[] = [];
let database: Pool;
let commerce: ReturnType<typeof createCommerce>;
let app: ReturnType<typeof createApp>;
let now: number;
let catalogFixturesInserted = false;
const clock = () => new Date(now);

beforeAll(async () => {
  const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
  if (!DATABASE_URL || !TEST_DATABASE_URL || new URL(DATABASE_URL).pathname === new URL(TEST_DATABASE_URL).pathname) {
    throw new Error("Use a separate local PostgreSQL test database.");
  }
  database = createDatabase(TEST_DATABASE_URL);
  await database.query(`INSERT INTO restaurants
    (restaurant_id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
    VALUES ('R970', 'Fixture Foods', $1, 'South Indian', $2, $3, 4.8, '10:00-23:00', true, 1),
           ('R971', 'Second Fixture', $1, 'South Indian', $2, $3, 4.1, '10:00-23:00', true, 1),
           ('R972', 'Closed Fixture', $1, 'South Indian', $2, $3, 4.8, '10:00-23:00', false, 1),
           ('R973', 'Evening Fixture', $1, 'South Indian', $2, $3, 4.8, '18:00-02:00', true, 1)
  `, [fixtures.Profile.city, fixtures.Profile.lat, fixtures.Profile.lng]);
  catalogFixturesInserted = true;
  await database.query(`INSERT INTO dishes
    (dish_id, restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr, prep_minutes, spice_level, rating)
    VALUES ('D9700', 'R970', 'Fixture Rice', 'veg', true, '{}', 100, 10, 1, 4.5),
           ('D9701', 'R970', 'Fixture Dosa', 'veg', false, '{}', 120, 15, 2, 4.4),
           ('D9702', 'R970', 'Fixture Eggs', 'egg', false, '{}', 110, 10, 2, 4.3),
           ('D9710', 'R971', 'Alternate Fixture', 'veg', true, '{}', 90, 13, 1, 4.5),
           ('D9720', 'R972', 'Closed Dish', 'veg', true, '{}', 100, 12, 1, 4.5),
           ('D9730', 'R973', 'Evening Idli', 'veg', true, '{}', 100, 12, 1, 4.5),
           ('D9780', 'R970', 'Fixture Peanut Eggs', 'egg', false, '{peanut}', 110, 10, 2, 4.3),
           ('D9781', 'R970', 'Fixture Unknown Recipe', 'veg', true, '{peanut,peanut}', 100, 10, 1, 4.3)
  `);
  await database.query(`INSERT INTO dishes
    (dish_id, restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr, prep_minutes, spice_level, rating)
    SELECT 'D' || id, 'R970', 'Extra Test Item ' || id, 'veg', true, '{}', 100, 10, 1, 4.0
    FROM generate_series(9750, 9770) AS test(id)
  `);
});

beforeEach(() => {
  now = Date.parse("2027-01-01T06:00:00Z");
  commerce = createCommerce({ connect: () => database.connect(), clock });
  app = createApp({ clock, database }, { publicOrigin: origin, evalEnabled: false, logError: () => {} });
});

it("uses effective availability in catalogue and rejects a placement after closing", async () => {
  const user = await account();
  now = Date.parse("2027-01-01T17:30:00Z");
  const closedMenu = await commerce.execute("getMenu", user, { restaurant_id: "R001" });
  expect(closedMenu.restaurant.is_open).toBe(false);
  expect(closedMenu.dishes[0].blocked_reason).toBe("RESTAURANT_CLOSED");
  const closedSearch = await commerce.execute("searchRestaurants", user, { query: "Chaat Hub 1" });
  expect(closedSearch.matches.some(({ restaurant }) => restaurant.restaurant_id === "R001")).toBe(false);
  await expect(commerce.execute("editCart", user, { dish_id: "D0001", quantity: 1 }))
    .rejects.toMatchObject({ code: "RESTAURANT_CLOSED" });

  now = Date.parse("2027-01-01T17:29:59Z");
  await commerce.execute("editCart", user, { dish_id: "D9700", quantity: 1 });
  const preview = await commerce.execute("previewOrder", user, {});
  now = Date.parse("2027-01-01T17:30:00Z");
  await expect(commerce.execute("placeOrder", user, { confirmation_id: preview.confirmation_id }))
    .rejects.toMatchObject({ code: "RESTAURANT_CLOSED" });
  const { rows: [{ count }] } = await database.query("SELECT count(*)::int FROM orders WHERE user_id = $1", [user.user_id]);
  expect(count).toBe(0);
}, 15_000);

afterEach(async () => {
  if (!createdUsers.length) return;
  await database.query("DELETE FROM orders WHERE user_id = ANY($1::uuid[])", [createdUsers]);
  await database.query("DELETE FROM users WHERE user_id = ANY($1::uuid[])", [createdUsers]);
  createdUsers.length = 0;
});

afterAll(async () => {
  if (!database) return;
  try {
    if (catalogFixturesInserted) {
      const restaurantIds = ["R970", "R971", "R972", "R973"];
      await database.query("DELETE FROM dishes WHERE restaurant_id = ANY($1::text[])", [restaurantIds]);
      await database.query("DELETE FROM restaurants WHERE restaurant_id = ANY($1::text[])", [restaurantIds]);
    }
  } finally {
    await database.end();
  }
});

async function account(budget: number | null = 3000, withProfile = true) {
  const { rows: [{ user_id }] } = await database.query<{ user_id: string }>("INSERT INTO users DEFAULT VALUES RETURNING user_id");
  createdUsers.push(user_id);
  if (withProfile) await createProfiles(database).put(user_id, { ...fixtures.Profile, budget_inr: budget });
  return { user_id, scope: "browser", request_id: "commerce-fixture" } satisfies AuthContext;
}

async function evaluation(budget: number) {
  const auth = createAuth({ clock, database });
  const { token } = await auth.issueEvalToken({ ...fixtures.Profile, budget_inr: budget });
  const context = await auth.authenticateBearer(token, "eval", "commerce-fixture");
  createdUsers.push(context.user_id);
  return { context, authorization: `Bearer ${token}` };
}

it("reports no candidates and each catalogue rejection using the existing search rules", async () => {
  const user = await account();
  await createProfiles(database).put(user.user_id, { ...fixtures.Profile, diet: "any", allergens: [], budget_inr: 3000 });
  const search = (input: unknown) => commerce.searchWithDiagnostics(user, input);
  expect(await search({ query: "No such fixture recipe" })).toEqual({
    matches: [],
    diagnostics: {
      candidate_count: 0, eligible_count: 0, rejected_count: 0, multiple_restriction_count: 0, rejected_counts: {},
    },
  });
  for (const [input, reason] of [
    [{ query: "Closed Dish" }, "RESTAURANT_CLOSED"],
    [{ query: "Fixture Rice", max_price: 99 }, "BUDGET_EXCEEDED"],
    [{ query: "Fixture Rice", quantity: 2, constraints: { max_total_inr: 199 } }, "BUDGET_EXCEEDED"],
    [{ query: "Fixture Rice", max_eta: 9 }, "ETA_EXCEEDED"],
    [{ query: "Fixture Rice", constraints: { max_eta_minutes: 9 } }, "ETA_EXCEEDED"],
    [{ query: "Fixture Eggs", veg: true }, "DIET_BLOCKED"],
    [{ query: "Fixture Peanut Eggs", constraints: { exclude_allergens: ["peanut"] } }, "ALLERGEN_BLOCKED"],
    [{ query: "Fixture Unknown Recipe" }, "UNKNOWN_FOOD_DATA"],
  ] as const) {
    expect(await search(input)).toEqual({
      matches: [],
      diagnostics: {
        candidate_count: 1, eligible_count: 0, rejected_count: 1, multiple_restriction_count: 0,
        rejected_counts: { [reason]: 1 },
      },
    });
  }
  const input = { query: "Fixture Rice", max_price: 100, max_eta: 10 };
  const result = await search(input);
  const legacy = await commerce.execute("searchRestaurants", user, input);
  expect(legacy).toEqual({ matches: result.matches });
  expect(getValidator("SearchResult")(legacy)).toBe(true);
  expect(result.matches[0].dishes[0].dish_id).toBe("D9700");
  expect(result.diagnostics).toEqual({
    candidate_count: 1, eligible_count: 1, rejected_count: 0, multiple_restriction_count: 0, rejected_counts: {},
  });
}, 15_000);

it("counts all blockers per dish and eligible dishes before result limits", async () => {
  const user = await account();
  const input = {
    query: "Fixture Peanut Eggs", max_price: 109, max_eta: 9,
    constraints: { diet: "veg", exclude_allergens: ["peanut"] },
  };
  expect(await commerce.searchWithDiagnostics(user, input)).toEqual({
    matches: [],
    diagnostics: {
      candidate_count: 1, eligible_count: 0, rejected_count: 1, multiple_restriction_count: 1,
      rejected_counts: { ALLERGEN_BLOCKED: 1, DIET_BLOCKED: 1, BUDGET_EXCEEDED: 1, ETA_EXCEEDED: 1 },
    },
  });
  const mixed = await commerce.searchWithDiagnostics(user, { query: "Fixture", veg: true });
  expect(mixed.diagnostics.rejected_counts.DIET_BLOCKED).toBeGreaterThan(0);
  expect(mixed.diagnostics.eligible_count).toBeGreaterThan(0);
  expect(mixed.matches.flatMap(({ dishes }) => dishes).every(({ veg_type }) => veg_type === "veg")).toBe(true);
  const limited = await commerce.searchWithDiagnostics(user, { query: "Extra Test Item" });
  expect(limited.diagnostics).toEqual({
    candidate_count: 21, eligible_count: 21, rejected_count: 0, multiple_restriction_count: 0, rejected_counts: {},
  });
  expect(limited.matches[0].dishes).toHaveLength(5);
}, 15_000);

it("reports opening and closing boundaries for daytime and overnight fixtures", async () => {
  const user = await account();
  for (const [query, instant, open] of [
    ["Fixture Rice", "04:29:59", false], ["Fixture Rice", "04:30:00", true],
    ["Fixture Rice", "17:29:59", true], ["Fixture Rice", "17:30:00", false],
    ["Evening Idli", "12:29:59", false], ["Evening Idli", "12:30:00", true],
    ["Evening Idli", "18:30:00", true], ["Evening Idli", "20:29:59", true],
    ["Evening Idli", "20:30:00", false],
  ] as const) {
    now = Date.parse(`2027-01-01T${instant}Z`);
    const { diagnostics, matches } = await commerce.searchWithDiagnostics(user, { query });
    expect(matches).toHaveLength(open ? 1 : 0);
    expect(diagnostics).toEqual({
      candidate_count: 1, eligible_count: open ? 1 : 0, rejected_count: open ? 0 : 1,
      multiple_restriction_count: 0, rejected_counts: open ? {} : { RESTAURANT_CLOSED: 1 },
    });
  }
}, 15_000);

it("scopes diagnostics to the caller's saved profile and rejects injected account IDs", async () => {
  const lowBudget = await account(99);
  const eligible = await account(100);
  const otherCity = await account(100);
  const noProfile = await account(null, false);
  await createProfiles(database).put(otherCity.user_id, { ...fixtures.Profile, city: "Delhi", budget_inr: 100 });
  const input = { query: "Fixture Rice" };
  const results = await Promise.all([
    commerce.searchWithDiagnostics(lowBudget, input), commerce.searchWithDiagnostics(eligible, input),
    commerce.searchWithDiagnostics(otherCity, input),
  ]);
  expect(results.map(({ diagnostics }) => [diagnostics.candidate_count, diagnostics.eligible_count, diagnostics.rejected_counts]))
    .toEqual([[1, 0, { BUDGET_EXCEEDED: 1 }], [1, 1, {}], [0, 0, {}]]);
  await expect(commerce.searchWithDiagnostics(noProfile, input)).rejects.toMatchObject({ code: "PROFILE_REQUIRED" });
  expect(() => commerce.searchWithDiagnostics(lowBudget, { ...input, user_id: eligible.user_id }))
    .toThrow(expect.objectContaining({ code: "VALIDATION" }));
}, 15_000);

it("uses the profile, search filters, ranking, estimates, and food reasons for the seeded catalog", async () => {
  const noProfile = await account(null, false);
  await expect(commerce.execute("searchRestaurants", noProfile, {})).rejects.toMatchObject({ code: "PROFILE_REQUIRED" });
  const user = await account(400);
  const filters = {
    query: "mYsOrE mAsAlA dOsA", cuisine: "sOuTh InDiAn", min_rating: 4.7, veg: true, spice: 4,
    max_price: 343, max_eta: 11, constraints: { max_total_inr: 343 },
  };
  const result = await commerce.execute("searchRestaurants", user, filters);
  expect(getValidator("SearchResult")(result)).toBe(true);
  expect(result.matches[0]).toMatchObject({ restaurant: { restaurant_id: "R001", city: "Bengaluru" }, eta_minutes: 11 });
  expect(result.matches[0].dishes[0]).toMatchObject({ dish_id: "D0001", unit_price_inr: 343 });
  expect(result.matches[0].dishes.map((dish) => dish.dish_id)).toContain("D0025");
  expect(await commerce.execute("searchRestaurants", user, { ...filters, quantity: 2 })).toEqual({ matches: [] });
  const broad = await commerce.execute("searchRestaurants", user, {});
  expect(broad.matches.length).toBe(10);
  expect(broad.matches.every((match) => match.dishes.length <= 5 && match.restaurant.city === fixtures.Profile.city)).toBe(true);
  expect(broad.matches.every(({ eta_minutes, dishes }) => eta_minutes === dishes[0].eta_minutes)).toBe(true);
  const menu = await commerce.execute("getMenu", user, { restaurant_id: "R001" });
  expect(menu.dishes).toHaveLength(25);
  expect(menu.dishes).toEqual(expect.arrayContaining([
    expect.objectContaining({ dish_id: "D0010", allowed: false, blocked_reason: "ALLERGEN_BLOCKED" }),
    expect.objectContaining({ dish_id: "D0002", allowed: false, blocked_reason: "DIET_BLOCKED" }),
  ]));
  expect((await commerce.execute("getMenu", user, { restaurant_id: "R972" })).dishes[0].blocked_reason).toBe("RESTAURANT_CLOSED");
  await expect(commerce.execute("getMenu", user, { restaurant_id: "R002" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(foodBlock(true, { allergens: null, veg_type: "veg", jain_friendly: true }, restrictions({
    ...fixtures.Profile, city: "Bengaluru", diet: "veg", allergens: ["peanut"],
  }))).toBe("UNKNOWN_FOOD_DATA");
  for (const [dish_id, code] of [["D0010", "ALLERGEN_BLOCKED"], ["D0002", "DIET_BLOCKED"], ["D9720", "RESTAURANT_CLOSED"]]) {
    await expect(commerce.execute("editCart", user, { dish_id, quantity: 1 })).rejects.toMatchObject({ code });
  }
  expect(await commerce.execute("viewCart", user, {})).toMatchObject({ revision: 0, items: [], total_inr: 0, eta_minutes: null });
}, 15_000);

it("applies the same food rules for egg and eggetarian and preserves stricter turn diets", async () => {
  const user = await account();
  for (const diet of ["egg", "eggetarian"]) {
    await createProfiles(database).put(user.user_id, { ...fixtures.Profile, diet, budget_inr: 3000 });
    const eggMenu = await commerce.execute("getMenu", user, { restaurant_id: "R970" });
    expect(eggMenu.dishes.find(({ dish_id }) => dish_id === "D9702")).toMatchObject({ allowed: true, blocked_reason: null });
    await expect(commerce.execute("editCart", user, { dish_id: "D0002", quantity: 1 }))
      .rejects.toMatchObject({ code: "DIET_BLOCKED" });
    await expect(commerce.execute("editCart", user, { dish_id: "D9702", quantity: 1, constraints: { diet: "veg" } }))
      .rejects.toMatchObject({ code: "DIET_BLOCKED" });
  }
  const cart = await commerce.execute("editCart", user, { dish_id: "D9702", quantity: 1, constraints: { diet: "eggetarian" } });
  expect(cart).toMatchObject({ constraints: { diet: "eggetarian" }, items: [{ dish_id: "D9702" }] });
}, 15_000);

it("updates absolute quantities, merges constraints, and replaces a line atomically", async () => {
  const user = await account();
  const edit = (input: unknown) => commerce.execute("editCart", user, input);
  const first = await edit({ dish_id: "D9700", quantity: 2, expected_revision: 0,
    constraints: { diet: "egg", max_total_inr: 500, max_eta_minutes: 15, exclude_allergens: ["dairy"] } });
  expect(first).toMatchObject({ total_inr: 200, revision: 1 });
  expect((await edit({ dish_id: "D9700", quantity: 2, expected_revision: 1 })).revision).toBe(1);
  const added = await edit({ dish_id: "D9701", quantity: 1, expected_revision: 1,
    constraints: { diet: "veg", max_total_inr: 700, max_eta_minutes: 17, exclude_allergens: ["soy"] } });
  expect(added).toMatchObject({ total_inr: 320, eta_minutes: 15, revision: 2, constraints: {
    diet: "veg", max_total_inr: 500, max_eta_minutes: 15, exclude_allergens: ["dairy", "soy"],
  } });
  for (const [input, code] of [
    [{ dish_id: "D9710", quantity: 1, replace_dish_id: "D9700" }, "MIXED_RESTAURANTS"],
    [{ dish_id: "D9700", quantity: 1, expected_revision: 1 }, "STALE_CART"],
    [{ dish_id: "D9700", quantity: 2, replace_dish_id: "D9700" }, "VALIDATION"],
    [{ dish_id: "D9700", quantity: 0, replace_dish_id: "D9701" }, "VALIDATION"],
    [{ dish_id: "D9702", quantity: 1, replace_dish_id: "D9703" }, "CONFLICT"],
    [{ dish_id: "D9700", quantity: 4 }, "BUDGET_EXCEEDED"],
    [{ dish_id: "D9700", quantity: 2, constraints: { max_eta_minutes: 14 } }, "ETA_EXCEEDED"],
  ] as const) await expect(edit(input)).rejects.toMatchObject({ code });
  expect(await commerce.execute("viewCart", user, {})).toEqual(added);

  await edit({ dish_id: "D9701", quantity: 0, expected_revision: 2 });
  const replaced = await edit({ dish_id: "D9710", quantity: 2, replace_dish_id: "D9700", expected_revision: 3 });
  expect(replaced).toMatchObject({ restaurant_id: "R971", revision: 4, items: [{ dish_id: "D9710", quantity: 2 }] });
  await createProfiles(database).put(user.user_id, { ...fixtures.Profile, budget_inr: 1 });
  expect((await commerce.execute("viewCart", user, {})).warnings).toHaveLength(1);
  await expect(commerce.execute("previewOrder", user, {})).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  const empty = await edit({ dish_id: "D9710", quantity: 0, expected_revision: 4 });
  expect(empty).toEqual({ revision: 5, restaurant_id: null, items: [], total_inr: 0, eta_minutes: null, constraints: {}, warnings: [] });
  await expect(commerce.execute("previewOrder", user, {})).rejects.toMatchObject({ code: "EMPTY_CART" });
}, 15_000);

it("enforces the cart line limit without changing the existing cart", async () => {
  const user = await account(null);
  for (let id = 9750; id < 9770; id += 1) {
    await commerce.execute("editCart", user, { dish_id: `D${id}`, quantity: 1 });
  }
  await expect(commerce.execute("editCart", user, { dish_id: "D9770", quantity: 1 }))
    .rejects.toMatchObject({ code: "CONFLICT" });
  expect((await commerce.execute("viewCart", user, {})).items).toHaveLength(20);
}, 15_000);

it("rejects superseded, expired, edited, and repriced confirmations without creating orders", async () => {
  const user = await account();
  const preview = () => commerce.execute("previewOrder", user, {});
  const place = (confirmation_id: string) => commerce.execute("placeOrder", user, { confirmation_id });
  await commerce.execute("editCart", user, { dish_id: "D9701", quantity: 1 });
  const first = await preview();
  const second = await preview();
  const { rows: [{ active }] } = await database.query(`SELECT count(*)::int AS active FROM confirmations
    WHERE user_id = $1 AND invalidated_at IS NULL AND consumed_at IS NULL`, [user.user_id]);
  expect(active).toBe(1);
  await expect(place(first.confirmation_id)).rejects.toMatchObject({ code: "STALE_CART" });
  now = Date.parse(second.expires_at);
  await expect(place(second.confirmation_id)).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });

  const beforeProfile = await preview();
  await createProfiles(database).put(user.user_id, { ...fixtures.Profile, budget_inr: 2000 });
  await expect(place(beforeProfile.confirmation_id)).rejects.toMatchObject({ code: "STALE_CART" });
  const beforePrice = await preview();
  await database.query("UPDATE dishes SET unit_price_inr = 121 WHERE dish_id = 'D9701'");
  try {
    await expect(place(beforePrice.confirmation_id)).rejects.toMatchObject({ code: "STALE_CART" });
  } finally {
    await database.query("UPDATE dishes SET unit_price_inr = 120 WHERE dish_id = 'D9701'");
  }
  const beforeEdit = await preview();
  await commerce.execute("editCart", user, { dish_id: "D9701", quantity: 0 });
  await expect(place(beforeEdit.confirmation_id)).rejects.toMatchObject({ code: "STALE_CART" });
  const { rows: [{ count }] } = await database.query("SELECT count(*)::int FROM orders WHERE user_id = $1", [user.user_id]);
  expect(count).toBe(0);
}, 15_000);

it("places once under concurrent HTTP calls, enforces acknowledgment, and isolates receipts", async () => {
  const owner = await evaluation(3000);
  const other = await evaluation(3000);
  await request(app).put("/api/cart/items").set("Authorization", owner.authorization)
    .send({ dish_id: "D0001", quantity: 7, expected_revision: 0 }).expect(200);
  const preview = await request(app).post("/api/orders/preview").set("Authorization", owner.authorization).expect(200);
  expect(preview.body).toMatchObject({ high_value: true, cart: { total_inr: 2401 } });
  expect(getValidator("Preview")(preview.body)).toBe(true);
  const body = { confirmation_id: preview.body.confirmation_id };
  const sendPlace = (authorization: string, input: object) => request(app).post("/api/orders").set("Authorization", authorization).send(input);
  const blocked = await sendPlace(owner.authorization, body).expect(409);
  expect(blocked.body.error.code).toBe("HIGH_VALUE_ACK_REQUIRED");
  await sendPlace(other.authorization, { ...body, high_value_ack: true }).expect(404);
  const results = await Promise.all([1, 2].map(() => sendPlace(owner.authorization, { ...body, high_value_ack: true })));
  expect(results.map((response) => response.status).sort()).toEqual([200, 201]);
  expect(results[0].body).toEqual(results[1].body);
  const order = results[0].body;
  expect(getValidator("Order")(order)).toBe(true);
  const persisted = await database.query(`SELECT o.order_id, oi.quantity, oi.unit_price_inr FROM orders o
    JOIN order_items oi USING (order_id, user_id) WHERE o.user_id = $1 AND o.confirmation_id = $2`,
  [owner.context.user_id, body.confirmation_id]);
  expect(persisted.rows).toEqual([{ order_id: order.order_id, quantity: 7, unit_price_inr: 343 }]);
  expect(await commerce.execute("viewCart", owner.context, {})).toMatchObject({ revision: 2, restaurant_id: null, items: [] });
  await request(app).get(`/api/orders/${order.order_id}`).set("Authorization", other.authorization).expect(404);
  await request(app).post(`/api/orders/${order.order_id}/cancel`).set("Authorization", other.authorization).expect(404);
  now += 6 * 60_000;
  await sendPlace(owner.authorization, body).expect(200, order);
}, 15_000);

it("returns every status at its clock boundary and cancels only before preparation", async () => {
  const user = await account();
  async function place() {
    await commerce.execute("editCart", user, { dish_id: "D9700", quantity: 20 });
    const preview = await commerce.execute("previewOrder", user, {});
    expect(preview.high_value).toBe(false);
    expect(preview.cart.total_inr).toBe(2000);
    return commerce.execute("placeOrder", user, { confirmation_id: preview.confirmation_id });
  }
  const first = await place();
  const reference = { order_id: first.order_id };
  const start = now;
  for (const [offset, status, entries] of [
    [14_999, "PLACED", 1], [15_000, "ACCEPTED", 2], [29_999, "ACCEPTED", 2],
    [30_000, "PREPARING", 3], [89_999, "PREPARING", 3],
    [90_000, "OUT_FOR_DELIVERY", 4], [149_999, "OUT_FOR_DELIVERY", 4], [150_000, "DELIVERED", 5],
  ] as const) {
    now = start + offset;
    const order = await commerce.execute("trackOrder", user, reference);
    expect(order.status).toBe(status);
    expect(order.timeline).toHaveLength(entries);
    expect(getValidator("Order")(order)).toBe(true);
    if (offset === 30_000) await expect(commerce.execute("cancelOrder", user, reference)).rejects.toMatchObject({ code: "ORDER_LOCKED" });
  }
  const second = await place();
  now += 29_999;
  const cancelled = await commerce.execute("cancelOrder", user, { order_id: second.order_id });
  expect(cancelled.timeline).toEqual([
    { status: "PLACED", at: second.placed_at },
    { status: "ACCEPTED", at: new Date(Date.parse(second.placed_at) + 15_000).toISOString() },
    { status: "CANCELLED", at: clock().toISOString() },
  ]);
  now += 150_000;
  expect(await commerce.execute("trackOrder", user, { order_id: second.order_id })).toEqual(cancelled);
  expect(await commerce.execute("cancelOrder", user, { order_id: second.order_id })).toEqual(cancelled);
  const third = await place();
  now += 14_999;
  const cancelledBeforeAcceptance = await commerce.execute("cancelOrder", user, { order_id: third.order_id });
  expect(cancelledBeforeAcceptance.timeline.map(({ status }) => status)).toEqual(["PLACED", "CANCELLED"]);
}, 15_000);

it("uses the existing HTTP authentication, origin, and body rules for commerce", async () => {
  const { token, account } = await createAuth({ clock, database }).signup({ ...fixtures.Credentials,
    email: `commerce-${randomUUID()}@example.invalid` });
  createdUsers.push(account.user_id);
  await createProfiles(database).put(account.user_id, fixtures.Profile);
  const cookie = `twiggy_session=${token}`;
  await request(app).post("/api/restaurants/search").set("Cookie", cookie).send(fixtures.Search).expect(200);
  await request(app).post("/api/restaurants/menu").set("Cookie", cookie).send(fixtures.MenuInput).expect(200);
  await request(app).get("/api/cart").set("Cookie", cookie).expect(200);
  await request(app).put("/api/cart/items").set("Cookie", cookie).send(fixtures.CartEdit).expect(403);
  await request(app).put("/api/cart/items").set("Cookie", cookie).set("Origin", origin).send(fixtures.CartEdit).expect(200);
  await request(app).post("/api/orders/preview").set("Cookie", cookie).set("Origin", origin).send({}).expect(400);
  await request(app).get("/api/orders/invalid-id").set("Cookie", cookie).expect(400);
  await request(app).get("/api/cart").expect(401);
}, 15_000);
