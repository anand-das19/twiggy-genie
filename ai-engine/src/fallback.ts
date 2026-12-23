import type { Intent } from './intent.js'

const emptyIntent: Intent = {
  action: 'clarify', query: null, quantity: null, selected_item: null, diet: null,
  allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null,
}
const dishes = 'masala dosa|dosa|idli|poha|upma|thali|biryani|paneer|pizza|sandwich|dal|rice'
const meal = new RegExp(
  `^(find|search for|show me|add|get me) (?:(a|an|[1-9][0-9]?) )?(?:(veg|vegetarian|jain|eggetarian) )?(${dishes})(?: under (?:inr |rs )?([1-9][0-9]{0,4})(?: rupees)?)?(?: within ([1-9][0-9]{0,2}) minutes?)?$`,
)
const remove = new RegExp(`^remove (?:the )?(${dishes})$`)
const setQuantity = new RegExp(`^set (?:the )?(${dishes}) quantity to ([1-9][0-9]?)$`)

export function parseFallback(text: string): Intent {
  const value = text.trim().toLowerCase().replace(/[.!?]$/, '').replace(/\s+/g, ' ')
  if (['cart', 'show cart', 'show my cart', 'view cart', 'view my cart'].includes(value)) {
    return { ...emptyIntent, action: 'view_cart' }
  }
  if (['preview', 'preview order', 'preview my order', 'show the total'].includes(value)) {
    return { ...emptyIntent, action: 'preview' }
  }
  if (['cancel order', 'cancel my order'].includes(value)) {
    return { ...emptyIntent, action: 'cancel_request' }
  }
  const removed = remove.exec(value)
  if (removed) return { ...emptyIntent, action: 'remove', query: removed[1] }
  const edited = setQuantity.exec(value)
  if (edited && Number(edited[2]) <= 20) {
    return { ...emptyIntent, action: 'set_quantity', query: edited[1], quantity: Number(edited[2]) }
  }
  const match = meal.exec(value)
  if (!match) return emptyIntent
  const [, verb, amount, diet, query, budget, eta] = match
  const quantity = amount && /^\d+$/.test(amount) ? Number(amount) : null
  const budget_inr = budget ? Number(budget) : null
  const max_eta = eta ? Number(eta) : null
  if ((quantity ?? 0) > 20 || (budget_inr ?? 0) > 50_000 || (max_eta ?? 0) > 240) return emptyIntent
  return {
    ...emptyIntent,
    action: verb === 'add' || verb === 'get me' ? 'add' : 'search',
    query, quantity, budget_inr, max_eta,
    diet: diet === 'jain' || diet === 'eggetarian' ? diet : diet ? 'veg' : null,
  }
}
