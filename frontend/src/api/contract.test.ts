import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { describe, expect, it } from 'vitest'
import examples from '../../../contracts/fixtures.json'
import openapi from '../../../contracts/openapi.json'
import schemas from '../../../contracts/schemas.json'
import { createFixtureClient } from './fixture-client'
import { createHttpClient } from './client'
import type { Payloads } from './payloads'

const fixtures = examples as Pick<Payloads, keyof typeof examples>
const schemaId = 'https://fixture.invalid/schemas.json'
// ChatTurn uses required inside a conditional with properties declared at the root.
const ajv = addFormats(new Ajv2020({ strict: true, strictRequired: false }))
ajv.addSchema(schemas, schemaId)

function validate(name: string, value: unknown) {
  const check = ajv.getSchema(`${schemaId}#/$defs/${name}`)
  if (!check) throw new Error(`Unknown schema ${name}.`)
  expect(check(value), ajv.errorsText(check.errors)).toBe(true)
}

// Empty represents operations with no request or response body.
const fixtureOperations: Record<keyof typeof fixtures, string[]> = {
  Health: ['health', 'readiness'],
  Credentials: ['signup', 'login'],
  Account: ['signup', 'login'],
  Token: ['mcpToken'],
  EvalToken: ['evalToken'],
  EvalTokenRequest: ['evalToken'],
  Profile: ['putProfile'],
  ProfileResult: ['getProfile', 'putProfile'],
  Search: ['searchRestaurants'],
  SearchResult: ['searchRestaurants'],
  MenuInput: ['getMenu'],
  MenuResult: ['getMenu'],
  CartEdit: ['editCart'],
  Cart: ['viewCart', 'editCart'],
  Preview: ['previewOrder'],
  Place: ['placeOrder'],
  OrderRef: ['trackOrder', 'cancelOrder'],
  Order: ['placeOrder', 'trackOrder', 'cancelOrder'],
  ChatTurn: ['chatTurn'],
  ChatResult: ['chatTurn'],
  Error: Object.values(openapi.paths).flatMap((methods) =>
    Object.values(methods).map(({ operationId }) => operationId)),
  Empty: ['health', 'readiness', 'logout', 'mcpToken', 'getProfile', 'viewCart', 'previewOrder'],
}

interface Operation {
  operationId: string
  parameters?: { name: string; in: string; required: boolean; schema: object }[]
  requestBody?: { content: { 'application/json': { schema: { $ref: string } } } }
  responses: Record<string, { content?: { 'application/json': { schema: { $ref: string } } } }>
}

const operations = Object.values(openapi.paths).flatMap((methods) => Object.values(methods)) as Operation[]

describe('shared fixture contract', () => {
  it.each(Object.entries(fixtures))('validates and maps %s', (name, value) => {
    validate(name, value)
    const schemaRef = `./schemas.json#/$defs/${name}`
    const operationIds = operations.filter((operation) => {
      if (name === 'OrderRef') {
        const parameter = operation.parameters?.find(({ name, in: location }) => name === 'order_id' && location === 'path')
        if (!parameter) return false
        expect(parameter.required).toBe(true)
        expect(ajv.validate(parameter.schema, fixtures.OrderRef.order_id)).toBe(true)
        return true
      }
      if (name === 'Empty') return !operation.requestBody && !operation.parameters
      const requestRef = operation.requestBody?.content['application/json'].schema.$ref
      const responseRefs = Object.values(operation.responses).map((response) =>
        response.content?.['application/json'].schema.$ref)
      return requestRef === schemaRef || responseRefs.includes(schemaRef)
    }).map(({ operationId }) => operationId)

    expect(operationIds.sort()).toEqual([...fixtureOperations[name as keyof typeof fixtures]].sort())
  })
})

