// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import fixtures from '../../contracts/fixtures.json'
import { App } from './App'
import { createFixtureClient } from './api/fixture-client'
import type { Payloads } from './api/payloads'

const placedAt = Date.parse('2026-04-01T12:00:00Z')
const dishName = fixtures.Cart.items[0].name

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

async function signedInClient(now: () => number = () => placedAt) {
  const api = createFixtureClient(now)
  await api.login(fixtures.Credentials)
  await api.putProfile({ ...fixtures.Profile, budget_inr: 3000 } as Payloads['Profile'])
  return api
}

async function cartWithQuantity(quantity: number) {
  const api = await signedInClient()
  await api.editCart({ ...fixtures.CartEdit, quantity })
  window.history.replaceState(null, '', '#cart')
  return api
}

async function reviewOrder() {
  fireEvent.click(await screen.findByRole('button', { name: 'Review order' }))
  await screen.findByRole('heading', { name: 'Order preview' })
}

async function openPlacedOrder(now?: () => number) {
  const api = await signedInClient(now)
  await api.editCart(fixtures.CartEdit)
  const preview = await api.previewOrder()
  const order = await api.placeOrder({ confirmation_id: preview.confirmation_id })
  window.history.replaceState(null, '', `#order/${order.order_id}`)
  return { api, order }
}

it('adds from search and sends absolute quantities and revisions when the cart changes', async () => {
  const api = await signedInClient()
  const edit = vi.spyOn(api, 'editCart')
  render(<App api={api} />)
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'dosa' } })
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  fireEvent.click(await screen.findByRole('button', { name: `Add ${dishName} to cart` }))
  await screen.findByText(/Dish added to your cart/)
  expect(edit).toHaveBeenNthCalledWith(1, fixtures.CartEdit)

  fireEvent.click(screen.getByRole('link', { name: 'View cart' }))
  const quantity = await screen.findByRole('spinbutton', { name: /Quantity/ }) as HTMLInputElement
  expect(quantity.value).toBe('1')
  fireEvent.change(quantity, { target: { value: '2' } })
  fireEvent.click(screen.getByRole('button', { name: /Update quantity/ }))
  await screen.findByText(/₹\s*686/)
  expect(edit).toHaveBeenNthCalledWith(2, { ...fixtures.CartEdit, quantity: 2, expected_revision: 1 })

  fireEvent.click(screen.getByRole('button', { name: `Remove ${dishName}` }))
  await screen.findByText('Your cart is empty.')
  expect(edit).toHaveBeenNthCalledWith(3, { ...fixtures.CartEdit, quantity: 0, expected_revision: 2 })
})

it('reloads the cart on a revision conflict and uses the new revision for the next edit', async () => {
  const api = await cartWithQuantity(1)
  const view = vi.spyOn(api, 'viewCart')
  const edit = vi.spyOn(api, 'editCart')
  render(<App api={api} />)
  const quantity = await screen.findByRole('spinbutton')
  await api.editCart({ ...fixtures.CartEdit, quantity: 2, expected_revision: 1 })

  fireEvent.change(quantity, { target: { value: '3' } })
  fireEvent.click(screen.getByRole('button', { name: /Update quantity/ }))
  await screen.findByRole('alert')
  await waitFor(() => expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('2'))
  expect(view).toHaveBeenCalledTimes(2)
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '3' } })
  fireEvent.click(screen.getByRole('button', { name: /Update quantity/ }))
  await screen.findByText(/₹\s*1,029/)
  expect(edit).toHaveBeenLastCalledWith({ ...fixtures.CartEdit, quantity: 3, expected_revision: 2 })
})

