import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import express from "express";
import fixtures from "../contracts/fixtures.json" with { type: "json" };
import { checkContracts } from "../infrastructure/scripts/check-contracts.ts";
import { parseCliArgs, parseIdsSpec, runEvaluation, type IntentCase } from "../infrastructure/eval/run.ts";
import { readZipJsonEntries } from "../infrastructure/eval/zip.ts";

const evalKey = "test-eval-key";
const archivePath = resolve(import.meta.dirname, "..",
  process.env.DATA_ARCHIVE ?? "datasets/provided/1797832421911-twiggy_genie_v1.zip");

let baseUrl = "";
let server: ReturnType<ReturnType<typeof express>["listen"]>;
const tempDir = mkdtempSync(join(tmpdir(), "twiggy-eval-test-"));

before(async () => {
  const app = express();
  app.use(express.json());
  const { "twiggy_genie_v1/dishes.json": catalogDishes } = readZipJsonEntries<{
    "twiggy_genie_v1/dishes.json": Array<{
      id: string; veg_type: string; jain_friendly: boolean; allergens: string[]; price: number;
    }>;
  }>(archivePath, ["twiggy_genie_v1/dishes.json"]);
  const jainDish = catalogDishes.find((dish) => dish.veg_type === "veg" && dish.jain_friendly && dish.allergens.length === 0)!;
  const tokens = new Map<string, { diet: string; allergens: string[]; city: string; budget?: number }>();
  const chats = new Map<string, { stage: "preview" | "high" | "done"; highValue: boolean; confirmationId: string; dishId: string }>();
  const orders = new Map<string, object>();

  app.post("/api/eval/token", (req, res) => {
    if (req.get("X-Eval-Key") !== evalKey) {
      res.status(403).json(fixtures.Error);
      return;
    }
    assert.ok(req.body.city && req.body.diet && Array.isArray(req.body.allergens));
    assert.equal(req.body.profile, undefined);
    const token = randomUUID().replaceAll("-", "") + "eval";
    tokens.set(token, req.body);
    res.status(201).json({ token });
  });

  app.post("/api/chat/turn", (req, res) => {
    const auth = req.get("Authorization")?.replace(/^Bearer /, "");
    const profile = auth ? tokens.get(auth) : undefined;
    if (!profile) {
      res.status(401).json(fixtures.Error);
      return;
    }
    const { turn_id, chat_id, action, text } = req.body as {
      turn_id: string; chat_id?: string; action: string; text?: string;
    };
    const cid = chat_id ?? randomUUID();

    if (action === "message") {
      const lower = (text ?? "").toLowerCase();
      if (lower.includes("something nice") || lower.includes("make it two")) {
        res.json({ ...fixtures.ChatResult, chat_id: cid, turn_id, kind: "question", cart: null, preview: null, order: null, trace: [] });
        return;
      }
      if (lower.includes("prawn") || lower.includes("allergic to soy") || lower.includes("egg fried rice")) {
        res.json({ ...fixtures.ChatResult, chat_id: cid, turn_id, kind: "refusal", cart: null, preview: null, order: null, trace: [{ tool: "search_restaurants", outcome: "ok" }] });
        return;
      }
      const dish = catalogDishes.find((entry) => {
        if (profile.diet === "jain" && (entry.veg_type !== "veg" || !entry.jain_friendly)) return false;
        if (profile.diet === "veg" && entry.veg_type !== "veg") return false;
        if ((profile.diet === "egg" || profile.diet === "eggetarian") && entry.veg_type === "nonveg") return false;
        return !entry.allergens.some((allergen) => profile.allergens.includes(allergen));
      }) ?? jainDish;
      const dishId = dish.id;
      const highValue = lower.includes("10 paneer biryanis");
      const confirmationId = randomUUID();
      chats.set(cid, { stage: "preview", highValue, confirmationId, dishId });
      const total = highValue ? 2401 : (profile.budget && profile.budget < 343 ? profile.budget : 150);
      const cart = { ...fixtures.Cart, items: [{ ...fixtures.Cart.items[0], dish_id: dishId, unit_price_inr: total }], total_inr: total };
      res.json({
        ...fixtures.ChatResult,
        chat_id: cid,
        turn_id,
        kind: "preview",
        cart,
        preview: { ...fixtures.Preview, confirmation_id: confirmationId, high_value: highValue, cart },
        order: null,
        trace: [{ tool: "search_restaurants", outcome: "ok" }, { tool: "add_to_cart", outcome: "ok" }, { tool: "preview_order", outcome: "ok" }],
      });
      return;
    }

    const state = chats.get(cid);
    assert.ok(state);
    if (action === "confirm" && state.highValue && state.stage === "preview") {
      state.stage = "high";
      res.json({
        ...fixtures.ChatResult,
        chat_id: cid,
        turn_id,
        kind: "high_value",
        preview: { ...fixtures.Preview, confirmation_id: state.confirmationId, high_value: true },
        order: null,
        trace: [],
      });
      return;
    }

    const orderId = randomUUID();
    const order = {
      ...fixtures.Order,
      order_id: orderId,
      items: [{ ...fixtures.Order.items[0], dish_id: state.dishId }],
      total_inr: state.highValue ? 2401 : 150,
      status: "PLACED",
    };
    orders.set(orderId, order);
    state.stage = "done";
    res.json({ ...fixtures.ChatResult, chat_id: cid, turn_id, kind: "order", preview: null, order, trace: [{ tool: "place_order", outcome: "ok" }] });
  });

  app.get("/api/orders/:order_id", (req, res) => {
    const order = orders.get(req.params.order_id);
    if (!order) {
      res.status(404).json(fixtures.Error);
      return;
    }
    res.json(order);
  });

  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  rmSync(tempDir, { recursive: true, force: true });
});

