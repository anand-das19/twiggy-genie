import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import contracts from '../../contracts/schemas.json' with { type: 'json' }
import { waitFor } from './deadline.js'
import type { Intent } from './intent.js'
import { PortError } from './ports.js'
import type { ChatState, Payloads, PendingApproval, ToolClient, ToolName, ToolOutput, ToolPayloads } from './ports.js'

export const leaseDurationMs = 25_000
export const maxToolCalls = contracts.$defs.ChatResult.properties.trace.maxItems

const ajv = new Ajv2020({ ownProperties: true })
formats.default(ajv)
const validateTurn = ajv.compile<Payloads['ChatTurn']>(contracts.$defs.ChatTurn)

export function isChatTurn(value: unknown): value is Payloads['ChatTurn'] {
  return validateTurn(value)
}

type ApprovalAction = 'confirm' | 'confirm_high' | 'affirmative' | 'cancel_preview'
const affirmativeReplies = new Set([
  'yes', 'yes please', 'yes, please', 'confirm', 'confirm the order', 'confirm my order',
  'place order', 'confirm order', 'place the order', 'place my order', 'place this order', 'confirm this order',
  'go ahead with the order', 'proceed with the order', 'proceed with my order', 'yes order it', 'yes, order it', 'yes confirm my order', 'yes, confirm my order',
  'yes confirm the order', 'yes, confirm the order', 'yes place my order', 'yes, place my order',
])

export function approvalAction(turn: Payloads['ChatTurn']): ApprovalAction | null {
  if (turn.action !== 'message') return turn.action
  const text = turn.text?.trim().toLowerCase().replace(/[.!]$/, '').replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ')
  if (text === 'confirm high total' || text === 'confirm the high total') return 'confirm_high'
  return text && affirmativeReplies.has(text) ? 'affirmative' : null
}

export function isHighValue(preview: Payloads['Preview']): boolean {
  return preview.high_value || preview.cart.total_inr > 2000
}

export function isCurrentPreview(preview: Payloads['Preview'], now: number): boolean {
  return Date.parse(preview.expires_at) > now
}

export function sameCart(first: Payloads['Cart'], second: Payloads['Cart']): boolean {
  return first.revision === second.revision
    && first.restaurant_id === second.restaurant_id
    && first.total_inr === second.total_inr
    && first.eta_minutes === second.eta_minutes
    && first.items.length === second.items.length
    && first.items.every((line, i) => line.dish_id === second.items[i].dish_id
      && line.quantity === second.items[i].quantity && line.unit_price_inr === second.items[i].unit_price_inr)
}

type Approval = { preview: Payloads['Preview']; stage: PendingApproval['stage'] }

export function matchApproval(
  state: ChatState,
  turn: Payloads['ChatTurn'],
  action: ApprovalAction,
): Approval | null {
  const { pending, last_result: previous } = state
  const preview = previous?.preview
  if (!pending || !previous || !preview) return null
  if (previous.chat_id !== state.chat_id || preview.confirmation_id !== pending.confirmation_id) return null
  if (turn.chat_id !== state.chat_id) return null
  if (turn.action !== 'message' && turn.confirmation_id !== pending.confirmation_id) return null
  const expectedKind = pending.stage === 'first' ? 'preview' : 'high_value'
  if (previous.kind !== expectedKind || previous.turn_id === turn.turn_id) return null
  if (action === 'confirm' && pending.stage !== 'first') return null
  if (pending.stage === 'high' && !isHighValue(preview)) return null
  if (action === 'confirm_high' && pending.stage !== 'high') return null
  return { preview, stage: pending.stage }
}

export function cartConstraints(intent: Intent): Payloads['Constraints'] {
  return {
    ...(intent.diet === null ? {} : { diet: intent.diet }),
    ...(intent.allergens === null ? {} : { exclude_allergens: intent.allergens }),
    ...(intent.budget_inr === null ? {} : { max_total_inr: intent.budget_inr }),
    ...(intent.max_eta === null ? {} : { max_eta_minutes: intent.max_eta }),
  }
}

