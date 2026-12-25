import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { PortError } from '../src/ports.js'
import type { ChatState, ChatStore, Clock, Payloads } from '../src/ports.js'

interface Chat {
  state: ChatState
  lease: Lease | null
}

interface Turn {
  input: Payloads['ChatTurn']
  chat: Chat
  result: Payloads['ChatResult'] | null
}

interface Lease {
  id: string
  requestId: string
  turn: Turn
  expiresAt: number
}

const leaseDurationMs = 25_000

export function createInMemoryChatStore(clock: Clock = Date.now): ChatStore {
  const chats = new Map<string, Chat>()
  const turns = new Map<string, Turn>()
  const leases = new Map<string, Lease>()

  function clearLease(lease: Lease, clearApproval: boolean) {
    const chat = lease.turn.chat
    chat.lease = null
    if (clearApproval) {
      chat.state.pending = null
    }
    leases.delete(lease.id)
  }

  return {
    async claim(auth, input) {
      const turnKey = JSON.stringify([auth.user_id, input.turn_id])
      let turn = turns.get(turnKey)
      if (turn && !isDeepStrictEqual(turn.input, input)) {
        throw new PortError({
          code: 'CONFLICT',
          message: 'This turn ID has a different request.',
          request_id: auth.request_id,
        })
      }
      if (turn?.result) {
        return { kind: 'replay', result: structuredClone(turn.result) }
      }

      const chatId = input.chat_id ?? randomUUID()
      const chatKey = JSON.stringify([auth.user_id, chatId])
      let chat = turn?.chat ?? chats.get(chatKey)
      if (!chat && input.chat_id) {
        throw new PortError({
          code: 'NOT_FOUND',
          message: 'The chat was not found.',
          request_id: auth.request_id,
        })
      }
      if (!chat) {
        chat = { state: { chat_id: chatId, last_result: null, pending: null }, lease: null }
        chats.set(chatKey, chat)
      }

      const now = clock()
      if (chat.lease) {
        if (chat.lease.expiresAt > now) {
          throw new PortError({
            code: 'CONFLICT',
            message: 'A turn is active for this chat.',
            request_id: auth.request_id,
          })
        }
        clearLease(chat.lease, true)
      }

      turn ??= { input: structuredClone(input), chat, result: null }
      turns.set(turnKey, turn)
      const lease = {
        id: randomUUID(),
        requestId: auth.request_id,
        turn,
        expiresAt: now + leaseDurationMs,
      }
      leases.set(lease.id, lease)
      chat.lease = lease
      return { kind: 'claimed', lease: lease.id, state: structuredClone(chat.state) }
    },

    async finish(leaseId, result, pending, activeRequest) {
      const lease = leases.get(leaseId)
      if (!lease || lease.expiresAt <= clock()) {
        if (lease) {
          clearLease(lease, true)
        }
        throw new PortError({
          code: 'CONFLICT',
          message: 'The turn lease is inactive.',
          request_id: lease?.requestId ?? 'fixture-store',
        })
      }
      const { chat, input } = lease.turn
      if (result.chat_id !== chat.state.chat_id || result.turn_id !== input.turn_id) {
        throw new PortError({
          code: 'CONFLICT',
          message: 'The result does not match the turn.',
          request_id: lease.requestId,
        })
      }
      lease.turn.result = structuredClone(result)
      chat.state.last_result = lease.turn.result
      chat.state.pending = structuredClone(pending)
      if (activeRequest !== undefined) chat.state.active_request = structuredClone(activeRequest)
      clearLease(lease, false)
      return structuredClone(lease.turn.result)
    },

    async abandon(leaseId) {
      const lease = leases.get(leaseId)
      if (lease) {
        clearLease(lease, true)
      }
    },
  }
}
