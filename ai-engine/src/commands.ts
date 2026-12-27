export type DeterministicCommand =
  | { kind: 'clarify'; message: string }
  | { kind: 'view_cart' }
  | { kind: 'preview' }
  | { kind: 'track_order' | 'cancel_order'; order_id: string | null }
  | { kind: 'quantity'; mode: 'set' | 'increase' | 'decrease'; quantity: number; query: string | null; preview?: true }

const orderId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const number = '(one|a|an|two|three|four|five|six|seven|eight|nine|ten|[0-9]{1,2})'
const toNumber = (value: string) => ({ a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }[value.toLowerCase()] ?? Number(value))

function cleanTarget(value: string | undefined): string | null {
  let target = (value ?? '').trim().replace(/^(?:of|the)\s+/i, '')
  if (/^same(?:\s+(?:dish|item|one))?$/i.test(target)) return null
  target = target.replace(/^same(?:\s+(?:dish|item|one))?(?:\s+of)?\s+/i, '')
    .replace(/\s+(?:to (?:my |the )?cart|in (?:my |the )?cart)$/i, '')
  if (!target || /^(?:it|that|this|them|quantity|qty|its quantity|the quantity|this item|that item|this dish|that dish)$/i.test(target) || /^(?:same(?: item| dish| one)?|the same(?: item| dish| one)?)$/i.test(target)) return null
  return target
}

export function deterministicCommand(text: string): DeterministicCommand | null {
  let value = text.trim().replace(/[.!?]+$/, '').replace(/\s+/g, ' ')
  if (/\b(?:maybe|perhaps|if|unless|whether|not|do not|don't|never|should i)\b/i.test(value)) return null
  value = value.replace(/^(?:please |(?:could|can|would) you (?:please )?)/i, '').replace(/,? please$/i, '')
  if (/^(?:cart|show(?: me)? (?:my )?cart|view(?: my)? cart|what(?:'s| is) in my cart)$/i.test(value)) {
    return { kind: 'view_cart' }
  }
  if (/^(?:preview(?: my)? order|show(?: me)? (?:(?:my|the) )?order preview|preview)$/i.test(value)) return { kind: 'preview' }

  const order = /^(track|check (?:the )?status of|where is|cancel) (?:my |the )?(?:last |latest )?order(?:\s+(.+))?$/i.exec(value)
  if (order) {
    const id = order[2]?.replace(/^(?:id\s+|#)/i, '')
    if (id && !orderId.test(id)) return { kind: 'clarify', message: 'Give one complete order ID.' }
    return { kind: /^cancel$/i.test(order[1]) ? 'cancel_order' : 'track_order', order_id: id ?? null }
  }

  const previewSuffix = /(?:,? (?:and|then|and then) )(?:(?:show(?: me)? )(?:(?:my|the|an) )?(?:order )?preview|preview (?:my |the )?order)$/i
  const preview = previewSuffix.test(value) ? { preview: true as const } : {}
  value = value.replace(previewSuffix, '')

  const globalSet = new RegExp(`^(?:set|make|change|update) (?:the )?(?:quantity|qty)(?: of (.+?))? (?:to )?${number}$`, 'i').exec(value)
  if (globalSet) return { kind: 'quantity', mode: 'set', query: cleanTarget(globalSet[1]), quantity: toNumber(globalSet[2]), ...preview }

  const set = new RegExp(`^(?:set|make|change|update) (?:the )?(.+?)(?: quantity)? to ${number}$`, 'i').exec(value)
    ?? new RegExp(`^make (?:the )?(.+?)(?: quantity)? ${number}$`, 'i').exec(value)
  if (set) return { kind: 'quantity', mode: 'set', query: cleanTarget(set[1]), quantity: toNumber(set[2]), ...preview }

  const adjust = new RegExp(`^(increase|raise|decrease|lower|reduce)(?: (?:the )?(?:quantity of )?(.+?))? by ${number}$`, 'i').exec(value)
    ?? /^(increase|raise|decrease|lower|reduce) (?:the )?(?:quantity of )?(.+)$/i.exec(value)
  if (adjust) return { kind: 'quantity', mode: /decrease|lower|reduce/i.test(adjust[1]) ? 'decrease' : 'increase',
    query: cleanTarget(adjust[2]), quantity: adjust[3] ? toNumber(adjust[3]) : 1, ...preview }

  const more = new RegExp(`^(?:(?:add|put) )?${number} (more|less|fewer)(?: of)?(?: the)?(?: (.+))?$`, 'i').exec(value)
  if (more) return { kind: 'quantity', mode: /^more$/i.test(more[2]) ? 'increase' : 'decrease',
    query: cleanTarget(more[3]), quantity: toNumber(more[1]), ...preview }
  return null
}