describe('fixture client', () => {
  const startTime = Date.parse('2026-04-01T12:00:00Z')

  it('applies the same menu restrictions for egg and eggetarian', async () => {
    const item = fixtures.MenuResult.dishes[0]
    const api = createFixtureClient(Date.now, () => ({
      ...fixtures.MenuResult,
      dishes: [
        item,
        { ...item, dish_id: 'D9901', veg_type: 'egg' },
        { ...item, dish_id: 'D9902', veg_type: 'nonveg' },
      ],
    }))
    await api.login(fixtures.Credentials)
    await api.putProfile({ ...fixtures.Profile, diet: 'egg' })
    const eggMenu = await api.getMenu(fixtures.MenuInput)
    await api.putProfile({ ...fixtures.Profile, diet: 'eggetarian' })
    const eggetarianMenu = await api.getMenu(fixtures.MenuInput)
    expect(eggetarianMenu).toEqual(eggMenu)
    expect(eggetarianMenu.dishes.map(({ blocked_reason }) => blocked_reason))
      .toEqual([null, null, 'DIET_BLOCKED'])
  })

  it('opens an account and returns the catalog fixture', async () => {
    const api = createFixtureClient()
    await expect(api.getProfile()).rejects.toMatchObject({ status: 401 })
    validate('Account', await api.signup({ ...fixtures.Credentials, email: 'test@example.invalid' }))
    await expect(api.getProfile()).resolves.toEqual({ profile: null })
    validate('ProfileResult', await api.putProfile(fixtures.Profile))
    await expect(api.searchRestaurants(fixtures.Search)).resolves.toEqual(fixtures.SearchResult)
    await expect(api.getMenu(fixtures.MenuInput)).resolves.toEqual(fixtures.MenuResult)
  })

  it('changes the cart revision and rejects a stale confirmation', async () => {
    const api = createFixtureClient(() => startTime)
    await api.login(fixtures.Credentials)
    const cart = await api.editCart(fixtures.CartEdit)
    expect(cart).toEqual(fixtures.Cart)
    const preview = await api.previewOrder()
    validate('Preview', preview)
    expect(preview.expires_at).toBe('2026-04-01T12:05:00.000Z')
    const cleared = await api.editCart({ dish_id: 'D0001', quantity: 0, expected_revision: cart.revision })
    expect(cleared).toMatchObject({ revision: 2, items: [] })
    await expect(api.editCart(fixtures.CartEdit)).rejects.toMatchObject({ status: 409, code: 'STALE_CART' })
    await expect(api.placeOrder({ confirmation_id: preview.confirmation_id })).rejects.toMatchObject({ code: 'STALE_CART' })
  })

  it('creates one receipt per confirmation and limits orders to their owner', async () => {
    let time = startTime
    const api = createFixtureClient(() => time)
    await api.login(fixtures.Credentials)
    await api.putProfile({ ...fixtures.Profile, budget_inr: 3000 })
    await api.editCart({ ...fixtures.CartEdit, quantity: 7 })
    const preview = await api.previewOrder()
    expect(preview).toMatchObject({ high_value: true, cart: { total_inr: 2401 } })
    const input = { confirmation_id: preview.confirmation_id }
    await expect(api.placeOrder(input)).rejects.toMatchObject({ code: 'HIGH_VALUE_ACK_REQUIRED' })
    const order = await api.placeOrder({ ...input, high_value_ack: true })
    validate('Order', order)
    await expect(api.placeOrder(input)).resolves.toEqual(order)
    const orderRef = { order_id: order.order_id }
    time += 30_000
    await expect(api.trackOrder(orderRef)).resolves.toMatchObject({ status: 'PREPARING' })
    await expect(api.cancelOrder(orderRef)).rejects.toMatchObject({ code: 'ORDER_LOCKED' })
    await api.logout()
    await api.signup({ ...fixtures.Credentials, email: 'other@example.invalid' })
    await expect(api.trackOrder(orderRef)).rejects.toMatchObject({ status: 404 })
  })

  it('returns the Genie preview and repeats its result for the same turn', async () => {
    const api = createFixtureClient(() => startTime)
    await api.login(fixtures.Credentials)
    const result = await api.chatTurn(fixtures.ChatTurn)
    validate('ChatResult', result)
    expect(result).toMatchObject({ kind: 'preview', mode: 'fixture', cart: fixtures.Cart })
    await expect(api.chatTurn(fixtures.ChatTurn)).resolves.toEqual(result)
    expect(await api.viewCart()).toEqual(fixtures.Cart)
  })
})

describe('HTTP client', () => {
  it('sends same-origin requests and omits the body on preview and logout', async () => {
    const calls: [unknown, RequestInit | undefined][] = []
    const api = createHttpClient(async (url, init) => {
      calls.push([url, init])
      return url === '/api/auth/logout'
        ? new Response(null, { status: 204 })
        : Response.json(fixtures.Preview)
    })
    await expect(api.previewOrder()).resolves.toEqual(fixtures.Preview)
    await expect(api.logout()).resolves.toBeUndefined()
    expect(calls).toEqual(['/api/orders/preview', '/api/auth/logout'].map((path) =>
      [path, { method: 'POST', credentials: 'same-origin', body: undefined, headers: undefined }]))
  })

  it('sends JSON and returns the API error details', async () => {
    const api = createHttpClient(async (url, init) => {
      expect(url).toBe('/api/cart/items')
      expect(init).toMatchObject({
        body: JSON.stringify(fixtures.CartEdit),
        headers: { 'Content-Type': 'application/json' },
        method: 'PUT',
      })
      return Response.json(fixtures.Error, { status: 422 })
    })
    await expect(api.editCart(fixtures.CartEdit)).rejects.toMatchObject({
      status: 422,
      code: fixtures.Error.error.code,
      requestId: fixtures.Error.error.request_id,
    })
  })
})
