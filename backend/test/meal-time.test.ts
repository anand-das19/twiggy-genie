import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createAuth, hashToken } from "../src/auth.js";
import type { DishRow, RestaurantRow } from "../src/catalog.js";
import { ApiError } from "../src/errors.js";
import type { AppDependencies } from "../src/index.js";
import { createMealTimeHandler } from "../src/meal-time-http.js";
import { mealCategoryAt, recommendMealTime } from "../src/meal-time.js";
import type { Payloads } from "../src/payloads.js";
import { getValidator } from "../src/schemas.js";

const clock = () => new Date("2027-01-01T00:30:00Z");
const profile: Payloads["Profile"] = {
  city: "Bengaluru", address: "Fixture address", lat: 13, lng: 77,
  diet: "jain", allergens: ["peanut"], budget_inr: 100,
};
const restaurant: RestaurantRow = {
  restaurant_id: "R001", name: "Fixture Kitchen", city: profile.city, cuisine: "South Indian",
  lat: profile.lat, lng: profile.lng, rating: 4.5, is_open: true, open_hours: "05:30-23:00",
};

function row(
  id: number, overrides: Partial<DishRow> = {}, location: Partial<RestaurantRow> = {},
): DishRow & { restaurant: RestaurantRow } {
  const place = { ...restaurant, ...location };
  return {
    dish_id: `D${String(id).padStart(4, "0")}`, name: "Fixture Idli", restaurant_id: place.restaurant_id,
    veg_type: "veg", jain_friendly: true, allergens: [], unit_price_inr: 100,
    prep_minutes: 10, spice_level: 1, rating: 4.5, ...overrides, restaurant: place,
  };
}

