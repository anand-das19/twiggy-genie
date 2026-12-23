import examples from '../../../contracts/fixtures.json'
import { ApiError } from './client'
import type { ApiClient } from './client'
import type { Payloads } from './payloads'

// The contract tests validate these JSON examples against their named schemas.
const fixtures = examples as Pick<Payloads, keyof typeof examples>
const { restaurant, dishes: [dish] } = fixtures.MenuResult

function fail(status: number, code: Payloads['Error']['error']['code'], message: string): never {
  throw new ApiError(status, code, message, 'fixture-request')
}

function emptyCart(revision = 0): Payloads['Cart'] {
  return { revision, restaurant_id: null, items: [], total_inr: 0, eta_minutes: null, constraints: {}, warnings: [] }
}

function newAccount(userId: string, password: string, profile: Payloads['Profile'] | null = null) {
  return {
    userId, password, profile, profileRevision: 0, cart: emptyCart(),
    preview: null as { value: Payloads['Preview']; profileRevision: number } | null,
    orders: new Map<string, Payloads['Order']>(),
    receipts: new Map<string, string>(),
    chatId: null as string | null,
    chatPreviewId: null as string | null,
    waitingForHigh: false,
    turns: new Map<string, { input: Payloads['ChatTurn']; result: Payloads['ChatResult'] }>(),
  }
}

function clearChatPreview(user: ReturnType<typeof newAccount>) {
  if (user.preview?.value.confirmation_id === user.chatPreviewId) user.preview = null
  user.chatPreviewId = null
  user.waitingForHigh = false
}

function mergeConstraints(a: Payloads['Constraints'], b: Payloads['Constraints'] = {}): Payloads['Constraints'] {
  const dietRank = { any: 0, nonveg: 0, egg: 1, eggetarian: 1, veg: 2, jain: 3 }
  const diet = dietRank[a.diet ?? 'any'] > dietRank[b.diet ?? 'any'] ? a.diet : b.diet ?? a.diet
  const allergens = [...new Set([...(a.exclude_allergens ?? []), ...(b.exclude_allergens ?? [])])]
  const total = Math.min(a.max_total_inr ?? Infinity, b.max_total_inr ?? Infinity)
  const eta = Math.min(a.max_eta_minutes ?? Infinity, b.max_eta_minutes ?? Infinity)
  return {
    ...(diet === undefined ? {} : { diet }),
    ...(allergens.length === 0 ? {} : { exclude_allergens: allergens }),
    ...(total === Infinity ? {} : { max_total_inr: total }),
    ...(eta === Infinity ? {} : { max_eta_minutes: eta }),
  }
}

function blockedReason(
  profile: Payloads['Profile'],
  constraints: Payloads['Constraints'] = {},
  place = restaurant,
  item = dish,
): Payloads['Dish']['blocked_reason'] {
  if (!place.is_open) return 'RESTAURANT_CLOSED'
  if ([profile.diet, constraints.diet].some((diet) =>
    (diet === 'jain' && (!item.jain_friendly || item.veg_type !== 'veg')) ||
    (diet === 'veg' && item.veg_type !== 'veg') ||
    ((diet === 'egg' || diet === 'eggetarian') && item.veg_type === 'nonveg')
  )) return 'DIET_BLOCKED'
  if (item.allergens === null) return 'UNKNOWN_FOOD_DATA'
  if (item.allergens.some((value) => profile.allergens.includes(value) || constraints.exclude_allergens?.includes(value))) {
    return 'ALLERGEN_BLOCKED'
  }
  return null
}

