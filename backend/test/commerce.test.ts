import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import { Pool } from "pg";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import openapi from "../../contracts/openapi.json";
import { createBackend, createDatabase } from "../src/index.js";
import type { Payloads } from "../src/payloads.js";
import { getValidator, type SchemaName } from "../src/schemas.js";

interface Operation {
  operationId: string;
  responses: Record<string, { content?: { "application/json": { schema: { $ref: string } } }; headers?: object }>;
}

const operations = Object.values(openapi.paths).flatMap((path) => Object.values(path)) as Operation[];
const origin = "https://twiggy.example.invalid";
const fixtureSchema = `backend_fixture_${randomUUID().replaceAll("-", "")}`;
const clock = () => new Date("2027-01-01T12:00:00Z");
let catalog: Pool;
let fixturePool: Pool;
let fixtureSchemaCreated = false;

beforeAll(async () => {
  const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
  if (!DATABASE_URL || !TEST_DATABASE_URL || new URL(DATABASE_URL).pathname === new URL(TEST_DATABASE_URL).pathname) {
    throw new Error("Use a separate local PostgreSQL test database.");
  }
  catalog = createDatabase(TEST_DATABASE_URL);
  const client = await catalog.connect();
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${fixtureSchema}`);
    await client.query(`SET LOCAL search_path TO ${fixtureSchema}`);
    await client.query(await readFile(join(__dirname, "../migrations/001_initial.sql"), "utf8"));
    await client.query(await readFile(join(__dirname, "../migrations/002_allow_eggetarian.sql"), "utf8"));
    await client.query(await readFile(join(__dirname, "../migrations/003_chat_active_request.sql"), "utf8"));
    await client.query(`CREATE TABLE schema_migrations (version text PRIMARY KEY, filename text NOT NULL);
      INSERT INTO schema_migrations VALUES ('001', '001_initial.sql'), ('002', '002_allow_eggetarian.sql'),
        ('003', '003_chat_active_request.sql')`);
    const { restaurant, dishes: [dish] } = fixtures.MenuResult;
    await client.query(`INSERT INTO restaurants
      (restaurant_id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)`, [restaurant.restaurant_id, restaurant.name, restaurant.city,
      restaurant.cuisine, fixtures.Profile.lat, fixtures.Profile.lng + 0.001, restaurant.rating, restaurant.open_hours, restaurant.is_open]);
    await client.query(`INSERT INTO dishes
      (dish_id, restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr, prep_minutes, spice_level, rating)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [dish.dish_id, restaurant.restaurant_id, dish.name, dish.veg_type,
      dish.jain_friendly, dish.allergens, dish.unit_price_inr, dish.prep_minutes, dish.spice_level, dish.rating]);
    await client.query("COMMIT");
    fixtureSchemaCreated = true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  fixturePool = new Pool({ connectionString: TEST_DATABASE_URL, options: `-c search_path=${fixtureSchema}`, max: 3 });
}, 15_000);

afterAll(async () => {
  await fixturePool?.end();
  try {
    if (fixtureSchemaCreated) await catalog.query(`DROP SCHEMA ${fixtureSchema} CASCADE`);
  } finally {
    await catalog?.end();
  }
});

function checkResponse(operationId: string, response: Response): string {
  const operation = operations.find((item) => item.operationId === operationId);
  if (!operation) throw new Error(`Missing operation ${operationId}.`);
  const status = response.status < 400 ? String(response.status) : "default";
  const contract = operation.responses[status];
  if (!contract) throw new Error(`Missing ${operationId} response ${status}.`);
  expect(response.get("X-Request-Id")).toMatch(/^[\da-f-]{36}$/);
  const schemaRef = contract.content?.["application/json"].schema.$ref;
  if (schemaRef) {
    const validate = getValidator(schemaRef.split("/").at(-1) as SchemaName);
    expect(validate(response.body), `${operationId}: ${JSON.stringify(validate.errors)}`).toBe(true);
  } else {
    expect(response.text).toBe("");
  }
  for (const name of Object.keys(contract.headers ?? {})) expect(response.headers[name.toLowerCase()]).toBeTruthy();
  if (status === "default") expect(response.body.error.request_id).toBe(response.get("X-Request-Id"));
  return `${operationId}:${status}`;
}

