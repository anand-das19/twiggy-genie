// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fixtures from '../../../contracts/fixtures.json'
import { ApiError } from '../api/client'
import type { Order, OrderStatus } from '../api/payloads'
import { OrderNotifications } from './OrderNotifications'

const firstId = '11111111-1111-4111-8111-111111111111'
const secondId = '22222222-2222-4222-8222-222222222222'
const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1, 12, 0, seconds)).toISOString()
const receipt = (order_id: string): Order => ({
  ...fixtures.Order as Order, order_id, status: 'PLACED', placed_at: at(0),
  timeline: [{ status: 'PLACED', at: at(0) }],
})

class TestEventSource extends EventTarget {
  static CLOSED = 2
  static connections: TestEventSource[] = []
  readyState = 1
  onerror: (() => void) | null = null
  close = vi.fn(() => { this.readyState = TestEventSource.CLOSED })

  constructor(readonly url: string) {
    super()
    TestEventSource.connections.push(this)
  }

  send(name: string, order_id: string, status: OrderStatus, status_at: string) {
    this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify({ version: 1, order_id, status, status_at }) }))
  }

  fail(fatal = false) {
    this.readyState = fatal ? TestEventSource.CLOSED : 0
    this.onerror?.()
  }
}

beforeEach(() => {
  TestEventSource.connections = []
  vi.stubGlobal('EventSource', TestEventSource)
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function props(orders = [receipt(firstId)]) {
  return {
    orders, sessionKey: 1,
    api: { trackOrder: vi.fn(async () => receipt(firstId)), chatTurn: vi.fn() },
    onSessionExpired: vi.fn(),
  }
}

it('keeps existing chat and associates automatic updates with distinct orders', () => {
  const input = props([receipt(firstId), receipt(secondId), receipt(firstId)])
  render(<div role="log"><p>Existing chat message</p><OrderNotifications {...input} /></div>)
  const [first, second] = TestEventSource.connections
  expect(TestEventSource.connections.map(({ url }) => url)).toEqual([
    `/api/orders/${firstId}/events`, `/api/orders/${secondId}/events`,
  ])
  act(() => {
    first.send('order.snapshot', firstId, 'PLACED', at(0))
    first.send('order.updated', secondId, 'ACCEPTED', at(15))
    expect(screen.queryByText('Order accepted')).toBeNull()
    first.dispatchEvent(new MessageEvent('order.updated', { data: '{invalid' }))
    first.send('order.updated', firstId, 'ACCEPTED', at(15))
    first.send('order.updated', firstId, 'ACCEPTED', at(15))
    second.send('order.updated', secondId, 'CANCELLED', at(10))
  })
  const firstGroup = screen.getByRole('link', { name: `Order ${firstId}` }).parentElement!
  const secondGroup = screen.getByRole('link', { name: `Order ${secondId}` }).parentElement!
  expect(within(firstGroup).getAllByText('Order accepted')).toHaveLength(1)
  expect(within(secondGroup).getByText('Order cancelled')).toBeTruthy()
  expect(screen.getByText('Existing chat message')).toBeTruthy()
  expect(screen.queryByText('Order placed')).toBeNull()
  expect(input.api.chatTurn).not.toHaveBeenCalled()
  expect(input.api.trackOrder).not.toHaveBeenCalled()
  expect(second.close).toHaveBeenCalledOnce()
  expect(first.close).not.toHaveBeenCalled()
})

it('backs off, recovers from a snapshot and deduplicates across connections', async () => {
  render(<OrderNotifications {...props()} />)
  const [first] = TestEventSource.connections
  act(() => {
    first.send('order.updated', firstId, 'ACCEPTED', at(15))
    first.fail()
  })
  expect(first.close).toHaveBeenCalledOnce()
  await act(() => vi.advanceTimersByTimeAsync(999))
  expect(TestEventSource.connections).toHaveLength(1)
  await act(() => vi.advanceTimersByTimeAsync(1))
  const second = TestEventSource.connections[1]
  act(() => {
    second.send('order.snapshot', firstId, 'ACCEPTED', at(15))
    second.fail()
  })
  expect(screen.getAllByText('Order accepted')).toHaveLength(1)
  await act(() => vi.advanceTimersByTimeAsync(1_999))
  expect(TestEventSource.connections).toHaveLength(2)
  await act(() => vi.advanceTimersByTimeAsync(1))
  const third = TestEventSource.connections[2]
  act(() => third.send('order.snapshot', firstId, 'DELIVERED', at(150)))
  expect(screen.getByText('Order delivered')).toBeTruthy()
  expect(third.close).toHaveBeenCalledOnce()
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(TestEventSource.connections).toHaveLength(3)
})

it.each([401, 403, 404] as const)('stops retrying after an order-read rejection (%i)', async (status) => {
  const input = props()
  const code = { 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND' } as const
  input.api.trackOrder.mockRejectedValueOnce(new ApiError(status, code[status], 'Request failed'))
  render(<OrderNotifications {...input} />)
  await act(async () => TestEventSource.connections[0].fail(true))
  expect(input.api.trackOrder).toHaveBeenCalledExactlyOnceWith({ order_id: firstId })
  expect(input.onSessionExpired).toHaveBeenCalledTimes(status === 401 ? 1 : 0)
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(TestEventSource.connections).toHaveLength(1)
})

it('retries a closed connection when the existing order read confirms access', async () => {
  const input = props()
  render(<OrderNotifications {...input} />)
  await act(async () => TestEventSource.connections[0].fail(true))
  expect(input.api.trackOrder).toHaveBeenCalledExactlyOnceWith({ order_id: firstId })
  await act(() => vi.advanceTimersByTimeAsync(1_000))
  act(() => TestEventSource.connections[1].send('order.snapshot', firstId, 'PREPARING', at(30)))
  expect(screen.getByText('Order is being prepared')).toBeTruthy()
  expect(input.onSessionExpired).not.toHaveBeenCalled()
})

it('clears old notifications and ignores previous sessions, even for the same account and order', async () => {
  const input = props([receipt(firstId), receipt(secondId)])
  let rejectProbe!: (error: ApiError) => void
  input.api.trackOrder.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectProbe = reject }))
  const view = render(<OrderNotifications {...input} />)
  const [first, second] = TestEventSource.connections
  act(() => {
    first.send('order.updated', firstId, 'ACCEPTED', at(15))
    first.fail(true)
    second.fail()
  })
  expect(screen.getByText('Order accepted')).toBeTruthy()
  view.rerender(<OrderNotifications {...input} sessionKey={null} />)
  view.rerender(<OrderNotifications {...input} sessionKey={2} orders={[receipt(firstId)]} />)
  expect(screen.queryByText('Order accepted')).toBeNull()
  await act(async () => {
    first.send('order.updated', firstId, 'CANCELLED', at(16))
    rejectProbe(new ApiError(401, 'UNAUTHENTICATED', 'Previous session expired'))
    await vi.advanceTimersByTimeAsync(30_000)
  })
  expect(screen.queryByText('Order cancelled')).toBeNull()
  expect(input.onSessionExpired).not.toHaveBeenCalled()
  expect(TestEventSource.connections).toHaveLength(3)
  view.unmount()
  expect(TestEventSource.connections[2].close).toHaveBeenCalledOnce()
})
