import { startDeadline, waitFor } from './deadline.js'
import { parseFallback } from './fallback.js'
import { InvalidIntentError, parseIntent } from './intent.js'
import type { Model } from './model.js'
import {
  approvalAction, assertLeaseActive, cartConstraints, createTurnTools, isChatTurn,
  isCurrentPreview, isHighValue, leaseDurationMs, matchApproval, resolveCartLine, sameCart,
  ToolFailure, toolFailureMessage,
} from './policy.js'
import { PortError } from './ports.js'
import type {
  AuthContext, ChatState, ChatStore, Clock, OpenToolClient, Payloads, PendingApproval, ToolPayloads,
} from './ports.js'
import { runIntentTurn } from './retrieval.js'
import type { SavedRestrictions } from './retrieval.js'
import {
  chatDeadlineMs, createGroqModel, estimateInputTokens, maxCompletionTokens, maxRequestTokens,
  processProviderLimiter, providerDeadlineMs, ProviderError, readProviderConfig, zeroUsage,
} from './provider.js'

type ChatResult = Payloads['ChatResult']
type Cart = Payloads['Cart']
type TurnTools = ReturnType<typeof createTurnTools>
type CartToolName = 'view_cart' | 'search_restaurants' | 'add_to_cart' | 'preview_order'
type CartTools = {
  call<Name extends CartToolName>(name: Name, input: ToolPayloads[Name]['input']): Promise<ToolPayloads[Name]['output']>
}
type Outcome = Pick<ChatResult, 'kind' | 'message'>
  & Partial<Pick<ChatResult, 'cart' | 'preview' | 'order' | 'matches'>>
  & { pending?: PendingApproval }

interface GenieConfig {
  openToolClient: OpenToolClient
  chatStore: ChatStore
  model?: Model
  clock?: Clock
  mode?: ChatResult['mode']
  env?: NodeJS.ProcessEnv
  limiter?: typeof processProviderLimiter
  loadProfile?: (auth: AuthContext) => Promise<SavedRestrictions | null>
}

const defaultRestrictions: SavedRestrictions = { diet: 'any', allergens: [], budget_inr: null }

function refusal(message: string): Outcome {
  return { kind: 'refusal', message }
}

function question(message: string): Outcome {
  return { kind: 'question', message }
}

function showCart(cart: Cart): Outcome {
  return { kind: 'cart', message: 'Check the current cart.', cart }
}

function previewLimitIssue(cart: Cart, limits: Payloads['Constraints']): Outcome | undefined {
  if (limits.max_total_inr !== undefined && cart.total_inr > limits.max_total_inr) {
    return refusal('The cart total is above your budget.')
  }
  if (limits.max_eta_minutes !== undefined && (cart.eta_minutes ?? Infinity) > limits.max_eta_minutes) {
    return refusal('The delivery estimate is above your time limit.')
  }
}

async function previewCart(tools: CartTools, cart: Cart, clock: Clock, limits: Payloads['Constraints']): Promise<Outcome> {
  if (cart.items.length === 0) return question('What do you want to add to the cart?')
  const issue = previewLimitIssue(cart, limits)
  if (issue) return issue
  const preview = await tools.call('preview_order', {})
  if (!sameCart(cart, preview.cart) || !isCurrentPreview(preview, clock())) {
    return refusal('The cart changed or the preview expired. Ask for a new preview.')
  }
  return {
    kind: 'preview',
    message: 'Check the total and confirm the order.',
    cart: preview.cart,
    preview,
    pending: { confirmation_id: preview.confirmation_id, stage: 'first' },
  }
}

async function confirmTurn(
  tools: TurnTools,
  state: ChatState,
  turn: Payloads['ChatTurn'],
  action: NonNullable<ReturnType<typeof approvalAction>>,
  clock: Clock,
): Promise<Outcome> {
  const approval = matchApproval(state, turn, action)
  if (!approval) return refusal('This chat has no matching approval. Ask for a new preview.')
  if (action === 'cancel_preview') return { kind: 'message', message: 'The preview is cancelled.' }
  const { preview, stage } = approval
  if (!isCurrentPreview(preview, clock())) return refusal('The preview expired. Ask for a new preview.')

  const cart = await tools.call('view_cart', {})
  if (!sameCart(cart, preview.cart) || !isCurrentPreview(preview, clock())) {
    return refusal('The cart changed or the preview expired. Ask for a new preview.')
  }
  if (stage === 'first' && isHighValue(preview)) {
    return {
      kind: 'high_value',
      message: 'Check the high total and confirm it in a new turn.',
      cart: preview.cart,
      preview,
      pending: { confirmation_id: preview.confirmation_id, stage: 'high' },
    }
  }
  const order = await tools.call('place_order', {
    confirmation_id: preview.confirmation_id,
    ...(stage === 'high' ? { high_value_ack: true } : {}),
  })
  return { kind: 'order', message: 'Your order is placed.', order }
}

