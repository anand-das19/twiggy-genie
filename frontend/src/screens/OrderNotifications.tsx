import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Order, OrderStatus } from '../api/payloads'

interface OrderEvent {
  version: 1
  order_id: string
  status: OrderStatus
  status_at: string
}

export interface OrderNotificationsProps {
  sessionKey: string | number | null
  orders: readonly Order[]
  api: Pick<ApiClient, 'trackOrder'>
  onSessionExpired: () => void
}

const statusLabels: Record<OrderStatus, string> = {
  PLACED: 'Order placed',
  ACCEPTED: 'Order accepted',
  PREPARING: 'Order is being prepared',
  OUT_FOR_DELIVERY: 'Order is out for delivery',
  DELIVERED: 'Order delivered',
  CANCELLED: 'Order cancelled',
}

const retryMinMs = 1_000
const retryMaxMs = 30_000

function isTerminal(status: OrderStatus) {
  return status === 'DELIVERED' || status === 'CANCELLED'
}

function eventKey(status: OrderStatus, at: string) {
  return `${status}:${at}`
}

function parseEvent(message: MessageEvent<string>, orderId: string): OrderEvent | undefined {
  try {
    const value: Partial<OrderEvent> = JSON.parse(message.data)
    if (value?.version === 1 && value.order_id === orderId && typeof value.status === 'string' &&
        Object.hasOwn(statusLabels, value.status) && typeof value.status_at === 'string' &&
        new Date(value.status_at).toISOString() === value.status_at) {
      return { version: 1, order_id: orderId, status: value.status, status_at: value.status_at }
    }
  } catch {
    // Ignore malformed event data.
  }
}

type OrderUpdatesProps = Pick<OrderNotificationsProps, 'api' | 'onSessionExpired'> & { order: Order }

function OrderUpdates({ order, api, onSessionExpired }: OrderUpdatesProps) {
  const [updates, setUpdates] = useState<OrderEvent[]>([])
  const seen = useRef(new Set(order.timeline.map(({ status, at }) => eventKey(status, at))))
  const terminal = useRef(isTerminal(order.status))
  const expireSession = useEffectEvent(onSessionExpired)
  const orderId = order.order_id.toLowerCase()

  useEffect(() => {
    if (terminal.current || typeof EventSource === 'undefined') return

    let disposed = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = retryMinMs
    let source: EventSource | undefined

    function disconnect() {
      if (!source) return
      source.removeEventListener('order.snapshot', onEvent)
      source.removeEventListener('order.updated', onEvent)
      source.onerror = null
      source.close()
      source = undefined
    }

    function onEvent(message: MessageEvent<string>) {
      if (disposed || message.currentTarget !== source) return
      const event = parseEvent(message, orderId)
      if (!event) return

      const key = eventKey(event.status, event.status_at)
      if (!seen.current.has(key)) {
        seen.current.add(key)
        setUpdates((history) => [...history, event])
      }
      if (isTerminal(event.status)) {
        terminal.current = true
        disconnect()
      }
    }

    function scheduleRetry() {
      if (disposed || terminal.current) return
      retry = setTimeout(connect, delay)
      delay = Math.min(delay * 2, retryMaxMs)
    }

    async function probeOrder() {
      try {
        await api.trackOrder({ order_id: orderId })
      } catch (error) {
        if (disposed) return
        if (error instanceof ApiError) {
          if (error.status === 401) {
            expireSession()
            return
          }
          if ([400, 403, 404].includes(error.status)) return
        }
      }
      scheduleRetry()
    }

    function connect() {
      if (disposed) return
      const connection = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/events`)
      const startedAt = performance.now()
      source = connection
      connection.addEventListener('order.snapshot', onEvent)
      connection.addEventListener('order.updated', onEvent)
      connection.onerror = () => {
        if (disposed || source !== connection) return
        const rejected = connection.readyState === EventSource.CLOSED
        disconnect()
        if (performance.now() - startedAt >= retryMaxMs) delay = retryMinMs
        // EventSource does not expose the HTTP status. Check fatal failures with the existing order read.
        if (rejected) void probeOrder()
        else scheduleRetry()
      }
    }

    connect()
    return () => {
      disposed = true
      clearTimeout(retry)
      disconnect()
    }
  }, [api, orderId])

  if (updates.length === 0) return null
  return (
    <div>
      <a href={`#order/${orderId}`}>Order {orderId}</a>
      <ul>
        {updates.map(({ status, status_at }) => (
          <li key={eventKey(status, status_at)}>{statusLabels[status]}</li>
        ))}
      </ul>
    </div>
  )
}

function SessionOrders({ orders, api, onSessionExpired }: Omit<OrderNotificationsProps, 'sessionKey'>) {
  const byId = new Map<string, Order>()
  for (const order of orders) {
    const id = order.order_id.toLowerCase()
    if (!byId.has(id)) byId.set(id, order)
  }
  return [...byId].map(([id, order]) => (
    <OrderUpdates key={id} order={order} api={api} onSessionExpired={onSessionExpired} />
  ))
}

export function OrderNotifications({ sessionKey, ...props }: OrderNotificationsProps) {
  return sessionKey === null ? null : <SessionOrders key={sessionKey} {...props} />
}
