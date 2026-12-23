import { useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Payloads } from '../api/payloads'
import { formatPrice } from './format'
import styles from '../App.module.css'

const blockedReasons: Record<NonNullable<Payloads['Dish']['blocked_reason']>, string> = {
  RESTAURANT_CLOSED: 'The restaurant is closed.',
  DIET_BLOCKED: 'This dish does not match your diet.',
  ALLERGEN_BLOCKED: 'This dish contains an allergen you exclude.',
  UNKNOWN_FOOD_DATA: 'Food information is incomplete.',
}

interface DishListProps {
  dishes: Payloads['Dish'][]
  onAdd: (dishId: string) => void
  disabled: boolean
  restaurantOpen: boolean
}

function DishList({ dishes, onAdd, disabled, restaurantOpen }: DishListProps) {
  if (dishes.length === 0) return <p className={styles.muted}>This menu has no dishes.</p>
  return (
    <ul className={styles.dishes}>
      {dishes.map((dish) => (
        <li key={dish.dish_id} className={styles.dish}>
          <div>
            <h3>{dish.name}</h3>
            {dish.allowed && <p className={styles.muted}>{dish.eta_minutes} min estimated</p>}
            {!dish.allowed && (
              <p className={styles.blocked}>
                {dish.blocked_reason ? blockedReasons[dish.blocked_reason] : 'This dish is unavailable.'}
              </p>
            )}
          </div>
          <div className={styles.dishActions}>
            <strong>{formatPrice(dish.unit_price_inr)}</strong>
            {dish.allowed && restaurantOpen && (
              <button type="button" className={styles.secondary} disabled={disabled}
                aria-label={`Add ${dish.name} to cart`} onClick={() => onAdd(dish.dish_id)}>Add to cart</button>
            )}
          </div>
        </li>
      ))}
    </ul>
  )
}

interface CatalogProps {
  api: ApiClient
  city: Payloads['City']
  onSessionExpired: () => void
}