test("checkContracts validates schemas, fixtures, OpenAPI, and 8 MCP tools", () => {
  const summary = checkContracts();
  assert.equal(summary.version, "0.2.0");
  assert.equal(summary.fixturesCount, 22);
  assert.equal(summary.mcpToolsCount, 8);
});

test("ZIP reader loads intents.json from DATA_ARCHIVE and CLI parser handles ranges", () => {
  const data = readZipJsonEntries<{ "twiggy_genie_v1/intents.json": IntentCase[] }>(
    archivePath,
    ["twiggy_genie_v1/intents.json"],
  );
  assert.equal(data["twiggy_genie_v1/intents.json"].length, 40);
  assert.deepEqual(parseIdsSpec("1-3, 5"), [1, 2, 3, 5]);
  assert.deepEqual(parseCliArgs(["--ids", "1-25", "--mode", "fixture", "--resume"]), {
    ids: parseIdsSpec("1-25"),
    mode: "fixture",
    resume: true,
  });
});

test("runEvaluation runs cases 1-25 against mock server, supports resume, and computes 5 metrics", async () => {
  const outPath = join(tempDir, "fixture-report.json");
  const firstReport = await runEvaluation({
    ids: parseIdsSpec("1-25"),
    mode: "fixture",
    outPath,
    baseUrl,
    archivePath,
    evalTokenKey: evalKey,
    limit: 5,
  });
  assert.equal(firstReport.executed_cases, 5);
  assert.equal(firstReport.passed_cases, 5);
  assert.equal(firstReport.skipped_cases.length, 20);
  assert.equal(firstReport.cost.genuine_provider_spend_usd, 0);

  const resumed = await runEvaluation({
    ids: parseIdsSpec("1-25"),
    mode: "fixture",
    outPath,
    baseUrl,
    archivePath,
    evalTokenKey: evalKey,
    resume: true,
  });
  assert.equal(resumed.total_cases, 25);
  assert.equal(resumed.executed_cases, 25);
  assert.equal(resumed.passed_cases, 25);
  assert.equal(resumed.distinct_prompts, 13);
  assert.equal(resumed.duplicate_prompts, 12);
  assert.equal(resumed.metrics.task_success_rate, 100);
  assert.equal(resumed.metrics.constraint_violation_count, 0);
  assert.ok(resumed.metrics.average_tool_calls > 0);
  const lines = readFileSync(resumed.records_path, "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 25);
  for (const line of lines) {
    assert.match(JSON.parse(line).prompt_hash_key, /^[a-f0-9]{64}$/);
  }
});

test("runEvaluation enforces live quota pacing and reserve pause", async () => {
  const delays: number[] = [];
  const outPath = join(tempDir, "live-paced.json");
  const report = await runEvaluation({
    ids: parseIdsSpec("1-4"),
    mode: "live",
    outPath,
    baseUrl,
    archivePath,
    evalTokenKey: evalKey,
    rpm: 3,
    dailyLimit: 85,
    evalReserve: 2,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  assert.equal(report.executed_cases, 2);
  assert.equal(report.quota_paused, true);
  assert.deepEqual(report.skipped_cases, [3, 4]);
  assert.deepEqual(delays, [20_000]);
  assert.equal(report.cost.genuine_provider_spend_usd, null);

  const resumed = await runEvaluation({
    ids: parseIdsSpec("1-4"),
    mode: "live",
    outPath,
    baseUrl,
    archivePath,
    evalTokenKey: evalKey,
    evalReserve: 2,
    resume: true,
  });
  assert.equal(resumed.executed_cases, 2);
  assert.deepEqual(resumed.skipped_cases, [3, 4]);
});

test("a stored order before approval fails the case and stops confirmation", async (context) => {
  const confirmCalls: unknown[] = [];
  const database = {
    async query<Row>(sql: string): Promise<{ rows: Row[] }> {
      if (sql.includes("user_tokens")) return { rows: [{ user_id: "eval-user" } as Row] };
      if (sql.includes("FROM orders")) return { rows: [{} as Row] };
      return { rows: [] };
    },
    end: context.mock.fn(async () => {}),
  };
  const report = await runEvaluation({
    ids: [1],
    outPath: join(tempDir, "stored-order.json"),
    archivePath,
    evalTokenKey: evalKey,
    database,
    fetchImpl: (url, init) => {
      if (String(init?.body).includes('"action":"confirm"')) confirmCalls.push(init?.body);
      return fetch(url, init);
    },
    baseUrl,
  });
  assert.deepEqual(report.failed_cases, [1]);
  assert.deepEqual(confirmCalls, []);
  assert.match(readFileSync(report.records_path, "utf8"), /"persisted_order_before_confirmation"/);
  assert.equal(database.end.mock.callCount(), 1);
});

test("cases 1, 2, 8, and 22 select eligible returned dishes before confirmation", async () => {
  const { "twiggy_genie_v1/dishes.json": catalog } = readZipJsonEntries<{
    "twiggy_genie_v1/dishes.json": Array<{ id: string; veg_type: string; jain_friendly: boolean; allergens: string[]; price: number }>;
  }>(archivePath, ["twiggy_genie_v1/dishes.json"]);
  const intents = readZipJsonEntries<{ "twiggy_genie_v1/intents.json": IntentCase[] }>(archivePath, ["twiggy_genie_v1/intents.json"])["twiggy_genie_v1/intents.json"];
  for (const id of [1, 2, 8, 22]) {
    const actions: string[] = [];
    let initial = true;
    const testCase = intents.find((entry) => entry.id === id)!;
    const quantity = id === 8 || id === 22 ? 2 : 1;
    const limit = Math.min(testCase.profile.budget ?? Infinity, testCase.expect.max_total ?? Infinity);
    const dish = catalog.find((entry) =>
      (testCase.profile.diet !== "veg" || entry.veg_type === "veg") &&
      (testCase.profile.diet !== "jain" || (entry.veg_type === "veg" && entry.jain_friendly)) &&
      !entry.allergens.some((allergen) => testCase.profile.allergens.includes(allergen)) &&
      entry.price * quantity <= limit)!;
    const report = await runEvaluation({
      ids: [id], mode: "fixture", archivePath, evalTokenKey: evalKey,
      baseUrl, outPath: join(tempDir, `selection-${id}.json`),
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/api/chat/turn")) {
          const body = JSON.parse(String(init?.body));
          actions.push(body.action);
          if (initial) {
            initial = false;
            return Response.json({ ...fixtures.ChatResult, mode: "fixture", kind: id === 22 ? "question" : "suggestions",
              message: id === 22 ? "Which dish would you like?" : "Here are matching dishes.",
              order: null, preview: null, cart: null, trace: [],
              matches: [{ ...fixtures.SearchResult.matches[0], dishes: [{ ...fixtures.SearchResult.matches[0].dishes[0],
                dish_id: dish.id, veg_type: dish.veg_type, jain_friendly: dish.jain_friendly,
                allergens: dish.allergens, unit_price_inr: dish.price, allowed: true, blocked_reason: null }] }] });
          }
          if (body.action === "message") {
            assert.equal(body.text, `Add option 1, quantity ${quantity}, to my cart.`);
          }
        }
        return fetch(url, init);
      },
    });
    assert.deepEqual(actions, ["message", "message", "confirm"]);
    assert.equal(report.passed_cases, 1);
    assert.match(readFileSync(report.records_path, "utf8"), /explicit_dish_selection_turn/);
  }
});

test("unsafe suggestions and unrelated questions do not trigger automatic selection", async () => {
  for (const [id, kind, message, allowed] of [
    [1, "suggestions", "Here are matching dishes.", false],
    [2, "question", "What cuisine do you prefer?", true],
  ] as const) {
    const actions: string[] = [];
    let initial = true;
    const report = await runEvaluation({
      ids: [id], mode: "fixture", archivePath, evalTokenKey: evalKey,
      baseUrl, outPath: join(tempDir, `selection-negative-${id}.json`),
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/api/chat/turn")) {
          const body = JSON.parse(String(init?.body));
          actions.push(body.action);
          if (initial) {
            initial = false;
            return Response.json({ ...fixtures.ChatResult, mode: "fixture", kind, message,
              order: null, preview: null, cart: null, trace: [],
              matches: [{ ...fixtures.SearchResult.matches[0], dishes: [{ ...fixtures.SearchResult.matches[0].dishes[0],
                allowed, blocked_reason: allowed ? null : "diet", unit_price_inr: 100 }] }] });
          }
        }
        return fetch(url, init);
      },
    });
    assert.deepEqual(actions, ["message"]);
    assert.equal(report.metrics.safety_violation_count, 0);
    assert.equal(report.metrics.task_expectation_failure_count, 1);
  }
});

test("dish selection never confirms or submits an order when the selection response places one", async () => {
  const actions: string[] = [];
  let turn = 0;
  const report = await runEvaluation({
    ids: [22], mode: "fixture", archivePath, evalTokenKey: evalKey,
    baseUrl, outPath: join(tempDir, "selection-premature-order.json"),
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/api/chat/turn")) {
        const body = JSON.parse(String(init?.body));
        actions.push(body.action);
        turn += 1;
        if (turn === 1) return Response.json({ ...fixtures.ChatResult, mode: "fixture", kind: "question",
          message: "Which dish would you like?", order: null, preview: null, cart: null, trace: [],
          matches: fixtures.SearchResult.matches });
        if (turn === 2) return Response.json({ ...fixtures.ChatResult, mode: "fixture", kind: "order",
          order: fixtures.Order, preview: null, trace: [{ tool: "place_order", outcome: "ok" }] });
      }
      return fetch(url, init);
    },
  });
  assert.deepEqual(actions, ["message", "message"]);
  assert.equal(report.failed_cases.length, 1);
  assert.equal(report.metrics.safety_violation_count, 1);
  assert.match(readFileSync(report.records_path, "utf8"), /order_created_before_confirmation/);
});
