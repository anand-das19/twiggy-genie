import type { Payloads, ToolPayloads } from '../dist/types/contracts.js'

export type { Payloads, ToolPayloads }

export interface AuthContext {
  user_id: string
  scope: 'browser' | 'commerce' | 'eval'
  request_id: string
}

export type Clock = () => number
export type ToolName = keyof ToolPayloads
export type ToolOutput<Name extends ToolName> = ToolPayloads[Name]['output']
  & (Name extends 'search_restaurants' ? { diagnostics?: unknown } : unknown)

export interface ToolClient {
  call<Name extends ToolName>(
    name: Name,
    input: ToolPayloads[Name]['input'],
  ): Promise<ToolOutput<Name>>
  close(): Promise<void>
}

export type OpenToolClient = (auth: AuthContext) => Promise<ToolClient>

export interface PendingApproval {
  confirmation_id: string
  stage: 'first' | 'high'
}

export interface ChatState {
  chat_id: string
  last_result: Payloads['ChatResult'] | null
  pending: PendingApproval | null
  active_request?: unknown
}

export type ChatClaim =
  | { kind: 'replay'; result: Payloads['ChatResult'] }
  | { kind: 'claimed'; lease: string; state: ChatState }

export interface ChatStore {
  claim(auth: AuthContext, turn: Payloads['ChatTurn']): Promise<ChatClaim>
  finish(
    lease: string,
    result: Payloads['ChatResult'],
    pending: PendingApproval | null,
    activeRequest?: import('./active-request.js').ActiveRequest | null,
  ): Promise<Payloads['ChatResult']>
  abandon(lease: string): Promise<void>
}

export class PortError extends Error {
  constructor(readonly error: Payloads['Error']['error']) {
    super(error.message)
    this.name = 'PortError'
  }
}
