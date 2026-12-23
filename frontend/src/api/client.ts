import type { Payloads } from './payloads'

// Each method name is the OpenAPI operation ID.
export interface ApiClient {
  signup(input: Payloads['Credentials']): Promise<Payloads['Account']>
  login(input: Payloads['Credentials']): Promise<Payloads['Account']>
  logout(): Promise<void>
  mcpToken(): Promise<Payloads['Token']>
  getProfile(): Promise<Payloads['ProfileResult']>
  putProfile(input: Payloads['Profile']): Promise<Payloads['ProfileResult']>
  searchRestaurants(input: Payloads['Search']): Promise<Payloads['SearchResult']>
  getMenu(input: Payloads['MenuInput']): Promise<Payloads['MenuResult']>
  viewCart(): Promise<Payloads['Cart']>
  editCart(input: Payloads['CartEdit']): Promise<Payloads['Cart']>
  previewOrder(): Promise<Payloads['Preview']>
  placeOrder(input: Payloads['Place']): Promise<Payloads['Order']>
  trackOrder(input: Payloads['OrderRef']): Promise<Payloads['Order']>
  cancelOrder(input: Payloads['OrderRef']): Promise<Payloads['Order']>
  chatTurn(input: Payloads['ChatTurn']): Promise<Payloads['ChatResult']>
}

type ErrorDetails = Payloads['Error']['error']

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorDetails['code'],
    message: string,
    readonly requestId?: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export function createHttpClient(send: typeof fetch = globalThis.fetch.bind(globalThis)): ApiClient {
  async function request<T>(method: string, path: string, input?: object): Promise<T> {
    const response = await send(path, {
      method,
      credentials: 'same-origin',
      headers: input ? { 'Content-Type': 'application/json' } : undefined,
      body: input ? JSON.stringify(input) : undefined,
    })

    if (response.status === 204 && response.ok) return undefined as T
    const payload = await response.json().catch(() => null)
    const requestId = response.headers.get('X-Request-Id') ?? undefined
    if (!response.ok) {
      const error = payload?.error
      if (typeof error?.code === 'string' && typeof error.message === 'string') {
        throw new ApiError(response.status, error.code, error.message, error.request_id ?? requestId)
      }
      throw new ApiError(response.status, 'INTERNAL', 'The API request failed.', requestId)
    }
    if (payload === null) {
      throw new ApiError(response.status, 'INTERNAL', 'The API response is invalid.', requestId)
    }
    return payload as T
  }

  const orderPath = ({ order_id }: Payloads['OrderRef']) =>
    `/api/orders/${encodeURIComponent(order_id)}`

  return {
    signup: (input) => request('POST', '/api/auth/signup', input),
    login: (input) => request('POST', '/api/auth/login', input),
    logout: () => request('POST', '/api/auth/logout'),
    mcpToken: () => request('POST', '/api/auth/mcp-token'),
    getProfile: () => request('GET', '/api/profile'),
    putProfile: (input) => request('PUT', '/api/profile', input),
    searchRestaurants: (input) => request('POST', '/api/restaurants/search', input),
    getMenu: (input) => request('POST', '/api/restaurants/menu', input),
    viewCart: () => request('GET', '/api/cart'),
    editCart: (input) => request('PUT', '/api/cart/items', input),
    previewOrder: () => request('POST', '/api/orders/preview'),
    placeOrder: (input) => request('POST', '/api/orders', input),
    trackOrder: (input) => request('GET', orderPath(input)),
    cancelOrder: (input) => request('POST', `${orderPath(input)}/cancel`),
    chatTurn: (input) => request('POST', '/api/chat/turn', input),
  }
}
