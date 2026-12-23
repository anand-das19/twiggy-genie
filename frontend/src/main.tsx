import { createRoot } from 'react-dom/client'
import { App } from './App'
import { loadApiClient } from './api'
import styles from './App.module.css'

const element = document.getElementById('root')
if (!element) throw new Error('The app root is missing.')
const root = createRoot(element)

loadApiClient()
  .then((api) => root.render(<App api={api} />))
  .catch(() => root.render(<main className={styles.content}><p role="alert">The app could not start.</p></main>))