export function createFixtureClient(
  now: () => number = Date.now,
  readMenu: () => Payloads['MenuResult'] = () => fixtures.MenuResult,
): ApiClient {
  const demoAccount = newAccount(fixtures.Account.user_id, fixtures.Credentials.password, fixtures.ProfileResult.profile)
  const accounts = new Map([[fixtures.Credentials.email, demoAccount]])
  let session: ReturnType<typeof newAccount> | null = null

  function account() {
    return session ?? fail(401, 'UNAUTHENTICATED', 'Sign in to continue.')
  }

  function savedProfile(user = account()) {
    return user.profile ?? fail(422, 'PROFILE_REQUIRED', 'Save a profile to continue.')
  }

  function checkCart(user: ReturnType<typeof newAccount>, cart: Payloads['Cart']) {
    const profile = savedProfile(user)
    if (cart.items.length === 0) fail(409, 'EMPTY_CART', 'The cart is empty.')
    if (profile.city !== restaurant.city) fail(404, 'NOT_FOUND', 'The dish is unavailable in this city.')
    const reason = blockedReason(profile, cart.constraints)
    if (reason) fail(reason === 'RESTAURANT_CLOSED' ? 409 : 422, reason, 'The dish is unavailable.')
    if (cart.total_inr > Math.min(profile.budget_inr ?? Infinity, cart.constraints.max_total_inr ?? Infinity)) {
      fail(422, 'BUDGET_EXCEEDED', 'The cart total is above the budget.')
    }
    if (cart.eta_minutes !== null && cart.eta_minutes > (cart.constraints.max_eta_minutes ?? Infinity)) {
      fail(422, 'ETA_EXCEEDED', 'The estimated delivery time is above the limit.')
    }
  }

  function editCart(user: ReturnType<typeof newAccount>, input: Payloads['CartEdit']): Payloads['Cart'] {
    savedProfile(user)
    const current = user.cart
    if (input.expected_revision !== undefined && input.expected_revision !== current.revision) {
      fail(409, 'STALE_CART', 'The cart changed. Read the current cart.')
    }
    if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > 20 || input.replace_dish_id) {
      fail(400, 'VALIDATION', 'The cart edit is invalid for this fixture.')
    }
    if (input.dish_id !== dish.dish_id) fail(404, 'NOT_FOUND', 'The dish is unavailable.')
    if (input.quantity === 0) {
      user.cart = current.items.length === 0 ? current : emptyCart(current.revision + 1)
    } else {
      const next: Payloads['Cart'] = {
        ...fixtures.Cart,
        revision: current.revision + 1,
        items: [{ ...fixtures.Cart.items[0], quantity: input.quantity }],
        total_inr: input.quantity * dish.unit_price_inr,
        constraints: mergeConstraints(current.constraints, input.constraints),
      }
      checkCart(user, next)
      user.cart = next
    }
    return structuredClone(user.cart)
  }

  function previewOrder(user: ReturnType<typeof newAccount>): Payloads['Preview'] {
    checkCart(user, user.cart)
    const value = {
      ...fixtures.Preview,
      confirmation_id: crypto.randomUUID(),
      expires_at: new Date(now() + 5 * 60_000).toISOString(),
      high_value: user.cart.total_inr > 2000,
      cart: structuredClone(user.cart),
    }
    user.preview = { value, profileRevision: user.profileRevision }
    return structuredClone(value)
  }

  function activePreview(user: ReturnType<typeof newAccount>, confirmationId: string) {
    const preview = user.preview
    if (!preview || preview.value.confirmation_id !== confirmationId) {
      fail(404, 'NOT_FOUND', 'The confirmation is unavailable.')
    }
    if (preview.value.cart.revision !== user.cart.revision || preview.profileRevision !== user.profileRevision) {
      fail(409, 'STALE_CART', 'The cart or profile changed. Make a new preview.')
    }
    if (Date.parse(preview.value.expires_at) <= now()) {
      fail(409, 'CONFIRMATION_EXPIRED', 'The confirmation expired.')
    }
    return preview.value
  }

  function readOrder(user: ReturnType<typeof newAccount>, id: string): Payloads['Order'] {
    const order = user.orders.get(id) ?? fail(404, 'NOT_FOUND', 'The order is unavailable.')
    const result = structuredClone(order)
    if (result.status === 'CANCELLED') return result

    const placed = Date.parse(order.placed_at)
    const milestones = [
      [15, 'ACCEPTED'], [30, 'PREPARING'], [90, 'OUT_FOR_DELIVERY'], [150, 'DELIVERED'],
    ] as const
    for (const [seconds, status] of milestones) {
      const time = placed + seconds * 1000
      if (now() >= time) {
        result.status = status
        result.timeline.push({ status, at: new Date(time).toISOString() })
      }
    }
    return result
  }

  function placeOrder(user: ReturnType<typeof newAccount>, input: Payloads['Place']): Payloads['Order'] {
    const receipt = user.receipts.get(input.confirmation_id)
    if (receipt) return readOrder(user, receipt)

    const preview = activePreview(user, input.confirmation_id)
    if (preview.high_value && input.high_value_ack !== true) {
      fail(409, 'HIGH_VALUE_ACK_REQUIRED', 'Confirm the high total to continue.')
    }
    const placed_at = new Date(now()).toISOString()
    const order: Payloads['Order'] = {
      ...fixtures.Order,
      order_id: crypto.randomUUID(),
      items: structuredClone(preview.cart.items),
      total_inr: preview.cart.total_inr,
      placed_at,
      timeline: [{ status: 'PLACED', at: placed_at }],
    }
    user.orders.set(order.order_id, order)
    user.receipts.set(input.confirmation_id, order.order_id)
    user.preview = null
    user.cart = emptyCart(user.cart.revision + 1)
    return structuredClone(order)
  }

  return {
    async signup({ email, password }) {
      const key = email.toLowerCase()
      if (accounts.has(key)) fail(409, 'CONFLICT', 'An account already uses this email address.')
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key) || key.length > 254 || password.length < 12 || password.length > 128) {
        fail(400, 'VALIDATION', 'Enter an email address and a password with 12 to 128 characters.')
      }
      session = newAccount(crypto.randomUUID(), password)
      accounts.set(key, session)
      return { user_id: session.userId }
    },
    async login({ email, password }) {
      const user = accounts.get(email.toLowerCase())
      if (!user || user.password !== password) fail(401, 'UNAUTHENTICATED', 'The email address or password is incorrect.')
      session = user
      return { user_id: user.userId }
    },
    async logout() {
      account()
      session = null
    },
    async mcpToken() {
      account()
      return { ...fixtures.Token, expires_at: new Date(now() + 60 * 60_000).toISOString() }
    },
    async getProfile() {
      return { profile: structuredClone(account().profile) }
    },
    async putProfile(input) {
      const user = account()
      user.profile = structuredClone(input)
      user.profileRevision++
      return { profile: structuredClone(user.profile) }
    },
    async searchRestaurants(input) {
      const profile = savedProfile()
      const menu = readMenu()
      const { restaurant: place } = menu
      const query = input.query?.toLowerCase() ?? ''
      if (
        profile.city !== place.city || !place.is_open || place.rating < (input.min_rating ?? 0) ||
        (input.cuisine && !place.cuisine.toLowerCase().includes(input.cuisine.toLowerCase()))
      ) return { matches: [] }

      const exact = (item: Payloads['Dish']) => Number(item.name.toLowerCase() === query)
      const etaLimit = Math.min(input.max_eta ?? Infinity, input.constraints?.max_eta_minutes ?? Infinity)
      const budget = Math.min(profile.budget_inr ?? Infinity, input.constraints?.max_total_inr ?? Infinity)
      const dishes = menu.dishes.filter((item) =>
        [place.name, item.name].some((name) => name.toLowerCase().includes(query)) &&
        (!input.veg || item.veg_type === 'veg') &&
        !blockedReason(profile, input.constraints, place, item) &&
        item.spice_level >= (input.spice ?? 0) &&
        item.unit_price_inr <= (input.max_price ?? Infinity) &&
        item.eta_minutes <= etaLimit &&
        item.unit_price_inr * (input.quantity ?? 1) <= budget
      ).sort((a, b) => exact(b) - exact(a) || b.rating - a.rating ||
        a.eta_minutes - b.eta_minutes || a.dish_id.localeCompare(b.dish_id))
        .slice(0, 5)
        .map((item) => ({ ...item, allowed: true, blocked_reason: null }))

      return dishes.length
        ? { matches: [structuredClone({ restaurant: place, dishes, eta_minutes: dishes[0].eta_minutes })] }
        : { matches: [] }
    },
    async getMenu(input) {
      const profile = savedProfile()
      const { restaurant: place, dishes } = readMenu()
      if (input.restaurant_id !== place.restaurant_id || profile.city !== place.city) {
        fail(404, 'NOT_FOUND', 'The restaurant is unavailable.')
      }
      return structuredClone({
        restaurant: place,
        dishes: dishes.map((item) => {
          const blocked_reason = blockedReason(profile, input.constraints, place, item)
          return { ...item, allowed: blocked_reason === null, blocked_reason }
        }),
      })
    },
    async viewCart() {
      return structuredClone(account().cart)
    },
    async editCart(input) {
      return editCart(account(), input)
    },
    async previewOrder() {
      return previewOrder(account())
    },
    async placeOrder(input) {
      return placeOrder(account(), input)
    },
    async trackOrder({ order_id }) {
      return readOrder(account(), order_id)
    },
    async cancelOrder({ order_id }) {
      const user = account()
      const order = readOrder(user, order_id)
      if (order.status === 'CANCELLED') return order
      if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
        fail(409, 'ORDER_LOCKED', 'The order can no longer be cancelled.')
      }
      order.status = 'CANCELLED'
      order.timeline.push({ status: 'CANCELLED', at: new Date(now()).toISOString() })
      user.orders.set(order_id, order)
      return structuredClone(order)
    },
    async chatTurn(input) {
      const user = account()
      const prior = user.turns.get(input.turn_id)
      if (prior) {
        if (JSON.stringify(prior.input) !== JSON.stringify(input)) fail(409, 'CONFLICT', 'Use a new turn ID.')
        return structuredClone(prior.result)
      }
      if (input.chat_id && input.chat_id !== user.chatId) fail(404, 'NOT_FOUND', 'The chat is unavailable.')
      if (!input.chat_id) {
        clearChatPreview(user)
        user.chatId = crypto.randomUUID()
      }
      const result: Payloads['ChatResult'] = {
        ...structuredClone(fixtures.ChatResult),
        chat_id: user.chatId!,
        turn_id: input.turn_id,
        kind: 'question',
        message: 'Would you like a dosa?',
        cart: null,
        preview: null,
        trace: [],
      }
      const currentId = user.chatPreviewId
      if (input.action === 'message') {
        clearChatPreview(user)
        const text = input.text?.trim().toLowerCase()
        const quantity = text === fixtures.ChatTurn.text?.toLowerCase() ? 1
          : text === 'get me 7 dosas.' ? 7 : null
        if (text === 'cancel my order') {
          result.kind = 'refusal'
          result.message = 'Open the order receipt to cancel the order.'
        } else if (quantity !== null) {
          try {
            result.cart = editCart(user, { ...fixtures.CartEdit, quantity, expected_revision: user.cart.revision })
            result.preview = previewOrder(user)
            result.kind = fixtures.ChatResult.kind
            result.message = fixtures.ChatResult.message
            result.trace = structuredClone(fixtures.ChatResult.trace)
            user.chatPreviewId = result.preview.confirmation_id
          } catch (error) {
            if (!(error instanceof ApiError)) throw error
            result.kind = 'refusal'
            result.message = error.message
          }
        }
      } else if (currentId && input.confirmation_id === currentId) {
        const preview = input.action === 'cancel_preview' ? null : activePreview(user, currentId)
        if (!preview) {
          clearChatPreview(user)
          result.kind = 'message'
          result.message = 'The preview was cancelled.'
        } else if (preview.high_value && input.action === 'confirm') {
          user.waitingForHigh = true
          result.kind = 'high_value'
          result.message = 'Confirm the high total with a second action.'
          result.preview = preview
          result.cart = preview.cart
        } else if ((!preview.high_value && input.action === 'confirm') ||
          (preview.high_value && user.waitingForHigh && input.action === 'confirm_high')) {
          result.order = placeOrder(user, { confirmation_id: currentId, high_value_ack: user.waitingForHigh })
          clearChatPreview(user)
          result.kind = 'order'
          result.message = 'The order was placed.'
          result.cart = user.cart
        }
      }
      user.turns.set(input.turn_id, { input: structuredClone(input), result: structuredClone(result) })
      return structuredClone(result)
    },
  }
}
