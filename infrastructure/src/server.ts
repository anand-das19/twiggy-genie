import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import { createBackend, type BackendConfig } from "../../backend/src/index.js";
import { ApiError } from "../../backend/src/errors.js";
import { createMcp } from "../../mcp-agents/src/http.ts";
import { createGenie } from "../../ai-engine/src/genie.js";
import { parseFallback } from "../../ai-engine/src/fallback.js";
import type { Model } from "../../ai-engine/src/model.js";

const fixtureModel: Model = {
  async complete({ prompt }) {
    const { user_message } = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    return { value: parseFallback(user_message), usage: { input_tokens: 0, output_tokens: 0 } };
  },
};

export function createServer(config: BackendConfig & {
  model?: Model;
  mode?: "fixture" | "live" | "degraded";
  staticDir?: string;
} = {}) {
  const production = config.production ?? process.env.NODE_ENV === "production";
  const publicOrigin = config.publicOrigin ?? process.env.PUBLIC_ORIGIN;
  if (production && !publicOrigin) throw new Error("Set PUBLIC_ORIGIN before starting production.");
  const mode = config.mode ?? process.env.AI_MODE ?? (production ? "live" : "degraded");
  if (mode !== "fixture" && mode !== "live" && mode !== "degraded") throw new Error("Invalid AI_MODE.");
  if (production && mode === "fixture") throw new Error("Production requires a real model mode.");

  let runTurn: NonNullable<BackendConfig["runTurn"]>;
  const backend = createBackend({
    ...config, publicOrigin, production, runTurn: (auth, turn) => runTurn(auth, turn),
  });
  const mcp = createMcp({
    commerce: backend.commerce,
    authenticateBearer: backend.authenticateBearer,
    allowedOrigins: publicOrigin ? [publicOrigin] : [],
  });
  const genie = createGenie({
    mode, model: config.model ?? (mode === "fixture" ? fixtureModel : undefined),
    openToolClient: mcp.openToolClient,
    chatStore: backend.chatStore,
    loadProfile: backend.loadProfile,
  });
  runTurn = genie.runTurn;

  const app = express();
  app.disable("x-powered-by");
  app.use(mcp.router);
  app.use(backend.router);
  app.use(["/api", "/mcp"], (_request, _response, next) => next(new ApiError("NOT_FOUND")));
  const staticDir = config.staticDir ?? resolve(import.meta.dirname, "../../frontend/dist");
  const index = resolve(staticDir, "index.html");
  if (existsSync(index)) {
    app.use(express.static(staticDir));
    app.get("/{*path}", (request, response, next) => {
      if (!request.accepts("html")) return next();
      response.sendFile(index);
    });
  }
  app.use((_request, _response, next) => next(new ApiError("NOT_FOUND")));
  const errors: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    const failure = error instanceof ApiError ? error : new ApiError("INTERNAL");
    const requestId = String(response.get("X-Request-Id") ?? randomUUID());
    response.set("X-Request-Id", requestId).status(failure.status)
      .json({ error: { code: failure.code, message: failure.message, request_id: requestId } });
  };
  app.use(errors);
  return { app, close: backend.close };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Set a valid PORT.");
  const { app, close } = createServer();
  const server = app.listen(port, process.env.RENDER === "true" ? "0.0.0.0" : "127.0.0.1");
  server.on("error", () => {
    console.error("The application could not bind to the configured port.");
    process.exitCode = 1;
    void close();
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => server.close(() => void close()));
  }
}
