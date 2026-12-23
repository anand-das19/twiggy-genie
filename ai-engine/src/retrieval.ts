import { intentSchema, parseIntent, searchQueryLimit } from './intent.js'
import type { Intent } from './intent.js'
import type { Model, ModelResponse } from './model.js'
import type { Payloads } from './ports.js'
import { buildIntentPrompt } from './prompt.js'
import { searchIntent } from './search-intent.js'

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
  if ((position !== null && position > cartLineCount) || (position === null && query === null)) {
    return { kind: 'question', message: 'Which cart item do you want to change?' }
  }
  if (action === 'set_quantity' && quantity === null) {
    return { kind: 'question', message: 'What quantity do you want for this item?' }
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
  const previousDishes = (input.previousMatches ?? []).flatMap((match) => match.dishes)
  const cartLineCount = input.cart?.items.length ?? 0
  const prompt = buildIntentPrompt(input.text, { suggestionCount: previousDishes.length, cartLineCount })
  const { value, usage } = await model.complete({
    prompt,
    responseSchema: intentSchema,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  const parsed = parseIntent(value)
  const normalized = searchIntent(parsed, input.text)
  const intent = ['search', 'add', 'swap'].includes(parsed.action) ? normalized.intent : parsed
  const { constraints, diet, allergens, savedDiet } = mergeRestrictions(intent, input.profile, input.cart?.constraints)
  const result = { intent, usage, constraints }
  const { action, quantity, selected_item: position } = intent

  if (action !== 'search' && action !== 'add' && action !== 'swap') {
    return { ...result, ...clarifyCartIntent(intent, cartLineCount) }
  }
  if (intent.diet === 'nonveg' && dietRank[savedDiet] > 0) {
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
    selected = previousDishes[position - 1]
    if (!selected || intent.query !== null) {
      return { ...result, kind: 'question', message: 'Which dish do you want?' }
    }
  }

  const query = selected?.name ?? intent.query
  if (query === null && !(action === 'search' && (hasSearchFilter(intent) || normalized.spicePreference))) {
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
    search.query = Array.from(query).slice(0, searchQueryLimit).join('')
  }
  if (intent.min_rating !== null) search.min_rating = intent.min_rating
  if (intent.spice !== null) search.spice = intent.spice
  if (constraints.max_eta_minutes !== undefined) search.max_eta = constraints.max_eta_minutes
  input.signal?.throwIfAborted()
  const { matches } = await tools.call('search_restaurants', search)
  const eligible = matches.flatMap((match) => {
    if (!match.restaurant.is_open) return []
    const dishes = match.dishes.filter((dish) =>
      (!selected || dish.dish_id === selected.dish_id)
      && dish.allowed
      && dish.blocked_reason === null
      && fitsDiet(dish, diet)
      && Array.isArray(dish.allergens)
      && !dish.allergens.some((allergen) => allergens.has(allergen)),
    )
    const [first] = dishes
    return first ? [{ ...match, eta_minutes: first.eta_minutes, dishes }] : []
  })
  if (normalized.spicePreference && /\b(spicy|hot)\b/i.test(input.text)) {
    for (const match of eligible) match.dishes.sort((a, b) => b.spice_level - a.spice_level)
    eligible.sort((a, b) => b.dishes[0].spice_level - a.dishes[0].spice_level)
  }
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
