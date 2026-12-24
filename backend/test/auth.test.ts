import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request, { type Response } from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import { createAuth, hashToken } from "../src/auth.js";
import { createApp, createDatabase, type AppDependencies } from "../src/index.js";
import { getValidator, type SchemaName } from "../src/schemas.js";

const origin = "https://twiggy.example.invalid";
const credentials = () => {
  const email = `${randomUUID()}@example.invalid`;
  emails.push(email);
  return { ...fixtures.Credentials, email };
};

let pool: Pool;
let clockTime: number;
let dependencies: AppDependencies;
let app: ReturnType<typeof createApp>;
let logs: { request_id: string; code: string }[];
const emails: string[] = [];
const evalUsers: string[] = [];

beforeAll(() => {
  const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
  if (!DATABASE_URL || !TEST_DATABASE_URL || new URL(DATABASE_URL).pathname === new URL(TEST_DATABASE_URL).pathname) {
    throw new Error("Use a separate local PostgreSQL test database.");
  }
  pool = createDatabase(TEST_DATABASE_URL);
});

beforeEach(() => {
  clockTime = Date.parse("2027-01-01T12:00:00Z");
  logs = [];
  dependencies = { database: pool, clock: () => new Date(clockTime) };
  app = createApp(dependencies, { publicOrigin: origin, production: false, evalEnabled: false,
    logError: (event) => logs.push(event) });
});

afterEach(async () => {
  await pool?.query("DELETE FROM users WHERE email = ANY($1::text[]) OR user_id = ANY($2::uuid[])",
    [emails.splice(0), evalUsers.splice(0)]);
});

afterAll(async () => {
  await pool?.end();
});

function validResponse(response: Response, schema: SchemaName) {
  const validate = getValidator(schema);
  expect(validate(response.body), JSON.stringify(validate.errors)).toBe(true);
  expect(response.headers["cache-control"]).toBe("no-store");
}

function expectError(response: Response, code: string) {
  validResponse(response, "Error");
  expect(response.body.error).toMatchObject({ code, request_id: response.headers["x-request-id"] });
  expect(logs).toContainEqual({ request_id: response.headers["x-request-id"], code });
}

function cookie(response: Response) {
  const [value] = response.headers["set-cookie"];
  return value.split(";", 1)[0];
}

async function signup(input = credentials(), target = app) {
  const response = await request(target).post("/api/auth/signup").set("Origin", origin).send(input).expect(201);
  validResponse(response, "Account");
  return response;
}

it("signs up two accounts, stores salted hashes, and revokes only the logout session", async () => {
  const input = credentials();
  const first = await signup(input);
  const second = await signup();
  const { rows } = await pool.query(`SELECT password_hash, password_salt FROM users
    WHERE user_id = ANY($1::uuid[])`, [[first.body.user_id, second.body.user_id]]);
  expect(rows.map((row) => row.password_hash.length)).toEqual([64, 64]);
  expect(rows.map((row) => row.password_salt.length)).toEqual([16, 16]);
  expect(rows[0].password_salt).not.toEqual(rows[1].password_salt);
  expect(rows[0].password_hash).not.toEqual(rows[1].password_hash);

  const duplicate = await request(app).post("/api/auth/signup").set("Origin", origin)
    .send({ ...input, email: input.email.toUpperCase() }).expect(409);
  expectError(duplicate, "CONFLICT");
  const login = await request(app).post("/api/auth/login").set("Origin", origin)
    .send({ ...input, email: input.email.toUpperCase() }).expect(200);
  validResponse(login, "Account");
  expect(login.body).toEqual(first.body);
  expect(login.headers["set-cookie"][0]).toMatch(/Max-Age=86400.*HttpOnly.*SameSite=Lax/);
  const { rows: [session] } = await pool.query(`SELECT scope, expires_at FROM user_tokens
    WHERE token_hash = $1`, [hashToken(cookie(login).split("=")[1])]);
  expect(session).toEqual({ scope: "browser", expires_at: new Date(clockTime + 86400_000) });
  const missing = await request(app).get("/api/profile").set("Cookie", cookie(login)).expect(200, { profile: null });
  validResponse(missing, "ProfileResult");

  const logout = await request(app).post("/api/auth/logout").set("Origin", origin)
    .set("Cookie", cookie(login)).expect(204, "");
  expect(logout.headers["set-cookie"][0]).toMatch(/^twiggy_session=;.*HttpOnly.*SameSite=Lax/);
  expectError(await request(app).get("/api/profile").set("Cookie", cookie(login)).expect(401), "UNAUTHENTICATED");
  await request(app).get("/api/profile").set("Cookie", cookie(first)).expect(200);

  clockTime += 86400_000;
  expectError(await request(app).get("/api/profile").set("Cookie", cookie(second)).expect(401), "UNAUTHENTICATED");
}, 15_000);

