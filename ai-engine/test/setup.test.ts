import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { describe, expect, it } from 'vitest'
import type { AuthContext, ChatState, ChatStore, Payloads } from '../src/ports.js'
import { createFixtureModel, createInMemoryChatStore, createReplayToolClient, dosaIntent, dosaToolReplay, fixtures } from './fakes.js'

function readContract(file: string) {
  return JSON.parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), 'utf8'))
}

const auth: AuthContext = {
  user_id: '00000000-0000-4000-8000-000000000001',
  scope: 'browser',
  request_id: 'fixture-request',
}

const fixedTime = Date.parse('2027-01-01T12:00:00Z')
const approval = { confirmation_id: fixtures.Preview.confirmation_id, stage: 'first' } as const

function response(state: ChatState): Payloads['ChatResult'] {
  return { ...fixtures.ChatResult, chat_id: state.chat_id }
}

function nextTurn(state: ChatState): Payloads['ChatTurn'] {
  return { ...fixtures.ChatTurn, chat_id: state.chat_id, turn_id: randomUUID() }
}

async function claim(store: ChatStore, turn: Payloads['ChatTurn'] = fixtures.ChatTurn) {
  const result = await store.claim(auth, turn)
  if (result.kind !== 'claimed') {
    throw new Error('Expected a new turn lease.')
  }
  return result
}

describe('fixture setup', () => {
  it('validates the shared fixtures with draft 2020-12 and formats', () => {
    const validator = new Ajv2020()
    formats.default(validator)
    validator.addSchema(readContract('schemas.json'), 'schemas.json')
    for (const [name, value] of Object.entries(readContract('fixtures.json'))) {
      const reference = `schemas.json#/$defs/${name}`
      expect(validator.validate(reference, value), validator.errorsText()).toBe(true)
    }
  })

  it('returns a fixture model response with zero usage and fails on an unknown prompt', async () => {
    const model = createFixtureModel()
    await expect(model.complete({ prompt: fixtures.ChatTurn.text })).resolves.toEqual({
      value: dosaIntent,
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    await expect(model.complete({ prompt: 'Unknown prompt' })).rejects.toThrow('No model response')
  })

  it('replays the dosa tools in order and uses the clock for preview expiry', async () => {
    const now = Date.parse('2027-02-01T12:00:00Z')
    const client = createReplayToolClient(dosaToolReplay(() => now))
    await expect(client.call('view_cart', {})).rejects.toThrow('Unexpected tool call')
    await expect(client.call('search_restaurants', fixtures.Search)).resolves.toEqual(fixtures.SearchResult)
    await expect(client.call('add_to_cart', { ...fixtures.CartEdit, quantity: 2 })).rejects.toThrow('Unexpected tool call')
    await expect(client.call('add_to_cart', fixtures.CartEdit)).resolves.toEqual(fixtures.Cart)
    await expect(client.call('preview_order', {})).resolves.toEqual({
      ...fixtures.Preview,
      expires_at: '2027-02-01T12:05:00.000Z',
    })
    await expect(client.call('view_cart', {})).rejects.toThrow('Unexpected tool call')
    await client.close()
    await expect(client.call('view_cart', {})).rejects.toThrow('The replay client is closed')
  })

  it('returns a typed tool error from a replay step', async () => {
    const input = { dish_id: 'D0010', quantity: 1, expected_revision: 0 }
    const client = createReplayToolClient([{ name: 'add_to_cart', input, error: fixtures.Error.error }])
    await expect(client.call('add_to_cart', input)).rejects.toMatchObject(fixtures.Error)
    await client.close()
  })
})

describe('in-memory chat store', () => {
  it('persists the result, replays the same turn, and rejects a changed request', async () => {
    const store = createInMemoryChatStore(() => fixedTime)
    const first = await claim(store)
    const saved = response(first.state)
    const result = await store.finish(first.lease, saved, approval)
    result.message = 'Changed by caller.'
    await expect(store.claim(auth, fixtures.ChatTurn)).resolves.toEqual({ kind: 'replay', result: saved })
    await expect(store.claim(auth, { ...fixtures.ChatTurn, text: 'Change the order.' }))
      .rejects.toMatchObject({ error: { code: 'CONFLICT' } })
    const next = await claim(store, nextTurn(first.state))
    expect(next.state).toEqual({ chat_id: saved.chat_id, last_result: saved, pending: approval })
  })

  it('isolates the chat and the turn ID by account', async () => {
    const store = createInMemoryChatStore(() => fixedTime)
    const first = await claim(store)
    await store.finish(first.lease, response(first.state), approval)
    const other = { ...auth, user_id: randomUUID() }
    await expect(store.claim(other, nextTurn(first.state)))
      .rejects.toMatchObject({ error: { code: 'NOT_FOUND' } })
    const claimForOther = await store.claim(other, fixtures.ChatTurn)
    expect(claimForOther).toMatchObject({ kind: 'claimed', state: { last_result: null, pending: null } })
  })

  it('blocks concurrent turns in one chat and clears approval when the lease expires', async () => {
    let now = fixedTime
    const store = createInMemoryChatStore(() => now)
    const first = await claim(store)
    await store.finish(first.lease, response(first.state), approval)

    const active = await claim(store, nextTurn(first.state))
    const competingTurn = nextTurn(first.state)
    await expect(store.claim(auth, competingTurn)).rejects.toMatchObject({ error: { code: 'CONFLICT' } })
    const separate = await claim(store, { ...fixtures.ChatTurn, turn_id: randomUUID() })
    expect(separate.state.chat_id).not.toBe(first.state.chat_id)

    now += 25_000
    const recovered = await claim(store, competingTurn)
    expect(recovered.state.pending).toBeNull()
    await expect(store.finish(active.lease, response(first.state), null))
      .rejects.toMatchObject({ error: { code: 'CONFLICT' } })
    await store.abandon(active.lease)
    await expect(store.claim(auth, nextTurn(first.state))).rejects.toMatchObject({ error: { code: 'CONFLICT' } })
  })

  it('releases an abandoned turn, clears approval, and lets the same request retry', async () => {
    const store = createInMemoryChatStore(() => fixedTime)
    const first = await claim(store)
    await store.finish(first.lease, response(first.state), approval)
    const turn = nextTurn(first.state)
    const active = await claim(store, turn)
    await store.abandon(active.lease)
    const retry = await claim(store, turn)
    expect(retry.state.chat_id).toBe(first.state.chat_id)
    expect(retry.state.pending).toBeNull()
    expect(retry.lease).not.toBe(active.lease)
  })
})
