// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import fixtures from '../../contracts/fixtures.json'
import { App } from './App'
import { createFixtureClient } from './api/fixture-client'
import type { Payloads } from './api/payloads'

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function enterCredentials(email: string, password: string) {
  fireEvent.change(screen.getByLabelText('Email address'), { target: { value: email } })
  fireEvent.change(screen.getByLabelText('Password', { exact: true }), { target: { value: password } })
}

async function searchFor(query: string) {
  fireEvent.change(await screen.findByRole('searchbox', { name: 'Restaurant or dish' }), { target: { value: query } })
  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
}

it('starts with the fixture adapter and displays the sign-in form', async () => {
  vi.stubEnv('VITE_USE_FIXTURES', 'true')
  const { fixtureMode, loadApiClient } = await import('./api')
  expect(fixtureMode).toBe(true)
  render(<App api={await loadApiClient()} />)
  const heading = await screen.findByRole('heading', { name: 'Sign in' })
  await waitFor(() => expect(document.activeElement).toBe(heading))
})

it.each(['#catalog', '#profile'])('protects a signed-out visit to %s', async (route) => {
  window.history.replaceState(null, '', route)
  const api = createFixtureClient()
  const search = vi.spyOn(api, 'searchRestaurants')
  const menu = vi.spyOn(api, 'getMenu')
  render(<App api={api} />)
  await screen.findByRole('heading', { name: 'Sign in' })
  expect(screen.queryByRole('navigation')).toBeNull()
  expect(search).not.toHaveBeenCalled()
  expect(menu).not.toHaveBeenCalled()
})

it('shows an error for invalid sign-in credentials', async () => {
  const api = createFixtureClient()
  render(<App api={api} />)
  await screen.findByRole('heading', { name: 'Sign in' })
  enterCredentials(fixtures.Credentials.email, 'wrong-demo-password')
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect((await screen.findByRole('alert')).textContent).toBe('The email address or password is incorrect.')
  expect(screen.queryByRole('navigation')).toBeNull()
})

it('requires a profile after signup and saves the selected demo address and restrictions', async () => {
  window.history.replaceState(null, '', '#profile')
  const api = createFixtureClient()
  const save = vi.spyOn(api, 'putProfile')
  const persist = vi.spyOn(Storage.prototype, 'setItem')
  render(<App api={api} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Create an account' }))
  enterCredentials('new@example.invalid', 'valid-demo-password')
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }))
  await screen.findByRole('heading', { name: 'Set up your profile' })
  expect(screen.queryByRole('searchbox')).toBeNull()
  const city = screen.getByRole('combobox', { name: 'Demo city' })
  expect(Array.from(city.querySelectorAll('option:not([disabled])'), (option) => option.textContent))
    .toEqual(['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'])
  fireEvent.change(city, { target: { value: 'Delhi' } })
  const diet = screen.getByRole('combobox', { name: 'Diet' })
  expect(screen.getByRole('option', { name: 'Eggetarian' })).toBeDefined()
  fireEvent.change(diet, { target: { value: 'eggetarian' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Peanut' }))
  fireEvent.change(screen.getByRole('spinbutton', { name: /Default budget/ }), { target: { value: '500' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
  await screen.findByText('Profile saved.')
  expect(save).toHaveBeenCalledWith({
    city: 'Delhi', address: 'Demo address, Delhi', lat: 28.6139, lng: 77.209,
    diet: 'eggetarian', allergens: ['peanut'], budget_inr: 500,
  })
  fireEvent.click(screen.getByRole('link', { name: 'Catalog' }))
  await screen.findByRole('heading', { name: 'Restaurants in Delhi' })
  expect(persist).not.toHaveBeenCalled()
})

it('shows the empty search result and explains the ETA', async () => {
  const api = createFixtureClient()
  await api.login(fixtures.Credentials)
  render(<App api={api} />)
  await searchFor('No such dish')
  await screen.findByText('No restaurants match your search.')
  expect(screen.getByText('Delivery times are estimates.')).toBeDefined()
  expect(screen.queryByRole('button', { name: /View menu/ })).toBeNull()
})

it('shows menu items and the blocked reason when a restaurant closes after search', async () => {
  const sample = fixtures.MenuResult as Payloads['MenuResult']
  let isOpen = true
  const api = createFixtureClient(Date.now, () => ({
    ...sample,
    restaurant: { ...sample.restaurant, is_open: isOpen },
  }))
  await api.login(fixtures.Credentials)
  render(<App api={api} />)
  await searchFor('dosa')
  const menu = await screen.findByRole('button', { name: /View menu for Chaat Hub 1/ })
  isOpen = false
  fireEvent.click(menu)
  await screen.findByText('The restaurant is closed.')
  expect(screen.getByRole('heading', { name: 'Mysore Masala Dosa' })).toBeDefined()
  expect(screen.getByRole('button', { name: /Hide menu/ }).getAttribute('aria-expanded')).toBe('true')
})

it('renders the full menu with the saved allergen restriction', async () => {
  const sample = fixtures.MenuResult as Payloads['MenuResult']
  const api = createFixtureClient(Date.now, () => ({
    ...sample,
    dishes: [...sample.dishes, { ...sample.dishes[0], dish_id: 'D9901', name: 'Peanut Dosa', allergens: ['peanut'] }],
  }))
  await api.login(fixtures.Credentials)
  render(<App api={api} />)
  await searchFor('dosa')
  expect(screen.queryByRole('heading', { name: 'Peanut Dosa' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: /View menu/ }))
  await screen.findByRole('heading', { name: 'Peanut Dosa' })
  expect(screen.getByText('This dish contains an allergen you exclude.')).toBeDefined()
})

it('signs in, signs out, and hides the catalog after sign-out', async () => {
  const api = createFixtureClient()
  render(<App api={api} />)
  await screen.findByRole('heading', { name: 'Sign in' })
  enterCredentials(fixtures.Credentials.email, fixtures.Credentials.password)
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  await screen.findByRole('heading', { name: 'Restaurants in Bengaluru' })
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
  await screen.findByRole('heading', { name: 'Sign in' })
  await waitFor(() => expect(screen.queryByRole('navigation')).toBeNull())
  await expect(api.getProfile()).rejects.toMatchObject({ status: 401 })
})
