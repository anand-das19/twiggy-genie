import { createHttpClient } from './client'
import type { ApiClient } from './client'

export const fixtureMode = import.meta.env.DEV && import.meta.env.VITE_USE_FIXTURES !== 'false'

let client: Promise<ApiClient> | undefined

export function loadApiClient(): Promise<ApiClient> {
  client ??= fixtureMode
    ? import('./fixture-client').then(({ createFixtureClient }) => createFixtureClient())
    : Promise.resolve(createHttpClient())
  return client
}
