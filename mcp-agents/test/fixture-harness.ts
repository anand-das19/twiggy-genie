import { randomUUID } from "node:crypto";
import express from "express";
import { createMcp } from "../src/http.ts";
import { authenticateFixtureBearer, readCommerceFixture } from "./fake-commerce.ts";

const host = "127.0.0.1";
const port = 8081;

export function startFixtureHarness() {
  const app = express();
  app.disable("x-powered-by");

  const { router } = createMcp({
    commerce: { execute: readCommerceFixture },
    authenticateBearer: (token, _scope, requestId) => authenticateFixtureBearer(`Bearer ${token}`, requestId),
    allowedOrigins: [`http://${host}:${port}`],
  });
  app.use(router);

  app.get("/fixtures/:operationId", (request, response) => {
    const requestId = randomUUID();
    response.set("X-Request-Id", requestId);
    const auth = authenticateFixtureBearer(request.get("Authorization"), requestId);
    if (!auth) {
      response.set("WWW-Authenticate", "Bearer").status(401).json({
        error: {
          code: "UNAUTHENTICATED",
          message: "Supply a valid fixture bearer token.",
          request_id: requestId,
        },
      });
      return;
    }

    const fixture = readCommerceFixture(request.params.operationId);
    if (!fixture) {
      response.status(404).json({
        error: {
          code: "NOT_FOUND",
          message: "The commerce fixture was not found.",
          request_id: auth.request_id,
        },
      });
      return;
    }

    response.json(fixture);
  });

  return app.listen(port, host);
}

if (import.meta.main) {
  const server = startFixtureHarness();
  server.once("listening", () => {
    console.log(`Fixture harness is ready at http://${host}:${port}.`);
  });
}