export function Catalog({ api, city, onSessionExpired }: CatalogProps) {
  const [results, setResults] = useState<Payloads['SearchResult'] | null>(null)
  const [pending, setPending] = useState<'search' | 'menu' | 'cart' | null>(null)
  const [selection, setSelection] = useState<Payloads['MenuResult'] | null>(null)
  const [menuError, setMenuError] = useState('')
  const [searchError, setSearchError] = useState('')
  const [cartError, setCartError] = useState('')
  const [cartNotice, setCartNotice] = useState('')

  function describeError(issue: unknown, fallback: string) {
    if (issue instanceof ApiError && issue.status === 401) {
      onSessionExpired()
      return ''
    }
    return issue instanceof ApiError ? issue.message : fallback
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const query = String(new FormData(event.currentTarget).get('query')).trim()
    setPending('search')
    setSearchError('')
    setMenuError('')
    setCartError('')
    setCartNotice('')
    setSelection(null)
    setResults(null)
    try {
      setResults(await api.searchRestaurants(query ? { query } : {}))
    } catch (issue) {
      setSearchError(describeError(issue, 'The search failed. Try again.'))
    } finally {
      setPending(null)
    }
  }

  async function addToCart(dishId: string) {
    if (pending) return
    setPending('cart')
    setCartError('')
    setCartNotice('')
    try {
      const cart = await api.viewCart()
      const quantity = (cart.items.find((item) => item.dish_id === dishId)?.quantity ?? 0) + 1
      if (quantity > 20) {
        setCartError('The cart can contain up to 20 units of this dish.')
        return
      }
      await api.editCart({ dish_id: dishId, quantity, expected_revision: cart.revision })
      setCartNotice('Dish added to your cart.')
    } catch (issue) {
      if (issue instanceof ApiError && issue.status === 409) {
        try {
          await api.viewCart()
          setCartNotice('Cart refreshed. Review it before you try again.')
        } catch (refreshIssue) {
          setCartError(describeError(refreshIssue, 'The cart could not reload. Try again.'))
          return
        }
      }
      setCartError(describeError(issue, 'The dish could not be added. Try again.'))
    } finally {
      setPending(null)
    }
  }

  async function toggleMenu(restaurantId: string) {
    if (pending) return
    if (selection?.restaurant.restaurant_id === restaurantId) {
      setSelection(null)
      return
    }
    setPending('menu')
    setMenuError('')
    setSelection(null)
    try {
      setSelection(await api.getMenu({ restaurant_id: restaurantId }))
    } catch (issue) {
      setMenuError(describeError(issue, 'The menu request failed. Try again.'))
    } finally {
      setPending(null)
    }
  }

  const count = results?.matches.length ?? 0

  return (
    <section aria-labelledby="catalog-title" className={styles.stack}>
      <div className={styles.panel}>
        <h1 id="catalog-title" tabIndex={-1}>Restaurants in {city}</h1>
        <p className={styles.muted}>Delivery times are estimates.</p>
        <form onSubmit={search} className={styles.search}>
          <label className={styles.field}>
            Restaurant or dish
            <input name="query" type="search" maxLength={48} placeholder="Search by name" />
          </label>
          <button className={styles.primary} disabled={pending !== null}>
            {pending === 'search' ? 'Searching…' : 'Search'}
          </button>
        </form>
      </div>
      {searchError && <p role="alert" className={styles.error}>{searchError}</p>}
      {menuError && <p role="alert" className={styles.error}>{menuError}</p>}
      {cartError && <p role="alert" className={styles.error}>{cartError}</p>}
      {(pending === 'cart' || cartNotice) && (
        <p role="status" className={styles.muted}>
          {pending === 'cart' ? 'Updating cart…' : <>{cartNotice} <a href="#cart">View cart</a></>}
        </p>
      )}
      <div role="status" aria-live="polite" className={styles.muted}>
        {pending === 'search' && 'Searching restaurants…'}
        {pending === 'menu' && 'Loading menu…'}
        {!pending && selection && `Menu loaded for ${selection.restaurant.name}.`}
        {!pending && !selection && results && (count === 0
          ? 'No restaurants match your search.'
          : `${count} ${count === 1 ? 'restaurant' : 'restaurants'} found.`)}
      </div>
      {results?.matches.map((match) => {
        const { restaurant, eta_minutes, dishes } = match
        const openMenu = selection?.restaurant.restaurant_id === restaurant.restaurant_id ? selection : null
        const current = openMenu?.restaurant ?? restaurant
        const menuId = `menu-${restaurant.restaurant_id}`
        return (
          <article key={restaurant.restaurant_id} className={styles.panel}>
            <header className={styles.restaurant}>
              <div>
                <h2>{current.name}</h2>
                <p className={styles.muted}>
                  {current.cuisine} · {current.rating.toFixed(1)} / 5
                  {current.is_open && ` · ${eta_minutes} min estimated`}
                </p>
                <p className={current.is_open ? styles.muted : styles.blocked}>
                  {current.is_open ? 'Open' : 'Closed'} · {current.open_hours}
                </p>
              </div>
              <button
                type="button"
                className={styles.secondary}
                aria-expanded={openMenu !== null}
                aria-controls={menuId}
                aria-label={`${openMenu ? 'Hide menu' : 'View menu'} for ${current.name}`}
                disabled={pending !== null}
                onClick={() => void toggleMenu(restaurant.restaurant_id)}
              >
                {openMenu ? 'Hide menu' : 'View menu'}
              </button>
            </header>
            {!openMenu && <DishList dishes={dishes} restaurantOpen={current.is_open}
              onAdd={(id) => void addToCart(id)} disabled={pending !== null} />}
            <div id={menuId} hidden={!openMenu}>
              {openMenu && <DishList dishes={openMenu.dishes} restaurantOpen={current.is_open}
                onAdd={(id) => void addToCart(id)} disabled={pending !== null} />}
            </div>
          </article>
        )
      })}
    </section>
  )
}