async function handleMessage(
  tools: CartTools,
  model: Model,
  state: ChatState,
  text: string,
  profile: SavedRestrictions,
  clock: Clock,
): Promise<Outcome> {
  const cart = await tools.call('view_cart', {})
  const result = await runIntentTurn({ model, tools }, {
    text,
    profile,
    cart,
    previousMatches: state.last_result?.matches ?? [],
  })
  const { intent, constraints } = result
  const priorCart = state.last_result?.cart
  if (intent.selected_item !== null && priorCart && !sameCart(priorCart, cart)
    && (intent.action === 'swap' || intent.action === 'set_quantity' || intent.action === 'remove')) {
    return { ...question('The cart changed. Which cart item do you want to change?'), cart }
  }
  switch (result.kind) {
    case 'question':
      return { ...question(result.message), matches: result.matches ?? [] }
    case 'refusal':
      return refusal(result.message)
    case 'suggestions':
      return { kind: 'suggestions', message: 'Choose a dish from these results.', matches: result.matches }
    case 'selection': {
      if (result.dish.dish_id === result.replaceDishId) return question('Which different dish do you want instead?')
      const currentLine = cart.items.find((line) => line.dish_id === result.dish.dish_id)
      const quantity = intent.action === 'add' && intent.quantity === null && currentLine
        ? currentLine.quantity
        : result.quantity
      const updated = await tools.call('add_to_cart', {
        dish_id: result.dish.dish_id,
        quantity,
        expected_revision: cart.revision,
        constraints: cartConstraints(intent),
        ...(result.replaceDishId ? { replace_dish_id: result.replaceDishId } : {}),
      })
      if (intent.action === 'swap') return showCart(updated)
      const persisted = await tools.call('view_cart', {})
      if (!sameCart(updated, persisted)) return refusal('The cart changed. Check the cart before you request a preview.')
      return previewCart(tools, persisted, clock, constraints)
    }
    case 'intent':
      if (intent.action === 'view_cart') return showCart(cart)
      if (intent.action === 'cancel_request') {
        return { kind: 'message', message: 'Open the order screen to cancel an order.' }
      }
      if (intent.action === 'preview') {
        if ((intent.diet !== null && intent.diet !== 'any') || intent.allergens?.length) {
          return question('Which dish do you want with these food restrictions?')
        }
        return previewCart(tools, cart, clock, constraints)
      }
      if (intent.action === 'remove' || intent.action === 'set_quantity') {
        const line = resolveCartLine(cart, intent)
        if (!line) return question('Which cart item do you want to change?')
        const quantity = intent.action === 'remove' ? 0 : intent.quantity
        if (quantity === null) return question('What quantity do you want for this item?')
        const updated = await tools.call('add_to_cart', {
          dish_id: line.dish_id,
          quantity,
          expected_revision: cart.revision,
          ...(intent.action === 'remove' ? {} : { constraints: cartConstraints(intent) }),
        })
        return showCart(updated)
      }
      return question('What meal or cart change do you want?')
  }
}

