import express, { type Express } from "express";
import { Pool } from "pg";
import { createAuth, type AuthContext } from "./auth.js";
import { createChatStore } from "./chat-store.js";
import { createCommerce } from "./commerce.js";
import { createHttpRouter, type HttpConfig } from "./http.js";
import { createProfiles } from "./profile.js";
import { createReadinessCheck } from "./readiness.js";

export interface AppDependencies {
  clock: () => Date;
  database: Pick<Pool, "query"> & Partial<Pick<Pool, "connect">>;
}

interface DatabaseLimits {
  maxConnections?: number;
  connectionTimeoutMs?: number;
}

export interface BackendConfig extends HttpConfig {
  databaseUrl?: string;
  database?: Pool;
  clock?: () => Date;
  limits?: DatabaseLimits;
  catalogMode?: "full" | "fixture";
}

export function createDatabase(connectionString = process.env.DATABASE_URL,
  { maxConnections = 5, connectionTimeoutMs = 5000 }: DatabaseLimits = {}): Pool {
  if (!connectionString) {
    throw new Error("Set DATABASE_URL or supply a PostgreSQL connection URL.");
  }

  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 5 ||
      !Number.isInteger(connectionTimeoutMs) || connectionTimeoutMs < 1) {
    throw new RangeError("Set valid database connection limits.");
  }
  return new Pool({ connectionString, max: maxConnections, connectionTimeoutMillis: connectionTimeoutMs });
}

export function createBackend(config: BackendConfig = {}) {
  const production = config.production ?? process.env.NODE_ENV === "production";
  if (production && config.catalogMode === "fixture") throw new Error("Production requires the full catalog.");
  const database = config.database ?? createDatabase(config.databaseUrl, config.limits);
  const clock = config.clock ?? (() => new Date());
  const dependencies = { database, clock };
  const auth = createAuth(dependencies);
  const commerce = createCommerce({ connect: () => database.connect(), clock });
  const chatStore = createChatStore(database, clock);
  const isReady = createReadinessCheck(database, config.catalogMode);
  const profiles = createProfiles(database);
  const router = createHttpRouter(dependencies, config, { auth, commerce, isReady });
  let closing: Promise<void> | undefined;
  return {
    router, isReady, auth, commerce, chatStore,
    authenticateBearer: auth.authenticateBearer,
    authenticateBrowser: auth.authenticateBrowser,
    loadProfile: (context: AuthContext) => profiles.get(context.user_id),
    async close() {
      if (!config.database) await (closing ??= database.end());
    },
  };
}

export function createApp(dependencies: AppDependencies, httpConfig?: HttpConfig): Express {
  const app = express();
  app.locals.dependencies = dependencies;

  app.use(createHttpRouter(dependencies, httpConfig));

  return app;
}