function fixtureDatabase(catalog: ReturnType<typeof row>[]) {
  const ownerToken = "A".repeat(43);
  const otherToken = "B".repeat(43);
  const missingToken = "C".repeat(43);
  const tokens = new Map([
    [hashToken(ownerToken).toString("hex"), { user_id: "owner", scope: "browser" }],
    [hashToken(otherToken).toString("hex"), { user_id: "other", scope: "commerce" }],
    [hashToken(missingToken).toString("hex"), { user_id: "missing", scope: "browser" }],
  ]);
  const profiles = new Map([
    ["owner", profile],
    ["other", { ...profile, city: "Mumbai" }],
  ]);
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (/FROM user_tokens/.test(sql)) {
      const token = tokens.get((values[0] as Buffer).toString("hex"));
      return { rows: token && (values[1] as string[]).includes(token.scope) ? [token] : [] };
    }
    if (/FROM profiles WHERE user_id = \$1/.test(sql)) {
      const saved = profiles.get(String(values[0]));
      return { rows: saved ? [saved] : [] };
    }
    if (/JOIN dishes/.test(sql) && /WHERE r\.city = \$1/.test(sql)) {
      return { rows: catalog.filter(({ restaurant }) => restaurant.city === values[0]) };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  const release = vi.fn();
  const database: AppDependencies["database"] = {
    query: query as unknown as AppDependencies["database"]["query"],
    connect: vi.fn(async () => ({ query, release })) as unknown as NonNullable<AppDependencies["database"]["connect"]>,
  };
  return { database, query, release, ownerToken, otherToken, missingToken };
}

it.each([
  ["2026-12-31T23:29:59.999Z", "late_night"],     // 04:59:59.999 IST
  ["2026-12-31T23:30:00.000Z", "breakfast"],      // 05:00 IST
  ["2027-01-01T05:29:59.999Z", "breakfast"],
  ["2027-01-01T05:30:00.000Z", "lunch"],         // 11:00 IST
  ["2027-01-01T10:29:59.999Z", "lunch"],
  ["2027-01-01T10:30:00.000Z", "snack"],         // 16:00 IST
  ["2027-01-01T13:29:59.999Z", "snack"],
  ["2027-01-01T13:30:00.000Z", "dinner"],        // 19:00 IST
  ["2027-01-01T17:29:59.999Z", "dinner"],
  ["2027-01-01T17:30:00.000Z", "late_night"],    // 23:00 IST
  ["2027-01-01T18:29:59.999Z", "late_night"],
  ["2027-01-01T18:30:00.000Z", "late_night"],    // 00:00 IST
  ["2027-01-02T00:00:00.000Z", "breakfast"],     // 05:30 IST, UTC midnight
])("classifies %s as %s in Kolkata", (instant, category) => {
  expect(mealCategoryAt(new Date(instant))).toBe(category);
});

it("ranks meal suitability, rating, ETA and ID, with eligible fallbacks and a four-dish limit", async () => {
  const catalog = [
    row(5, { name: "Fixture Curry", rating: 5 }, { restaurant_id: "R002" }),
    row(3, { rating: 4 }),
    row(2),
    row(6, { name: "Fixture Salad", rating: 4.9 }),
    row(4, { prep_minutes: 11 }),
    row(1),
  ];
  const { database, query, release } = fixtureDatabase(catalog);
  const result = await recommendMealTime(database, profile, clock());
  expect(getValidator("SearchResult")({ matches: result.matches })).toBe(true);
  expect(result.matches.flatMap(({ dishes }) => dishes.map(({ dish_id }) => dish_id)))
    .toEqual(["D0001", "D0002", "D0004", "D0003"]);
  expect(result.as_of).toBe("2027-01-01T00:30:00.000Z");
  expect(query).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
  catalog.reverse();
  expect(await recommendMealTime(database, profile, clock())).toEqual(result);
  const dinner = await recommendMealTime(database, profile, new Date("2027-01-01T14:00:00Z"));
  expect(dinner.matches[0].dishes[0].dish_id).toBe("D0005");
});

it("uses catalogue filtering for city, Jain diet, excluded and unknown allergens, budget and availability", async () => {
  const { database } = fixtureDatabase([
    row(1, { name: "Fixture Rice" }),
    row(2, { veg_type: "egg", jain_friendly: false }),
    row(3, { veg_type: "nonveg", jain_friendly: false }),
    row(4, { jain_friendly: false }),
    row(5, { allergens: ["peanut"] }),
    row(6, { allergens: null }),
    row(7, { unit_price_inr: 101 }),
    row(8, {}, { restaurant_id: "R002", is_open: false }),
    row(9, {}, { restaurant_id: "R003", open_hours: "18:00-02:00" }),
    row(10, {}, { restaurant_id: "R004", city: "Mumbai" }),
  ]);
  const breakfast = await recommendMealTime(database, profile, clock());
  expect(breakfast.matches.flatMap(({ dishes }) => dishes.map(({ dish_id }) => dish_id))).toEqual(["D0001"]);
  expect(breakfast.matches[0].dishes[0]).toMatchObject({ unit_price_inr: 100, eta_minutes: 10 });
  const overnight = await recommendMealTime(database, profile, new Date("2027-01-01T18:30:00Z"));
  expect(overnight.matches.map(({ restaurant }) => restaurant.restaurant_id)).toEqual(["R003"]);
  const closedAtTwo = await recommendMealTime(database, profile, new Date("2027-01-01T20:30:00Z"));
  expect(closedAtTwo.matches).toEqual([]);
});

it("returns an empty list for an empty catalogue or when every dish is blocked", async () => {
  for (const catalog of [[], [row(1, { allergens: ["peanut"] })]]) {
    const { database } = fixtureDatabase(catalog);
    expect(await recommendMealTime(database, profile, clock())).toEqual({
      meal_category: "breakfast", as_of: clock().toISOString(), matches: [],
    });
  }
});

it("releases the catalogue connection if the search fails", async () => {
  const { database, query, release } = fixtureDatabase([]);
  query.mockRejectedValueOnce(new Error("database unavailable"));
  await expect(recommendMealTime(database, profile, clock())).rejects.toThrow("database unavailable");
  expect(release).toHaveBeenCalledTimes(1);
});

it("authenticates both credential types and searches only the caller's saved city and profile", async () => {
  const { database, ownerToken, otherToken, missingToken, query } = fixtureDatabase([
    row(1), row(2, {}, { restaurant_id: "R002", city: "Mumbai" }),
  ]);
  const auth = createAuth({ database, clock });
  const app = express();
  const path = "/api/recommendations/meal-time";
  app.get(path, createMealTimeHandler({ database, clock }, (req) => {
    const authorization = req.get("Authorization");
    if (authorization !== undefined) {
      return auth.authenticateBearer(/^Bearer ([\w-]+)$/i.exec(authorization)?.[1], "commerce", "fixture");
    }
    return auth.authenticateBrowser(/^twiggy_session=([\w-]+)$/.exec(req.get("Cookie") ?? "")?.[1], "fixture");
  }));
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (error instanceof ApiError) {
      res.status(error.status).json({ error: { code: error.code } });
    } else {
      next(error);
    }
  });

  await request(app).get(path).expect("Cache-Control", "no-store")
    .expect(401, { error: { code: "UNAUTHENTICATED" } });
  expect(query).not.toHaveBeenCalled();
  await request(app).get(path).set("Authorization", `Bearer ${ownerToken}`).expect(401);
  expect(query).toHaveBeenCalledTimes(1);
  query.mockClear();

  const owner = await request(app).get(path).query({ user_id: "other", city: "Mumbai" })
    .set("Cookie", `twiggy_session=${ownerToken}`).expect(200).expect("Cache-Control", "no-store");
  const other = await request(app).get(path).query({ user_id: "owner", city: "Bengaluru" })
    .set("Authorization", `Bearer ${otherToken}`).expect(200);
  expect(owner.body.matches[0].dishes[0].dish_id).toBe("D0001");
  expect(other.body.matches[0].dishes[0].dish_id).toBe("D0002");
  expect(query.mock.calls.map(([, values]) => values[0]).filter((value) => typeof value === "string"))
    .toEqual(["owner", "Bengaluru", "other", "Mumbai"]);
  expect(query).toHaveBeenCalledTimes(6);
  query.mockClear();

  await request(app).get(path).set("Cookie", `twiggy_session=${missingToken}`).expect(200, {
    meal_category: "breakfast", as_of: clock().toISOString(), matches: [],
  });
  expect(query).toHaveBeenCalledTimes(2);
  await request(app).post(path).expect(404);
  expect(query).toHaveBeenCalledTimes(2);
});
