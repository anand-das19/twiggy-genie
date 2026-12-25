import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import fixtures from "../../contracts/fixtures.json";
import type { AuthContext } from "../src/auth.js";
import { createChatStore } from "../src/chat-store.js";
import type { ActiveRequest } from "../src/active-request.js";
import { createBackend, createDatabase } from "../src/index.js";
import type { Payloads } from "../src/payloads.js";
import { createProfiles } from "../src/profile.js";

type ChatTurn = Payloads["ChatTurn"];
type ChatResult = Payloads["ChatResult"];

let database: Pool;
let backend: ReturnType<typeof createBackend>;
let now: number;
const clock = () => new Date(now);
const accounts: string[] = [];

beforeAll(() => {
  const { DATABASE_URL, TEST_DATABASE_URL } = process.env;
  if (!DATABASE_URL || !TEST_DATABASE_URL || new URL(DATABASE_URL).pathname === new URL(TEST_DATABASE_URL).pathname) {
    throw new Error("Use a separate local PostgreSQL test database.");
  }
  database = createDatabase(TEST_DATABASE_URL);
});

beforeEach(() => {
  now = Date.parse("2027-01-01T12:00:00Z");
  backend = createBackend({ database, clock });
});

afterEach(async () => {
  if (!accounts.length) return;
  await database.query("DELETE FROM chats WHERE user_id = ANY($1::uuid[])", [accounts]);
  await database.query("DELETE FROM users WHERE user_id = ANY($1::uuid[])", [accounts]);
  accounts.length = 0;
});

afterAll(async () => {
  await database?.end();
});

async function account(): Promise<AuthContext> {
  const { rows: [{ user_id }] } = await database.query<{ user_id: string }>("INSERT INTO users DEFAULT VALUES RETURNING user_id");
  accounts.push(user_id);
  return { user_id, scope: "browser", request_id: "chat-test" };
}

function message(chat_id?: string, text = "Find a dosa."): ChatTurn {
  return { turn_id: randomUUID(), ...(chat_id ? { chat_id } : {}), action: "message", text };
}

function answer(chat_id: string, turn_id: string): ChatResult {
  return { chat_id, turn_id, kind: "question", message: "Check this request.", mode: "fixture",
    cart: null, preview: null, order: null, matches: [], trace: [], usage: { input_tokens: 0, output_tokens: 0 } };
}

async function claim(auth: AuthContext, turn: ChatTurn, store = backend.chatStore) {
  const result = await store.claim(auth, turn);
  if (result.kind !== "claimed") throw new Error("Expected a new turn lease.");
  return result;
}

async function savePreview(auth: AuthContext) {
  await createProfiles(database).put(auth.user_id, fixtures.Profile);
  await backend.commerce.execute("editCart", auth, fixtures.CartEdit);
  const preview = await backend.commerce.execute("previewOrder", auth, {});
  const turn = message();
  const { lease, state } = await claim(auth, turn);
  const result: ChatResult = { ...answer(state.chat_id, turn.turn_id), kind: "preview", preview, cart: preview.cart };
  const pending = { confirmation_id: preview.confirmation_id, stage: "first" } as const;
  await backend.chatStore.finish(lease, result, pending);
  return { chatId: state.chat_id, result, pending };
}