it("verifies all 18 HTTP operations and every success response against OpenAPI in fixture mode", async () => {
  const backend = createBackend({ database: fixturePool, clock, catalogMode: "fixture", publicOrigin: origin,
    evalEnabled: true, logError: () => {}, async runTurn(auth, turn) {
      const claimed = await backend.chatStore.claim(auth, turn);
      if (claimed.kind === "replay") return claimed.result;
      const result: Payloads["ChatResult"] = { ...fixtures.ChatResult, chat_id: claimed.state.chat_id, turn_id: turn.turn_id,
        kind: "question", mode: "fixture", cart: null, preview: null, trace: [] };
      return backend.chatStore.finish(claimed.lease, result, null);
    },
  });
  const app = express().use(backend.router);
  const tested = new Set<string>();
  const verify = (id: string, response: Response) => tested.add(checkResponse(id, response));

  verify("health", await request(app).get("/healthz").expect(200));
  verify("readiness", await request(app).get("/readyz").expect(200));
  const credentials = { ...fixtures.Credentials, email: "openapi-fixture@example.invalid" };
  verify("signup", await request(app).post("/api/auth/signup").set("Origin", origin).send(credentials).expect(201));
  const login = await request(app).post("/api/auth/login").set("Origin", origin).send(credentials).expect(200);
  verify("login", login);
  const cookie = login.headers["set-cookie"][0].split(";", 1)[0];
  const browser = { Cookie: cookie, Origin: origin };
  const mcpToken = await request(app).post("/api/auth/mcp-token").set(browser).expect(201);
  verify("mcpToken", mcpToken);
  const evalToken = await request(app).post("/api/eval/token").send(fixtures.EvalTokenRequest).expect(201);
  verify("evalToken", evalToken);
  expect(evalToken.body).toEqual({ token: expect.any(String) });
  verify("getProfile", await request(app).get("/api/profile").set(browser).expect(200, { profile: null }));
  verify("putProfile", await request(app).put("/api/profile").set(browser).send(fixtures.Profile).expect(200));

  verify("searchRestaurants", await request(app).post("/api/restaurants/search").set(browser).send(fixtures.Search).expect(200));
  verify("getMenu", await request(app).post("/api/restaurants/menu").set(browser).send(fixtures.MenuInput).expect(200));
  verify("viewCart", await request(app).get("/api/cart").set(browser).expect(200));
  verify("editCart", await request(app).put("/api/cart/items").set(browser).send(fixtures.CartEdit).expect(200));
  const preview = await request(app).post("/api/orders/preview").set(browser).expect(200);
  verify("previewOrder", preview);
  const place = { confirmation_id: preview.body.confirmation_id };
  const order = await request(app).post("/api/orders").set(browser).send(place).expect(201);
  verify("placeOrder", order);
  verify("placeOrder", await request(app).post("/api/orders").set(browser).send(place).expect(200, order.body));
  verify("trackOrder", await request(app).get(`/api/orders/${order.body.order_id}`).set(browser).expect(200));
  verify("cancelOrder", await request(app).post(`/api/orders/${order.body.order_id}/cancel`).set(browser).expect(200));

  verify("chatTurn", await request(app).post("/api/chat/turn").set(browser).send(fixtures.ChatTurn).expect(200));
  verify("chatTurn", await request(app).post("/api/chat/turn")
    .set("Authorization", `Bearer ${evalToken.body.token}`).send(fixtures.ChatTurn).expect(200));
  verify("chatTurn", await request(app).post("/api/chat/turn").set(browser)
    .set("Authorization", `Bearer ${mcpToken.body.access_token}`).send(fixtures.ChatTurn).expect(403));
  verify("chatTurn", await request(app).post("/api/chat/turn").set("Cookie", cookie).send(fixtures.ChatTurn).expect(403));
  verify("logout", await request(app).post("/api/auth/logout").set(browser).expect(204));

  const success = operations.flatMap((operation) => Object.keys(operation.responses)
    .filter((status) => status !== "default").map((status) => `${operation.operationId}:${status}`));
  expect([...tested].filter((key) => !key.endsWith(":default")).sort()).toEqual(success.sort());
  expect(success).toHaveLength(19);

  for (const [id, path] of [
    ["logout", "/api/auth/logout"], ["mcpToken", "/api/auth/mcp-token"],
    ["searchRestaurants", "/api/restaurants/search"], ["getMenu", "/api/restaurants/menu"],
    ["previewOrder", "/api/orders/preview"], ["placeOrder", "/api/orders"],
    ["cancelOrder", `/api/orders/${order.body.order_id}/cancel`],
  ]) verify(id, await request(app).post(path).expect(401));
  for (const [id, path] of [["getProfile", "/api/profile"], ["viewCart", "/api/cart"], ["trackOrder", `/api/orders/${order.body.order_id}`]]) {
    verify(id, await request(app).get(path).expect(401));
  }
  verify("putProfile", await request(app).put("/api/profile").send(fixtures.Profile).expect(401));
  verify("editCart", await request(app).put("/api/cart/items").send(fixtures.CartEdit).expect(401));
  verify("evalToken", await request(app).post("/api/eval/token").send({}).expect(400));
  verify("signup", await request(app).post("/api/auth/signup").set("Origin", origin).send({}).expect(400));
  verify("login", await request(app).post("/api/auth/login").set("Origin", origin).send({}).expect(400));
  expect(operations.every((operation) => operation.responses.default.content?.["application/json"].schema.$ref.endsWith("/$defs/Error"))).toBe(true);
}, 20_000);

