import { intentSchema, InvalidIntentError, parseIntent, searchQueryLimit } from './intent.js'
import type { Intent } from './intent.js'
import type { Model, ModelResponse } from './model.js'
import type { Payloads } from './ports.js'
import { buildIntentPrompt } from './prompt.js'
import { searchIntent } from './search-intent.js'
import { displayOptions, mergeRequest, readActiveRequest } from './active-request.js'
import type { ActiveRequest } from './active-request.js'
import { explicitDishName, hasVariantSuffix, sameName, variantBase } from './dish-name.js'
import { mentionsName, userSelection } from './selection-reference.js'

type Matches = Payloads['SearchResult']['matches']
export type SavedRestrictions = Pick<Payloads['Profile'], 'diet' | 'allergens' | 'budget_inr'>
type SearchClient = {
  call(name: 'search_restaurants', input: Payloads['Search']): Promise<Payloads['SearchResult']>
}

interface IntentTurnInput {
  text: string
  profile: SavedRestrictions
  cart?: Pick<Payloads['Cart'], 'items' | 'constraints'>
  previousMatches?: Matches
  signal?: AbortSignal
  activeRequest?: ActiveRequest | null
  saveRequest?: (request: ActiveRequest) => void
  getMenu?: (input: Payloads['MenuInput']) => Promise<Payloads['MenuResult']>
  now?: number
}

type Resolution =
  | { kind: 'intent' }
  | { kind: 'question'; message: string; matches?: Matches }
  | { kind: 'refusal'; message: string }
  | { kind: 'suggestions'; matches: Matches }
  | { kind: 'selection'; dish: Payloads['Dish']; quantity: number; replaceDishId?: string }

type IntentTurnResult = Resolution & {
  intent: Intent
  constraints: Payloads['Constraints']
  usage: ModelResponse['usage']
}

const dietRank = { any: 0, nonveg: 0, egg: 1, eggetarian: 1, veg: 2, jain: 3 } satisfies Record<Payloads['Diet'], number>

function diagnostic(event: Record<string, unknown>) {
  if (process.env.AI_DIAGNOSTICS !== 'true') return
  console.info(JSON.stringify({ component: 'ai_engine', ...event }))
}

function stricterDiet(current: Payloads['Diet'], requested: Payloads['Diet']) {
  return dietRank[requested] > dietRank[current] ? requested : current
}

function lowerLimit(...limits: (number | null | undefined)[]) {
  const defined = limits.filter((limit): limit is number => limit != null)
  return defined.length ? Math.min(...defined) : undefined
}

function mergeRestrictions(intent: Intent, profile: SavedRestrictions, cart: Payloads['Constraints'] = {}) {
  const savedDiet = stricterDiet(profile.diet, cart.diet ?? 'any')
  const diet = stricterDiet(savedDiet, intent.diet ?? 'any')
  const allergens = new Set([...profile.allergens, ...(cart.exclude_allergens ?? []), ...(intent.allergens ?? [])])
  const budget = lowerLimit(profile.budget_inr, cart.max_total_inr, intent.budget_inr)
  const eta = lowerLimit(cart.max_eta_minutes, intent.max_eta)
  const constraints: Payloads['Constraints'] = { diet, exclude_allergens: [...allergens] }
  if (budget !== undefined) constraints.max_total_inr = budget
  if (eta !== undefined) constraints.max_eta_minutes = eta
  return { constraints, diet, allergens, savedDiet }
}

function fitsDiet(dish: Payloads['Dish'], diet: Payloads['Diet']) {
  if (diet === 'jain') return dish.veg_type === 'veg' && dish.jain_friendly
  if (diet === 'veg') return dish.veg_type === 'veg'
  if (diet === 'egg' || diet === 'eggetarian') return dish.veg_type === 'veg' || dish.veg_type === 'egg'
  return dish.veg_type === 'veg' || dish.veg_type === 'egg' || dish.veg_type === 'nonveg'
}

function clarifyCartIntent(intent: Intent, cartLineCount: number): Resolution {
  const { action, selected_item: position, query, quantity } = intent
  if (action === 'clarify') return { kind: 'question', message: 'What meal or cart change do you want?' }
  if (action === 'view_cart' || action === 'preview' || action === 'cancel_request') return { kind: 'intent' }
  if (action === 'set_quantity' && quantity === null) {
    return { kind: 'question', message: 'What quantity do you want for this item?' }
  }
  if ((position !== null && position > cartLineCount) || (position === null && query === null)) {
    return { kind: 'question', message: 'Which cart item do you want to change?' }
  }
  return { kind: 'intent' }
}

