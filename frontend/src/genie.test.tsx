// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import examples from '../../contracts/fixtures.json'
import { App } from './App'
import { createFixtureClient } from './api/fixture-client'
import type { Payloads } from './api/payloads'

const fixtures = examples as Pick<Payloads, keyof typeof examples>

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

async function chatClient(budget = 400) {
  const api = createFixtureClient()
  await api.login(fixtures.Credentials)
  await api.putProfile({ ...fixtures.Profile, budget_inr: budget })
  window.history.replaceState(null, '', '#genie')
  return api
}

async function message(text: string) {
  fireEvent.change(await screen.findByRole('textbox', { name: 'Message to Genie' }), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
}

it('protects the chat route on signed-out visits', async () => {
  window.history.replaceState(null, '', '#genie')
  const api = createFixtureClient()
  const chat = vi.spyOn(api, 'chatTurn')
  render(<App api={api} />)
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(screen.queryByRole('heading', { name: 'Genie chat' })).toBeNull()
  expect(chat).not.toHaveBeenCalled()
})

it('shows questions and refusals and sends a fresh turn ID with the existing chat ID', async () => {
  const api = await chatClient()
  const chat = vi.spyOn(api, 'chatTurn')
  render(<App api={api} />)
  await message('I want lunch.')
  await screen.findByText('Would you like a dosa?')
  await message('Get me 7 dosas.')
  await screen.findByRole('heading', { name: 'Request declined' })
  expect(screen.getByText('The cart total is above the budget.')).toBeDefined()
  const first = chat.mock.calls[0][0]
  const second = chat.mock.calls[1][0]
  const firstResult = await chat.mock.results[0].value
  expect(first).toEqual({ action: 'message', text: 'I want lunch.', turn_id: expect.any(String) })
  expect(second).toEqual({
    action: 'message', text: 'Get me 7 dosas.', turn_id: expect.any(String), chat_id: firstResult.chat_id,
  })
  expect(second.turn_id).not.toBe(first.turn_id)
  expect(screen.queryByRole('button', { name: 'Confirm order' })).toBeNull()
  expect((await api.viewCart()).items).toEqual([])
})

it('waits for a high-value result before showing the second confirmation and then links to the receipt', async () => {
  const api = await chatClient(3000)
  const chat = vi.spyOn(api, 'chatTurn')
  render(<App api={api} />)
  await message('Get me 7 dosas.')
  const confirm = await screen.findByRole('button', { name: 'Confirm order' })
  const firstResult = await chat.mock.results[0].value
  expect(screen.getByRole('heading', { name: 'Order preview' })).toBeDefined()
  expect(screen.getByText('Total ₹2,401')).toBeDefined()
  expect(screen.queryByRole('button', { name: 'Confirm high-value order' })).toBeNull()
  fireEvent.click(confirm)
  const confirmHigh = await screen.findByRole('button', { name: 'Confirm high-value order' })
  expect(screen.getByRole('heading', { name: 'Second confirmation' })).toBeDefined()
  expect(screen.queryByRole('link', { name: 'View order receipt' })).toBeNull()
  expect(chat.mock.calls[1][0]).toEqual({
    action: 'confirm', turn_id: expect.any(String), chat_id: firstResult.chat_id,
    confirmation_id: firstResult.preview.confirmation_id,
  })
  fireEvent.click(confirmHigh)
  const receipt = await screen.findByRole('link', { name: 'View order receipt' })
  const orderResult = await chat.mock.results[2].value
  expect(chat.mock.calls[2][0]).toEqual({
    action: 'confirm_high', turn_id: expect.any(String), chat_id: firstResult.chat_id,
    confirmation_id: firstResult.preview.confirmation_id,
  })
  expect(new Set(chat.mock.calls.map(([turn]) => turn.turn_id)).size).toBe(3)
  expect(receipt.getAttribute('href')).toBe(`#order/${orderResult.order.order_id}`)
  fireEvent.click(receipt)
  await screen.findByRole('status', { name: '' })
  await screen.findByText('Placed', { selector: '[role=status]' })
})

it('retries the same confirmation turn after its response is lost', async () => {
  const api = await chatClient()
  const original = api.chatTurn
  let lost = false
  let receiptId: string | undefined
  const chat = vi.spyOn(api, 'chatTurn').mockImplementation(async (input) => {
    const result = await original(input)
    if (input.action === 'confirm' && !lost) {
      lost = true
      receiptId = result.order?.order_id
      throw new TypeError('Connection lost after placement')
    }
    return result
  })
  render(<App api={api} />)
  await message(fixtures.ChatTurn.text!)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm order' }))
  const retry = await screen.findByRole('button', { name: 'Retry action' })
  expect(receiptId).toBeDefined()
  expect((screen.getByRole('textbox', { name: 'Message to Genie' }) as HTMLInputElement).disabled).toBe(true)
  fireEvent.click(retry)
  expect((await screen.findByRole('link', { name: 'View order receipt' })).getAttribute('href')).toBe(`#order/${receiptId}`)
  expect(chat.mock.calls[2][0]).toEqual(chat.mock.calls[1][0])
  expect(chat).toHaveBeenCalledTimes(3)
})

it('sends cancel_preview for the active preview and removes confirmation controls', async () => {
  const api = await chatClient()
  const chat = vi.spyOn(api, 'chatTurn')
  render(<App api={api} />)
  await message(fixtures.ChatTurn.text!)
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel preview' }))
  await screen.findByText('The preview was cancelled.')
  const response = await chat.mock.results[0].value
  expect(chat.mock.calls[1][0]).toEqual({
    action: 'cancel_preview', turn_id: expect.any(String), chat_id: response.chat_id,
    confirmation_id: response.preview.confirmation_id,
  })
  expect(screen.queryByRole('button', { name: 'Confirm order' })).toBeNull()
})

it('reloads the cart after a stale confirmation and requires a fresh preview', async () => {
  const api = await chatClient()
  const viewCart = vi.spyOn(api, 'viewCart')
  render(<App api={api} />)
  await message(fixtures.ChatTurn.text!)
  const confirm = await screen.findByRole('button', { name: 'Confirm order' })
  await api.editCart({ ...fixtures.CartEdit, quantity: 0, expected_revision: 1 })
  fireEvent.click(confirm)
  const current = await screen.findByRole('region', { name: 'Current cart' })
  expect(within(current).getByText('Your cart is empty.')).toBeDefined()
  expect(within(current).getByText('Ask Genie for a new preview to continue.')).toBeDefined()
  expect(viewCart).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: 'Confirm order' })).toBeNull()
})

