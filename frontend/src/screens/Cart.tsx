import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Payloads } from '../api/payloads'
import { formatPrice, formatTimestamp } from './format'
import styles from '../App.module.css'

interface CartProps {
  api: ApiClient
  onSessionExpired: () => void
  onPlaced: (order: Payloads['Order']) => void
}

type Request = 'load' | 'edit' | 'preview' | 'place'

function CartTotals({ cart }: { cart: Payloads['Cart'] }) {
  return (
    <>
      <dl className={styles.totals}>
        <div><dt>Total</dt><dd>{formatPrice(cart.total_inr)}</dd></div>
        <div>
          <dt>Estimated delivery time</dt>
          <dd>{cart.eta_minutes === null ? 'Unavailable' : `${cart.eta_minutes} min`}</dd>
        </div>
      </dl>
      {cart.warnings.length > 0 && (
        <ul className={styles.warnings}>
          {cart.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
        </ul>
      )}
    </>
  )
}

export function Cart({ api, onSessionExpired, onPlaced }: CartProps) {
  const [cart, setCart] = useState<Payloads['Cart'] | null>(null)
  const [preview, setPreview] = useState<Payloads['Preview'] | null>(null)
  const [highApproved, setHighApproved] = useState(false)
  const [pending, setPending] = useState<Request | null>('load')
  const [error, setError] = useState('')
  const requestActive = useRef(false)
  const mounted = useRef(false)
  const cartHeading = useRef<HTMLHeadingElement>(null)
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const highTotal = preview && (preview.high_value || preview.cart.total_inr > 2000)

  useEffect(() => {
    let active = true
    mounted.current = true
    api.viewCart().then((result) => {
      if (active) setCart(result)
    }).catch((issue: unknown) => {
      if (!active) return
      if (issue instanceof ApiError && issue.status === 401) onSessionExpired()
      else setError(issue instanceof ApiError ? issue.message : 'The cart could not load. Try again.')
    }).finally(() => {
      if (active) setPending(null)
    })
    return () => {
      active = false
      mounted.current = false
    }
  }, [api, onSessionExpired])

  useEffect(() => {
    if (preview) reviewHeading.current?.focus()
    else cartHeading.current?.focus()
  }, [preview, highApproved])

  function clearPreview() {
    setPreview(null)
    setHighApproved(false)
  }

  async function run(request: Request, action: () => Promise<void>, fallback: string) {
    if (pending || requestActive.current) return
    requestActive.current = true
    setPending(request)
    setError('')
    try {
      await action()
    } catch (issue) {
      if (!mounted.current) return
      if (issue instanceof ApiError && issue.status === 401) {
        onSessionExpired()
        return
      }
      setError(issue instanceof ApiError ? issue.message : fallback)
      if (issue instanceof ApiError && (issue.status === 409 || (request === 'place' && issue.status === 404))) {
        clearPreview()
        try {
          setCart(await api.viewCart())
        } catch (refreshIssue) {
          setCart(null)
          if (refreshIssue instanceof ApiError && refreshIssue.status === 401) onSessionExpired()
          else setError('The cart could not reload. Try again.')
        }
      }
    } finally {
      requestActive.current = false
      if (mounted.current) setPending(null)
    }
  }

  function edit(dishId: string, quantity: number) {
    if (!cart) return
    void run('edit', async () => {
      const updated = await api.editCart({ dish_id: dishId, quantity, expected_revision: cart.revision })
      setCart(updated)
      clearPreview()
    }, 'The cart update failed. Try again.')
  }

  function updateQuantity(event: FormEvent<HTMLFormElement>, dishId: string) {
    event.preventDefault()
    const quantity = Number(new FormData(event.currentTarget).get('quantity'))
    if (Number.isInteger(quantity) && quantity >= 1 && quantity <= 20) edit(dishId, quantity)
  }

  function review() {
    void run('preview', async () => {
      const next = await api.previewOrder()
      setCart(next.cart)
      setHighApproved(false)
      setPreview(next)
    }, 'The order preview could not load. Try again.')
  }

  function place() {
    if (!preview || pending || (highTotal && !highApproved)) return
    void run('place', async () => {
      const order = await api.placeOrder({
        confirmation_id: preview.confirmation_id,
        ...(highTotal ? { high_value_ack: true } : {}),
      })
      onPlaced(order)
    }, 'The order response could not load. Confirm again to check the same order.')
  }

  return (
    <section className={styles.panel} aria-labelledby="cart-title">
      <h1 id="cart-title" tabIndex={-1} ref={cartHeading}>Your cart</h1>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {pending === 'load' && <p role="status">Loading cart…</p>}
      {pending === 'edit' && <p role="status">Updating cart…</p>}
      {!cart && !pending && (
        <button
          type="button"
          className={styles.primary}
          onClick={() => void run('load', async () => setCart(await api.viewCart()), 'The cart could not load. Try again.')}
        >
          Try again
        </button>
      )}
      {cart && !preview && (
        cart.items.length === 0 ? (
          <>
            <p className={styles.muted}>Your cart is empty.</p>
            <a href="#catalog">Browse restaurants</a>
          </>
        ) : (
          <>
            <ul className={styles.dishes}>
              {cart.items.map((item) => (
                <li key={`${item.dish_id}-${cart.revision}`} className={styles.cartLine}>
                  <div>
                    <h2>{item.name}</h2>
                    <p className={styles.muted}>{formatPrice(item.unit_price_inr)} each</p>
                  </div>
                  <form className={styles.quantity} onSubmit={(event) => updateQuantity(event, item.dish_id)}>
                    <label className={styles.field}>
                      <span>Quantity<span className={styles.srOnly}> for {item.name}</span></span>
                      <input name="quantity" type="number" min={1} max={20} step={1}
                        defaultValue={item.quantity} disabled={pending !== null} required />
                    </label>
                    <button type="submit" className={styles.secondary} disabled={pending !== null}
                      aria-label={`Update quantity for ${item.name}`}>Update</button>
                    <button type="button" className={styles.textButton} disabled={pending !== null}
                      aria-label={`Remove ${item.name}`} onClick={() => edit(item.dish_id, 0)}>Remove</button>
                  </form>
                </li>
              ))}
            </ul>
            <CartTotals cart={cart} />
            <button type="button" className={styles.primary} disabled={pending !== null} onClick={review}>
              {pending === 'preview' ? 'Loading preview…' : 'Review order'}
            </button>
          </>
        )
      )}
      {preview && (
        <section className={styles.review} aria-labelledby="review-title">
          <h2 id="review-title" tabIndex={-1} ref={reviewHeading}>
            {highApproved ? 'Confirm high-value order' : 'Order preview'}
          </h2>
          <ul className={styles.dishes}>
            {preview.cart.items.map((item) => (
              <li key={item.dish_id} className={styles.dish}>
                <span>{item.quantity} × {item.name}</span>
                <strong>{formatPrice(item.quantity * item.unit_price_inr)}</strong>
              </li>
            ))}
          </ul>
          <CartTotals cart={preview.cart} />
          <p className={styles.muted}>Preview valid until <time dateTime={preview.expires_at}>
            {formatTimestamp(preview.expires_at)}
          </time>.</p>
          {highTotal && <p className={styles.blocked}>Orders above {formatPrice(2000)} require a second confirmation.</p>}
          <div className={styles.actions}>
            {highTotal && !highApproved ? (
              <button key="continue" type="button" className={styles.primary} disabled={pending !== null}
                onClick={() => setHighApproved(true)}>Continue to confirmation</button>
            ) : (
              <button key="place" type="button" className={styles.primary} disabled={pending !== null} onClick={place}>
                {pending === 'place' ? 'Placing order…' : highApproved ? 'Place high-value order' : 'Place order'}
              </button>
            )}
            <button type="button" className={styles.secondary} disabled={pending !== null} onClick={() => {
              clearPreview()
              setCart(null)
              void run('load', async () => setCart(await api.viewCart()), 'The cart could not reload. Try again.')
            }}>Back to cart</button>
          </div>
        </section>
      )}
    </section>
  )
}
