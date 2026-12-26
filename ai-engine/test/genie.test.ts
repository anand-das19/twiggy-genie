import { randomUUID } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { describe, expect, it, vi } from 'vitest'
import contracts from '../../contracts/schemas.json' with { type: 'json' }
import { createGenie } from '../src/genie.js'
import type { Model } from '../src/model.js'
import { approvalAction, createTurnTools, maxToolCalls } from '../src/policy.js'
import type { AuthContext, OpenToolClient, Payloads, ToolName } from '../src/ports.js'
import { createInMemoryChatStore, createReplayToolClient, dosaIntent, fixtures } from './fakes.js'

type Steps = Parameters<typeof createReplayToolClient>[0]
type ChatTurn = Payloads['ChatTurn']
type Cart = Payloads['Cart']
const auth: AuthContext = { user_id: randomUUID(), scope: 'browser', request_id: 'fixture-request' }
const fixedTime = Date.parse('2027-01-01T12:00:00Z')
const confirmationId = fixtures.Preview.confirmation_id
const usage = { input_tokens: 0, output_tokens: 0 }
const empty: Cart = {
  revision: 0, restaurant_id: null, items: [], total_inr: 0, eta_minutes: null, constraints: {}, warnings: [],
}
const view = (cart: Cart) => ({ name: 'view_cart', input: {}, output: cart } as const)
const previewStep = (preview = fixtures.Preview) => ({ name: 'preview_order', input: {}, output: preview } as const)
const previewIntent = { ...dosaIntent, action: 'preview', query: null, quantity: null, budget_inr: null }

const ajv = new Ajv2020()
formats.default(ajv)
ajv.addSchema(contracts, 'schemas.json')
const validChatResult = ajv.getSchema('schemas.json#/$defs/ChatResult')!

function message(text: string, chat_id?: string): ChatTurn {
  return { turn_id: randomUUID(), action: 'message', text, ...(chat_id ? { chat_id } : {}) }
}

function approval(chat_id: string, action: Exclude<ChatTurn['action'], 'message'> = 'confirm', confirmation_id = confirmationId): ChatTurn {
  return { turn_id: randomUUID(), chat_id, action, confirmation_id }
}

function setup(responses: Record<string, unknown> = {}, budget_inr = 400) {
  let now = fixedTime
  const clock = () => now
  const chatStore = createInMemoryChatStore(clock)
  const complete = vi.fn<Model['complete']>(async ({ prompt }) => {
    const { user_message } = JSON.parse(prompt.split('\n').at(-1)!)
    if (!Object.hasOwn(responses, user_message)) throw new Error('No model fixture for this message.')
    return { value: responses[user_message], usage }
  })
  const openToolClient = vi.fn<OpenToolClient>(async () => {
    throw new Error('No tool client for this turn.')
  })
  const genie = createGenie({
    openToolClient, chatStore, model: { complete }, clock, mode: 'fixture',
    loadProfile: async () => ({ ...fixtures.Profile, budget_inr }),
  })
  function queue(steps: Steps, failure?: { tool: ToolName; error: unknown }) {
    const client = createReplayToolClient(steps)
    const replay = client.call
    const call = vi.spyOn(client, 'call')
    if (failure) {
      call.mockImplementation(async (name, input) => {
        if (name === failure.tool) throw failure.error
        return replay(name, input)
      })
    }
    const close = vi.spyOn(client, 'close')
    openToolClient.mockResolvedValueOnce(client)
    return { call, close }
  }
  return {
    queue, complete, openToolClient, chatStore,
    advance: (ms: number) => { now += ms },
    async run(turn: ChatTurn, caller = auth) {
      const result = await genie.runTurn(caller, turn)
      expect(validChatResult(result), ajv.errorsText(validChatResult.errors)).toBe(true)
      return result
    },
  }
}

