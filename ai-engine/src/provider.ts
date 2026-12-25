import type { Model, ModelRequest, ModelResponse } from './model.js'

export const providerDeadlineMs = 12_000
export const chatDeadlineMs = 20_000
export const maxRequestTokens = 2_000
export const maxCompletionTokens = 512
export const zeroUsage = { input_tokens: 0, output_tokens: 0 }

type Usage = ModelResponse['usage']
type ProviderScope = 'browser' | 'eval'
type ProviderMode = 'live' | 'degraded' | 'fixture'
type Limits = { rpm: number; daily: number; reserve: number }

export class ProviderError extends Error {
  constructor(message: string, readonly usage: Usage = zeroUsage, readonly category = 'provider_failure', readonly status: number | null = null) {
    super(message)
    this.name = 'ProviderError'
  }
}

function limit(value: string | undefined, defaultValue: number, min: number) {
  if (value === undefined) return defaultValue
  const number = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new Error('An AI limit has an invalid value.')
  }
  return Math.min(number, defaultValue)
}

export function readProviderConfig(env: NodeJS.ProcessEnv) {
  const mode = env.AI_MODE ?? 'live'
  if (mode !== 'live' && mode !== 'fixture' && mode !== 'degraded') {
    throw new Error('AI_MODE must be live, fixture, or degraded.')
  }
  const daily = limit(env.AI_DAILY_LIMIT, 85, 1)
  return {
    mode: mode as ProviderMode,
    apiKey: env.GROQ_API_KEY?.trim(),
    model: env.GROQ_MODEL?.trim() || 'openai/gpt-oss-20b',
    limits: {
      rpm: limit(env.AI_RPM, 3, 1),
      daily,
      reserve: Math.min(daily, limit(env.AI_EVAL_RESERVE, 45, 0)),
    },
  }
}

export function createProviderLimiter() {
  let calls: { time: number; scope: ProviderScope }[] = []
  return {
    take(scope: ProviderScope, now: number, limits: Limits) {
      calls = calls.filter(({ time }) => now - time < 86_400_000)
      const minute = calls.filter(({ time }) => now - time < 60_000).length
      const browser = calls.filter((call) => call.scope === 'browser').length
      if (minute >= limits.rpm || calls.length >= limits.daily
        || (scope === 'browser' && browser >= limits.daily - limits.reserve)) {
        throw new ProviderError('The live model request limit is reached.', zeroUsage, 'application_limit')
      }
      calls.push({ time: now, scope })
    },
  }
}

export const processProviderLimiter = createProviderLimiter()

function serializeGroqSchema(schema: ModelRequest['responseSchema']): string {
  // Groq rejects uniqueItems. The original schema still checks uniqueness locally.
  const projected = { ...schema }
  if (projected.properties && typeof projected.properties === 'object') {
    projected.required = Object.keys(projected.properties)
  }
  return JSON.stringify(projected, (key, value) => key === 'uniqueItems' ? undefined : value)
}

export function estimateInputTokens(request: ModelRequest): number {
  const bytes = Buffer.byteLength(request.prompt) + Buffer.byteLength(serializeGroqSchema(request.responseSchema))
  return Math.ceil(bytes / 2) + 128
}

function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 20_000 ? value : 0
}

export function createGroqModel(options: { apiKey: string; model: string; fetch?: typeof fetch }): Model {
  const fetchProvider = options.fetch ?? fetch
  return {
    async complete(request) {
      if (!request.responseSchema || estimateInputTokens(request) + maxCompletionTokens > maxRequestTokens) {
        throw new ProviderError('The live model request exceeds its input limit.', zeroUsage, 'input_limit')
      }
      request.signal?.throwIfAborted()
      const response = await fetchProvider('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
        ...(request.signal ? { signal: request.signal } : {}),
        body: JSON.stringify({
          model: options.model,
          messages: [{ role: 'user', content: request.prompt }],
          ...(options.model.startsWith('openai/gpt-oss-') ? { reasoning_effort: 'low' } : {}),
          max_completion_tokens: maxCompletionTokens,
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'genie_intent', strict: true, schema: JSON.parse(serializeGroqSchema(request.responseSchema)) },
          },
        }),
      })
      const body = await response.json().catch(() => null) as {
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }
        choices?: { finish_reason?: string; message?: { content?: unknown } }[]
      } | null
      const usage = {
        input_tokens: tokenCount(body?.usage?.prompt_tokens),
        output_tokens: tokenCount(body?.usage?.completion_tokens),
      }
      if (process.env.AI_DIAGNOSTICS === 'true') {
        const category = response.status === 429 ? 'rate_limit' : response.status === 400 ? 'schema_or_request' : response.ok ? 'success' : 'provider_http'
        console.info(JSON.stringify({ component: 'ai_engine', event: 'provider_response', status: response.status, category }))
      }
      const choice = body?.choices?.[0]
      const content = choice?.message?.content
      if (!response.ok || choice?.finish_reason !== 'stop' || typeof content !== 'string') {
        const category = response.status === 429 ? 'rate_limit' : response.status === 400 ? 'schema_or_request' : response.ok ? 'incomplete_response' : 'provider_http'
        throw new ProviderError('The live model did not return a complete response.', usage, category, response.status)
      }
      try {
        return { value: JSON.parse(content) as unknown, usage }
      } catch {
        throw new ProviderError('The live model returned invalid JSON.', usage, 'invalid_json', response.status)
      }
    },
  }
}