export function resolveCartLine(cart: Payloads['Cart'], intent: Intent): Payloads['Line'] | undefined {
  if (intent.selected_item !== null) {
    const line = cart.items[intent.selected_item - 1]
    if (!line || !intent.query) return line
    const query = intent.query.toLowerCase()
    return line.name.toLowerCase().includes(query) ? line : undefined
  }
  const query = intent.query?.toLowerCase()
  if (!query) return undefined
  const exact = cart.items.filter((item) => item.name.toLowerCase() === query)
  const matches = exact.length ? exact : cart.items.filter((item) => item.name.toLowerCase().includes(query))
  return matches.length === 1 ? matches[0] : undefined
}

export class ToolFailure extends Error {
  constructor(readonly reason: unknown, readonly tool?: ToolName) {
    super('A tool call could not complete.')
    this.name = 'ToolFailure'
  }
}

const toolMessages: Partial<Record<Payloads['Error']['error']['code'], string>> = {
  ORDER_LOCKED: 'This order can no longer be cancelled.',
  PROFILE_REQUIRED: 'Save your profile before you use the cart.',
  DIET_BLOCKED: 'The dish does not meet your diet restrictions.',
  ALLERGEN_BLOCKED: 'The dish contains an allergen you exclude.',
  UNKNOWN_FOOD_DATA: 'The dish has incomplete food restriction data.',
  RESTAURANT_CLOSED: 'The restaurant is closed.',
  BUDGET_EXCEEDED: 'The cart total is above your budget.',
  ETA_EXCEEDED: 'The delivery estimate is above your time limit.',
  EMPTY_CART: 'Add an item before you preview the order.',
  MIXED_RESTAURANTS: 'Use one restaurant for this cart.',
  STALE_CART: 'The cart changed. Ask for a new preview.',
  CONFIRMATION_EXPIRED: 'The preview expired. Ask for a new preview.',
  HIGH_VALUE_ACK_REQUIRED: 'Ask for a new preview to confirm the high total.',
}

export function toolFailureMessage(failure: ToolFailure): string {
  // Both the fixture and the MCP adapter carry the shared error body.
  const reason = failure.reason as Partial<Payloads['Error']> | null
  const code = reason?.error?.code
  const message = code && Object.hasOwn(toolMessages, code) ? toolMessages[code] : undefined
  if (!message && failure.tool === 'place_order') {
    return 'Genie could not verify placement. Check the order screen before you request another order.'
  }
  return message ?? 'A tool could not complete the request. Ask to view the current cart or request a new preview.'
}

export function createTurnTools(open: () => Promise<ToolClient>, assertActive: () => void, signal?: AbortSignal) {
  const trace: Payloads['ChatResult']['trace'] = []
  let connection: Promise<ToolClient> | undefined

  return {
    trace,
    async call<Name extends ToolName>(name: Name, input: ToolPayloads[Name]['input']) {
      assertActive()
      let client: ToolClient
      try {
        const pending = connection ??= open()
        client = await (signal ? waitFor(pending, signal) : pending)
      } catch (error) {
        throw new ToolFailure(error)
      }
      assertActive()
      if (trace.length >= maxToolCalls) {
        throw new ToolFailure(new Error('The turn reached its tool call limit.'))
      }
      const entry: Payloads['ChatResult']['trace'][number] = { tool: name, outcome: 'error' }
      trace.push(entry)
      let output: ToolOutput<Name>
      try {
        const pending = client.call(name, input)
        output = await (signal ? waitFor(pending, signal) : pending)
      } catch (error) {
        throw new ToolFailure(error, name)
      }
      entry.outcome = 'ok'
      assertActive()
      return output
    },
    async close() {
      const client = await connection?.catch(() => undefined)
      await client?.close()
    },
  }
}

export function assertLeaseActive(now: number, expiresAt: number, requestId: string): void {
  if (now >= expiresAt) {
    throw new PortError({ code: 'CONFLICT', message: 'The turn lease expired.', request_id: requestId })
  }
}
