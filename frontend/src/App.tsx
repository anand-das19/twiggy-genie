import { useCallback, useEffect, useRef, useState } from 'react'
import { fixtureMode } from './api'
import { ApiError } from './api/client'
import type { ApiClient } from './api/client'
import type { Payloads } from './api/payloads'
import { Account } from './screens/Account'
import { Cart } from './screens/Cart'
import { Catalog } from './screens/Catalog'
import { Genie } from './screens/Genie'
import { Order } from './screens/Order'
import { Profile } from './screens/Profile'
import styles from './App.module.css'

type Session =
  | { kind: 'checking' | 'signed-out' | 'unavailable' }
  | { kind: 'signed-in'; profile: Payloads['Profile'] | null }

type Route = { name: 'profile' | 'catalog' | 'cart' | 'genie' } | { name: 'order'; orderId: string }

function currentRoute(): Route {
  const hash = window.location.hash
  if (hash === '#profile') return { name: 'profile' }
  if (hash === '#cart') return { name: 'cart' }
  if (hash === '#genie') return { name: 'genie' }
  const order = /^#order\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(hash)
  return order ? { name: 'order', orderId: order[1] } : { name: 'catalog' }
}

export function App({ api }: { api: ApiClient }) {
  const [session, setSession] = useState<Session>({ kind: 'checking' })
  const [check, setCheck] = useState(0)
  const [route, setRoute] = useState(currentRoute)
  const [latestOrderId, setLatestOrderId] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const signedInCheck = useRef<number | null>(null)
  const main = useRef<HTMLElement>(null)
  const screen = session.kind === 'signed-in' ? (session.profile === null ? 'profile' : route.name) : session.kind
  const pathOrderId = route.name === 'order' ? route.orderId : null
  const orderId = pathOrderId ?? latestOrderId

  useEffect(() => {
    const onHashChange = () => setRoute(currentRoute())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  useEffect(() => {
    let active = true
    api.getProfile()
      .then(({ profile }) => {
        if (active) {
          signedInCheck.current = check
          setSession({ kind: 'signed-in', profile })
        }
      })
      .catch((error: unknown) => {
        if (!active) return
        const unauthenticated = error instanceof ApiError && error.status === 401
        setSession({ kind: unauthenticated ? 'signed-out' : 'unavailable' })
      })
    return () => { active = false }
  }, [api, check])

  useEffect(() => {
    main.current?.querySelector('h1')?.focus()
  }, [screen, pathOrderId])

  function checkSession() {
    signedInCheck.current = null
    setSignOutError('')
    setLatestOrderId(null)
    setSession({ kind: 'checking' })
    setCheck((value) => value + 1)
  }

  const expireSession = useCallback(() => {
    if (signedInCheck.current !== check) return
    signedInCheck.current = null
    setSignOutError('')
    setLatestOrderId(null)
    setSession({ kind: 'signed-out' })
  }, [check])

  function showReceipt(order: Payloads['Order'], openFromCart = true) {
    if (signedInCheck.current !== check) return
    setLatestOrderId(order.order_id)
    if (openFromCart && currentRoute().name === 'cart') {
      setRoute({ name: 'order', orderId: order.order_id })
      window.location.hash = `#order/${order.order_id}`
    }
  }

  async function signOut() {
    if (signingOut) return
    setSigningOut(true)
    setSignOutError('')
    try {
      await api.logout()
      expireSession()
    } catch (issue) {
      if (issue instanceof ApiError && issue.status === 401) {
        expireSession()
      } else {
        setSignOutError(issue instanceof ApiError ? issue.message : 'The sign-out request failed. Try again.')
      }
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <>
      <header className={styles.topbar}>
        <div className={styles.headerInner}>
          <p className={styles.brand}>Twiggy Genie</p>
          {session.kind === 'signed-in' && (
            <>
              <nav aria-label="Main navigation" className={styles.nav}>
                <a href="#catalog" aria-current={screen === 'catalog' ? 'page' : undefined}>Catalog</a>
                <a href="#profile" aria-current={screen === 'profile' ? 'page' : undefined}>Profile</a>
                <a href="#cart" aria-current={screen === 'cart' ? 'page' : undefined}>Cart</a>
                <a href="#genie" aria-current={screen === 'genie' ? 'page' : undefined}>Genie chat</a>
                {orderId && session.profile && (
                  <a href={`#order/${orderId}`} aria-current={screen === 'order' ? 'page' : undefined}>Order</a>
                )}
              </nav>
              <button type="button" className={styles.secondary} disabled={signingOut} onClick={() => void signOut()}>
                {signingOut ? 'Signing out…' : 'Sign out'}
              </button>
            </>
          )}
        </div>
      </header>
      <main ref={main} className={styles.content}>
        {session.kind === 'checking' && <p role="status">Checking your session…</p>}
        {session.kind === 'unavailable' && (
          <section className={styles.panel}>
            <h1 tabIndex={-1}>Session check failed</h1>
            <p role="alert" className={styles.error}>The app could not check your session.</p>
            <button type="button" className={styles.primary} onClick={checkSession}>Try again</button>
          </section>
        )}
        {session.kind === 'signed-out' && <Account api={api} onAuthenticated={checkSession} />}
        {session.kind === 'signed-in' && (
          <>
            {signOutError && <p role="alert" className={styles.error}>{signOutError}</p>}
            {screen === 'profile' && (
              <Profile
                api={api}
                saved={session.profile}
                onSaved={(profile) => setSession((current) =>
                  current === session ? { kind: 'signed-in', profile } : current)}
                onSessionExpired={expireSession}
              />
            )}
            {screen === 'catalog' && session.profile && (
              <Catalog api={api} city={session.profile.city} onSessionExpired={expireSession} />
            )}
            {screen === 'cart' && <Cart api={api} onSessionExpired={expireSession} onPlaced={showReceipt} />}
            {screen === 'order' && orderId && (
              <Order key={orderId} api={api} orderId={orderId} onSessionExpired={expireSession} />
            )}
            {session.profile && (
              <Genie api={api} active={screen === 'genie'} onSessionExpired={expireSession}
                orderEventsSessionKey={fixtureMode ? null : check}
                mealTimeProfileKey={JSON.stringify(session.profile)}
                onOrder={(order) => showReceipt(order, false)} />
            )}
          </>
        )}
      </main>
    </>
  )
}