describe('Genie approval', () => {
  it.each(['No, confirm my order', 'Yes, confirm my order if it arrives early', 'Do not confirm my order',
    'Maybe confirm my order', 'Yes, confirm my order?', 'Confirm my order tomorrow'])('rejects ambiguous approval %s', text => {
    expect(approvalAction(message(text))).toBeNull()
  })

  it('builds a preview, places after an exact affirmative reply, and replays duplicate turns', async () => {
    const text = fixtures.ChatTurn.text
    const fake = setup({ [text]: dosaIntent })
    const first = fake.queue([
      view(empty),
      {
        name: 'search_restaurants',
        input: {
          query: 'dosa', quantity: 1, constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 400 },
        },
        output: fixtures.SearchResult,
      },
      { name: 'add_to_cart', input: { ...fixtures.CartEdit, constraints: { max_total_inr: 400 } }, output: fixtures.Cart },
      view(fixtures.Cart),
      previewStep(),
    ])
    const request = message(text)
    const preview = await fake.run(request)
    expect(preview).toMatchObject({ kind: 'preview', preview: fixtures.Preview, mode: 'fixture' })
    expect(await fake.run(request)).toEqual(preview)
    expect(first.call.mock.calls.map(([name]) => name)).toEqual([
      'view_cart', 'search_restaurants', 'add_to_cart', 'view_cart', 'preview_order',
    ])
    expect(first.close).toHaveBeenCalledOnce()

    const place = fake.queue([view(fixtures.Cart), { name: 'place_order', input: fixtures.Place, output: fixtures.Order }])
    const confirm = message('  Yes, confirm my order. ', preview.chat_id)
    const receipt = await fake.run(confirm)
    expect(receipt).toMatchObject({ kind: 'order', order: fixtures.Order, usage })
    expect(await fake.run(confirm)).toEqual(receipt)
    expect(place.call).toHaveBeenCalledTimes(2)
    expect(place.close).toHaveBeenCalledOnce()
    expect(fake.complete).toHaveBeenCalledOnce()
    expect(fake.openToolClient).toHaveBeenCalledTimes(2)
    await expect(fake.run({ ...confirm, text: 'Yes' })).rejects.toMatchObject({ error: { code: 'CONFLICT' } })
  })

  it('uses two separate turns for a high total and calls placement once with acknowledgment', async () => {
    const fake = setup({ Preview: previewIntent }, 3000)
    const cart = { ...fixtures.Cart, items: [{ ...fixtures.Cart.items[0], quantity: 7 }], total_inr: 2401 }
    const preview = { ...fixtures.Preview, cart, high_value: true }
    const order = { ...fixtures.Order, items: cart.items, total_inr: cart.total_inr }
    fake.queue([view(cart), previewStep(preview)])
    const start = await fake.run(message('Preview'))
    const first = fake.queue([view(cart)])
    const confirm = approval(start.chat_id)
    const high = await fake.run(confirm)
    expect(high).toMatchObject({ kind: 'high_value', preview, mode: 'fixture', usage })
    expect(await fake.run(confirm)).toEqual(high)
    expect(first.call).toHaveBeenCalledExactlyOnceWith('view_cart', {})
    const second = fake.queue([view(cart), {
      name: 'place_order', input: { ...fixtures.Place, high_value_ack: true }, output: order,
    }])
    await expect(fake.run(approval(start.chat_id, 'confirm_high'))).resolves.toMatchObject({ kind: 'order', order })
    expect(second.call).toHaveBeenNthCalledWith(2, 'place_order', { ...fixtures.Place, high_value_ack: true })
    expect(fake.complete).not.toHaveBeenCalled()
  })

  it('treats separate clear replies as first and second approval for a high total', async () => {
    const fake = setup({ Preview: previewIntent }, 3000)
    const cart = { ...fixtures.Cart, items: [{ ...fixtures.Cart.items[0], quantity: 7 }], total_inr: 2401 }
    const preview = { ...fixtures.Preview, cart, high_value: true }
    fake.queue([view(cart), previewStep(preview)])
    const initial = await fake.run(message('Preview'))
    fake.queue([view(cart)])
    await expect(fake.run(message('Yes', initial.chat_id))).resolves.toMatchObject({ kind: 'high_value', preview })
    const order = { ...fixtures.Order, items: cart.items, total_inr: cart.total_inr }
    const place = fake.queue([view(cart), { name: 'place_order', input: { ...fixtures.Place, high_value_ack: true }, output: order }])
    await expect(fake.run(message('Confirm the high total.', initial.chat_id))).resolves.toMatchObject({ kind: 'order', order })
    expect(place.call).toHaveBeenCalledTimes(2)
    expect(fake.complete).not.toHaveBeenCalled()
  })

  it.each(['wrong ID', 'first stage shortcut', 'expired'] as const)('refuses %s before opening a client', async (scenario) => {
    const fake = setup({ Preview: previewIntent })
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    if (scenario === 'expired') fake.advance(300_000)
    const turn = approval(
      preview.chat_id,
      scenario === 'first stage shortcut' ? 'confirm_high' : 'confirm',
      scenario === 'wrong ID' ? randomUUID() : confirmationId,
    )
    await expect(fake.run(turn)).resolves.toMatchObject({ kind: 'refusal', trace: [] })
    expect(fake.openToolClient).toHaveBeenCalledOnce()
  })

  it('rejects a stale preview if an external cart edit changed the revision', async () => {
    const fake = setup({ Preview: previewIntent })
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    const stale = fake.queue([view({ ...fixtures.Cart, revision: 2 })])
    await expect(fake.run(approval(preview.chat_id))).resolves.toMatchObject({ kind: 'refusal', preview: null })
    expect(stale.call).toHaveBeenCalledExactlyOnceWith('view_cart', {})
    await expect(fake.run(approval(preview.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
  })

  it('isolates pending approval across chats and accounts', async () => {
    const fake = setup({ Preview: previewIntent, Cart: { ...previewIntent, action: 'view_cart' } })
    fake.queue([view(fixtures.Cart), previewStep()])
    const first = await fake.run(message('Preview'))
    fake.queue([view(fixtures.Cart)])
    const other = await fake.run(message('Cart'))
    expect(first.chat_id).not.toBe(other.chat_id)
    await expect(fake.run(approval(other.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
    await expect(fake.run(approval(first.chat_id), { ...auth, user_id: randomUUID() }))
      .rejects.toMatchObject({ error: { code: 'NOT_FOUND' } })
    const place = fake.queue([view(fixtures.Cart), { name: 'place_order', input: fixtures.Place, output: fixtures.Order }])
    await expect(fake.run(approval(first.chat_id))).resolves.toMatchObject({ kind: 'order' })
    expect(place.call).toHaveBeenCalledTimes(2)
  })

  it('cancels a preview without a tool and rejects a later confirmation', async () => {
    const fake = setup({ Preview: previewIntent })
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    await expect(fake.run(approval(preview.chat_id, 'cancel_preview')))
      .resolves.toMatchObject({ kind: 'message', preview: null, trace: [] })
    await expect(fake.run(approval(preview.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
    expect(fake.openToolClient).toHaveBeenCalledOnce()
  })

  it('uses a held lease to block a second turn before any tool opens', async () => {
    const fake = setup({ Preview: previewIntent })
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    const held = await fake.chatStore.claim(auth, approval(preview.chat_id))
    expect(held.kind).toBe('claimed')
    await expect(fake.run(approval(preview.chat_id))).rejects.toMatchObject({ error: { code: 'CONFLICT' } })
    expect(fake.openToolClient).toHaveBeenCalledOnce()
  })

  it('clears approval when placement times out and directs the user to the order screen', async () => {
    const fake = setup({ Preview: previewIntent })
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    const place = fake.queue([view(fixtures.Cart)], {
      tool: 'place_order', error: new DOMException('Placement timeout', 'TimeoutError'),
    })
    const request = approval(preview.chat_id)
    const result = await fake.run(request)
    expect(result).toMatchObject({
      kind: 'refusal', message: 'Genie could not verify placement. Check the order screen before you request another order.',
    })
    expect(result.trace.at(-1)).toEqual({ tool: 'place_order', outcome: 'error' })
    expect(await fake.run(request)).toEqual(result)
    await expect(fake.run(approval(preview.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
    expect(place.call).toHaveBeenCalledTimes(2)
    expect(place.close).toHaveBeenCalledOnce()
  })

  it('rejects malformed approval actions and commerce-only sessions before tool use', async () => {
    const fake = setup()
    await expect(fake.run({ turn_id: randomUUID(), action: 'confirm', text: 'Yes' }))
      .rejects.toMatchObject({ error: { code: 'VALIDATION' } })
    await expect(fake.run(message('Yes'), { ...auth, scope: 'commerce' }))
      .rejects.toMatchObject({ error: { code: 'FORBIDDEN' } })
    expect(fake.openToolClient).not.toHaveBeenCalled()
  })
})

describe('Genie cart workflow', () => {
  it('sets a quantity and removes the line in later turns and clears the old approval', async () => {
    const cart = { ...fixtures.Cart, revision: 2, items: [{ ...fixtures.Cart.items[0], quantity: 2 }], total_inr: 686 }
    const fake = setup({
      Preview: previewIntent,
      'Set dosa quantity to two': { ...previewIntent, action: 'set_quantity', query: 'dosa', quantity: 2 },
      'Remove dosa': { ...previewIntent, action: 'remove', query: 'dosa' },
    }, 1000)
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    fake.queue([view(fixtures.Cart), {
      name: 'get_menu', input: { restaurant_id: fixtures.Cart.restaurant_id!, constraints: {
        diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 1000,
      } }, output: { restaurant: fixtures.SearchResult.matches[0].restaurant, dishes: fixtures.SearchResult.matches[0].dishes },
    }, {
      name: 'add_to_cart', input: { dish_id: 'D0001', quantity: 2, expected_revision: 1,
        constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 1000 } }, output: cart,
    }])
    await expect(fake.run(message('Set dosa quantity to two', preview.chat_id))).resolves.toMatchObject({ kind: 'cart', cart })
    await expect(fake.run(approval(preview.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
    const removed = { ...empty, revision: 3 }
    fake.queue([view(cart), {
      name: 'add_to_cart', input: { dish_id: 'D0001', quantity: 0, expected_revision: 2 }, output: removed,
    }])
    await expect(fake.run(message('Remove dosa', preview.chat_id))).resolves.toMatchObject({ kind: 'cart', cart: removed })
  })

  it('uses one atomic replacement and carries the original quantity when a swap omits it', async () => {
    const line = { ...fixtures.Cart.items[0], quantity: 2 }
    const cart = { ...fixtures.Cart, items: [line], total_inr: 686 }
    const [match] = fixtures.SearchResult.matches
    const dish = { ...match.dishes[0], dish_id: 'D0002', name: 'Idli', unit_price_inr: 100 }
    const revised = { ...cart, revision: 2, items: [{ ...line, dish_id: dish.dish_id, name: dish.name, unit_price_inr: 100 }], total_inr: 200 }
    const fake = setup({ Swap: { ...previewIntent, action: 'swap', query: 'idli' } }, 1000)
    const tools = fake.queue([
      view(cart),
      {
        name: 'search_restaurants',
        input: { query: 'idli', quantity: 2, constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 1000 } },
        output: { matches: [{ ...match, dishes: [dish] }] },
      },
      {
        name: 'add_to_cart',
        input: { dish_id: 'D0002', replace_dish_id: 'D0001', quantity: 2, expected_revision: 1, constraints: {} },
        output: revised,
      },
    ])
    await expect(fake.run(message('Swap'))).resolves.toMatchObject({ kind: 'cart', cart: revised })
    expect(tools.call.mock.calls.map(([name]) => name)).toEqual(['view_cart', 'search_restaurants', 'add_to_cart'])
  })

  it('asks one question if the target or quantity is unclear and directs cancellation to the order screen', async () => {
    const lines = [fixtures.Cart.items[0], { ...fixtures.Cart.items[0], dish_id: 'D0002' }]
    const cart = { ...fixtures.Cart, items: lines }
    const fake = setup({
      Swap: { ...previewIntent, action: 'swap', query: 'idli' },
      Quantity: { ...previewIntent, action: 'set_quantity', selected_item: 1 },
      Cancel: { ...previewIntent, action: 'cancel_request' },
    })
    const swap = fake.queue([view(cart)])
    const result = await fake.run(message('Swap'))
    expect(result).toMatchObject({ kind: 'question', message: 'Which cart item do you want to replace?' })
    expect(swap.call).toHaveBeenCalledOnce()
    const qty = fake.queue([view(cart)])
    await expect(fake.run(message('Quantity', result.chat_id))).resolves.toMatchObject({
      kind: 'question', message: 'What quantity do you want for this item?',
    })
    expect(qty.call).toHaveBeenCalledOnce()
    const cancel = fake.queue([view(cart)])
    await expect(fake.run(message('Cancel', result.chat_id))).resolves.toMatchObject({
      kind: 'message', message: 'Open the order screen to cancel an order.',
    })
    expect(cancel.call).toHaveBeenCalledExactlyOnceWith('view_cart', {})
  })

  it('clears approval after a timeout and reads the persisted cart before a new preview', async () => {
    const fake = setup({ Preview: previewIntent, 'Preview again': previewIntent, [fixtures.ChatTurn.text]: dosaIntent })
    fake.queue([view(fixtures.Cart), previewStep()])
    const initial = await fake.run(message('Preview'))
    const revised = { ...fixtures.Cart, revision: 2 }
    const interrupted = fake.queue([
      view(fixtures.Cart),
      {
        name: 'search_restaurants', output: fixtures.SearchResult,
        input: { query: 'dosa', quantity: 1, constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 400 } },
      },
      {
        name: 'add_to_cart', output: revised,
        input: { dish_id: 'D0001', quantity: 1, expected_revision: 1, constraints: { max_total_inr: 400 } },
      },
      view(revised),
    ], { tool: 'preview_order', error: new DOMException('Internal timeout details', 'TimeoutError') })
    const request = message(fixtures.ChatTurn.text, initial.chat_id)
    const failed = await fake.run(request)
    expect(failed).toMatchObject({ kind: 'refusal', preview: null })
    expect(failed.trace.at(-1)).toEqual({ tool: 'preview_order', outcome: 'error' })
    expect(failed.message).not.toContain('Internal timeout details')
    expect(await fake.run(request)).toEqual(failed)
    expect(interrupted.close).toHaveBeenCalledOnce()
    await expect(fake.run(approval(initial.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })

    const preview = { ...fixtures.Preview, cart: revised, confirmation_id: randomUUID() }
    const recovery = fake.queue([view(revised), previewStep(preview)])
    await expect(fake.run(message('Preview again', initial.chat_id))).resolves.toMatchObject({ kind: 'preview', preview })
    expect(recovery.call).toHaveBeenNthCalledWith(1, 'view_cart', {})
    expect(recovery.call).toHaveBeenNthCalledWith(2, 'preview_order', {})
  })

  it('rejects a model placement action, closes the client, and clears the previous approval', async () => {
    const fake = setup({ Preview: previewIntent, 'Yes, but change it': { ...previewIntent, action: 'place_order' } })
    fake.queue([view(fixtures.Cart), previewStep()])
    const preview = await fake.run(message('Preview'))
    const malformed = fake.queue([view(fixtures.Cart)])
    await expect(fake.run(message('Yes, but change it', preview.chat_id)))
      .rejects.toMatchObject({ error: { code: 'UNAVAILABLE' } })
    expect(malformed.call).toHaveBeenCalledExactlyOnceWith('view_cart', {})
    expect(malformed.close).toHaveBeenCalledOnce()
    await expect(fake.run(approval(preview.chat_id))).resolves.toMatchObject({ kind: 'refusal', trace: [] })
  })

  it('closes the client and stops tool use if the lease expires while the model is running', async () => {
    const fake = setup()
    const tools = fake.queue([view(empty)])
    fake.complete.mockImplementationOnce(async () => {
      fake.advance(25_000)
      return { value: dosaIntent, usage }
    })
    await expect(fake.run(message(fixtures.ChatTurn.text))).rejects.toMatchObject({ error: { code: 'CONFLICT' } })
    expect(tools.call).toHaveBeenCalledExactlyOnceWith('view_cart', {})
    expect(tools.close).toHaveBeenCalledOnce()
  })

  it('blocks a seventh tool call before dispatch and keeps a bounded trace', async () => {
    const client = createReplayToolClient(Array.from({ length: maxToolCalls }, () => view(fixtures.Cart)))
    const call = vi.spyOn(client, 'call')
    const tools = createTurnTools(async () => client, () => {})
    for (let count = 0; count < maxToolCalls; count += 1) await tools.call('view_cart', {})
    await expect(tools.call('view_cart', {})).rejects.toThrow('A tool call could not complete.')
    expect(call).toHaveBeenCalledTimes(6)
    expect(tools.trace).toEqual(Array.from({ length: 6 }, () => ({ tool: 'view_cart', outcome: 'ok' })))
    await tools.close()
  })
})
