import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Payloads } from '../api/payloads'
import { formatPrice, formatTimestamp } from './format'
import styles from '../App.module.css'

const statusLabel: Record<Payloads['OrderStatus'], string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
}

function isTerminal(status: Payloads['OrderStatus'] | undefined) {
  return status === 'DELIVERED' || status === 'CANCELLED'
}

interface OrderProps {
  api: ApiClient
  orderId: string
  onSessionExpired: () => void
}

export function Order({ api, orderId, onSessionExpired }: OrderProps) {
  const [order, setOrder] = useState<Payloads['Order'] | null>(null)
  const [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const [readError, setReadError] = useState('')
  const [cancelError, setCancelError] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const cancelActive = useRef(false)
  const readVersion = useRef(0)
  const terminal = isTerminal(order?.status)
  const canCancel = order?.status === 'PLACED' || order?.status === 'ACCEPTED'

  useEffect(() => {
    if (terminal || cancelling) return
    const version = ++readVersion.current
    let timer: number | undefined

    async function getOrder() {
      if (readVersion.current !== version) return
      try {
        const result = await api.trackOrder({ order_id: orderId })
        if (readVersion.current !== version) return
        setOrder(result)
        setReadError('')
        if (isTerminal(result.status)) return
      } catch (issue) {
        if (readVersion.current !== version) return
        if (issue instanceof ApiError && issue.status === 401) {
          onSessionExpired()
          return
        }
        setReadError(issue instanceof ApiError ? issue.message : 'The order status could not load. Try again.')
        if (issue instanceof ApiError && (issue.status === 403 || issue.status === 404)) {
          setOrder(null)
          return
        }
      } finally {
        if (readVersion.current === version) setLoading(false)
      }
      timer = window.setTimeout(() => void getOrder(), 5000)
    }

    void getOrder()
    return () => {
      readVersion.current++
      window.clearTimeout(timer)
    }
  }, [api, orderId, refresh, terminal, cancelling, onSessionExpired])

  async function cancel() {
    if (!canCancel || cancelActive.current || loading || readError) return
    cancelActive.current = true
    readVersion.current++
    setCancelling(true)
    setCancelError('')
    try {
      setOrder(await api.cancelOrder({ order_id: orderId }))
    } catch (issue) {
      if (issue instanceof ApiError && issue.status === 401) {
        onSessionExpired()
      } else {
        setCancelError(issue instanceof ApiError ? issue.message : 'Cancellation could not be confirmed. Check the order status.')
        setLoading(true)
        setRefresh((value) => value + 1)
      }
    } finally {
      cancelActive.current = false
      setCancelling(false)
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="order-title">
      <h1 id="order-title" tabIndex={-1}>Order receipt</h1>
      {loading && <p role="status">{order ? 'Updating order status…' : 'Loading order…'}</p>}
      {readError && <p role="alert" className={styles.error}>{readError}</p>}
      {cancelError && <p role="alert" className={styles.error}>{cancelError}</p>}
      {!order && !loading && (
        <button type="button" className={styles.primary} onClick={() => {
          setLoading(true)
          setReadError('')
          setRefresh((value) => value + 1)
        }}>Try again</button>
      )}
      {order && (
        <>
          <p className={styles.orderRef}>Order reference <strong>{order.order_id}</strong></p>
          <p role="status" className={styles.orderStatus}>{statusLabel[order.status]}</p>
          <ul className={styles.dishes}>
            {order.items.map((item) => (
              <li key={item.dish_id} className={styles.dish}>
                <span>{item.quantity} × {item.name}</span>
                <strong>{formatPrice(item.quantity * item.unit_price_inr)}</strong>
              </li>
            ))}
          </ul>
          <dl className={styles.totals}>
            <div><dt>Total</dt><dd>{formatPrice(order.total_inr)}</dd></div>
            {order.status !== 'CANCELLED' && (
              <div><dt>Estimated delivery time at placement</dt><dd>{order.eta_minutes} min</dd></div>
            )}
          </dl>
          <h2>Order timeline</h2>
          <ol className={styles.timeline} aria-label="Order timeline">
            {order.timeline.map(({ status, at }) => (
              <li key={status}>
                <strong>{statusLabel[status]}</strong>
                <time dateTime={at}>{formatTimestamp(at)}</time>
              </li>
            ))}
          </ol>
          {canCancel && (
            <button type="button" className={styles.secondary} disabled={cancelling || loading || !!readError}
              onClick={() => void cancel()}>
              {cancelling ? 'Cancelling…' : 'Cancel order'}
            </button>
          )}
        </>
      )}
    </section>
  )
}