it('discards a stale preview and reloads the cart after placement is rejected', async () => {
  const api = await cartWithQuantity(1)
  const view = vi.spyOn(api, 'viewCart')
  const place = vi.spyOn(api, 'placeOrder')
  render(<App api={api} />)
  await reviewOrder()
  await api.editCart({ ...fixtures.CartEdit, quantity: 0, expected_revision: 1 })
  fireEvent.click(screen.getByRole('button', { name: 'Place order' }))

  expect((await screen.findByRole('alert')).textContent).toContain('Make a new preview.')
  await screen.findByText('Your cart is empty.')
  expect(view).toHaveBeenCalledTimes(2)
  expect(place).toHaveBeenCalledTimes(1)
  await expect(place.mock.results[0].value).rejects.toMatchObject({ code: 'STALE_CART' })
  expect(screen.queryByRole('heading', { name: 'Order receipt' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Place order' })).toBeNull()
})

it('requires two actions above INR 2000 and disables placement until the request completes', async () => {
  const api = await cartWithQuantity(7)
  const placeOrder = api.placeOrder
  let release!: () => void
  const request = new Promise<void>((resolve) => { release = resolve })
  const place = vi.spyOn(api, 'placeOrder').mockImplementation(async (input) => {
    await request
    return placeOrder(input)
  })
  render(<App api={api} />)
  await reviewOrder()
  expect(screen.getByText(/₹\s*2,401/, { selector: 'dd' })).toBeDefined()
  expect(screen.getByText('11 min', { selector: 'dd' })).toBeDefined()
  expect(screen.queryByRole('button', { name: 'Place order' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Continue to confirmation' }))
  expect(place).not.toHaveBeenCalled()
  expect(screen.getByRole('heading', { name: 'Confirm high-value order' })).toBe(document.activeElement)

  fireEvent.click(screen.getByRole('button', { name: 'Place high-value order' }))
  const pending = screen.getByRole('button', { name: 'Placing order…' }) as HTMLButtonElement
  expect(pending.disabled).toBe(true)
  fireEvent.click(pending)
  expect(place).toHaveBeenCalledTimes(1)
  expect(place).toHaveBeenCalledWith({ confirmation_id: expect.any(String), high_value_ack: true })
  release()
  await screen.findByRole('heading', { name: 'Order receipt' })
  await screen.findByText('Placed', { selector: '[role=status]' })
})

it('reuses the same confirmation when a placement response is lost', async () => {
  const api = await cartWithQuantity(1)
  const placeOrder = api.placeOrder
  let receiptId = ''
  const place = vi.spyOn(api, 'placeOrder').mockImplementationOnce(async (input) => {
    receiptId = (await placeOrder(input)).order_id
    throw new TypeError('Connection lost after placement')
  })
  render(<App api={api} />)
  await reviewOrder()
  fireEvent.click(screen.getByRole('button', { name: 'Place order' }))
  expect((await screen.findByRole('alert')).textContent).toContain('check the same order')
  expect(receiptId).not.toBe('')

  fireEvent.click(screen.getByRole('button', { name: 'Place order' }))
  await screen.findByRole('heading', { name: 'Order receipt' })
  await screen.findByText(receiptId)
  expect(place).toHaveBeenCalledTimes(2)
  expect(place.mock.calls[0][0]).toEqual(place.mock.calls[1][0])
  expect((await place.mock.results[1].value).order_id).toBe(receiptId)
})

it('keeps the receipt accessible if the user leaves the cart while placement is active', async () => {
  const api = await cartWithQuantity(1)
  const placeOrder = api.placeOrder
  let release!: () => void
  const request = new Promise<void>((resolve) => { release = resolve })
  vi.spyOn(api, 'placeOrder').mockImplementation(async (input) => {
    await request
    return placeOrder(input)
  })
  render(<App api={api} />)
  await reviewOrder()
  fireEvent.click(screen.getByRole('button', { name: 'Place order' }))
  fireEvent.click(screen.getByRole('link', { name: 'Catalog' }))
  await screen.findByRole('heading', { name: 'Restaurants in Bengaluru' })

  release()
  const receipt = await screen.findByRole('link', { name: 'Order' })
  expect(screen.getByRole('heading', { name: 'Restaurants in Bengaluru' })).toBeDefined()
  fireEvent.click(receipt)
  await screen.findByRole('heading', { name: 'Order receipt' })
  await screen.findByText('Placed', { selector: '[role=status]' })
})

it.each(['Placed', 'Accepted'])('cancels a %s order and stops polling', async (status) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let now = placedAt
  const { api, order } = await openPlacedOrder(() => now)
  if (status === 'Accepted') now += 15_000
  const track = vi.spyOn(api, 'trackOrder')
  const cancel = vi.spyOn(api, 'cancelOrder')
  await act(async () => { render(<App api={api} />) })
  expect(screen.getByRole('status').textContent).toBe(status)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel order' })) })
  expect(cancel).toHaveBeenCalledWith({ order_id: order.order_id })
  const timeline = within(screen.getByRole('list', { name: 'Order timeline' }))
  expect(timeline.getByText('Placed')).toBeDefined()
  if (status === 'Accepted') expect(timeline.getByText('Accepted')).toBeDefined()
  expect(timeline.getByText('Cancelled')).toBeDefined()
  expect(screen.queryByRole('button', { name: 'Cancel order' })).toBeNull()
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
  expect(track).toHaveBeenCalledTimes(1)
})

it('polls at five-second intervals, hides cancellation at preparation, and stops after delivery', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let now = placedAt
  const { api } = await openPlacedOrder(() => now)
  const track = vi.spyOn(api, 'trackOrder')
  await act(async () => { render(<App api={api} />) })
  expect(screen.getByRole('button', { name: 'Cancel order' })).toBeDefined()
  await act(async () => { await vi.advanceTimersByTimeAsync(4999) })
  expect(track).toHaveBeenCalledTimes(1)
  now = placedAt + 15_000
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
  expect(track).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('status').textContent).toBe('Accepted')
  expect(screen.getByRole('button', { name: 'Cancel order' })).toBeDefined()

  now = placedAt + 30_000
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByRole('status').textContent).toBe('Preparing')
  expect(screen.queryByRole('button', { name: 'Cancel order' })).toBeNull()

  now = placedAt + 90_000
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByRole('status').textContent).toBe('Out for delivery')
  now = placedAt + 150_000
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByRole('status').textContent).toBe('Delivered')
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
  expect(track).toHaveBeenCalledTimes(5)
})

it('reloads the order when it starts preparing before cancellation reaches the server', async () => {
  let now = placedAt
  const { api } = await openPlacedOrder(() => now)
  render(<App api={api} />)
  const cancel = await screen.findByRole('button', { name: 'Cancel order' })
  now = placedAt + 30_000
  fireEvent.click(cancel)
  expect((await screen.findByRole('alert')).textContent).toBe('The order can no longer be cancelled.')
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Preparing'))
  expect(screen.queryByRole('button', { name: 'Cancel order' })).toBeNull()
})