it("scopes profile reads and writes to the authenticated account and gives bearer credentials precedence", async () => {
  const owner = await signup();
  const other = await signup();
  const profile = fixtures.Profile;
  const saved = await request(app).put("/api/profile").set("Origin", origin).set("Cookie", cookie(owner))
    .send(profile).expect(200, { profile });
  validResponse(saved, "ProfileResult");
  await request(app).get("/api/profile").set("Cookie", cookie(other)).expect(200, { profile: null });
  expectError(await request(app).put("/api/profile").set("Origin", origin).set("Cookie", cookie(other))
    .send({ ...profile, user_id: owner.body.user_id }).expect(400), "VALIDATION");

  const issue = await request(app).post("/api/auth/mcp-token").set("Origin", origin).set("Cookie", cookie(other)).expect(201);
  validResponse(issue, "Token");
  const token = issue.body.access_token;
  const bearer = `Bearer ${token}`;
  expect(issue.body.expires_at).toBe(new Date(clockTime + 3600_000).toISOString());
  await expect(createAuth(dependencies).authenticateBearer(token, "eval", "scope-test"))
    .rejects.toMatchObject({ code: "UNAUTHENTICATED" });

  await request(app).get("/api/profile").set("Cookie", cookie(owner)).set("Authorization", bearer)
    .expect(200, { profile: null });
  expectError(await request(app).get("/api/profile").set("Cookie", cookie(owner)).set("Authorization", "Basic invalid")
    .expect(401), "UNAUTHENTICATED");
  expectError(await request(app).get("/api/profile").set("Authorization", `Bearer ${cookie(owner).split("=")[1]}`)
    .expect(401), "UNAUTHENTICATED");
  const newProfile = { ...profile, budget_inr: 950 };
  await request(app).put("/api/profile").set("Authorization", bearer).send(newProfile).expect(200, { profile: newProfile });
  await request(app).put("/api/profile").set("Authorization", bearer).send({ ...newProfile, budget_inr: null }).expect(200);
  await request(app).get("/api/profile").set("Cookie", cookie(owner)).expect(200, { profile });
  const { rows: [updated] } = await pool.query("SELECT revision, budget_inr FROM profiles WHERE user_id = $1",
    [other.body.user_id]);
  expect(updated).toEqual({ revision: 1, budget_inr: null });

  for (const path of ["/api/auth/logout", "/api/auth/mcp-token"]) {
    expectError(await request(app).post(path).set("Cookie", cookie(other)).set("Origin", origin)
      .set("Authorization", bearer).expect(403), "FORBIDDEN");
  }
  await request(app).post("/api/auth/logout").set("Cookie", cookie(other)).set("Origin", origin).expect(204);
  await request(app).get("/api/profile").set("Authorization", bearer).expect(200);
  clockTime += 3600_000;
  expectError(await request(app).get("/api/profile").set("Authorization", bearer).expect(401), "UNAUTHENTICATED");
});

it("checks browser write origins, sets production cookie flags, and rejects invalid JSON safely", async () => {
  app = createApp(dependencies, { publicOrigin: origin, production: true, evalEnabled: false,
    logError: (event) => logs.push(event) });
  const input = credentials();
  expectError(await request(app).post("/api/auth/signup").send(input).expect(403), "FORBIDDEN");
  expectError(await request(app).post("/api/auth/login").set("Origin", `${origin}.other`).send(input).expect(403), "FORBIDDEN");
  const signupResponse = await signup(input);
  const setCookie = signupResponse.headers["set-cookie"][0];
  expect(setCookie).toMatch(/Path=\/.*HttpOnly.*Secure.*SameSite=Lax/);
  expect(setCookie).not.toMatch(/Domain=/i);

  expectError(await request(app).put("/api/profile").set("Cookie", cookie(signupResponse))
    .set("Origin", "https://other.example.invalid").send(fixtures.Profile).expect(403), "FORBIDDEN");
  for (const path of ["/api/auth/logout", "/api/auth/mcp-token"]) {
    expectError(await request(app).post(path).set("Cookie", cookie(signupResponse)).expect(403), "FORBIDDEN");
  }
  for (const payload of ["{malformed-secret", JSON.stringify({ password: "x".repeat(16 * 1024) })]) {
    const invalid = await request(app).post("/api/auth/login").set("Origin", origin)
      .set("Content-Type", "application/json").send(payload).expect(400);
    expectError(invalid, "VALIDATION");
    expect(invalid.text).not.toContain("malformed-secret");
  }
});

