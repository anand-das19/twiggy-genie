import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Payloads } from '../api/payloads'
import { formatPrice, formatTimestamp } from './format'
import { MealTimePanel } from './MealTimePanel'
import { OrderNotifications } from './OrderNotifications'
import { appendVoiceTranscript } from '../voice/appendVoiceTranscript'
import { VoiceInput, type VoiceInputError } from '../voice/VoiceInput'
import { VoicePlayback } from '../voice/VoicePlayback'
import ui from '../App.module.css'
import styles from './Genie.module.css'

type ChatTurn = Payloads['ChatTurn']
type ChatResult = Payloads['ChatResult']
type ConfirmationAction = Exclude<ChatTurn['action'], 'message'>

const actionLabel: Record<ConfirmationAction, string> = {
  confirm: 'Confirm order',
  confirm_high: 'Confirm high-value order',
  cancel_preview: 'Cancel preview',
}

const resultTitle: Record<ChatResult['kind'], string> = {
  question: 'Genie question',
  suggestions: 'Suggestions',
  cart: 'Cart updated',
  preview: 'Order preview',
  high_value: 'Second confirmation',
  order: 'Order receipt',
  refusal: 'Request declined',
  message: 'Genie',
}

function TurnRequest({ turn }: { turn: ChatTurn }) {
  return (
    <p className={styles.userMessage}>
      <strong>You</strong>
      {turn.action === 'message' ? turn.text : actionLabel[turn.action]}
    </p>
  )
}

