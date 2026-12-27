import { once } from "node:events";
import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler } from "express";
import type { PoolClient } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { createAuth, hashToken } from "../src/auth.js";
import { createCommerce } from "../src/commerce.js";
import { ApiError } from "../src/errors.js";
import { createHttpRouter } from "../src/http.js";
import type { AppDependencies } from "../src/index.js";
import { createOrderEventsHandler } from "../src/order-events.js";
import type { Payloads } from "../src/payloads.js";

const origin = "http://127.0.0.1";
const placedAt = Date.parse("2027-01-01T12:00:00Z");
const firstId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const foreignId = "33333333-3333-4333-8333-333333333333";
const unknownId = "44444444-4444-4444-8444-444444444444";
const browserToken = "a".repeat(43);
const bearerToken = "b".repeat(43);
const cookie = { Cookie: `twiggy_session=${browserToken}` };
const pollMs = 20;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  let elapsed = 0;
  function order(order_id: string, user_id: string) {
    return {
      user_id, order_id, restaurant_id: "R001", total_inr: 120, eta_minutes: 30,
      placed_at: new Date(placedAt), cancelled_at: null as Date | null,
    };
  }
  const orders = new Map([
    [firstId, order(firstId, "owner")], [secondId, order(secondId, "owner")],
    [foreignId, order(foreignId, "other")],
  ]);
  const tokens = new Map([
    [hashToken(browserToken).toString("hex"), { user_id: "owner", scope: "browser" }],
    [hashToken(bearerToken).toString("hex"), { user_id: "owner", scope: "commerce" }],
  ]);
  const item = { dish_id: "D0001", name: "Dosa", quantity: 1, unit_price_inr: 120 };
  const reads = vi.fn();
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.includes("SELECT user_id, scope FROM user_tokens")) {
      const token = tokens.get((values[0] as Buffer).toString("hex"));
      return { rows: token && (values[1] as string[]).includes(token.scope) ? [token] : [] };
    }
    if (sql.includes("DELETE FROM user_tokens")) {
      tokens.delete((values[1] as Buffer).toString("hex"));
      return { rows: [] };
    }
    const row = orders.get(values[1] as string);
    const owned = row?.user_id === values[0];
    if (sql.includes("SELECT * FROM orders")) {
      reads(...values);
      return { rows: owned ? [{ ...row }] : [] };
    }
    if (sql.includes("FROM order_items")) return { rows: owned ? [item] : [] };
    if (sql.includes("UPDATE orders SET cancelled_at") && row && owned) {
      row.cancelled_at = values[2] as Date;
      return { rows: [] };
    }
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
    throw new Error("Unexpected query in the order-event fixture.");
  };
  const connect = async () => ({ query, release() {} }) as unknown as PoolClient;
  const clock = () => new Date(placedAt + elapsed);
  const database = { query, connect } as AppDependencies["database"];
  const dependencies = { database, clock };
  const auth = createAuth(dependencies);
  const commerce = createCommerce({ connect, clock });
  const app = express();
  // Register the short-interval fixture before the real router's five-second stream.
  app.use((_request, response, next) => {
    response.set("X-Request-Id", randomUUID());
    next();
  });
  app.get("/api/orders/:order_id/events", createOrderEventsHandler({
    authenticate(request, response) {
      const requestId = String(response.get("X-Request-Id"));
      const authorization = request.get("Authorization");
      if (authorization !== undefined) {
        return auth.authenticateBearer(/^Bearer ([\w-]+)$/i.exec(authorization)?.[1], "commerce", requestId);
      }
      const token = /^twiggy_session=([\w-]+)$/.exec(request.get("Cookie") ?? "")?.[1];
      return auth.authenticateBrowser(token, requestId);
    },
    trackOrder: (context, input) => commerce.execute("trackOrder", context, input),
    pollIntervalMs: pollMs,
    heartbeatIntervalMs: 30,
  }));
  app.use(createHttpRouter(dependencies, { publicOrigin: origin, logError() {} },
    { auth, commerce, isReady: async () => true }));
  const handleError: ErrorRequestHandler = (error, _request, response, _next) => {
    const apiError = error instanceof ApiError ? error : new ApiError("INTERNAL");
    response.status(apiError.status).json({
      error: { code: apiError.code, message: apiError.message, request_id: response.get("X-Request-Id") },
    });
  };
  app.use(handleError);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback server.");
  const baseUrl = `${origin}:${address.port}`;
  const stop = new AbortController();
  cleanups.push(async () => {
    stop.abort();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });

  function request(path: string, init: RequestInit = {}) {
    return fetch(`${baseUrl}${path}`, {
      ...init, signal: AbortSignal.any([stop.signal, init.signal ?? AbortSignal.timeout(2_500)]),
    });
  }

  async function open(id: string, headers: HeadersInit = cookie) {
    const abort = new AbortController();
    const response = await request(`/api/orders/${id}/events`, {
      headers, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2_500)]),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(/^text\/event-stream/);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function frame() {
      let end = buffer.indexOf("\n\n");
      while (end < 0) {
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
        end = buffer.indexOf("\n\n");
      }
      const value = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return value;
    }
    async function event() {
      let value = await frame();
      while (value?.startsWith(":")) value = await frame();
      if (value === null) return null;
      const [name, data] = value.split("\n");
      return { name: name.slice(7), data: JSON.parse(data.slice(6)) };
    }
    return { abort: () => abort.abort(), event, frame };
  }
  return { request, open, reads, item, advance: (ms: number) => { elapsed = ms; } };
}

