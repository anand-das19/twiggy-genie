import { ApiError } from './client'
import type { Payloads } from './payloads'

export type MealCategory = 'breakfast' | 'lunch' | 'snack' | 'dinner' | 'late_night'

export interface MealTimeRecommendations {
  meal_category: MealCategory
  as_of: string
  matches: Payloads['SearchResult']['matches']
}

export async function loadMealTimeRecommendations(signal: AbortSignal): Promise<MealTimeRecommendations> {
  const response = await fetch('/api/recommendations/meal-time', {
    method: 'GET',
    credentials: 'same-origin',
    signal,
  })
  if (!response.ok) {
    throw new ApiError(response.status, response.status === 401 ? 'UNAUTHENTICATED' : 'INTERNAL',
      'Meal suggestions could not load.', response.headers.get('X-Request-Id') ?? undefined)
  }
  return response.json()
}