function hasSearchFilter(intent: Intent) {
  return (intent.diet !== null && intent.diet !== 'any')
    || Boolean(intent.allergens?.length)
    || intent.budget_inr !== null
    || intent.min_rating !== null
    || intent.spice !== null
    || intent.max_eta !== null
}

export async function runIntentTurn(
  { model, tools }: { model: Model; tools: SearchClient },
  input: IntentTurnInput,
): Promise<IntentTurnResult> {
  const activeRequest = /\b(start over|new request|new order|forget that)\b/i.test(input.text) ? null : input.activeRequest
  const previousDishes = (input.previousMatches ?? []).flatMap((match) => match.dishes)
  const cartLineCount = input.cart?.items.length ?? 0
  const prompt = buildIntentPrompt(input.text, {
    suggestionCount: previousDishes.length, cartLineCount,
    ...(activeRequest ? { request: activeRequest.intent } : {}),
  })
  const { value, usage } = await model.complete({
    prompt,
    responseSchema: intentSchema,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  let parsed = parseIntent(value)
  const explicitName = explicitDishName(parsed.query, input.text, input.previousMatches ?? [])
  if (explicitName && ['search', 'add', 'swap'].includes(parsed.action)) {
    parsed = { ...parsed, query: explicitName.name }
  }
  const reference = userSelection(input.text)
  const explicitQuery = parsed.query && mentionsName(input.text, parsed.query)
    && (!parsed.restaurant || !sameName(parsed.query, parsed.restaurant)) ? parsed.query : null
  const mentionedDishes = previousDishes.filter(dish => mentionsName(input.text, dish.name))
  const specificNames = mentionedDishes.filter(dish => !mentionedDishes.some(other =>
    !sameName(other.name, dish.name) && mentionsName(other.name, dish.name)))
  // The model cannot authorize a positional selection. Only the message can do so.
  parsed = { ...parsed, selected_item: reference.position,
    ...(!explicitQuery && (['remove', 'set_quantity'].includes(parsed.action)
      || (reference.position !== null && ['search', 'add'].includes(parsed.action))) ? { query: null } : {}) }
  const mentionedRestaurant = input.previousMatches?.find(({ restaurant }) => input.text.toLowerCase().includes(restaurant.name.toLowerCase()))?.restaurant.name
  const from = /\bfrom\s+(.+?)(?=\s+(?:priced|costing|to my|and show)|[,!?]|$)/i.exec(input.text)?.[1]
  const quote = /\b(?:priced at|price of|costing)\s*(?:INR|Rs\.?|₹)?\s*(\d+)/i.exec(input.text)?.[1]
  parsed = parseIntent({ ...parsed,
    ...(parsed.restaurant || (!mentionedRestaurant && !from) ? {} : { restaurant: mentionedRestaurant ?? from ?? null }),
    ...(parsed.quoted_price_inr || !quote ? {} : { quoted_price_inr: Number(quote) }),
  })
  const normalized = searchIntent(parsed, input.text)
  const useNormalizedIntent = ['search', 'add', 'swap'].includes(parsed.action) || normalized.intent.action !== parsed.action
  const effectiveParsed = useNormalizedIntent ? normalized.intent : parsed
  const request = mergeRequest(effectiveParsed, activeRequest ?? null, input.text)
  if (!readActiveRequest(request)) throw new InvalidIntentError()
  input.saveRequest?.(request)
  const mergedIntent = input.saveRequest ? request.intent : effectiveParsed
  // Cart-line edits must not inherit a previous food query as their target.
  const intent = ['remove', 'set_quantity'].includes(parsed.action)
    ? { ...mergedIntent, query: parsed.query, selected_item: parsed.selected_item } : mergedIntent
  const { constraints, diet, allergens, savedDiet } = mergeRestrictions(intent, input.profile, input.cart?.constraints)
  const result = { intent, usage, constraints }
  const { action, quantity, selected_item: position } = intent
  diagnostic({ event: 'intent_extracted', action: parsed.action, diet: parsed.diet,
    budget_inr: parsed.budget_inr, max_eta: parsed.max_eta, min_rating: parsed.min_rating, spice: parsed.spice,
    allergen_count: parsed.allergens?.length ?? 0, quantity: parsed.quantity, selected_item: parsed.selected_item,
    normalized_action: normalized.intent.action, ranking: normalized.ranking })

  if (reference.conflict) return { ...result, kind: 'question', message: 'Please choose one option or name the dish.' }

  if (action !== 'search' && action !== 'add' && action !== 'swap') {
    return { ...result, ...clarifyCartIntent(intent, cartLineCount) }
  }
  if ((intent.diet === 'nonveg' || parsed.diet === 'nonveg') && Math.max(dietRank[savedDiet], dietRank[diet]) > 0) {
    return { ...result, kind: 'refusal', message: 'Your current diet excludes nonvegetarian dishes.' }
  }
  if (normalized.requiresSpiceQuestion) {
    return { ...result, kind: 'question', message: 'What minimum spice level from 1 to 5 do you require?' }
  }

  let selected: Payloads['Dish'] | undefined
  let replace: Payloads['Line'] | undefined
  if (action === 'swap') {
    const lines = input.cart?.items ?? []
    replace = position === null ? (lines.length === 1 ? lines[0] : undefined) : lines[position - 1]
    if (!replace) {
      return { ...result, kind: 'question', message: 'Which cart item do you want to replace?' }
    }
  } else if (position !== null) {
    if (input.saveRequest && !activeRequest) return { ...result, kind: 'question', message: 'Please name the dish and restaurant for this new request.' }
    if (activeRequest) {
      if (!input.getMenu) return { ...result, kind: 'question', message: 'Please name the dish and restaurant.' }
      const options = activeRequest.options
      const grouped = new Set(options.map(option => option.restaurant_id)).size
      if (grouped > 1 && grouped !== options.length) {
        return { ...result, kind: 'question', message: 'Please give the dish and restaurant name. The displayed groups contain multiple dishes.' }
      }
      if (!activeRequest.selection_expires_at || Date.parse(activeRequest.selection_expires_at) <= (input.now ?? Date.now())) {
        request.options = []; request.selection_expires_at = null
        return { ...result, kind: 'question', message: 'Those choices expired. Please name the dish and restaurant again.' }
      }
      const option = options[position - 1]
      if (!option) return { ...result, kind: 'question', message: 'Which dish and restaurant do you want?' }
      if (input.getMenu) {
        const menu = await input.getMenu({ restaurant_id: option.restaurant_id, constraints })
        selected = menu.dishes.find(dish => dish.dish_id === option.dish_id && dish.unit_price_inr === option.unit_price_inr)
        if (!selected) return { ...result, kind: 'question', message: 'That choice changed. Please select the dish again.' }
        if ((parsed.restaurant && !sameName(menu.restaurant.name, parsed.restaurant))
          || (parsed.quoted_price_inr != null && selected.unit_price_inr !== parsed.quoted_price_inr)) {
          return { ...result, kind: 'question', message: 'The named dish and numbered choice do not agree. Which do you want?' }
        }
        request.intent.restaurant = menu.restaurant.name
        request.intent.quoted_price_inr = option.unit_price_inr
      }
    }
    selected ??= previousDishes[position - 1]
    if (!selected || (!input.saveRequest && intent.query !== null)) {
      return { ...result, kind: 'question', message: 'Which dish do you want?' }
    }
    if (specificNames.some(dish => !sameName(selected!.name, dish.name))
      || (explicitQuery && !sameName(selected.name, explicitQuery)
      && (hasVariantSuffix(explicitQuery) || !sameName(variantBase(selected.name), explicitQuery)))) {
      return { ...result, kind: 'question', message: 'The named dish and numbered choice do not agree. Which do you want?' }
    }
  }

  const query = selected?.name ?? intent.query
  if (query === null && !(action === 'search' && (hasSearchFilter(intent) || request.spice_preference !== null))) {
    return {
      ...result,
      kind: 'question',
      message: action === 'swap' ? 'Which dish do you want instead?' : 'Which dish do you want?',
    }
  }

  const search: Payloads['Search'] = {
    quantity: quantity ?? replace?.quantity ?? 1,
    constraints,
  }
  if (query !== null) {
    // Catalog names can be longer than the search query limit.
    const searchName = hasVariantSuffix(query) ? variantBase(query) : query
    search.query = Array.from(searchName).slice(0, searchQueryLimit).join('')
  }
  if (intent.min_rating !== null) search.min_rating = intent.min_rating
  if (intent.spice !== null) search.spice = intent.spice
  if (constraints.max_eta_minutes !== undefined) search.max_eta = constraints.max_eta_minutes
  diagnostic({ event: 'catalogue_search', query_present: Boolean(search.query), quantity: search.quantity,
    diet: constraints.diet, allergen_count: constraints.exclude_allergens?.length ?? 0, budget_inr: constraints.max_total_inr ?? null,
    max_eta: search.max_eta ?? null, min_rating: search.min_rating ?? null, spice: search.spice ?? null })
  input.signal?.throwIfAborted()
  const { matches } = await tools.call('search_restaurants', search)
  const rawCandidates = matches.reduce((count, match) => count + match.dishes.length, 0)
  const eligible = matches.flatMap((match) => {
    if (!match.restaurant.is_open) return []
    if (intent.restaurant && !sameName(match.restaurant.name, intent.restaurant)) return []
    const dishes = match.dishes.filter((dish) =>
      (!selected || dish.dish_id === selected.dish_id)
      && dish.allowed
      && dish.blocked_reason === null
      && fitsDiet(dish, diet)
      && Array.isArray(dish.allergens)
      && !dish.allergens.some((allergen) => allergens.has(allergen)),
    ).filter(dish =>
      (intent.quoted_price_inr == null || dish.unit_price_inr === intent.quoted_price_inr)
      && (!query || !hasVariantSuffix(query) || sameName(dish.name, query))
      && (selected || !intent.restaurant || !intent.query || (intent.quoted_price_inr != null
        ? sameName(dish.name, intent.query!)
        : dish.name.toLowerCase().includes(intent.query.toLowerCase())))
      && dish.unit_price_inr * (search.quantity ?? 1) <= (constraints.max_total_inr ?? Infinity)
      && dish.eta_minutes <= (constraints.max_eta_minutes ?? Infinity)
      && (intent.spice === null || dish.spice_level >= intent.spice)
      && (intent.min_rating === null || match.restaurant.rating >= intent.min_rating))
    const [first] = dishes
    return first ? [{ ...match, eta_minutes: first.eta_minutes, dishes }] : []
  })
  if (request.spice_preference === 'spicy') {
    for (const match of eligible) match.dishes.sort((a, b) => b.spice_level - a.spice_level)
    eligible.sort((a, b) => b.dishes[0].spice_level - a.dishes[0].spice_level)
    for (const match of eligible) match.eta_minutes = match.dishes[0].eta_minutes
  }
  if (normalized.ranking) {
    const byRating = (a: typeof eligible[number], b: typeof eligible[number]) =>
      b.dishes[0].rating - a.dishes[0].rating || b.restaurant.rating - a.restaurant.rating
    for (const match of eligible) {
      match.dishes.sort((a, b) => normalized.ranking === 'cheapest' ? a.unit_price_inr - b.unit_price_inr
        : normalized.ranking === 'fastest' ? a.eta_minutes - b.eta_minutes
          : b.rating - a.rating || a.unit_price_inr - b.unit_price_inr)
      match.eta_minutes = match.dishes[0].eta_minutes
    }
    eligible.sort((a, b) => normalized.ranking === 'cheapest' ? a.dishes[0].unit_price_inr - b.dishes[0].unit_price_inr
      : normalized.ranking === 'fastest' ? a.dishes[0].eta_minutes - b.dishes[0].eta_minutes : byRating(a, b))
  }
  diagnostic({ event: 'catalogue_result', restaurant_count: matches.length, candidate_count: rawCandidates,
    eligible_restaurant_count: eligible.length, eligible_dish_count: eligible.reduce((count, match) => count + match.dishes.length, 0),
    outcome: eligible.length ? 'matches' : 'no_eligible_matches' })
  displayOptions(request, eligible, input.now ?? Date.now())
  const [firstDish, secondDish] = eligible.flatMap((match) => match.dishes)
  if (!firstDish) {
    return { ...result, kind: 'question', message: 'No dish meets your request and current limits. What other dish do you want?' }
  }
  if (action === 'search') return { ...result, kind: 'suggestions', matches: eligible }
  if (secondDish) return { ...result, kind: 'question', message: 'Which dish do you want?', matches: eligible }
  return {
    ...result,
    kind: 'selection',
    dish: firstDish,
    quantity: search.quantity ?? 1,
    ...(replace ? { replaceDishId: replace.dish_id } : {}),
  }
}
