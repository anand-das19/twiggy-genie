import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { FormatsPlugin } from "ajv-formats";
import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import schemas from "../../contracts/schemas.json" with { type: "json" };

const require = createRequire(import.meta.url);
const addFormats: FormatsPlugin = require("ajv-formats");
const validator = new Ajv2020();
addFormats(validator);
validator.addSchema(schemas, "twiggy-contracts");

function checkBody(schemaName: string): RequestHandler {
  const validate = validator.compile({ $ref: `twiggy-contracts#/$defs/${schemaName}` });
  return (request, response, next) => {
    if (!validate(request.body)) {
      sendError(response, 400, "VALIDATION", "Send a valid JSON body for this route.");
      return;
    }
    next();
  };
}

function sendError(
  response: express.Response,
  status: number,
  code: "VALIDATION" | "UNAVAILABLE" | "NOT_FOUND" | "INTERNAL",
  message: string,
) {
  response.status(status).json({
    error: { code, message, request_id: response.getHeader("X-Request-Id") },
  });
}

const handleError: ErrorRequestHandler = (error, _request, response, _next) => {
  switch (error?.type) {
    case "entity.too.large":
      sendError(response, 400, "VALIDATION", "The JSON body exceeds 16 KiB.");
      break;
    case "entity.parse.failed":
    case "charset.unsupported":
    case "encoding.unsupported":
      sendError(response, 400, "VALIDATION", "Send a valid UTF-8 JSON body.");
      break;
    default:
      sendError(response, 500, "INTERNAL", "The fixture service could not complete the request.");
  }
};

export function createApp({ isReady = () => true }: { isReady?: () => boolean } = {}) {
  if (process.env.NODE_ENV === "production") {
    throw new Error("The fixture service requires a local development or test environment.");
  }

  const app = express();
  app.disable("x-powered-by");
  app.use((_request, response, next) => {
    response.setHeader("X-Request-Id", randomUUID());
    next();
  });
  app.use(express.json({ limit: "16kb" }));

  app.get("/healthz", (_request, response) => {
    response.json(fixtures.Health);
  });
  app.get("/readyz", (_request, response) => {
    if (!isReady()) {
      sendError(response, 503, "UNAVAILABLE", "The fixture service is not ready.");
      return;
    }
    response.json(fixtures.Health);
  });
  app.get("/api/profile", (_request, response) => {
    response.json(fixtures.ProfileResult);
  });
  app.post("/api/restaurants/search", checkBody("Search"), (_request, response) => {
    response.json(fixtures.SearchResult);
  });
  app.post("/api/restaurants/menu", checkBody("MenuInput"), (_request, response) => {
    response.json(fixtures.MenuResult);
  });
  app.get("/api/cart", (_request, response) => {
    response.json(fixtures.Cart);
  });
  app.put("/api/cart/items", checkBody("CartEdit"), (_request, response) => {
    response.json(fixtures.Cart);
  });
  app.post("/api/orders/preview", (request, response) => {
    if (request.headers["transfer-encoding"] || Number(request.headers["content-length"]) > 0) {
      sendError(response, 400, "VALIDATION", "Send this request without a body.");
      return;
    }
    response.json(fixtures.Preview);
  });
  app.post("/api/chat/turn", checkBody("ChatTurn"), (request, response) => {
    if (request.body.action !== "message") {
      sendError(response, 503, "UNAVAILABLE", "The fixture service supports message turns only.");
      return;
    }
    response.json({ ...fixtures.ChatResult, turn_id: request.body.turn_id });
  });

  app.use((_request, response) => {
    sendError(response, 404, "NOT_FOUND", "This route has no fixture.");
  });
  app.use(handleError);
  return app;
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Set PORT to an integer from 1 to 65535.");
  }
  createApp().listen(port, "127.0.0.1", (error) => {
    if (error) throw error;
    console.log(`Fixture service listening at http://127.0.0.1:${port}`);
  });
}
