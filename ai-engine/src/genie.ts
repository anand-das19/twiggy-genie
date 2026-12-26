import { startDeadline, waitFor } from './deadline.js'
import { deterministicCommand } from './commands.js'
import type { DeterministicCommand } from './commands.js'
import { parseFallback } from './fallback.js'
import { readActiveRequest } from './active-request.js'
import type { ActiveRequest } from './active-request.js'
import { InvalidIntentError, parseIntent } from './intent.js'
import type { Model } from './model.js'
import type { Intent } from './intent.js'
import {
  approvalAction, assertLeaseActive, cartConstraints, createTurnTools, isChatTurn,
  isCurrentPreview, isHighValue, leaseDurationMs, matchApproval, resolveCartLine, sameCart,
  ToolFailure, toolFailureMessage,
} from './policy.js'
import { PortError } from './ports.js'
import type {
  AuthContext, ChatState, ChatStore, Clock, OpenToolClient, Payloads, PendingApproval, ToolOutput, ToolPayloads,
} from './ports.js'
import { runIntentTurn } from './retrieval.js'
import { mergeRestrictions } from './retrieval.js'
import type { SavedRestrictions } from './retrieval.js'
import { userSelection } from './selection-reference.js'
import {
  chatDeadlineMs, createGroqModel, estimateInputTokens, maxCompletionTokens, maxRequestTokens,
  processProviderLimiter, providerDeadlineMs, ProviderError, readProviderConfig, zeroUsage,
} from './provider.js'

