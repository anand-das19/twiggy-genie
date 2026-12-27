import { useEffect, useId, useState } from 'react'
import { ApiError } from '../api/client'
import { loadMealTimeRecommendations } from '../api/meal-time'
import type { MealCategory, MealTimeRecommendations } from '../api/meal-time'
import type { Payloads } from '../api/payloads'
import styles from '../App.module.css'
import panelStyles from './MealTimePanel.module.css'
import { formatPrice } from './format'

const titles: Record<MealCategory, string> = {
  breakfast: 'Breakfast suggestions',
  lunch: 'Lunch suggestions',
  snack: 'Snack suggestions',
  dinner: 'Dinner suggestions',
  late_night: 'Late-night suggestions',
}

export interface MealTimePanelProps {
  onSelect: (dish: Payloads['Dish'], restaurant: Payloads['Restaurant']) => void
  load?: typeof loadMealTimeRecommendations
  selectionDisabled?: boolean
}

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: MealTimeRecommendations }

export function MealTimePanel({
  onSelect, load = loadMealTimeRecommendations, selectionDisabled = false,
}: MealTimePanelProps) {
  const titleId = useId()
  const [state, setState] = useState<LoadState>({ status: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    setState({ status: 'loading' })
    async function fetchSuggestions() {
      try {
        const data = await load(controller.signal)
        if (!controller.signal.aborted) setState({ status: 'ready', data })
      } catch (issue) {
        if (controller.signal.aborted) return
        const message = issue instanceof ApiError && issue.status === 401
          ? 'Sign in to see meal suggestions.'
          : 'Meal suggestions could not load.'
        setState({ status: 'error', message })
      }
    }
    void fetchSuggestions()
    return () => controller.abort()
  }, [load])

  const title = state.status === 'ready' ? titles[state.data.meal_category] : 'Meal suggestions'
  return (
    <section aria-labelledby={titleId} className={styles.panel}>
      <h2 id={titleId}>{title}</h2>
      {state.status === 'loading' && <p role="status" className={styles.muted}>Loading meal suggestions…</p>}
      {state.status === 'error' && <p role="alert" className={styles.error}>{state.message}</p>}
      {state.status === 'ready' && (state.data.matches.length === 0
        ? <p role="status" className={styles.muted}>No dishes match your profile right now.</p>
        : <ul className={styles.dishes}>
          {state.data.matches.flatMap(({ restaurant, dishes }) => dishes.map((dish) => (
            <li key={dish.dish_id} className={`${styles.dish} ${panelStyles.dish}`}>
              <div>
                <h3>{dish.name}</h3>
                <p className={styles.muted}>{restaurant.name} · {dish.eta_minutes} min estimated</p>
              </div>
              <div className={styles.dishActions}>
                <strong>{formatPrice(dish.unit_price_inr)}</strong>
                <button type="button" className={styles.secondary}
                  aria-label={`Select ${dish.name} from ${restaurant.name}`}
                  disabled={selectionDisabled} onClick={() => onSelect(dish, restaurant)}>Select</button>
              </div>
            </li>
          )))}
        </ul>)}
    </section>
  )
}
