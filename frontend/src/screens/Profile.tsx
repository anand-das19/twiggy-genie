import { useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import type { Payloads } from '../api/payloads'
import styles from '../App.module.css'

export const demoAddresses = {
  Bengaluru: { address: 'Demo address, Bengaluru', lat: 13.041, lng: 77.612 },
  Mumbai: { address: 'Demo address, Mumbai', lat: 19.076, lng: 72.8777 },
  Delhi: { address: 'Demo address, Delhi', lat: 28.6139, lng: 77.209 },
  Hyderabad: { address: 'Demo address, Hyderabad', lat: 17.385, lng: 78.4867 },
  Chennai: { address: 'Demo address, Chennai', lat: 13.0827, lng: 80.2707 },
  Pune: { address: 'Demo address, Pune', lat: 18.5204, lng: 73.8567 },
} satisfies Record<Payloads['City'], Pick<Payloads['Profile'], 'address' | 'lat' | 'lng'>>

const diets: Record<Payloads['Diet'], string> = {
  any: 'Any diet', veg: 'Vegetarian', egg: 'Vegetarian with egg', eggetarian: 'Eggetarian',
  nonveg: 'Non-vegetarian', jain: 'Jain',
}

const allergens: Record<Payloads['Allergen'], string> = {
  peanut: 'Peanut', tree_nut: 'Tree nut', dairy: 'Dairy', gluten: 'Gluten', soy: 'Soy',
  shellfish: 'Shellfish', egg: 'Egg', fish: 'Fish', sesame: 'Sesame',
}

interface ProfileProps {
  api: ApiClient
  saved: Payloads['Profile'] | null
  onSaved: (profile: Payloads['Profile']) => void
  onSessionExpired: () => void
}

export function Profile({ api, saved, onSaved, onSessionExpired }: ProfileProps) {
  const [city, setCity] = useState<Payloads['City'] | ''>(saved?.city ?? '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const location = city === '' ? null : city === saved?.city ? saved : demoAddresses[city]

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || !city || !location) return
    const form = new FormData(event.currentTarget)
    const budget = String(form.get('budget'))
    setPending(true)
    setError('')
    setNotice('')
    try {
      const result = await api.putProfile({
        city,
        address: location.address,
        lat: location.lat,
        lng: location.lng,
        diet: form.get('diet') as Payloads['Diet'],
        allergens: form.getAll('allergens') as Payloads['Allergen'][],
        budget_inr: budget === '' ? null : Number(budget),
      })
      if (result.profile) {
        onSaved(result.profile)
        setNotice('Profile saved.')
      } else setError('The profile was not saved. Try again.')
    } catch (issue) {
      if (issue instanceof ApiError && issue.status === 401) onSessionExpired()
      else setError(issue instanceof ApiError ? issue.message : 'The profile request failed. Try again.')
    } finally {
      setPending(false)
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="profile-title">
      <h1 id="profile-title" tabIndex={-1}>{saved ? 'Your profile' : 'Set up your profile'}</h1>
      {!saved && <p className={styles.muted}>Save a profile to browse restaurants in your city.</p>}
      <form className={styles.stack} onSubmit={submit}>
        <fieldset className={styles.group} disabled={pending}>
          <legend>Delivery</legend>
          <label className={styles.field}>
            Demo city
            <select required value={city} onChange={(event) => setCity(event.target.value as typeof city)}>
              <option value="" disabled>Select a city</option>
              {Object.keys(demoAddresses).map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          {location && <p className={styles.muted}>{location.address}</p>}
        </fieldset>
        <fieldset className={styles.group} disabled={pending}>
          <legend>Food preferences</legend>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              Diet
              <select name="diet" defaultValue={saved?.diet ?? 'any'}>
                {Object.entries(diets).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <div className={styles.field}>
              <label htmlFor="profile-budget">Default budget (INR)</label>
              <input
                id="profile-budget"
                name="budget"
                type="number"
                min={1}
                max={50000}
                step={1}
                aria-describedby="budget-hint"
                defaultValue={saved?.budget_inr ?? ''}
              />
              <span id="budget-hint" className={styles.muted}>Leave blank for no limit.</span>
            </div>
          </div>
          <fieldset className={styles.checkGroup}>
            <legend>Allergens to exclude</legend>
            <div className={styles.checkGrid}>
              {Object.entries(allergens).map(([value, label]) => (
                <label key={value} className={styles.check}>
                  <input
                    name="allergens"
                    value={value}
                    type="checkbox"
                    defaultChecked={saved?.allergens.includes(value as Payloads['Allergen'])}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
        </fieldset>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {notice && <p className={styles.muted} role="status">{notice}</p>}
        <button className={styles.primary} disabled={pending}>{pending ? 'Saving…' : 'Save profile'}</button>
      </form>
    </section>
  )
}