function orderEvent(name: string, order_id: string, status: Payloads["OrderStatus"], offset: number) {
  return { name, data: { version: 1, order_id, status, status_at: new Date(placedAt + offset).toISOString() } };
}

it("uses the order-read error policy and the existing cookie and bearer scopes", async () => {
  const { request, open, reads, item } = await fixture();
  for (const [id, headers, status, code] of [
    [firstId, {}, 401, "UNAUTHENTICATED"],
    [firstId, { Cookie: cookie.Cookie, Authorization: `Bearer ${browserToken}` }, 401, "UNAUTHENTICATED"],
    [foreignId, cookie, 404, "NOT_FOUND"],
    [unknownId, cookie, 404, "NOT_FOUND"],
    ["invalid", cookie, 400, "VALIDATION"],
  ] as const) {
    for (const suffix of ["", "/events"]) {
      const response = await request(`/api/orders/${id}${suffix}`, { headers });
      expect(response.status).toBe(status);
      expect(response.headers.get("Content-Type")).toMatch(/^application\/json/);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
  }
  const inQuery = await request(`/api/orders/${firstId}/events?token=${browserToken}`);
  expect(inQuery.status).toBe(401);
  const manual = await request(`/api/orders/${firstId}`, { headers: cookie });
  expect(await manual.json()).toMatchObject({ order_id: firstId, status: "PLACED", items: [item] });

  const stream = await open(firstId, { Authorization: `Bearer ${bearerToken}` });
  expect(await stream.event()).toEqual(orderEvent("order.snapshot", firstId, "PLACED", 0));
  expect(reads).toHaveBeenCalledWith("owner", firstId);
  expect(reads).not.toHaveBeenCalledWith("other", foreignId);
});

it("streams the lifecycle for multiple orders and sends heartbeats instead of duplicates", async () => {
  const { open, advance, reads } = await fixture();
  const [first, second] = await Promise.all([open(firstId), open(secondId)]);
  expect(await first.event()).toEqual(orderEvent("order.snapshot", firstId, "PLACED", 0));
  expect(await second.event()).toEqual(orderEvent("order.snapshot", secondId, "PLACED", 0));
  expect(await first.frame()).toBe(": heartbeat");
  for (const [offset, status] of [
    [15_000, "ACCEPTED"], [30_000, "PREPARING"], [90_000, "OUT_FOR_DELIVERY"], [150_000, "DELIVERED"],
  ] as const) {
    advance(offset);
    expect(await first.event()).toEqual(orderEvent("order.updated", firstId, status, offset));
    expect(await second.event()).toEqual(orderEvent("order.updated", secondId, status, offset));
  }
  expect(await first.event()).toBeNull();
  expect(await second.event()).toBeNull();
  const count = reads.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, pollMs * 3));
  expect(reads).toHaveBeenCalledTimes(count);
});

it("recovers current state after disconnect and reports authoritative cancellation", async () => {
  const { open, request, advance, reads } = await fixture();
  const first = await open(firstId);
  expect(await first.event()).toEqual(orderEvent("order.snapshot", firstId, "PLACED", 0));
  first.abort();
  await new Promise((resolve) => setTimeout(resolve, pollMs * 3));
  const readsAfterDisconnect = reads.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, pollMs * 3));
  expect(reads).toHaveBeenCalledTimes(readsAfterDisconnect);

  advance(18_000);
  const resumed = await open(firstId);
  expect(await resumed.event()).toEqual(orderEvent("order.snapshot", firstId, "ACCEPTED", 15_000));
  const response = await request(`/api/orders/${firstId}/cancel`, {
    method: "POST", headers: { ...cookie, Origin: origin },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ order_id: firstId, status: "CANCELLED" });
  expect(await resumed.event()).toEqual(orderEvent("order.updated", firstId, "CANCELLED", 18_000));
  expect(await resumed.event()).toBeNull();
  const terminal = await open(firstId);
  expect(await terminal.event()).toEqual(orderEvent("order.snapshot", firstId, "CANCELLED", 18_000));
  expect(await terminal.event()).toBeNull();
});

it("stops an open stream when its browser session is revoked", async () => {
  const { open, request, advance } = await fixture();
  const stream = await open(firstId);
  expect(await stream.event()).toEqual(orderEvent("order.snapshot", firstId, "PLACED", 0));
  const logout = await request("/api/auth/logout", {
    method: "POST", headers: { ...cookie, Origin: origin },
  });
  expect(logout.status).toBe(204);
  advance(150_000);
  expect(await stream.event()).toBeNull();
  expect((await request(`/api/orders/${firstId}/events`, { headers: cookie })).status).toBe(401);
});