it("checks migration and seed readiness separately from the process and chat provider", async () => {
  const full = createBackend({ database: catalog, logError: () => {} });
  expect(await full.isReady()).toBe(true);
  checkResponse("readiness", await request(express().use(full.router)).get("/readyz").expect(200));
  const missing = createBackend({ database: fixturePool, logError: () => {}, evalEnabled: true });
  expect(await missing.isReady()).toBe(false);
  const app = express().use(missing.router);
  checkResponse("health", await request(app).get("/healthz").expect(200));
  const unready = await request(app).get("/readyz").expect(503);
  checkResponse("readiness", unready);
  expect(unready.body.error.code).toBe("UNAVAILABLE");

  const missingMigration = await fixturePool.connect();
  try {
    await missingMigration.query("DELETE FROM schema_migrations WHERE version = '003'");
    const fixture = createBackend({ database: fixturePool, catalogMode: "fixture", logError: () => {} });
    expect(await fixture.isReady()).toBe(false);
  } finally {
    await missingMigration.query("INSERT INTO schema_migrations VALUES ('003', '003_chat_active_request.sql')");
    missingMigration.release();
  }
  const token = await missing.auth.issueEvalToken(fixtures.Profile);
  const disconnected = await request(app).post("/api/chat/turn").set("Authorization", `Bearer ${token.token}`)
    .send(fixtures.ChatTurn).expect(503);
  checkResponse("chatTurn", disconnected);
  expect(disconnected.body.error.code).toBe("UNAVAILABLE");
  const closedPool = createDatabase(process.env.TEST_DATABASE_URL);
  await closedPool.end();
  const offline = createBackend({ database: closedPool, logError: () => {} });
  expect(await offline.isReady()).toBe(false);
  checkResponse("readiness", await request(express().use(offline.router)).get("/readyz").expect(503));
  expect(() => createBackend({ database: fixturePool, catalogMode: "fixture", production: true })).toThrow();
}, 15_000);
