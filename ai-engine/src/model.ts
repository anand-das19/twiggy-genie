import type { Payloads } from '../dist/types/contracts.js'

export interface ModelRequest {
  prompt: string
  responseSchema?: Readonly<Record<string, unknown>>
  signal?: AbortSignal
}

export interface ModelResponse {
  value: unknown
  usage: Payloads['ChatResult']['usage']
}

export interface Model {
  complete(request: ModelRequest): Promise<ModelResponse>
}