export function createGenie({
  openToolClient, chatStore, model, clock = Date.now, mode, env = process.env,
  limiter = processProviderLimiter, loadProfile,
}: GenieConfig) {
  const provider = readProviderConfig(env)
  const configuredMode = mode ?? provider.mode
  const activeModel = model ?? (provider.apiKey && configuredMode === 'live'
    ? createGroqModel({ apiKey: provider.apiKey, model: provider.model })
    : undefined)
  return {
    async runTurn(auth: AuthContext, turn: Payloads['ChatTurn']): Promise<ChatResult> {
      if (auth.scope === 'commerce') {
        throw new PortError({ code: 'FORBIDDEN', message: 'This session cannot use Genie.', request_id: auth.request_id })
      }
      if (!isChatTurn(turn)) {
        throw new PortError({ code: 'VALIDATION', message: 'Check the chat action and fields.', request_id: auth.request_id })
      }

      const deadline = startDeadline(chatDeadlineMs, 'The chat turn timed out.')
      try {
        return await runClaimedTurn(auth, turn, deadline.signal)
      } finally {
        deadline.stop()
      }
    },
  }

  async function runClaimedTurn(auth: AuthContext, turn: Payloads['ChatTurn'], signal: AbortSignal): Promise<ChatResult> {
    const expiresAt = clock() + leaseDurationMs
    const claiming = chatStore.claim(auth, turn)
    const claim = await waitFor(claiming, signal).catch((error: unknown) => {
      if (signal.aborted) {
        void claiming.then(async (late) => {
          if (late.kind === 'claimed') await chatStore.abandon(late.lease)
        }).catch(() => {})
        throw new PortError({ code: 'UNAVAILABLE', message: 'The chat turn timed out.', request_id: auth.request_id })
      }
      throw error
    })
    if (claim.kind === 'replay') return claim.result
    const { state, lease } = claim
    const assertActive = () => {
      signal.throwIfAborted()
      assertLeaseActive(clock(), expiresAt, auth.request_id)
    }
    const tools = createTurnTools(() => openToolClient(auth), assertActive, signal)
    const action = approvalAction(turn)
    let resultMode: ChatResult['mode'] = action === null ? configuredMode : state.last_result?.mode ?? configuredMode
    let usage = zeroUsage
    const captureUsage: Model = {
      async complete(request) {
        assertActive()
        if (configuredMode === 'degraded') return { value: parseFallback(turn.text ?? ''), usage }
        const deadline = startDeadline(providerDeadlineMs, 'The model request timed out.')
        const modelSignal = AbortSignal.any([signal, deadline.signal])
        try {
          if (!activeModel) throw new ProviderError('The model is not configured.')
          if (configuredMode === 'live') {
            if (estimateInputTokens(request) + maxCompletionTokens > maxRequestTokens) {
              throw new ProviderError('The live model request exceeds its input limit.')
            }
            limiter.take(auth.scope === 'eval' ? 'eval' : 'browser', clock(), provider.limits)
          }
          const response = await waitFor(activeModel.complete({ ...request, signal: modelSignal }), modelSignal)
          assertActive()
          usage = response.usage
          if (configuredMode === 'live') parseIntent(response.value)
          return response
        } catch (error) {
          assertActive()
          if (error instanceof ProviderError) usage = error.usage
          if (configuredMode === 'fixture') {
            throw new PortError({
              code: 'UNAVAILABLE', message: 'The fixture model could not process the message.', request_id: auth.request_id,
            })
          }
          resultMode = 'degraded'
          return { value: parseFallback(turn.text ?? ''), usage }
        } finally {
          deadline.stop()
        }
      },
    }
    try {
      let outcome: Outcome
      let closeFailed = false
      try {
        assertActive()
        if (action !== null) {
          outcome = await confirmTurn(tools, state, turn, action, clock)
        } else {
          const profile = loadProfile ? await waitFor(loadProfile(auth), signal) : defaultRestrictions
          outcome = profile && turn.text !== undefined
            ? await handleMessage(tools, captureUsage, state, turn.text, profile, clock)
            : refusal('Save your profile before you use the cart.')
        }
      } catch (error) {
        if (error instanceof InvalidIntentError) {
          throw new PortError({
            code: 'UNAVAILABLE', message: 'The model could not process the message.', request_id: auth.request_id,
          })
        }
        if (!(error instanceof ToolFailure)) throw error
        outcome = refusal(toolFailureMessage(error))
      } finally {
        try {
          await waitFor(tools.close(), signal)
        } catch {
          closeFailed = true
        }
      }
      if (closeFailed && outcome.kind !== 'order') {
        outcome = refusal('The tool connection ended. Ask to view the current cart or request a new preview.')
      }
      assertActive()
      return await waitFor(chatStore.finish(lease, {
        chat_id: state.chat_id,
        turn_id: turn.turn_id,
        kind: outcome.kind,
        message: resultMode === 'degraded' ? `Degraded mode. ${outcome.message}` : outcome.message,
        mode: resultMode,
        cart: outcome.cart ?? null,
        preview: outcome.preview ?? null,
        order: outcome.order ?? null,
        matches: outcome.matches ?? [],
        trace: tools.trace,
        usage,
      }, outcome.pending ?? null), signal)
    } catch (error) {
      const abandon = chatStore.abandon(lease)
      if (!signal.aborted) {
        await waitFor(abandon, signal).catch(() => {})
      } else {
        void abandon.catch(() => {})
      }
      if (signal.aborted) {
        const placing = tools.trace.some(({ tool }) => tool === 'place_order')
        throw new PortError({
          code: 'UNAVAILABLE',
          message: placing
            ? 'The chat turn timed out. Check the order screen before you request another order.'
            : 'The chat turn timed out. Ask to view the cart or request a new preview.',
          request_id: auth.request_id,
        })
      }
      throw error
    }
  }
}
