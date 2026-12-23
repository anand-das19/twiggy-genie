import { useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError } from '../api/client'
import type { ApiClient } from '../api/client'
import styles from '../App.module.css'

export function Account({ api, onAuthenticated }: { api: ApiClient; onAuthenticated: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const signingUp = mode === 'signup'

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const form = new FormData(event.currentTarget)
    setPending(true)
    setError('')
    try {
      await api[mode]({ email: String(form.get('email')).trim(), password: String(form.get('password')) })
      onAuthenticated()
    } catch (issue) {
      setError(issue instanceof ApiError ? issue.message : 'The account request failed. Try again.')
    } finally {
      setPending(false)
    }
  }

  return (
    <section className={`${styles.panel} ${styles.account}`} aria-labelledby="account-title">
      <h1 id="account-title" tabIndex={-1}>{signingUp ? 'Create an account' : 'Sign in'}</h1>
      <p className={styles.muted}>Use a demo email address and password.</p>
      <form key={mode} onSubmit={submit} className={styles.stack}>
        <label className={styles.field}>
          Email address
          <input name="email" type="email" autoComplete="username" maxLength={254} required />
        </label>
        <div className={styles.field}>
          <label htmlFor="account-password">Password</label>
          <input
            id="account-password"
            name="password"
            type="password"
            autoComplete={signingUp ? 'new-password' : 'current-password'}
            minLength={signingUp ? 12 : undefined}
            maxLength={128}
            aria-describedby={signingUp ? 'password-length' : undefined}
            required
          />
          {signingUp && <span id="password-length" className={styles.muted}>Use 12 to 128 characters.</span>}
        </div>
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <button className={styles.primary} disabled={pending}>
          {pending ? 'Please wait…' : signingUp ? 'Create account' : 'Sign in'}
        </button>
      </form>
      <button
        type="button"
        className={styles.textButton}
        disabled={pending}
        onClick={() => {
          setError('')
          setMode(signingUp ? 'login' : 'signup')
        }}
      >
        {signingUp ? 'Back to sign in' : 'Create an account'}
      </button>
    </section>
  )
}