it("replays the persisted response for the same owner and body across store instances", async () => {
  const owner = await account();
  const other = await account();
  const turn = message();
  const first = await claim(owner, turn);
  const saved = await backend.chatStore.finish(first.lease, answer(first.state.chat_id, turn.turn_id), null);
  const otherStore = createChatStore(database, clock);
  const reordered = { text: turn.text, action: turn.action, turn_id: turn.turn_id } satisfies ChatTurn;
  expect(await otherStore.claim(owner, reordered)).toEqual({ kind: "replay", result: saved });
  await expect(otherStore.claim(owner, { ...turn, text: "Get a different dish." })).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(otherStore.claim(other, message(first.state.chat_id))).rejects.toMatchObject({ code: "NOT_FOUND" });
  const independent = await claim(other, turn, otherStore);
  expect(independent.state.chat_id).not.toBe(first.state.chat_id);
  await expect(otherStore.claim({ ...owner, scope: "commerce" }, turn)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const { rows: [record] } = await database.query(`SELECT octet_length(request_hash) AS bytes, response
    FROM chat_turns WHERE user_id = $1 AND turn_id = $2`, [owner.user_id, turn.turn_id]);
  expect(record).toEqual({ bytes: 32, response: saved });
}, 15_000);

it("allows one concurrent first claim and permits a retry after abandonment", async () => {
  const auth = await account();
  const turn = message();
  const results = await Promise.allSettled([backend.chatStore.claim(auth, turn), backend.chatStore.claim(auth, turn)]);
  const leased = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  expect(leased).toHaveLength(1);
  expect(rejected[0].reason).toMatchObject({ code: "CONFLICT" });
  const winner = leased[0].value;
  if (winner.kind !== "claimed") throw new Error("Expected a new turn lease.");
  const { rows: [counts] } = await database.query(`SELECT (SELECT count(*)::int FROM chats WHERE user_id = $1) AS chats,
    (SELECT count(*)::int FROM chat_turns WHERE user_id = $1) AS turns`, [auth.user_id]);
  expect(counts).toEqual({ chats: 1, turns: 1 });
  await backend.chatStore.abandon(winner.lease);
  await backend.chatStore.abandon(winner.lease);
  const retry = await claim(auth, turn);
  expect(retry.lease).not.toBe(winner.lease);
  expect(retry.state).toEqual(winner.state);
  await expect(backend.chatStore.finish(winner.lease, answer(retry.state.chat_id, turn.turn_id), null))
    .rejects.toMatchObject({ code: "CONFLICT" });
}, 15_000);

it("clears approval at 25 seconds and fences a stale or altered lease", async () => {
  const auth = await account();
  const { chatId, result, pending } = await savePreview(auth);
  const first = message(chatId);
  const active = await claim(auth, first);
  expect(active.state).toEqual({ chat_id: chatId, last_result: result, pending, active_request: null });
  const next = message(chatId);
  now += 24_999;
  await expect(backend.chatStore.claim(auth, next)).rejects.toMatchObject({ code: "CONFLICT" });
  now += 1;
  const recovered = await claim(auth, next, createChatStore(database, clock));
  expect(recovered.state).toEqual({ chat_id: chatId, last_result: result, pending: null, active_request: null });
  const forged = recovered.lease.replace(next.turn_id, first.turn_id);
  await expect(backend.chatStore.finish(forged, answer(chatId, first.turn_id), null)).rejects.toMatchObject({ code: "CONFLICT" });
  await backend.chatStore.abandon(active.lease);
  await expect(backend.chatStore.finish(active.lease, answer(chatId, first.turn_id), null))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const saved = await backend.chatStore.finish(recovered.lease, answer(chatId, next.turn_id), null);
  expect(await backend.chatStore.claim(auth, next)).toEqual({ kind: "replay", result: saved });
}, 15_000);

function requestState(quantity = 1): ActiveRequest {
  return {
    version: 1,
    intent: { action: "search", query: "dosa", quantity, selected_item: null, diet: "veg", allergens: ["peanut"],
      budget_inr: 400, min_rating: null, spice: null, max_eta: 30, restaurant: "Chaat Hub 1", quoted_price_inr: 343 },
    options: [{ restaurant_id: "R001", dish_id: "D0001", unit_price_inr: 343, eta_minutes: 11 }],
    selection_expires_at: "2027-01-01T12:05:00Z", spice_preference: "mild",
  };
}

it("creates, retrieves, replaces, preserves, and clears the active request with the response", async () => {
  const auth = await account();
  const firstTurn = message();
  const first = await claim(auth, firstTurn);
  expect(first.state.active_request).toBeNull();
  const initial = requestState();
  const result = answer(first.state.chat_id, firstTurn.turn_id);
  await backend.chatStore.finish(first.lease, result, null, initial);
  const { rows: [stored] } = await database.query("SELECT active_request, last_response FROM chats WHERE chat_id = $1", [first.state.chat_id]);
  expect(stored).toEqual({ active_request: initial, last_response: result });
  expect(await backend.chatStore.claim(auth, firstTurn)).toEqual({ kind: "replay", result });

  let expected: ActiveRequest | null = initial;
  for (const [index, update] of [undefined, undefined, requestState(2), null].entries()) {
    const turn = message(first.state.chat_id);
    const current = await claim(auth, turn, createChatStore(database, clock));
    expect(current.state.active_request).toEqual(expected);
    if (index === 0) {
      await backend.chatStore.finish(current.lease, answer(first.state.chat_id, turn.turn_id), null);
    } else {
      await backend.chatStore.finish(current.lease, answer(first.state.chat_id, turn.turn_id), null, update);
    }
    if (update !== undefined) expected = update;
  }
  const cleared = await claim(auth, message(first.state.chat_id));
  expect(cleared.state.active_request).toBeNull();
}, 15_000);

it("preserves active requests through concurrent claims, abandonment, expiry, and foreign reads", async () => {
  const auth = await account();
  const other = await account();
  const { chatId, result, pending } = await savePreview(auth);
  const turn = message(chatId);
  const first = await claim(auth, turn);
  const activeRequest = requestState();
  await backend.chatStore.finish(first.lease, { ...result, turn_id: turn.turn_id }, pending, activeRequest);
  const competing = message(chatId);
  const claims = await Promise.allSettled([backend.chatStore.claim(auth, competing), backend.chatStore.claim(auth, competing)]);
  const winner = claims.find((value) => value.status === "fulfilled");
  expect(claims.filter(({ status }) => status === "rejected")).toHaveLength(1);
  if (!winner || winner.status !== "fulfilled" || winner.value.kind !== "claimed") throw new Error("Expected one lease.");
  expect(winner.value.state).toMatchObject({ active_request: activeRequest, pending });
  await expect(backend.chatStore.claim(other, message(chatId))).rejects.toMatchObject({ code: "NOT_FOUND" });
  const otherChat = await claim(other, message());
  expect(otherChat.state.active_request).toBeNull();
  await backend.chatStore.abandon(winner.value.lease);
  const abandoned = await claim(auth, competing);
  expect(abandoned.state).toMatchObject({ active_request: activeRequest, pending: null });
  now += 25_000;
  await expect(backend.chatStore.finish(abandoned.lease, answer(chatId, competing.turn_id), null, null))
    .rejects.toMatchObject({ code: "CONFLICT" });
  const recoveryTurn = message(chatId);
  const recovered = await claim(auth, recoveryTurn);
  expect(recovered.state).toMatchObject({ active_request: activeRequest, pending: null });
  await backend.chatStore.abandon(abandoned.lease);
  await backend.chatStore.finish(recovered.lease, answer(chatId, recoveryTurn.turn_id), null);
}, 15_000);

it("rejects unbounded or extra state fields and rolls back a failed response-and-state write", async () => {
  const auth = await account();
  const preview = await savePreview(auth);
  const firstTurn = message(preview.chatId);
  const first = await claim(auth, firstTurn);
  const initial = requestState();
  const priorResult = { ...preview.result, turn_id: firstTurn.turn_id };
  await backend.chatStore.finish(first.lease, priorResult, preview.pending, initial);
  const turn = message(first.state.chat_id);
  const next = await claim(auth, turn);
  const result = answer(first.state.chat_id, turn.turn_id);
  const valid = requestState(2);
  const invalid = [
    { ...valid, token: "forbidden" }, { ...valid, version: 2 },
    { ...valid, intent: { ...valid.intent, quantity: 21 } },
    { ...valid, intent: { ...valid.intent, raw_prompt: "forbidden" } },
    { ...valid, intent: { ...valid.intent, query: "x".repeat(49) } },
    { ...valid, intent: { ...valid.intent, allergens: ["unknown"] } },
    { ...valid, options: Array(51).fill(valid.options[0]) },
    { ...valid, options: [{ ...valid.options[0], eta_minutes: 301 }] },
    { ...valid, selection_expires_at: "invalid" },
  ];
  for (const state of invalid) await expect(backend.chatStore.finish(next.lease, result, null, state as ActiveRequest))
    .rejects.toMatchObject({ code: "VALIDATION" });

  const failing = createChatStore({ query: database.query.bind(database), async connect() {
    const client = await database.connect();
    return new Proxy(client, { get(target, key) {
      if (key === "query") return (sql: string, values?: unknown[]) => {
        if (sql.includes("UPDATE chats SET last_response")) throw new Error("Injected state write failure");
        return target.query(sql, values);
      };
      if (key === "release") return target.release.bind(target);
      return Reflect.get(target, key, target);
    } });
  } }, clock);
  await expect(failing.finish(next.lease, result, null, valid)).rejects.toThrow("Injected state write failure");
  const { rows: [saved] } = await database.query(`SELECT c.active_request, c.last_response, t.response,
    c.pending_confirmation_id, c.pending_stage
    FROM chats c JOIN chat_turns t USING (user_id, chat_id) WHERE c.chat_id = $1 AND t.turn_id = $2`,
  [first.state.chat_id, turn.turn_id]);
  expect(saved).toEqual({ active_request: initial, last_response: priorResult, response: null,
    pending_confirmation_id: preview.pending.confirmation_id, pending_stage: preview.pending.stage });
  await backend.chatStore.finish(next.lease, result, null, valid);
  expect((await claim(auth, message(first.state.chat_id))).state.active_request).toEqual(valid);
}, 15_000);

it("commits expiry cleanup, rejects foreign approvals, and abandons failed turns without saving a response", async () => {
  const owner = await account();
  const other = await account();
  const { chatId, result, pending } = await savePreview(owner);
  const otherTurn = message();
  const otherLease = await claim(other, otherTurn);
  const foreign = { ...result, chat_id: otherLease.state.chat_id, turn_id: otherTurn.turn_id };
  await expect(backend.chatStore.finish(otherLease.lease, foreign, pending)).rejects.toMatchObject({ code: "CONFLICT" });
  await backend.chatStore.abandon(otherLease.lease);

  const turn = message(chatId);
  const active = await claim(owner, turn);
  await expect(backend.chatStore.finish(active.lease, answer(chatId, randomUUID()), null)).rejects.toMatchObject({ code: "CONFLICT" });
  now += 25_000;
  await expect(backend.chatStore.finish(active.lease, answer(chatId, turn.turn_id), null)).rejects.toMatchObject({ code: "CONFLICT" });
  const { rows: [state] } = await database.query("SELECT pending_confirmation_id, lease_id FROM chats WHERE chat_id = $1", [chatId]);
  expect(state).toEqual({ pending_confirmation_id: null, lease_id: null });

  const retry = await claim(owner, turn);
  expect(retry.state.last_result).toEqual(result);
  await backend.chatStore.finish(retry.lease, { ...result, turn_id: turn.turn_id }, pending);
  const abandonedTurn = message(chatId);
  const abandoned = await claim(owner, abandonedTurn);
  expect(abandoned.state.pending).toEqual(pending);
  await backend.chatStore.abandon(abandoned.lease);
  expect((await claim(owner, abandonedTurn)).state.pending).toBeNull();
}, 15_000);
