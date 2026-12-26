import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseFallback } from '../src/fallback.js'
import { createGenie } from '../src/genie.js'
import { intentSchema } from '../src/intent.js'
import type { Model, ModelRequest } from '../src/model.js'
import type { AuthContext } from '../src/ports.js'
import { buildIntentPrompt } from '../src/prompt.js'
import {
  chatDeadlineMs, createGroqModel, createProviderLimiter, estimateInputTokens, maxCompletionTokens,
  maxRequestTokens, providerDeadlineMs, ProviderError, readProviderConfig, zeroUsage,
} from '../src/provider.js'
import { createInMemoryChatStore, createReplayToolClient, dosaIntent, fixtures } from './fakes.js'

const at = Date.parse('2027-01-01T12:00:00Z')
const auth: AuthContext = { user_id: randomUUID(), scope: 'browser', request_id: 'fixture-request' }
const view = { name: 'view_cart', input: {}, output: fixtures.Cart } as const
const preview = { name: 'preview_order', input: {}, output: fixtures.Preview } as const
const usage = { input_tokens: 421, output_tokens: 103 }
const viewIntent = { ...dosaIntent, action: 'view_cart', query: null, quantity: null, budget_inr: null }
const request = {
  prompt: buildIntentPrompt('Show my cart.', { cartLineCount: 1, suggestionCount: 0 }),
  responseSchema: intentSchema,
}

function createTurn(text: string, chat_id?: string) {
  return { action: 'message' as const, turn_id: randomUUID(), text, ...(chat_id ? { chat_id } : {}) }
}

function setup(model: Model, options: Partial<Parameters<typeof createGenie>[0]> = {}) {
  const limiter = createProviderLimiter()
  const openToolClient = vi.fn(async () => createReplayToolClient([view, preview]))
  const genie = createGenie({
    mode: 'live', env: {}, clock: () => at, limiter, openToolClient,
    chatStore: createInMemoryChatStore(() => at), model, ...options,
  })
  return { openToolClient, genie }
}

afterEach(() => vi.useRealTimers())

describe('provider contract and quota', () => {
  it('uses the environment limits and preserves only the reserved daily capacity for eval', () => {
    expect(readProviderConfig({}).limits).toEqual({ rpm: 3, daily: 85, reserve: 45 })
    const { limits } = readProviderConfig({ AI_RPM: '2', AI_DAILY_LIMIT: '4', AI_EVAL_RESERVE: '2' })
    const limiter = createProviderLimiter()
    limiter.take('browser', at, limits)
    limiter.take('eval', at, limits)
    expect(() => limiter.take('browser', at, limits)).toThrow(ProviderError)
    limiter.take('browser', at + 60_000, limits)
    expect(() => limiter.take('browser', at + 120_000, limits)).toThrow(ProviderError)
    limiter.take('eval', at + 120_000, limits)
    expect(() => limiter.take('eval', at + 180_000, limits)).toThrow(ProviderError)
    expect(() => limiter.take('browser', at + 86_400_000, limits)).not.toThrow()
  })

  it('shares the per-minute limit across Genie instances, users, and eval calls', async () => {
    const complete = vi.fn(async () => ({ value: viewIntent, usage }))
    const make = () => createGenie({
      mode: 'live', env: { AI_RPM: '2' }, model: { complete }, clock: () => at,
      chatStore: createInMemoryChatStore(() => at),
      openToolClient: async () => createReplayToolClient([view]),
    })
    const first = make()
    const second = make()
    const results = await Promise.all([
      first.runTurn(auth, createTurn('Could you list the items in my cart?')),
      second.runTurn({ ...auth, user_id: randomUUID(), scope: 'eval' }, createTurn('Could you list the items in my cart?')),
      first.runTurn({ ...auth, user_id: randomUUID() }, createTurn('Could you list the items in my cart?')),
    ])
    expect(results.map(({ mode }) => mode).sort()).toEqual(['degraded', 'live', 'live'])
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('sends strict JSON and bounded completion tokens and returns measured counts', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(viewIntent) } }],
      usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens },
    }))
    const model = createGroqModel({ model: 'openai/gpt-oss-20b', apiKey: 'fixture', fetch })
    const controller = new AbortController()
    expect(estimateInputTokens(request) + maxCompletionTokens).toBeLessThanOrEqual(maxRequestTokens)
    await expect(model.complete({ ...request, signal: controller.signal })).resolves.toEqual({ value: viewIntent, usage })
    const [url, options] = fetch.mock.calls[0]
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(options?.signal).toBe(controller.signal)
    const body = JSON.parse(String(options?.body))
    expect(body).toMatchObject({
      max_completion_tokens: maxCompletionTokens,
      response_format: { type: 'json_schema', json_schema: { strict: true } },
    })
    const expectedSchema = structuredClone(intentSchema)
    expectedSchema.required = Object.keys(expectedSchema.properties)
    const [allergenArray] = expectedSchema.properties.allergens.anyOf
    expect(Reflect.deleteProperty(allergenArray, 'uniqueItems')).toBe(true)
    expect(body.response_format.json_schema.schema).toEqual(expectedSchema)
    expect(JSON.stringify(intentSchema)).toContain('"uniqueItems":true')
    await expect(model.complete({ ...request, prompt: '😀'.repeat(1_000) })).rejects.toThrow(ProviderError)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('keeps counts supplied with a failed reply and leaves absent counts at zero', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 21 } }, { status: 429 }))
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    const model = createGroqModel({ model: 'openai/gpt-oss-20b', apiKey: 'fixture', fetch })
    await expect(model.complete(request)).rejects.toMatchObject({ usage: { input_tokens: 21, output_tokens: 0 } })
    await expect(model.complete(request)).rejects.toMatchObject({ usage: zeroUsage })
  })
})

