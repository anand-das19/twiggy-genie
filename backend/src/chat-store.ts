import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { AuthContext } from "./auth.js";
import { ApiError } from "./errors.js";
import type { Payloads } from "./payloads.js";
import { getValidator } from "./schemas.js";
import { serializeActiveRequest, type ActiveRequest } from "./active-request.js";

export type { ActiveRequest } from "./active-request.js";

type ChatTurn = Payloads["ChatTurn"];
type ChatResult = Payloads["ChatResult"];

export interface PendingApproval {
  confirmation_id: string;
  stage: "first" | "high";
}

interface ChatState {
  chat_id: string;
  last_result: ChatResult | null;
  pending: PendingApproval | null;
  active_request: ActiveRequest | null;
}

type ChatClaim = { kind: "replay"; result: ChatResult } | { kind: "claimed"; lease: string; state: ChatState };

export interface ChatStore {
  claim(auth: AuthContext, turn: ChatTurn): Promise<ChatClaim>;
  finish(lease: string, result: ChatResult, pending: PendingApproval | null, activeRequest?: ActiveRequest | null): Promise<ChatResult>;
  abandon(lease: string): Promise<void>;
}

interface ChatRow {
  active_request: ActiveRequest | null;
  chat_id: string;
  last_response: ChatResult | null;
  pending_confirmation_id: string | null;
  pending_stage: PendingApproval["stage"] | null;
  lease_expires_at: Date | null;
}

interface TurnRow {
  chat_id: string;
  request_hash: Buffer;
  response: ChatResult | null;
}

const leaseMs = 25_000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function bodyHash(turn: ChatTurn): Buffer {
  const canonical = Object.fromEntries(Object.entries(turn).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify(canonical)).digest();
}

function readLease(lease: string) {
  // Bind the stored UUID to the owner, chat, turn, and a random value without adding a column.
  const [userId, chatId, turnId, nonce, ...extra] = lease.split(".");
  if (extra.length || ![userId, chatId, turnId, nonce].every((part) => part && uuid.test(part))) return null;
  const hash = createHash("sha256").update(lease).digest("hex").slice(0, 32);
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
  return { userId, chatId, turnId, id };
}

async function findTurn(client: PoolClient, userId: string, turnId: string): Promise<TurnRow | undefined> {
  const { rows: [turn] } = await client.query<TurnRow>(`
    SELECT chat_id, request_hash, response FROM chat_turns WHERE user_id = $1 AND turn_id = $2
  `, [userId, turnId]);
  return turn;
}

const clearApproval = `UPDATE chats SET lease_id = NULL, lease_expires_at = NULL,
  pending_confirmation_id = NULL, pending_stage = NULL WHERE user_id = $1 AND chat_id = $2 AND lease_id = $3`;

