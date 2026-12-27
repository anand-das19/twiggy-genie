import { intentSchema, InvalidIntentError, parseIntent, searchQueryLimit } from './intent.js'
import type { Intent } from './intent.js'
import type { Model, ModelResponse } from './model.js'
import type { Payloads, ToolOutput } from './ports.js'
import { buildIntentPrompt } from './prompt.js'
import { namedAdd, withoutRequestedPreview } from './named-add.js'
import { searchIntent, switchedTopic } from './search-intent.js'
import { displayOptions, mergeRequest, readActiveRequest, restaurantCorrection } from './active-request.js'
import type { ActiveRequest } from './active-request.js'
import { explicitDishName, hasVariantSuffix, sameName, variantBase } from './dish-name.js'
import { contextualSelection, mentionsName } from './selection-reference.js'
import { explainEmptySearch, neutralEmptySearch } from './search-explanation.js'

type Matches = Payloads['SearchResult']['matches']
export type SavedRestrictions = Pick<Payloads['Profile'], 'diet' | 'allergens' | 'budget_inr'>
type SearchClient = {
  call(name: 'search_restaurants', input: Payloads['Search']): Promise<ToolOutput<'search_restaurants'>>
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
const intentSchemaWithoutPosition = {
  ...intentSchema,
  properties: { ...intentSchema.properties, selected_item: { type: 'null' } },
}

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

export function mergeRestrictions(intent: Intent, profile: SavedRestrictions, cart: Payloads['Constraints'] = {}) {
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
  const matchesShown = activeRequest || !input.saveRequest ? input.previousMatches ?? [] : []
  const previousDishes = matchesShown.flatMap(match => match.dishes)
  const choice = contextualSelection(input.text, matchesShown)
  const named = input.saveRequest && input.getMenu ? namedAdd(input.text) : null
  const direct = !named && activeRequest && previousDishes.length > 0 && choice.complete
  const noUsage = { input_tokens: 0, output_tokens: 0 }
  const invalidPrice = choice.prices.some(price => price < 1 || price > 50000)
  if (direct && (choice.quantityError || invalidPrice)) return {
    kind: 'question', message: invalidPrice ? 'That price is outside the catalogue range.' : 'Choose a quantity from 1 to 20.',
    matches: matchesShown, intent: activeRequest.intent,
    constraints: mergeRestrictions(activeRequest.intent, input.profile, input.cart?.constraints).constraints, usage: noUsage,
  }
  const cartLineCount = input.cart?.items.length ?? 0
  const ordinalReference = choice.ordinalRef
  const prompt = buildIntentPrompt(input.saveRequest ? withoutRequestedPreview(input.text) : input.text, {
    suggestionCount: previousDishes.length, cartLineCount,
    ...(activeRequest ? { request: activeRequest.intent } : {}),
  })
  if (input.saveRequest && activeRequest && !matchesShown.length && choice.hasOrdinal && choice.complete) {
    return { kind: 'question', message: 'There is no current list. Please name the dish and restaurant.',
      intent: activeRequest.intent, constraints: mergeRestrictions(activeRequest.intent, input.profile, input.cart?.constraints).constraints, usage: noUsage }
  }
  const correction = restaurantCorrection(input.text)
  const knownRestaurant = correction && activeRequest?.intent.query
    && [activeRequest.intent.restaurant, ...matchesShown.map(m => m.restaurant.name)].some(name => name && sameName(name, correction))
  const topic = knownRestaurant ? { ...activeRequest!.intent, action: 'search', restaurant: correction, selected_item: null }
    : switchedTopic(input.text)
  const { value, usage } = named ? { value: named, usage: noUsage } : topic ? { value: topic, usage: noUsage } : direct ? {
    value: { ...activeRequest.intent, action: 'add', selected_item: null, quantity: choice.quantity,
      query: null, restaurant: null, quoted_price_inr: null }, usage: noUsage,
  } : await model.complete({
    prompt,
    responseSchema: ordinalReference.position === null ? intentSchemaWithoutPosition : intentSchema,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  let parsed = parseIntent(value)
  // A qualified topic switch still needs extraction, but does not authorize a cart replacement.
  const topicSwitch = /^\s*(?:please\s+)?switch\s+(?:my search\s+)?to\s+/i
  if (parsed.query && topicSwitch.test(input.text)
    && !/\b(?:add|remove|replace|swap|cart|order|checkout)\b/i.test(input.text)
    && ['add', 'swap', 'search', 'clarify'].includes(parsed.action)) {
    parsed = { ...parsed, action: 'search', query: parsed.query.replace(topicSwitch, '').trim() || null }
  }
  if (/^\s*(?:please\s+)?(?:find|show me|search(?: for)?|look (?:for|up))\b/i.test(input.text)
    && !/\b(?:add|remove|replace|swap|cart|order|checkout|preview)\b/i.test(input.text)
    && input.saveRequest
    && ['add', 'swap', 'remove', 'set_quantity'].includes(parsed.action)) parsed = { ...parsed, action: 'search' }
  const explicitName = explicitDishName(parsed.query, input.text, matchesShown)
  if (explicitName && ['search', 'add', 'swap', 'preview'].includes(parsed.action)) {
    parsed = { ...parsed, query: explicitName.name }
  }
  const cartReference = ['remove', 'set_quantity', 'swap'].includes(parsed.action)
  const useDisplayed = !named && !cartReference && (direct || ordinalReference.position !== null
    || (choice.recognized && previousDishes.length > 0 && parsed.action === 'add'
      && (!parsed.query || previousDishes.some(d => mentionsName(d.name, parsed.query!)))))
  const reference = useDisplayed && activeRequest ? choice : ordinalReference
  const mentionedRestaurant = matchesShown.find(({ restaurant }) => mentionsName(input.text, restaurant.name))?.restaurant.name
  // A price phrase can identify a displayed dish without naming it.
  const dishText = reference.position === null ? input.text
    : input.text.replace(/(?:₹|\bINR\s*|\bRs\.?\s*)\s*\d+\b(?:\s+one\b)?/gi, ' ')
  const isReferenceWord = /^(?:(?:the|that)\s+)?(?:one|dish|item|option|choice)\b[.!?]?$/i
  const explicitQuery = parsed.query && !isReferenceWord.test(parsed.query) && mentionsName(dishText, parsed.query)
    && ![parsed.restaurant, mentionedRestaurant].some(restaurant => restaurant && sameName(parsed.query!, restaurant))
    ? parsed.query : null
  const mentionedDishes = previousDishes.filter(dish => mentionsName(input.text, dish.name))
  const specificNames = mentionedDishes.filter(dish => !mentionedDishes.some(other =>
    !sameName(other.name, dish.name) && mentionsName(other.name, dish.name)))
  // The model cannot authorize a positional selection. Only the message can do so.
  parsed = { ...parsed, selected_item: reference.position,
    ...(!explicitQuery && (['remove', 'set_quantity'].includes(parsed.action)
      || (reference.position !== null && ['search', 'add'].includes(parsed.action))) ? { query: null } : {}) }
  const from = /\bfrom\s+(.+?)(?=\s+(?:priced|price|costing|costs?|for\s+(?:₹|INR\b|Rs\.?\s*\d|\d+\b)|(?:to|in|into)\s+(?:(?:my|the)\s+)?cart|and\s+(?:show|add|preview|remove|set|track|confirm)|then\b|with(?:out)?\b|under\b|within\b|no\b|avoid\b|budget\b)|[.!?](?:\s|$)|[,!?]|$)/i.exec(input.text)?.[1]
  const parsedRestaurant = parsed.restaurant && mentionsName(input.text, parsed.restaurant) ? parsed.restaurant : null
  const quote = /\b(?:priced at|price of|costing|costs?)\s*(?:INR|Rs\.?|₹)?\s*([0-9]{1,5})\b/i.exec(input.text)
  if ((invalidPrice || choice.quantityError) && parsed.action === 'add') return {
    kind: 'question', message: invalidPrice ? 'That price is outside the catalogue range.' : 'Choose a quantity from 1 to 20.',
    intent: parsed, constraints: mergeRestrictions(parsed, input.profile, input.cart?.constraints).constraints, usage,
  }
  const quantityWord = '(one|a|an|two|three|four|five|six|seven|eight|nine|ten|[0-9]{1,2})'
  const statedQuantity = new RegExp(`^\\s*(?:please\\s+)?(?:add|put|order|get me)\\s+(?:exactly\\s+)?${quantityWord}\\b`, 'i').exec(input.text)?.[1]?.toLowerCase()
    ?? new RegExp(`\\b(?:quantity|qty)\\s*(?:to|of|=)?\\s*${quantityWord}\\b`, 'i').exec(input.text)?.[1]
  const quantityNumber = statedQuantity === 'a' || statedQuantity === 'an' || statedQuantity === 'one' ? 1
    : statedQuantity ? ({ two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }[statedQuantity] ?? Number(statedQuantity)) : null
  parsed = named ?? parseIntent({ ...parsed,
    restaurant: mentionedRestaurant ?? (from ? from.trim() : parsedRestaurant),
    quoted_price_inr: quote ? Number(quote[1]) : choice.prices.length === 1 && parsed.action === 'add' ? choice.prices[0] : null,
    quantity: direct ? choice.quantity : quantityNumber,
  })
  const normalized = searchIntent(parsed, input.text)
  const useNormalizedIntent = ['search', 'add', 'swap'].includes(parsed.action) || normalized.intent.action !== parsed.action
  const effectiveParsed = useNormalizedIntent ? normalized.intent : parsed
  const selecting = useDisplayed && !!activeRequest && previousDishes.length > 0
  const request = mergeRequest(named || selecting ? { ...effectiveParsed, action: 'add', query: null } : effectiveParsed, activeRequest ?? null, input.text)
  if (named) {
    request.intent.query = named.query
    request.intent.restaurant = named.restaurant ?? null
    request.intent.quoted_price_inr = named.quoted_price_inr ?? null
    request.intent.quantity = named.quantity
    request.intent.selected_item = null
  }
  if (!readActiveRequest(request)) throw new InvalidIntentError()
  if (!selecting && ['search', 'add', 'swap'].includes(effectiveParsed.action) && !choice.hasOrdinal) {
    displayOptions(request, [], input.now ?? Date.now())
    input.saveRequest?.(request)
  }
  const mergedIntent = request.intent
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

  if (choice.hasOrdinal && !cartReference && (choice.information || (!direct && parsed.action !== 'add'))) {
    return { ...result, kind: 'question', message: 'Please specify the dish and the action you want.', matches: matchesShown }
  }
  if (!previousDishes.length && input.saveRequest && action === 'add' && choice.complete && !explicitQuery
    && !specificNames.length && !choice.hasOrdinal && !parsed.restaurant) {
    return { ...result, kind: 'question', message: 'Please name the dish and restaurant. There is no current list.' }
  }
  if (choice.prices.length > 1 && action === 'add') return { ...result, kind: 'question', message: 'Please specify a single price for this dish.' }
  if (!cartReference && choice.hasOrdinal && input.saveRequest && !selecting) {
    return { ...result, kind: 'question', message: 'There is no current list. Please name the dish and restaurant.' }
  }
  if (selecting) {
    const expires = activeRequest.selection_expires_at
    if (!expires || Date.parse(expires) <= (input.now ?? Date.now())) {
      displayOptions(activeRequest, [], input.now ?? Date.now())
      return { ...result, kind: 'question', message: 'Those choices expired. Please name the dish and restaurant again.' }
    }
    const rows = matchesShown.flatMap(m => m.dishes.map(d => ({ restaurant: m.restaurant, dish: d })))
    if (rows.length !== activeRequest.options.length || rows.some(({ restaurant, dish }, i) => {
      const saved = activeRequest.options[i]
      return saved.restaurant_id !== restaurant.restaurant_id || saved.dish_id !== dish.dish_id
        || saved.unit_price_inr !== dish.unit_price_inr
    })) return { ...result, kind: 'question', message: 'The choices changed. Please search again.' }
    if (choice.conflict || choice.ambiguous) {
      const narrowed = !choice.conflict && choice.matches.length > 0
      const matches = narrowed ? choice.matches : matchesShown
      if (narrowed) {
        displayOptions(request, matches, input.now ?? Date.now())
        request.selection_expires_at = expires
        input.saveRequest?.(request)
      }
      const message = choice.hasOrdinal && choice.grouped ? 'These groups contain multiple dishes. Please specify a dish, restaurant and price.'
        : choice.outOfRange ? 'That position is outside the displayed list. Please choose a displayed item.'
        : narrowed ? 'Several dishes match. Which dish, restaurant and price do you want?'
        : 'No displayed dish matches all the references. Please choose one dish, restaurant and price.'
      return { ...result, kind: 'question', matches, message }
    }
  }
  if (!named && reference.conflict) return { ...result, kind: 'question', message: 'The references identify different choices. Please name one item.' }

  if (action !== 'search' && action !== 'add' && action !== 'swap') {
    return { ...result, ...clarifyCartIntent(intent, cartLineCount) }
  }
  if ((intent.diet === 'nonveg' || parsed.diet === 'nonveg') && Math.max(dietRank[savedDiet], dietRank[diet]) > 0) {
    return { ...result, kind: 'refusal', message: 'Your current diet excludes nonvegetarian dishes.' }
  }
  if (normalized.requiresSpiceQuestion) {
    return { ...result, kind: 'question', message: 'What minimum spice level from 1 to 5 do you require?' }
  }

  // Search rows and refreshed menu rows must meet the same restrictions.
  function rejection(restaurant: Matches[number]['restaurant'], dish: Payloads['Dish'], count: number) {
    if (!restaurant.is_open || dish.blocked_reason === 'RESTAURANT_CLOSED') return 'The restaurant is closed. Please choose another restaurant.'
    if (intent.min_rating !== null && restaurant.rating < intent.min_rating) return 'The restaurant rating is below your minimum.'
    if (intent.spice !== null && dish.spice_level < intent.spice) return 'The spice level is below your minimum.'
    if (dish.blocked_reason === 'UNKNOWN_FOOD_DATA' || !Array.isArray(dish.allergens)) return 'The menu has incomplete food restriction data.'
    if (dish.blocked_reason === 'DIET_BLOCKED' || !fitsDiet(dish, diet)) return 'This dish does not meet your diet restrictions.'
    if (dish.blocked_reason === 'ALLERGEN_BLOCKED' || dish.allergens.some(a => allergens.has(a))) return 'This dish contains an allergen you exclude.'
    if (dish.unit_price_inr * count > (constraints.max_total_inr ?? Infinity)) return 'This quantity exceeds your budget.'
    if (dish.eta_minutes > (constraints.max_eta_minutes ?? Infinity)) return 'The delivery estimate exceeds your time limit.'
    if (!dish.allowed || dish.blocked_reason !== null) return 'This menu item is no longer eligible. Please choose another dish.'
    return null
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
      const option = activeRequest.options[position - 1]
      const displayed = previousDishes[position - 1]
      if (!input.getMenu || !option || !displayed) return { ...result, kind: 'question', message: 'Please choose a current dish.' }
      const menu = await input.getMenu({ restaurant_id: option.restaurant_id, constraints })
      const current = menu.dishes.find(dish => dish.dish_id === option.dish_id)
      const ask = (message: string): IntentTurnResult => ({ ...result, kind: 'question', message })
      if (!current || menu.restaurant.restaurant_id !== option.restaurant_id || !sameName(current.name, displayed.name)
        || current.unit_price_inr !== option.unit_price_inr) return ask('That choice changed. Please select the dish again.')
      if ((intent.restaurant && !sameName(menu.restaurant.name, intent.restaurant))
        || (intent.quoted_price_inr != null && current.unit_price_inr !== intent.quoted_price_inr)
        || (!direct && explicitQuery && !mentionsName(current.name, explicitQuery))) {
        return ask('The named dish, restaurant, price or position does not agree. Which do you want?')
      }
      const reason = rejection(menu.restaurant, current, quantity ?? 1)
      if (reason) return ask(reason)
      request.intent.query = Array.from(current.name).length <= searchQueryLimit ? current.name : null
      request.intent.restaurant = menu.restaurant.name
      request.intent.quoted_price_inr = current.unit_price_inr
      request.options = [option]
      request.selection_expires_at = activeRequest.selection_expires_at
      input.saveRequest?.(request)
      return { ...result, kind: 'selection', dish: current, quantity: quantity ?? 1 }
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
  let matches: Matches
  let diagnostics: unknown
  const scopedRestaurant = action === 'add' && input.saveRequest && input.getMenu && query && intent.restaurant
    ? intent.restaurant : null
  if (scopedRestaurant && input.getMenu && query) {
    // Search is a shortlist (only five dishes per restaurant); it must not
    // decide whether an exact item exists. Locate the restaurant, then use its
    // full current menu. Reuse a displayed restaurant ID only as a lookup hint.
    const hinted = matchesShown.map(m => m.restaurant).filter(r => sameName(r.name, scopedRestaurant))
    let restaurant = hinted.length === 1 ? hinted[0] : undefined
    if (!restaurant) {
      const located = await tools.call('search_restaurants', {
        query: Array.from(scopedRestaurant).slice(0, searchQueryLimit).join(''), constraints,
        quantity: 1,
      })
      diagnostics = located.diagnostics
      const exact = located.matches.filter(m => sameName(m.restaurant.name, scopedRestaurant))
      if (exact.length !== 1) {
        return { ...result, kind: 'question', message: exact.length > 1
          ? 'More than one restaurant has this name. Please identify the restaurant.'
          : located.matches.length === 0 ? explainEmptySearch(diagnostics) : 'The named restaurant has no eligible result in your city.' }
      }
      restaurant = exact[0].restaurant
    }
    const menu = await input.getMenu({ restaurant_id: restaurant.restaurant_id, constraints })
    if (menu.restaurant.restaurant_id !== restaurant.restaurant_id || !sameName(menu.restaurant.name, scopedRestaurant)) {
      return { ...result, kind: 'question', message: 'The restaurant changed. Please search again.' }
    }
    const byName = menu.dishes.filter(dish => sameName(dish.name, query)
      || (!hasVariantSuffix(query) && (named
        ? sameName(variantBase(dish.name), query)
        : intent.quoted_price_inr == null && dish.name.toLowerCase().includes(query.toLowerCase()))))
    const byPrice = byName.filter(dish => intent.quoted_price_inr == null || dish.unit_price_inr === intent.quoted_price_inr)
    const count = quantity ?? input.cart?.items.find(line => byPrice.length === 1 && line.dish_id === byPrice[0].dish_id)?.quantity ?? 1
    if (!byName.length) return { ...result, kind: 'question', message: 'That dish or variant is not on the current menu. Please choose another dish.' }
    if (!byPrice.length) return { ...result, kind: 'question', message: 'The quoted price does not match the current menu. Please check the price before adding the dish.' }
    const available = byPrice.filter(dish => !rejection(menu.restaurant, dish, count))
    if (!available.length) {
      const reasons = [...new Set(byPrice.map(dish => rejection(menu.restaurant, dish, count)))]
      return { ...result, kind: 'question', message: (reasons.length === 1 ? reasons[0] : null) ?? neutralEmptySearch }
    }
    // Keep the public SearchResult bound, but never silently select one of
    // several matching catalogue IDs. Narrow with a subsequent explicit choice.
    const items = available.slice(0, 5)
    matches = [{ restaurant: menu.restaurant, eta_minutes: items[0].eta_minutes, dishes: items }]
  } else {
    const found = await tools.call('search_restaurants', search)
    matches = found.matches
    diagnostics = found.diagnostics
  }
  const rawCandidates = matches.reduce((count, match) => count + match.dishes.length, 0)
  const eligible = matches.flatMap((match) => {
    if (intent.restaurant && !sameName(match.restaurant.name, intent.restaurant)) return []
    const dishes = match.dishes.filter((dish) =>
      (!selected || dish.dish_id === selected.dish_id)
      && !rejection(match.restaurant, dish, search.quantity ?? 1)
    ).filter(dish =>
      (intent.quoted_price_inr == null || dish.unit_price_inr === intent.quoted_price_inr)
      && (!query || !hasVariantSuffix(query) || sameName(dish.name, query))
      && (scopedRestaurant || selected || !intent.restaurant || !intent.query || (intent.quoted_price_inr != null
        ? sameName(dish.name, intent.query!)
        : dish.name.toLowerCase().includes(intent.query.toLowerCase())))
    )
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
    // The aggregate covers the backend search. It cannot explain a narrower local selection.
    const narrowerSelection = selected || intent.restaurant || intent.quoted_price_inr != null
      || (query !== null && search.query !== query)
    const message = matches.length === 0 && !narrowerSelection
      ? explainEmptySearch(diagnostics) : neutralEmptySearch
    return { ...result, kind: 'question', message }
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
