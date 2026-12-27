import { useLayoutEffect, useRef, useState } from 'react'
import ui from '../App.module.css'

const errorMessage = {
  aborted: 'Recording cancelled.',
  'audio-capture': 'The microphone is unavailable.',
  'language-not-supported': 'This browser cannot recognize the selected language.',
  network: 'The speech recognition service could not connect.',
  'no-speech': 'No speech was recognized. Try again or type your message.',
  'not-allowed': 'Microphone access was denied. Check your browser permissions or type your message.',
  'service-not-allowed': 'The browser blocked speech recognition. You can still type your message.',
  'recognition-failed': 'Speech recognition failed. Try again or type your message.',
}

export type VoiceInputError = keyof typeof errorMessage

export interface VoiceInputProps {
  onTranscript: (text: string) => void
  onError: (code: VoiceInputError) => void
}

type Language = 'en-IN' | 'hi-IN'
type Phase = 'idle' | 'starting' | 'recording' | 'stopping'

interface RecognitionResult extends ArrayLike<{ transcript: string }> {
  readonly isFinal: boolean
}

interface Recognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onstart: (() => void) | null
  onend: (() => void) | null
  onnomatch: (() => void) | null
  onresult: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  start(): void
  stop(): void
  abort(): void
}

type RecognitionWindow = Window & {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}

function detach(recognition: Recognition) {
  recognition.onstart = null
  recognition.onend = null
  recognition.onnomatch = null
  recognition.onresult = null
  recognition.onerror = null
}

function abort(recognition: Recognition) {
  detach(recognition)
  try {
    recognition.abort()
  } catch {
    // The browser can close the session before abort runs.
  }
}

function exceptionCode(error: unknown): VoiceInputError {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return 'not-allowed'
    if (error.name === 'AbortError') return 'aborted'
  }
  return 'recognition-failed'
}

export function VoiceInput({ onTranscript, onError }: VoiceInputProps) {
  const browser = typeof window === 'undefined' ? undefined : window as RecognitionWindow
  const RecognitionAPI = browser?.SpeechRecognition ?? browser?.webkitSpeechRecognition
  const [language, setLanguage] = useState<Language>('en-IN')
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState<VoiceInputError | null>(null)
  const current = useRef<Recognition | null>(null)
  const callbacks = useRef({ onTranscript, onError })

  useLayoutEffect(() => {
    callbacks.current = { onTranscript, onError }
  }, [onTranscript, onError])

  useLayoutEffect(() => () => {
    const recognition = current.current
    current.current = null
    if (recognition) abort(recognition)
  }, [])

  function report(code: VoiceInputError) {
    setError(code)
    callbacks.current.onError(code)
  }

  function clearSession() {
    const recognition = current.current
    current.current = null
    setPhase('idle')
    return recognition
  }

  function start() {
    if (!RecognitionAPI || current.current) return
    setError(null)
    setPhase('starting')

    try {
      const recognition = new RecognitionAPI()
      current.current = recognition
      recognition.lang = language
      recognition.continuous = false
      recognition.interimResults = false
      let transcript = ''

      function finish(code?: VoiceInputError) {
        if (current.current !== recognition) return
        clearSession()
        if (code) {
          abort(recognition)
          report(code)
        } else {
          detach(recognition)
          if (transcript) callbacks.current.onTranscript(transcript)
          else report('no-speech')
        }
      }

      recognition.onstart = () => {
        if (current.current === recognition) {
          setPhase((value) => value === 'starting' ? 'recording' : value)
        }
      }
      recognition.onresult = ({ results }) => {
        if (current.current !== recognition) return
        transcript = Array.from(results)
          .filter((result) => result.isFinal)
          .map((result) => result[0]?.transcript.trim())
          .filter(Boolean)
          .join(' ')
      }
      recognition.onend = () => finish()
      recognition.onnomatch = () => finish('no-speech')
      recognition.onerror = ({ error: code }) => {
        finish(Object.hasOwn(errorMessage, code) ? code as VoiceInputError : 'recognition-failed')
      }
      recognition.start()
    } catch (issue) {
      const recognition = clearSession()
      if (recognition) abort(recognition)
      report(exceptionCode(issue))
    }
  }

  function stop() {
    const recognition = current.current
    if (!recognition || phase === 'stopping') return
    setPhase('stopping')
    try {
      recognition.stop()
    } catch (issue) {
      clearSession()
      abort(recognition)
      report(exceptionCode(issue))
    }
  }

  function cancel() {
    const recognition = clearSession()
    if (recognition) {
      abort(recognition)
      report('aborted')
    }
  }

  if (!RecognitionAPI) return <p className={ui.muted}>Voice input is unavailable in this browser.</p>

  return (
    <div role="group" aria-label="Voice input">
      <div className={ui.actions}>
        <label>
          Voice input language{' '}
          <select value={language} disabled={phase !== 'idle'}
            onChange={(event) => setLanguage(event.target.value as Language)}>
            <option value="en-IN">English (India)</option>
            <option value="hi-IN">Hindi (India)</option>
          </select>
        </label>
        <button type="button" className={ui.secondary} onClick={phase === 'idle' ? start : stop}
          disabled={phase === 'stopping'}>{phase === 'idle' ? 'Start microphone' : 'Stop microphone'}</button>
        {phase !== 'idle' && (
          <button type="button" className={ui.secondary} onClick={cancel}>Cancel recording</button>
        )}
      </div>
      {phase !== 'idle' && (
        <p role="status" className={ui.muted}>
          {phase === 'starting' ? 'Starting microphone…' : phase === 'recording' ? 'Recording…' : 'Finishing recording…'}
        </p>
      )}
      {error && <p role={error === 'aborted' ? 'status' : 'alert'}
        className={error === 'aborted' ? ui.muted : ui.error}>{errorMessage[error]}</p>}
    </div>
  )
}
