import request from "supertest";
import { expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import { createApp, createDatabase, type AppDependencies } from "../src/index.js";

it("returns process health and a server request ID without querying the database", async () => {
  const database = { query: () => { throw new Error("Unexpected database query"); } };
  const app = createApp({ clock: () => new Date(), database });

  const response = await request(app)
    .get("/healthz")
    .set("X-Request-Id", "client-id")
    .expect(200, fixtures.Health);

  expect(response.headers["x-request-id"]).toMatch(
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
  );
});

it("uses the injected clock and a separate local PostgreSQL test database", async () => {
  const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
  if (!DATABASE_URL || !TEST_DATABASE_URL) {
    throw new Error("Set DATABASE_URL and TEST_DATABASE_URL to separate local databases.");
  }

  for (const connectionString of [DATABASE_URL, TEST_DATABASE_URL]) {
    const url = new URL(connectionString);
    expect(["localhost", "127.0.0.1", "[::1]"]).toContain(url.hostname);
    expect(url.port || "5432").toBe("5432");
  }

  const developmentDatabase = createDatabase();
  const testDatabase = createDatabase(TEST_DATABASE_URL);
  const currentTime = new Date("2027-01-01T12:00:00Z");
  const app = createApp({ clock: () => currentTime, database: testDatabase });
  const databaseQuery = "SELECT current_database() AS name, inet_server_port() AS port";

  app.get("/test/dependencies", async (_request, response) => {
    const { database, clock }: AppDependencies = app.locals.dependencies;
    const result = await database.query(databaseQuery);
    response.json({ database: result.rows[0], time: clock().toISOString() });
  });

  try {
    const development = await developmentDatabase.query(databaseQuery);
    const response = await request(app).get("/test/dependencies").expect(200);
    expect(development.rows[0].port).toBe(5432);
    expect(response.body.database).toEqual({ name: expect.any(String), port: 5432 });
    expect(response.body.database.name).not.toBe(development.rows[0].name);
    expect(response.body.time).toBe(currentTime.toISOString());
  } finally {
    await Promise.all([developmentDatabase.end(), testDatabase.end()]);
  }
});