export function createChatStore(database: Pick<Pool, "query"> & { connect: () => Promise<PoolClient> }, clock: () => Date): ChatStore {
  async function transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await database.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async claim(auth, input) {
      if (auth.scope === "commerce") throw new ApiError("FORBIDDEN");
      if (!getValidator("ChatTurn")(input)) throw new ApiError("VALIDATION");
      const userId = auth.user_id;
      const requestHash = bodyHash(input);

      return transaction(async (client) => {
        // This lock serializes the first claim even when no chat or turn row exists yet.
        const owner = await client.query("SELECT user_id FROM users WHERE user_id = $1 FOR NO KEY UPDATE", [userId]);
        if (!owner.rowCount) throw new ApiError("NOT_FOUND");
        const turn = await findTurn(client, userId, input.turn_id);
        if (turn && !turn.request_hash.equals(requestHash)) throw new ApiError("CONFLICT", "This turn ID has a different request.");
        if (turn?.response) return { kind: "replay", result: turn.response };

        const chatId = turn?.chat_id ?? input.chat_id;
        const { rows: [chat] } = chatId
          ? await client.query<ChatRow>(`SELECT chat_id, last_response, pending_confirmation_id, pending_stage, lease_expires_at, active_request
              FROM chats WHERE user_id = $1 AND chat_id = $2 FOR UPDATE`, [userId, chatId])
          : await client.query<ChatRow>(`INSERT INTO chats (user_id) VALUES ($1)
              RETURNING chat_id, last_response, pending_confirmation_id, pending_stage, lease_expires_at, active_request`, [userId]);
        if (!chat) throw new ApiError("NOT_FOUND");

        // Finish can commit between the first turn read and the chat row lock.
        const completed = turn ? (await findTurn(client, userId, input.turn_id))?.response : null;
        if (completed) return { kind: "replay", result: completed };
        const now = clock();
        if (chat.lease_expires_at && chat.lease_expires_at > now) throw new ApiError("CONFLICT", "A turn is active for this chat.");
        const pending = !chat.lease_expires_at && chat.pending_confirmation_id && chat.pending_stage
          ? { confirmation_id: chat.pending_confirmation_id, stage: chat.pending_stage } : null;

        if (!turn) await client.query(`INSERT INTO chat_turns (user_id, turn_id, chat_id, request_hash)
          VALUES ($1, $2, $3, $4)`, [userId, input.turn_id, chat.chat_id, requestHash]);
        const lease = [userId, chat.chat_id, input.turn_id, randomUUID()].join(".");
        const bound = readLease(lease);
        if (!bound) throw new ApiError("INTERNAL");
        await client.query(`UPDATE chats SET lease_id = $3, lease_expires_at = $4,
          pending_confirmation_id = $5, pending_stage = $6 WHERE user_id = $1 AND chat_id = $2`,
        [userId, chat.chat_id, bound.id, new Date(now.getTime() + leaseMs), pending?.confirmation_id ?? null, pending?.stage ?? null]);
        return { kind: "claimed", lease, state: { chat_id: chat.chat_id, last_result: chat.last_response, pending,
          active_request: chat.active_request } };
      });
    },

    async finish(lease, result, pending, activeRequest) {
      const activeJson = activeRequest == null ? null : serializeActiveRequest(activeRequest);
      const bound = readLease(lease);
      if (!bound) throw new ApiError("CONFLICT", "The turn lease is inactive.");
      const { userId, chatId, turnId, id } = bound;
      const persisted = await transaction(async (client) => {
        const { rows: [chat] } = await client.query<{ lease_expires_at: Date }>(`
          SELECT lease_expires_at FROM chats WHERE user_id = $1 AND chat_id = $2 AND lease_id = $3 FOR UPDATE
        `, [userId, chatId, id]);
        if (!chat) return null;
        if (chat.lease_expires_at <= clock()) {
          await client.query(clearApproval, [userId, chatId, id]);
          return null;
        }
        if (!getValidator("ChatResult")(result)) throw new ApiError("VALIDATION");
        if (result.chat_id !== chatId || result.turn_id !== turnId) throw new ApiError("CONFLICT", "The result does not match the turn.");
        if (pending) {
          if (pending.confirmation_id !== result.preview?.confirmation_id || (pending.stage !== "first" && pending.stage !== "high")) {
            throw new ApiError("CONFLICT", "The approval does not match the preview.");
          }
          const confirmation = await client.query("SELECT 1 FROM confirmations WHERE user_id = $1 AND confirmation_id = $2",
            [userId, pending.confirmation_id]);
          if (!confirmation.rowCount) throw new ApiError("CONFLICT", "The approval does not match the preview.");
        }

        const saved = await client.query(`UPDATE chat_turns SET response = $4
          WHERE user_id = $1 AND turn_id = $2 AND chat_id = $3 AND response IS NULL`, [userId, turnId, chatId, result]);
        if (!saved.rowCount) throw new ApiError("CONFLICT", "The result does not match the turn.");
        await client.query(`UPDATE chats SET last_response = $3, pending_confirmation_id = $4, pending_stage = $5,
          active_request = CASE WHEN $6::boolean THEN $7::jsonb ELSE active_request END,
          lease_id = NULL, lease_expires_at = NULL WHERE user_id = $1 AND chat_id = $2`,
        [userId, chatId, result, pending?.confirmation_id ?? null, pending?.stage ?? null,
          activeRequest !== undefined, activeJson]);
        return result;
      });
      if (!persisted) throw new ApiError("CONFLICT", "The turn lease is inactive.");
      return persisted;
    },

    async abandon(lease) {
      const bound = readLease(lease);
      if (bound) await database.query(clearApproval, [bound.userId, bound.chatId, bound.id]);
    },
  };
}