function CartDetails({ cart }: { cart: Payloads['Cart'] }) {
  return (
    <>
      {cart.items.length === 0 ? <p>Your cart is empty.</p> : (
        <ul className={styles.detailList}>
          {cart.items.map((item) => (
            <li key={item.dish_id}>
              <span>{item.quantity} × {item.name}</span>
              <strong>{formatPrice(item.quantity * item.unit_price_inr)}</strong>
            </li>
          ))}
        </ul>
      )}
      <p><strong>Total {formatPrice(cart.total_inr)}</strong>
        {cart.eta_minutes !== null && <> · {cart.eta_minutes} min estimated</>}
      </p>
      {cart.warnings.length > 0 && <ul>{cart.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
    </>
  )
}

const messageMaxLength = 600
const handleVoiceError = (_code: VoiceInputError) => {
  // VoiceInput displays the error.
}

function TurnResult({ result, voiceActive }: { result: ChatResult; voiceActive: boolean }) {
  const { cart, preview, order, matches } = result
  return (
    <article className={styles.reply}>
      <h2>{resultTitle[result.kind]}</h2>
      <p>{result.message}</p>
      {voiceActive && <VoicePlayback text={result.message} />}
      {matches.length > 0 && (
        <ul className={styles.matches} aria-label="Restaurant results">
          {matches.map(({ restaurant, eta_minutes, dishes }) => (
            <li key={restaurant.restaurant_id}>
              <strong>{restaurant.name}</strong>
              <p>{restaurant.cuisine} · {eta_minutes} min estimated</p>
              <ul className={styles.detailList}>
                {dishes.map((dish) => (
                  <li key={dish.dish_id}>
                    <span>{dish.name}</span>
                    <strong>{formatPrice(dish.unit_price_inr)}</strong>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {preview ? (
        <>
          <CartDetails cart={preview.cart} />
          <p className={ui.muted}>Preview valid until{' '}
            <time dateTime={preview.expires_at}>{formatTimestamp(preview.expires_at)}</time>.
          </p>
        </>
      ) : cart && (!order || cart.items.length > 0) && <CartDetails cart={cart} />}
      {order && (
        <>
          <ul className={styles.detailList}>
            {order.items.map((item) => (
              <li key={item.dish_id}>
                <span>{item.quantity} × {item.name}</span>
                <strong>{formatPrice(item.quantity * item.unit_price_inr)}</strong>
              </li>
            ))}
          </ul>
          <p><strong>Total {formatPrice(order.total_inr)}</strong> · {order.eta_minutes} min estimated</p>
          <a href={`#order/${order.order_id}`}>View order receipt</a>
        </>
      )}
    </article>
  )
}

interface TokenPanelProps {
  api: ApiClient
  onSessionExpired: () => void
}

function TokenPanel({ api, onSessionExpired, onClose }: TokenPanelProps & { onClose: () => void }) {
  const [token, setToken] = useState<Payloads['Token'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const title = useRef<HTMLHeadingElement>(null)
  const tokenField = useRef<HTMLInputElement>(null)
  const active = useRef(false)
  const requesting = useRef(false)

  useEffect(() => {
    active.current = true
    title.current?.focus()
    return () => { active.current = false }
  }, [])

  useEffect(() => {
    if (token) tokenField.current?.focus()
  }, [token])

  async function issueToken() {
    if (requesting.current) return
    requesting.current = true
    setBusy(true)
    setError('')
    try {
      const result = await api.mcpToken()
      if (active.current) setToken(result)
    } catch (issue) {
      if (!active.current) return
      if (issue instanceof ApiError && issue.status === 401) onSessionExpired()
      else setError(issue instanceof ApiError ? issue.message : 'The token request failed. Try again.')
    } finally {
      requesting.current = false
      if (active.current) setBusy(false)
    }
  }

  return (
    <section id="mcp-connection" className={styles.connection} aria-labelledby="mcp-title">
      <h2 id="mcp-title" ref={title} tabIndex={-1}>MCP connection</h2>
      <p>Use the token in your external MCP client. Keep it private.</p>
      {error && <p role="alert" className={ui.error}>{error}</p>}
      {token ? (
        <>
          <label className={ui.field}>
            MCP access token
            <input ref={tokenField} value={token.access_token} readOnly autoComplete="off" spellCheck={false} />
          </label>
          <p>Expires <time dateTime={token.expires_at}>{formatTimestamp(token.expires_at)}</time>.</p>
        </>
      ) : (
        <button type="button" className={ui.primary} disabled={busy} onClick={() => void issueToken()}>
          {busy ? 'Requesting token…' : 'Generate token'}
        </button>
      )}
      <button type="button" className={ui.secondary} onClick={onClose}>Close connection</button>
    </section>
  )
}

function Connection({ api, onSessionExpired }: TokenPanelProps) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <>
      <button type="button" className={ui.secondary} ref={trigger}
        aria-expanded={open} aria-controls={open ? 'mcp-connection' : undefined}
        onClick={() => open ? close() : setOpen(true)}>MCP connection</button>
      {open && <TokenPanel api={api} onSessionExpired={onSessionExpired} onClose={close} />}
    </>
  )
}

interface GenieProps {
  api: ApiClient
  active: boolean
  mealTimeProfileKey: string
  orderEventsSessionKey: number | null
  onSessionExpired: () => void
  onOrder: (order: Payloads['Order']) => void
}

export function Genie({ api, active, mealTimeProfileKey, orderEventsSessionKey, onSessionExpired, onOrder }: GenieProps) {
  const [chatId, setChatId] = useState<string | null>(null)
  const [turns, setTurns] = useState<{ request: ChatTurn; result: ChatResult }[]>([])
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState<ChatTurn | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [recoveredCart, setRecoveredCart] = useState<Payloads['Cart'] | null>(null)
  const [approval, setApproval] = useState<{ id: string; action: 'confirm' | 'confirm_high' } | null>(null)
  const inFlight = useRef(false)
  const messageInput = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLDivElement>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const latest = turns.at(-1)?.result
  const trackedOrders = turns.flatMap(({ result }) => result.order ? [result.order] : [])

  useEffect(() => {
    if (!active || sending || (!latest && !error)) return
    if (pending) retry.current?.focus()
    else if (approval) confirmation.current?.focus()
    else messageInput.current?.focus()
  }, [active, sending, latest, error, pending, approval])

  async function send(turn: ChatTurn) {
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setPending(turn)
    setError('')
    setApproval(null)
    setRecoveredCart(null)
    try {
      const result = await api.chatTurn(turn)
      setChatId(result.chat_id)
      setTurns((history) => [...history, { request: turn, result }])
      setPending(null)
      if (result.preview && (result.kind === 'preview' || result.kind === 'high_value')) {
        setApproval({
          id: result.preview.confirmation_id,
          action: result.kind === 'high_value' ? 'confirm_high' : 'confirm',
        })
      }
      if (result.order) onOrder(result.order)
    } catch (issue) {
      if (issue instanceof ApiError && issue.status === 401) {
        onSessionExpired()
      } else if (!(issue instanceof ApiError) || issue.status < 400 || issue.status >= 500 ||
                 issue.status === 408 || issue.status === 429) {
        setError('Genie could not return a reply. Retry the same action.')
      } else {
        setPending(null)
        setError(issue.message)
        if (turn.text) setDraft(turn.text)
        if (issue.status === 409 || turn.confirmation_id) {
          try {
            setRecoveredCart(await api.viewCart())
          } catch (cartIssue) {
            if (cartIssue instanceof ApiError && cartIssue.status === 401) onSessionExpired()
            else setError(`${issue.message} The cart could not reload. Open the cart to try again.`)
          }
        }
      }
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  function submitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || pending || inFlight.current) return
    setDraft('')
    void send({ turn_id: crypto.randomUUID(), action: 'message', text, ...(chatId ? { chat_id: chatId } : {}) })
  }

  function confirm(action: ConfirmationAction) {
    if (!approval || !chatId || pending || inFlight.current) return
    void send({
      turn_id: crypto.randomUUID(),
      action,
      chat_id: chatId,
      confirmation_id: approval.id,
    })
  }

  return (
    <section className={`${ui.panel} ${styles.genie}`} aria-labelledby="genie-title" hidden={!active}>
      <div className={styles.header}>
        <h1 id="genie-title" tabIndex={-1}>Genie chat</h1>
        {active && <Connection api={api} onSessionExpired={onSessionExpired} />}
      </div>
      {latest?.mode === 'degraded' && (
        <p role="status" className={styles.notice}>
          Genie can handle simple requests right now. <a href="#catalog">Browse restaurants</a> or <a href="#cart">open your cart</a>.
        </p>
      )}
      {turns.length === 0 && !pending && (
        <p className={ui.muted}>Use a demo request, such as “Get me a dosa under 400 rupees.”</p>
      )}
      {active && (
        <MealTimePanel
          key={mealTimeProfileKey}
          selectionDisabled={pending !== null || approval !== null || draft.trim().length > 0}
          onSelect={(dish, restaurant) => {
            if (pending || approval || inFlight.current || draft.trim()) return
            setDraft(`Add one ${dish.name} from ${restaurant.name} for ₹${dish.unit_price_inr}`)
            messageInput.current?.focus()
          }}
        />
      )}
      <div role="log" aria-label="Chat messages" className={styles.log}>
        {turns.map(({ request, result }) => (
          <div className={styles.exchange} key={request.turn_id}>
            <TurnRequest turn={request} />
            <TurnResult result={result} voiceActive={active} />
          </div>
        ))}
        {pending && <TurnRequest turn={pending} />}
        <OrderNotifications sessionKey={orderEventsSessionKey} orders={trackedOrders} api={api}
          onSessionExpired={onSessionExpired} />
      </div>
      {sending && <p role="status" className={ui.muted}>Genie is responding…</p>}
      {error && <p role="alert" className={ui.error}>{error}</p>}
      {recoveredCart && (
        <section className={styles.reply} aria-label="Current cart">
          <h2>Current cart</h2>
          <CartDetails cart={recoveredCart} />
          <p>Ask Genie for a new preview to continue.</p>
        </section>
      )}
      {pending && !sending && (
        <button type="button" className={ui.primary} ref={retry}
          onClick={() => void send(pending)}>Retry action</button>
      )}
      {approval && !pending && (
        <div className={ui.actions} role="group" aria-label="Order confirmation" ref={confirmation} tabIndex={-1}>
          <button type="button" className={ui.primary} onClick={() => confirm(approval.action)}>
            {actionLabel[approval.action]}
          </button>
          <button type="button" className={ui.secondary} onClick={() => confirm('cancel_preview')}>Cancel preview</button>
        </div>
      )}
      <form className={ui.search} onSubmit={submitMessage}>
        <label className={ui.field}>
          Message to Genie
          <input id="genie-message" ref={messageInput} value={draft} maxLength={messageMaxLength} required
            autoComplete="off" disabled={pending !== null}
            onChange={(event) => setDraft(event.target.value)} />
        </label>
        {active && pending === null && (
          <VoiceInput
            onTranscript={(text) => setDraft((current) => appendVoiceTranscript(current, text, messageMaxLength))}
            onError={handleVoiceError}
          />
        )}
        <button type="submit" className={ui.primary} disabled={pending !== null || !draft.trim()}>Send</button>
      </form>
    </section>
  )
}