describe('Genie fallback and deadlines', () => {
  it('reports live usage and preserves measured usage on a malformed answer', async () => {
    const model = { complete: vi.fn()
      .mockResolvedValueOnce({ value: viewIntent, usage })
      .mockResolvedValueOnce({ value: { action: 'place_order' }, usage }) }
    const { genie } = setup(model)
    await expect(genie.runTurn(auth, createTurn('Could you list the items in my cart?'))).resolves.toMatchObject({ mode: 'live', usage, kind: 'cart' })
    await expect(genie.runTurn(auth, createTurn('Please surprise me'))).resolves.toMatchObject({
      mode: 'degraded', usage, kind: 'question',
    })
    expect(model.complete).toHaveBeenCalledTimes(2)
  })

  it('runs explicit degraded mode without a provider and keeps confirmation deterministic', async () => {
    const complete = vi.fn<Model['complete']>()
    const open = vi.fn()
      .mockResolvedValueOnce(createReplayToolClient([view, preview]))
      .mockResolvedValueOnce(createReplayToolClient([view, { name: 'place_order', input: fixtures.Place, output: fixtures.Order }]))
    const { genie } = setup({ complete }, { mode: 'degraded', openToolClient: open })
    const shown = await genie.runTurn(auth, createTurn('Preview my order'))
    expect(shown).toMatchObject({ mode: 'degraded', kind: 'preview', message: expect.stringMatching(/^Degraded mode\./) })
    await expect(genie.runTurn(auth, createTurn('Yes', shown.chat_id))).resolves.toMatchObject({
      mode: 'degraded', kind: 'order', usage: zeroUsage,
    })
    expect(complete).not.toHaveBeenCalled()
  })

  it('uses the same saved restrictions when a provider error triggers a fallback search', async () => {
    const client = createReplayToolClient([view, {
      name: 'search_restaurants',
      input: {
        query: 'dosa', quantity: 1, max_eta: 30,
        constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 350, max_eta_minutes: 30 },
      },
      output: fixtures.SearchResult,
    }])
    const call = vi.spyOn(client, 'call')
    const complete = vi.fn<Model['complete']>().mockRejectedValue(new ProviderError('Quota error.', usage))
    const { genie } = setup({ complete }, {
      loadProfile: async () => ({ ...fixtures.Profile, budget_inr: 350 }),
      openToolClient: async () => client,
    })
    await expect(genie.runTurn(auth, createTurn('Find dosa under INR 400 within 30 minutes'))).resolves.toMatchObject({
      kind: 'suggestions', mode: 'degraded', usage,
    })
    expect(call.mock.calls.map(([name]) => name)).toEqual(['view_cart', 'search_restaurants'])
    expect(complete).toHaveBeenCalledOnce()
  })

  it('uses bounded meal rules and asks for clarification on unknown or combined requests', () => {
    expect(parseFallback('Find veg dosa under INR 400 within 30 minutes.')).toMatchObject({
      action: 'search', query: 'dosa', diet: 'veg', budget_inr: 400, max_eta: 30,
    })
    expect(parseFallback('Get me 2 idli')).toMatchObject({ action: 'add', query: 'idli', quantity: 2 })
    expect(parseFallback('Set dosa quantity to 2')).toMatchObject({ action: 'set_quantity', quantity: 2 })
    for (const text of ['Add dosa without peanuts', 'Add 21 dosa', 'Find a cake', 'Place an order now']) {
      expect(parseFallback(text).action).toBe('clarify')
    }
  })

  it('aborts a slow provider at 12 seconds and completes the supported fallback', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const complete = vi.fn<Model['complete']>(({ signal: requestSignal }: ModelRequest) => {
      signal = requestSignal
      return new Promise(() => {})
    })
    const { genie } = setup({ complete })
    const turn = genie.runTurn(auth, createTurn('Could you list the items in my cart?'))
    await vi.advanceTimersByTimeAsync(providerDeadlineMs - 1)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const response = await turn
    expect(signal?.aborted).toBe(true)
    expect(response).toMatchObject({ kind: 'question', mode: 'degraded', usage: zeroUsage })
  })

  it('closes the tool client at the chat deadline and clears a pending preview', async () => {
    vi.useFakeTimers()
    const client = createReplayToolClient([])
    const call = vi.spyOn(client, 'call').mockImplementation(() => new Promise(() => {}))
    const close = vi.spyOn(client, 'close')
    const open = vi.fn()
      .mockResolvedValueOnce(createReplayToolClient([view, preview]))
      .mockResolvedValueOnce(client)
    const { genie } = setup({ complete: vi.fn() }, { mode: 'degraded', openToolClient: open })
    const pending = await genie.runTurn(auth, createTurn('Preview'))
    const timed = genie.runTurn(auth, createTurn('Show cart', pending.chat_id))
    const check = expect(timed).rejects.toMatchObject({ error: { code: 'UNAVAILABLE', message: expect.stringMatching(/timed out/) } })
    await vi.advanceTimersByTimeAsync(chatDeadlineMs)
    await check
    expect(call).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    await expect(genie.runTurn(auth, createTurn('Yes', pending.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
  })
})