it('renders suggestions and cart turns and leaves direct browsing available in degraded mode', async () => {
  const api = await chatClient()
  const original = api.chatTurn
  vi.spyOn(api, 'chatTurn')
    .mockImplementationOnce(async (turn) => ({
      ...await original(turn), kind: 'suggestions', mode: 'degraded',
      message: 'Try this dish.', matches: fixtures.SearchResult.matches,
    }))
    .mockImplementationOnce(async (turn) => ({
      ...await original(turn), kind: 'cart', message: 'The dosa is in your cart.', preview: null,
    }))
  render(<App api={api} />)
  await message('What is available?')
  await screen.findByRole('heading', { name: 'Suggestions' })
  expect(within(screen.getByRole('list', { name: 'Restaurant results' })).getByText('Mysore Masala Dosa')).toBeDefined()
  expect(screen.getByRole('link', { name: 'Browse restaurants' })).toBeDefined()
  fireEvent.click(screen.getByRole('link', { name: 'open your cart' }))
  await screen.findByRole('heading', { name: 'Your cart' })
  fireEvent.click(screen.getByRole('link', { name: 'Genie chat' }))
  await screen.findByRole('heading', { name: 'Suggestions' })
  await message(fixtures.ChatTurn.text!)
  await screen.findByRole('heading', { name: 'Cart updated' })
  expect(screen.getByText('Total ₹343')).toBeDefined()
  expect(screen.queryByRole('button', { name: 'Confirm order' })).toBeNull()
})

it('requests an MCP token only on demand and clears it on dismissal and navigation', async () => {
  const api = await chatClient()
  const token = vi.spyOn(api, 'mcpToken')
  const storage = vi.spyOn(Storage.prototype, 'setItem')
  render(<App api={api} />)
  const open = await screen.findByRole('button', { name: 'MCP connection' })
  expect(token).not.toHaveBeenCalled()
  fireEvent.click(open)
  expect(token).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Generate token' }))
  const field = await screen.findByRole('textbox', { name: 'MCP access token' }) as HTMLInputElement
  expect(field.value).toBe(fixtures.Token.access_token)
  expect(storage).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Close connection' }))
  expect(screen.queryByRole('textbox', { name: 'MCP access token' })).toBeNull()
  expect(document.activeElement).toBe(open)
  fireEvent.click(open)
  fireEvent.click(screen.getByRole('button', { name: 'Generate token' }))
  await screen.findByRole('textbox', { name: 'MCP access token' })
  fireEvent.click(screen.getByRole('link', { name: 'Cart' }))
  await screen.findByRole('heading', { name: 'Your cart' })
  fireEvent.click(screen.getByRole('link', { name: 'Genie chat' }))
  await screen.findByRole('heading', { name: 'Genie chat' })
  expect(screen.queryByRole('textbox', { name: 'MCP access token' })).toBeNull()
  expect(token).toHaveBeenCalledTimes(2)
})

it('ignores a token response that arrives after the panel closes', async () => {
  const api = await chatClient()
  let finish!: (value: Payloads['Token']) => void
  const issued = new Promise<Payloads['Token']>((resolve) => { finish = resolve })
  vi.spyOn(api, 'mcpToken').mockReturnValueOnce(issued)
  render(<App api={api} />)
  const open = await screen.findByRole('button', { name: 'MCP connection' })
  fireEvent.click(open)
  fireEvent.click(screen.getByRole('button', { name: 'Generate token' }))
  fireEvent.click(screen.getByRole('button', { name: 'Close connection' }))
  await act(async () => { finish(fixtures.Token) })
  fireEvent.click(open)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Generate token' })).toBeDefined())
  expect(screen.queryByRole('textbox', { name: 'MCP access token' })).toBeNull()
})