it("restricts evaluation issuance, creates isolated profiles, and enforces eval scope and expiry", async () => {
  const path = "/api/eval/token";
  expectError(await request(app).post(path).set("Content-Type", "application/json").send("{").expect(404), "NOT_FOUND");
  app = createApp(dependencies, { evalEnabled: true, logError: (event) => logs.push(event) });
  const auth = createAuth(dependencies);

  const defaultProfile = { ...fixtures.Profile, address: "Demo address, Bengaluru" };
  const scenarios = [
    { input: fixtures.EvalTokenRequest, profile: defaultProfile },
    { input: { ...fixtures.Profile, diet: "eggetarian", budget_inr: 200 },
      profile: { ...fixtures.Profile, diet: "eggetarian", budget_inr: 200 } },
    { input: { ...fixtures.EvalTokenRequest, budget_inr: null, lat: 0, lng: 0 },
      profile: { ...defaultProfile, budget_inr: null, lat: 0, lng: 0 } },
    { input: { city: "Pune", diet: "egg", allergens: [] },
      profile: { city: "Pune", diet: "egg", allergens: [], address: "Demo address, Pune", lat: 18.5204, lng: 73.8567, budget_inr: null } },
  ];
  for (const city of ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const) {
    for (const diet of ["veg", "jain", "eggetarian", "nonveg"] as const) {
      const input = { city, diet, allergens: [], budget: 500 };
      const issued = await request(app).post(path).send(input).expect(201);
      validResponse(issued, "EvalToken");
      const { token } = issued.body;
      const context = await auth.authenticateBearer(token, "eval");
      expect(evalUsers).not.toContain(context.user_id);
      evalUsers.push(context.user_id);
      const response = await request(app).get("/api/profile").set("Authorization", `Bearer ${token}`).expect(200);
      expect(response.body.profile).toMatchObject({ city, diet, allergens: [], budget_inr: 500,
        address: `Demo address, ${city}` });
    }
  }
  const invalidProfiles = [
    { profile: fixtures.Profile },
    { ...fixtures.EvalTokenRequest, city: "Unknown" },
    { ...fixtures.EvalTokenRequest, diet: "unknown" },
    { ...fixtures.EvalTokenRequest, allergens: ["unknown"] },
    { ...fixtures.EvalTokenRequest, allergens: ["peanut", "peanut"] },
    { ...fixtures.EvalTokenRequest, budget: 0 },
    { ...fixtures.EvalTokenRequest, extra: true },
  ];
  for (const input of invalidProfiles) {
    expectError(await request(app).post(path).send(input).expect(400), "VALIDATION");
  }
  for (const { input, profile } of scenarios) {
    const issued = await request(app).post(path).send(input).expect(201);
    validResponse(issued, "EvalToken");
    const { token } = issued.body;
    expect(issued.body).toEqual({ token: expect.any(String) });
    const context = await auth.authenticateBearer(token, "eval", "eval-request");
    evalUsers.push(context.user_id);
    expect(context).toMatchObject({ scope: "eval", request_id: "eval-request" });
    const { rows: [stored] } = await pool.query("SELECT expires_at FROM user_tokens WHERE token_hash = $1", [hashToken(token)]);
    expect(stored.expires_at).toEqual(new Date(clockTime + 1800_000));
    await request(app).get("/api/profile").set("Authorization", `Bearer ${token}`).expect(200, { profile });
  }
  expect(new Set(evalUsers).size).toBe(scenarios.length + 24);
  const { rows: evalAccounts } = await pool.query("SELECT email, password_hash FROM users WHERE user_id = ANY($1::uuid[])",
    [evalUsers]);
  expect(evalAccounts).toEqual(evalUsers.map(() => ({ email: null, password_hash: null })));

  const extra = await request(app).post(path).set("X-Eval-Key", "unused-test-header").send(fixtures.EvalTokenRequest).expect(201);
  const extraToken = extra.body.token;
  evalUsers.push((await auth.authenticateBearer(extraToken, "commerce", "eval-commerce")).user_id);
  for (let attempts = scenarios.length + 24 + invalidProfiles.length + 1; attempts < 60; attempts += 1) {
    await request(app).post(path).send({}).expect(400);
  }
  expectError(await request(app).post(path)
    .send(fixtures.EvalTokenRequest).expect(429), "RATE_LIMITED");

  clockTime += 1800_000;
  expectError(await request(app).get("/api/profile").set("Authorization", `Bearer ${extraToken}`)
    .expect(401), "UNAUTHENTICATED");
});

it("bounds simultaneous password checks and login attempts with generic credential errors", async () => {
  const auth = createAuth(dependencies);
  const inputs = [credentials(), credentials(), credentials()];
  const results = await Promise.allSettled(inputs.map((input) => auth.signup(input)));
  expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  expect(results[2]).toMatchObject({ reason: { code: "RATE_LIMITED" } });
  const login = (input: typeof fixtures.Credentials) => request(app).post("/api/auth/login").set("Origin", origin).send(input);
  const unknown = await login(credentials()).expect(401);
  const wrong = { ...inputs[0], password: "wrong-fixture-password" };
  const invalid = await login(wrong).expect(401);
  expectError(invalid, "UNAUTHENTICATED");
  expect(invalid.body.error.message).toBe(unknown.body.error.message);
  for (let attempts = 1; attempts < 8; attempts += 1) await login(wrong).expect(401);
  expectError(await login(inputs[0]).expect(429), "RATE_LIMITED");
  clockTime += 15 * 60 * 1000;
  await login(inputs[0]).expect(200);
}, 15_000);
