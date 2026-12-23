import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("Set TEST_DATABASE_URL to a separate migrated and seeded test database.");
const database = new URL(databaseUrl);
if (!["localhost", "127.0.0.1"].includes(database.hostname) ||
    !database.pathname.includes("test") && !database.pathname.includes("step3")) {
  throw new Error("Use an isolated local test database for the end-to-end suite.");
}
const origin = "http://127.0.0.1:8090";
const proxyOrigin = "http://127.0.0.1:5173";
const proxy = process.env.D5_VITE_PROXY === "1";
const root = fileURLToPath(new URL("../../", import.meta.url));

export default defineConfig({
  testDir: ".",
  workers: 1,
  use: {
    baseURL: proxy ? proxyOrigin : origin,
    channel: process.env.D5_BROWSER_CHANNEL || undefined,
    extraHTTPHeaders: { Origin: proxy ? proxyOrigin : origin },
  },
  webServer: [
    {
      command: "npm run start",
      cwd: root,
      url: `${origin}/readyz`,
      timeout: 30_000,
      env: {
        PORT: "8090", DATABASE_URL: databaseUrl, PUBLIC_ORIGIN: proxy ? proxyOrigin : origin,
        NODE_ENV: "test", AI_MODE: process.env.D5_LIVE_SMOKE === "1" ? "live" : "fixture",
        EVAL_ENABLED: "false",
      },
    },
    ...(proxy ? [{
      command: "npm run dev --workspace @twiggy-genie/frontend",
      cwd: root,
      url: proxyOrigin,
      env: { VITE_USE_FIXTURES: "false", VITE_DEV_API_TARGET: origin },
    }] : []),
  ],
});
