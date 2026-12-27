import { useLayoutEffect, useRef, useState } from 'react'
import ui from '../App.module.css'

export interface VoicePlaybackProps {
  /** The same public message text rendered in the Genie reply. */
  text: string
}

type StopPlayback = (updateControl: boolean) => void

// The browser has a single synthesis queue for all reply controls.
let stopCurrentPlayback: StopPlayback | null = null

export function VoicePlayback({ text }: VoicePlaybackProps) {
  const browser = typeof window === 'undefined' ? undefined : window
  const synthesis = browser?.speechSynthesis
  const Utterance = browser?.SpeechSynthesisUtterance
  const stopOwnPlayback = useRef<StopPlayback | null>(null)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)

  useLayoutEffect(() => {
    setPlaying(false)
    setFailed(false)
    return () => stopOwnPlayback.current?.(false)
  }, [text])

  function play() {
    if (!synthesis || !Utterance || !text.trim() || stopOwnPlayback.current) return
    const speaker = synthesis
    stopCurrentPlayback?.(true)
    setFailed(false)

    try {
      const utterance = new Utterance(text)

      function release() {
        if (stopOwnPlayback.current !== stop) return false
        stopOwnPlayback.current = null
        stopCurrentPlayback = null
        utterance.onend = null
        utterance.onerror = null
        return true
      }

      function stop(updateControl: boolean) {
        if (!release()) return
        speaker.cancel()
        if (updateControl) setPlaying(false)
      }

      utterance.onend = () => {
        if (release()) setPlaying(false)
      }
      utterance.onerror = ({ error }) => {
        if (release()) {
          setPlaying(false)
          setFailed(error !== 'interrupted' && error !== 'canceled')
        }
      }
      stopOwnPlayback.current = stop
      stopCurrentPlayback = stop
      setPlaying(true)
      speaker.speak(utterance)
    } catch {
      stopOwnPlayback.current?.(true)
      setFailed(true)
    }
  }

  if (!synthesis || !Utterance) {
    return <p className={ui.muted}>Voice playback is unavailable in this browser.</p>
  }

  return (
    <div>
      <button type="button" className={ui.secondary} disabled={!text.trim()}
        onClick={playing ? () => stopOwnPlayback.current?.(true) : play}>
        {playing ? 'Stop reading reply' : 'Read reply aloud'}
      </button>
      {failed && <p role="alert" className={ui.error}>The browser could not read this reply aloud.</p>}
    </div>
  )
}
