import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { Intent } from '../src/intent.js'
import type { Model, ModelResponse } from '../src/model.js'
import { PortError } from '../src/ports.js'
import type { Clock, Payloads, ToolClient, ToolName, ToolPayloads } from '../src/ports.js'

export { createInMemoryChatStore } from './in-memory-chat-store.js'

type FixtureName =
  | 'Search' | 'SearchResult' | 'MenuInput' | 'MenuResult' | 'CartEdit'
  | 'Cart' | 'Empty' | 'Preview' | 'ChatTurn' | 'ChatResult' | 'Error' | 'Profile' | 'Place' | 'Order'

type Fixtures = Pick<Payloads, FixtureName> & { ChatTurn: { text: string } }

export const fixtures: Fixtures = JSON.parse(
  readFileSync(new URL('../../contracts/fixtures.json', import.meta.url), 'utf8'),
)

export const dosaIntent = {
  action: 'add',
  query: 'dosa',
  quantity: 1,
  selected_item: null,
  diet: null,
  allergens: null,
  budget_inr: 400,
  min_rating: null,
  spice: null,
  max_eta: null,
} satisfies Intent

export function createFixtureModel(
  responses: ReadonlyMap<string, unknown> = new Map([[fixtures.ChatTurn.text, dosaIntent]]),
): Model {
  const replay = structuredClone(responses)
  return {
    async complete({ prompt, signal }): Promise<ModelResponse> {
      signal?.throwIfAborted()
      if (!replay.has(prompt)) {
        throw new Error('No model response matches this prompt.')
      }
      return {
        value: structuredClone(replay.get(prompt)),
        usage: { input_tokens: 0, output_tokens: 0 },
      }
    },
  }
}

type ReplayStep = {
  [Name in ToolName]: {
    name: Name
    input: ToolPayloads[Name]['input']
  } & (
    | { output: ToolPayloads[Name]['output'] }
    | { error: Payloads['Error']['error'] }
  )
}[ToolName]

export function createReplayToolClient(steps: readonly ReplayStep[]): ToolClient {
  const replay = structuredClone(steps)
  let next = 0
  let closed = false

  return {
    async call<Name extends ToolName>(
      name: Name,
      input: ToolPayloads[Name]['input'],
    ): Promise<ToolPayloads[Name]['output']> {
      if (closed) {
        throw new Error('The replay client is closed.')
      }
      const step = replay[next]
      if (!step || step.name !== name || !isDeepStrictEqual(step.input, input)) {
        throw new Error(`Unexpected tool call at replay step ${next + 1}: ${name}`)
      }
      next += 1
      if ('error' in step) {
        throw new PortError(step.error)
      }
      // The name check links the replay output type to the call type.
      return step.output as ToolPayloads[Name]['output']
    },
    async close() {
      closed = true
    },
  }
}

export function dosaToolReplay(clock: Clock): ReplayStep[] {
  return [
    { name: 'search_restaurants', input: fixtures.Search, output: fixtures.SearchResult },
    { name: 'add_to_cart', input: fixtures.CartEdit, output: fixtures.Cart },
    {
      name: 'preview_order',
      input: fixtures.Empty,
      output: {
        ...fixtures.Preview,
        expires_at: new Date(clock() + 5 * 60_000).toISOString(),
      },
    },
  ]
}