type ChatResult = Payloads['ChatResult']
type Cart = Payloads['Cart']
type TurnTools = ReturnType<typeof createTurnTools>
type CartToolName = 'view_cart' | 'search_restaurants' | 'get_menu' | 'add_to_cart' | 'preview_order' | 'track_order' | 'cancel_order'
type CartTools = {
  call<Name extends CartToolName>(name: Name, input: ToolPayloads[Name]['input']): Promise<ToolOutput<Name>>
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
const noIntent: Intent = {
  action: 'clarify', query: null, quantity: null, selected_item: null, diet: null,
  allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null,
}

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

async function requestCartConflict(
  cart: Cart, intent: Intent, constraints: Payloads['Constraints'],
  getMenu: (input: Payloads['MenuInput']) => Promise<Payloads['MenuResult']>,
): Promise<Outcome | undefined> {
  if (!cart.restaurant_id || !cart.items.length) return undefined
  const query = intent.query?.toLowerCase()
  if (intent.action === 'preview' && query && !cart.items.some(line => line.name.toLowerCase().includes(query))) {
    return question('The requested dish is not in the current cart. Please choose the dish before requesting a preview.')
  }
  if (intent.action === 'preview' && query && intent.quantity !== null
    && cart.items.some(line => line.name.toLowerCase().includes(query) && line.quantity !== intent.quantity)) {
    return question('The cart quantity differs from the active request. Please set the quantity before preview.')
  }
  if (!intent.restaurant && intent.quoted_price_inr == null && intent.spice === null && intent.min_rating === null && intent.diet === null && !intent.allergens?.length) return undefined
  const menu = await getMenu({ restaurant_id: cart.restaurant_id, constraints })
  if (intent.min_rating !== null && menu.restaurant.rating < intent.min_rating) {
    return question('The restaurant no longer meets the requested rating. Please select another restaurant.')
  }
  if (intent.restaurant && menu.restaurant.name.toLowerCase() !== intent.restaurant.toLowerCase()) {
    return question('The cart has a different restaurant. Please choose which item to replace or remove.')
  }
  const invalid = cart.items.some(line => {
    const dish = menu.dishes.find(item => item.dish_id === line.dish_id)
    return !dish || !dish.allowed || dish.unit_price_inr !== line.unit_price_inr
      || (intent.spice !== null && dish.spice_level < intent.spice)
      || (constraints.max_eta_minutes !== undefined && dish.eta_minutes > constraints.max_eta_minutes)
      || (intent.quoted_price_inr != null && dish.name.toLowerCase() === intent.query?.toLowerCase() && dish.unit_price_inr !== intent.quoted_price_inr)
  })
  if (invalid) return question('The current cart does not meet the active request. Please change or remove the conflicting item.')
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
  activeRequest: ActiveRequest | null,
  saveRequest: (request: ActiveRequest) => void,
): Promise<Outcome> {
  const cart = await tools.call('view_cart', {})
  const menus = new Map<string, Promise<Payloads['MenuResult']>>()
  const getMenu = (input: Payloads['MenuInput']) => {
    const key = JSON.stringify(input)
    if (!menus.has(key)) menus.set(key, tools.call('get_menu', input))
    return menus.get(key)!
  }
  if (/^\s*(?:please\s+)?(?:do not|don['’]t|never|maybe|if|unless)\b.*\b(?:add|remove|cancel|place|order|set|increase|decrease|swap)\b/i.test(text)
    || /\b(?:add|put|remove|replace|swap|set|increase|decrease)\b[^.!?]*\b(?:unless|if)\b/i.test(text)
    || /\b(?:add|put|remove|replace|swap|set|increase|decrease)\b.*\b(?:and|then)\s+(?:add|put|remove|replace|swap|set|increase|decrease|cancel|confirm|place)\b/i.test(text)) {
    return question('Please request one cart change at a time. You can include a preview.')
  }
  const command = deterministicCommand(text)
  if (command) {
    if (command.kind === 'clarify') return question(command.message)
    const active = activeRequest?.intent
    const browsing = active?.action === 'search' && active.query
      && !cart.items.some(line => line.name.toLowerCase().includes(active.query!.toLowerCase()))
    const requestIntent = browsing ? { ...noIntent, diet: active.diet, allergens: active.allergens } : active ?? noIntent
    const limits = mergeRestrictions(requestIntent, profile, cart.constraints).constraints
    if (command.kind === 'view_cart') return showCart(cart)
    if (command.kind === 'preview') {
      const conflict = await requestCartConflict(cart, { ...requestIntent, action: 'preview' }, limits, getMenu)
      if (conflict) return conflict
      return previewCart(tools, cart, clock, limits)
    }
    if (command.kind === 'track_order' || command.kind === 'cancel_order') {
      const orderId = command.order_id ?? state.last_result?.order?.order_id ?? null
      if (!orderId) return question('Which order do you want to track or cancel? Give the order ID.')
      const order = await tools.call(command.kind, { order_id: orderId })
      if (command.kind === 'cancel_order') {
        return order.status === 'CANCELLED'
          ? { kind: 'message', message: `Order ${order.order_id} is cancelled.`, order }
          : { kind: 'message', message: `Order ${order.order_id} is ${order.status.toLowerCase().replaceAll('_', ' ')}.`, order }
      }
      return { kind: 'message', message: `Order ${order.order_id} is ${order.status.toLowerCase().replaceAll('_', ' ')}.`, order }
    }

    if (command.kind !== 'quantity') return question('What do you want to change?')
    if (command.quantity < 1 || command.quantity > 20) {
      return refusal('The requested quantity must be from 1 to 20.')
    }
    const reference = userSelection(command.query ?? '')
    const target = reference.position !== null && /^(?:item|option|choice|number|#|\d+(?:st|nd|rd|th)|first|second|third)\s*#?\s*(?:\d+|one|two|three|item|dish)?$/i.test(command.query ?? '')
      ? null : command.query
    const line = !command.query && cart.items.length === 1 ? cart.items[0]
      : resolveCartLine(cart, { ...noIntent, query: target, selected_item: reference.position })
    if (!line || reference.conflict) return question('Which cart item do you want to change? Name the dish if the cart has more than one item.')
    if (reference.position !== null && state.last_result?.cart && !sameCart(state.last_result.cart, cart)) {
      return { ...question('The cart changed. Please choose the item again.'), cart }
    }
    const quantity = command.mode === 'set' ? command.quantity
      : command.mode === 'increase' ? line.quantity + command.quantity : line.quantity - command.quantity
    if (quantity < 0 || quantity > 20) return refusal('The requested quantity must be from 1 to 20.')
    const conflict = await requestCartConflict(cart, { ...requestIntent, action: 'set_quantity', query: line.name, quantity }, limits, getMenu)
    if (conflict) return conflict
    const menu = await getMenu({ restaurant_id: cart.restaurant_id!, constraints: limits })
    const dish = menu.dishes.find(candidate => candidate.dish_id === line.dish_id)
    if (!menu.restaurant.is_open) return refusal('The restaurant is closed. The cart is unchanged.')
    if (!dish || !dish.allowed || dish.unit_price_inr !== line.unit_price_inr) {
      return question('The cart item no longer meets the current catalogue restrictions. Check the cart before changing it.')
    }
    const predictedTotal = cart.total_inr - line.unit_price_inr * line.quantity + line.unit_price_inr * quantity
    if (limits.max_total_inr !== undefined && predictedTotal > limits.max_total_inr) {
      return refusal('The requested quantity would exceed your budget. The cart is unchanged.')
    }
    if (limits.max_eta_minutes !== undefined && dish.eta_minutes > limits.max_eta_minutes) {
      return refusal('The cart item exceeds your delivery time limit. The cart is unchanged.')
    }
    let updated: Cart
    try {
      updated = await tools.call('add_to_cart', {
        dish_id: line.dish_id, quantity, expected_revision: cart.revision, constraints: limits,
      })
    } catch (error) {
      if (!(error instanceof ToolFailure)) throw error
      const current = await tools.call('view_cart', {})
      return { ...refusal(`${toolFailureMessage(error)} ${sameCart(cart, current) ? 'The cart is unchanged.' : 'The current cart is shown.'}`), cart: current }
    }
    if (requestIntent.quantity !== null && requestIntent.query
      && line.name.toLowerCase().includes(requestIntent.query.toLowerCase())) {
      requestIntent.quantity = quantity || null
    }
    if (!command.preview) return showCart(updated)
    try {
      const persisted = await tools.call('view_cart', {})
      if (!sameCart(updated, persisted)) {
        return { ...refusal('The cart changed before the preview. Check the current cart.'), cart: persisted }
      }
      const conflict = await requestCartConflict(persisted, { ...requestIntent, action: 'preview' }, limits, getMenu)
      return { ...(conflict ?? await previewCart(tools, persisted, clock, limits)), cart: persisted }
    } catch (error) {
      if (!(error instanceof ToolFailure)) throw error
      return { ...refusal(`The quantity changed. The preview could not complete. ${toolFailureMessage(error)}`), cart: updated }
    }
  }
  const result = await runIntentTurn({ model, tools }, {
    text,
    profile,
    cart,
    previousMatches: state.last_result?.matches ?? [],
    activeRequest, saveRequest, now: clock(),
    getMenu,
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
      if (intent.action === 'add') {
        const conflict = await requestCartConflict(cart, intent, constraints, getMenu)
        if (conflict) return conflict
      }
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
      if (intent.action === 'swap' && !/\bpreview\b/i.test(text)) return showCart(updated)
      const persisted = await tools.call('view_cart', {})
      if (!sameCart(updated, persisted)) return refusal('The cart changed. Check the cart before you request a preview.')
      const conflict = await requestCartConflict(persisted, intent, constraints, getMenu)
      if (conflict) return conflict
      return previewCart(tools, persisted, clock, constraints)
    }
    case 'intent':
      if (intent.action === 'view_cart') return showCart(cart)
      if (intent.action === 'cancel_request') {
        return { kind: 'message', message: 'Open the order screen to cancel an order.' }
      }
      if (intent.action === 'preview') {
        const conflict = await requestCartConflict(cart, intent, constraints, getMenu)
        if (conflict) return conflict
        return previewCart(tools, cart, clock, constraints)
      }
      if (intent.action === 'remove' || intent.action === 'set_quantity') {
        const line = resolveCartLine(cart, intent)
        if (!line) return question('Which cart item do you want to change?')
        const quantity = intent.action === 'remove' ? 0 : intent.quantity
        if (quantity === null) return question('What quantity do you want for this item?')
        if (intent.action === 'set_quantity') {
          const conflict = await requestCartConflict(cart, intent, constraints, getMenu)
          if (conflict) return conflict
        }
        const updated = await tools.call('add_to_cart', {
          dish_id: line.dish_id,
          quantity,
          expected_revision: cart.revision,
          ...(intent.action === 'remove' ? {} : { constraints: cartConstraints(intent) }),
        })
        if (activeRequest && activeRequest.intent.query && line.name.toLowerCase().includes(activeRequest.intent.query.toLowerCase())) {
          activeRequest.intent.quantity = quantity || null
          if (!quantity) {
            activeRequest.intent.query = null
            activeRequest.intent.restaurant = null
            activeRequest.intent.quoted_price_inr = null
          }
        }
        if (/\bpreview\b/i.test(text)) {
          if (!updated.items.length) return { ...showCart(updated), message: 'The cart is empty. Add a dish before you request a preview.' }
          const persisted = await tools.call('view_cart', {})
          if (!sameCart(updated, persisted)) return { ...refusal('The cart changed. Check the current cart.'), cart: persisted }
          const conflict = await requestCartConflict(persisted, { ...intent, query: null, quoted_price_inr: null }, constraints, getMenu)
          return { ...(conflict ?? await previewCart(tools, persisted, clock, constraints)), cart: persisted }
        }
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
    let activeRequest = readActiveRequest(state.active_request)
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
          if (process.env.AI_DIAGNOSTICS === 'true') {
            console.info(JSON.stringify({ component: 'ai_engine', event: 'provider_failure',
              category: error instanceof ProviderError ? error.category : signal.aborted ? 'timeout' : 'transport_error',
              status: error instanceof ProviderError ? error.status : null }))
          }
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
        if (state.active_request != null && !activeRequest && !/\b(start over|new request|forget that)\b/i.test(turn.text ?? '')) {
          throw new PortError({ code: 'CONFLICT', message: 'The saved request is invalid. Please start over.', request_id: auth.request_id })
        }
        if (action === null && /^\s*(?:start over|new request|forget that)[.!]?\s*$/i.test(turn.text ?? '')) {
          activeRequest = null
          outcome = { kind: 'message', message: 'The active request is cleared. What would you like?' }
        } else if (action !== null) {
          outcome = await confirmTurn(tools, state, turn, action, clock)
        } else {
          const profile = loadProfile ? await waitFor(loadProfile(auth), signal) : defaultRestrictions
          outcome = profile && turn.text !== undefined
            ? await handleMessage(tools, captureUsage, state, turn.text, profile, clock, activeRequest, (request) => { activeRequest = request })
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
      if (action !== null && activeRequest && (action === 'cancel_preview' || !outcome.pending)) {
        activeRequest.options = []
        activeRequest.selection_expires_at = null
      }
      if (outcome.order?.status === 'CANCELLED') activeRequest = null
      if (resultMode === 'degraded' && outcome.kind === 'question') {
        outcome.message = 'Genie could not extract this request. Please give the dish, restaurant, and quantity in one short message. Your active limits still apply.'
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
      }, outcome.pending ?? null, outcome.kind === 'order' ? null : activeRequest), signal)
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
