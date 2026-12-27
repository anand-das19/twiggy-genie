// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import fixtures from '../../../contracts/fixtures.json'
import { ApiError } from '../api/client'
import { loadMealTimeRecommendations } from '../api/meal-time'
import type { MealTimeRecommendations } from '../api/meal-time'
import { formatPrice } from './format'
import { MealTimePanel } from './MealTimePanel'

const empty: MealTimeRecommendations = {
  meal_category: 'late_night',
  as_of: '2027-01-01T18:30:00.000Z',
  matches: [],
}
const ready: MealTimeRecommendations = {
  ...empty,
  meal_category: 'dinner',
  matches: fixtures.SearchResult.matches as MealTimeRecommendations['matches'],
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows loading and then an empty category for a completed request', async () => {
  render(<MealTimePanel load={async () => empty} onSelect={vi.fn()} />)
  expect(screen.getByRole('status').textContent).toContain('Loading')
  expect(await screen.findByRole('heading', { name: 'Late-night suggestions' })).toBeTruthy()
  expect(screen.getByRole('status').textContent).toContain('No dishes')
  expect(screen.queryByRole('button')).toBeNull()
})

it.each([
  [new Error('network failure'), 'Meal suggestions could not load.'],
  [new ApiError(401, 'UNAUTHENTICATED', 'Unauthorized'), 'Sign in to see meal suggestions.'],
])('shows an error when the request fails', async (error, message) => {
  render(<MealTimePanel load={async () => { throw error }} onSelect={vi.fn()} />)
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(screen.queryByRole('button')).toBeNull()
})

it('displays catalogue details and sends a selection only after a click', async () => {
  const onSelect = vi.fn()
  const load = async () => ready
  const { rerender } = render(
    <form onSubmit={(event) => { event.preventDefault(); onSelect('submitted') }}>
      <MealTimePanel load={load} onSelect={onSelect} selectionDisabled />
    </form>,
  )
  expect(await screen.findByRole('heading', { name: 'Dinner suggestions' })).toBeTruthy()
  const { restaurant, dishes: [dish] } = ready.matches[0]
  const card = screen.getByRole('heading', { name: dish.name }).closest('li')!
  expect(within(card).getByText(formatPrice(dish.unit_price_inr))).toBeTruthy()
  expect(within(card).getByText(`${restaurant.name} · ${dish.eta_minutes} min estimated`)).toBeTruthy()
  const button = within(card).getByRole('button') as HTMLButtonElement
  expect(button.type).toBe('button')
  expect(button.disabled).toBe(true)
  fireEvent.click(button)
  expect(onSelect).not.toHaveBeenCalled()

  rerender(<form onSubmit={(event) => { event.preventDefault(); onSelect('submitted') }}>
    <MealTimePanel load={load} onSelect={onSelect} />
  </form>)
  fireEvent.click(button)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(dish, restaurant)
})

it('aborts an old account request when the keyed panel remounts', async () => {
  let signal: AbortSignal | undefined
  let finish!: (value: MealTimeRecommendations) => void
  const pending = new Promise<MealTimeRecommendations>((resolve) => { finish = resolve })
  const onSelect = vi.fn()
  const { rerender } = render(<MealTimePanel key="first" onSelect={onSelect} load={(requestSignal) => {
    signal = requestSignal
    return pending
  }} />)
  rerender(<MealTimePanel key="second" onSelect={onSelect} load={async () => empty} />)
  expect(signal?.aborted).toBe(true)
  await act(async () => { finish(ready) })
  expect(await screen.findByRole('heading', { name: 'Late-night suggestions' })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'Dinner suggestions' })).toBeNull()
})

it('loads through a same-origin GET and passes the abort signal', async () => {
  const send = vi.fn().mockResolvedValue(Response.json(ready))
  vi.stubGlobal('fetch', send)
  const { signal } = new AbortController()
  await expect(loadMealTimeRecommendations(signal)).resolves.toEqual(ready)
  expect(send).toHaveBeenCalledExactlyOnceWith('/api/recommendations/meal-time', {
    method: 'GET', credentials: 'same-origin', signal,
  })
})
