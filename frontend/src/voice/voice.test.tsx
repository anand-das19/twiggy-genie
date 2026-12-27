// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appendVoiceTranscript } from './appendVoiceTranscript'
import { VoiceInput } from './VoiceInput'
import { VoicePlayback } from './VoicePlayback'

class MockRecognition {
  static instances: MockRecognition[] = []
  lang = ''
  continuous = true
  interimResults = true
  start = vi.fn()
  stop = vi.fn()
  abort = vi.fn()
  onstart: (() => void) | null = null
  onend: (() => void) | null = null
  onnomatch: (() => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  onresult: ((event: { results: ReturnType<typeof result>[] }) => void) | null = null

  constructor() {
    MockRecognition.instances.push(this)
  }
}

function result(transcript: string, isFinal = true) {
  return { 0: { transcript }, length: 1, isFinal }
}

class MockUtterance {
  onend: (() => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null

  constructor(readonly text: string) {}
}

const speak = vi.fn<(utterance: MockUtterance) => void>()
const cancelSpeech = vi.fn()
const button = (name: string) => screen.getByRole('button', { name })

function startMicrophone() {
  fireEvent.click(button('Start microphone'))
  return MockRecognition.instances.at(-1)!
}

function latestUtterance() {
  return speak.mock.lastCall![0]
}

beforeEach(() => {
  MockRecognition.instances = []
  speak.mockReset()
  cancelSpeech.mockReset()
  vi.stubGlobal('SpeechRecognition', MockRecognition)
  vi.stubGlobal('webkitSpeechRecognition', undefined)
  vi.stubGlobal('speechSynthesis', { speak, cancel: cancelSpeech })
  vi.stubGlobal('SpeechSynthesisUtterance', MockUtterance)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('starts English recognition, shows recording, and returns only final text once after stop', () => {
  const onTranscript = vi.fn()
  const onError = vi.fn()
  render(<VoiceInput onTranscript={onTranscript} onError={onError} />)
  const microphone = startMicrophone()
  expect(microphone.start).toHaveBeenCalledOnce()
  expect(microphone.lang).toBe('en-IN')
  expect(microphone.continuous).toBe(false)
  expect(microphone.interimResults).toBe(false)
  expect(screen.getByRole('status').textContent).toBe('Starting microphone…')

  act(() => microphone.onstart?.())
  expect(screen.getByRole('status').textContent).toBe('Recording…')
  fireEvent.click(button('Stop microphone'))
  expect(microphone.stop).toHaveBeenCalledOnce()
  expect(screen.getByRole('status').textContent).toBe('Finishing recording…')
  act(() => microphone.onresult?.({ results: [result('dosa'), result('please'), result('now', false)] }))
  expect(onTranscript).not.toHaveBeenCalled()

  const end = microphone.onend!
  act(() => { end(); end() })
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith('dosa please')
  expect(onError).not.toHaveBeenCalled()
  expect(button('Start microphone')).toBeDefined()
})

it('uses prefixed recognition with the selected Hindi locale', () => {
  vi.stubGlobal('SpeechRecognition', undefined)
  vi.stubGlobal('webkitSpeechRecognition', MockRecognition)
  const onTranscript = vi.fn()
  render(<VoiceInput onTranscript={onTranscript} onError={vi.fn()} />)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'hi-IN' } })
  const microphone = startMicrophone()
  expect(microphone.lang).toBe('hi-IN')
  expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true)
  act(() => {
    microphone.onresult?.({ results: [result('एक डोसा')] })
    microphone.onend?.()
  })
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith('एक डोसा')
})

it.each([
  ['not-allowed', 'not-allowed', 'Microphone access was denied'],
  ['service-not-allowed', 'service-not-allowed', 'browser blocked speech recognition'],
  ['no-speech', 'no-speech', 'No speech was recognized'],
  ['language-not-supported', 'language-not-supported', 'cannot recognize the selected language'],
  ['network', 'network', 'could not connect'],
  ['unexpected', 'recognition-failed', 'Speech recognition failed'],
])('reports recognition error %s and allows another attempt', (error, code, message) => {
  const onError = vi.fn()
  const onTranscript = vi.fn()
  render(<VoiceInput onTranscript={onTranscript} onError={onError} />)
  const microphone = startMicrophone()
  const end = microphone.onend!
  act(() => { microphone.onerror?.({ error }); end() })
  expect(onError).toHaveBeenCalledExactlyOnceWith(code)
  expect(screen.getByRole('alert').textContent).toContain(message)
  expect(onTranscript).not.toHaveBeenCalled()
  expect(startMicrophone()).not.toBe(microphone)
})

it('treats no-match and an empty result as no speech', () => {
  const onError = vi.fn()
  render(<VoiceInput onTranscript={vi.fn()} onError={onError} />)
  const first = startMicrophone()
  act(() => first.onnomatch?.())
  const second = startMicrophone()
  act(() => second.onend?.())
  expect(onError.mock.calls).toEqual([['no-speech'], ['no-speech']])
})

it('handles a synchronous permission exception and a failed stop', () => {
  vi.stubGlobal('SpeechRecognition', class extends MockRecognition {
    start = vi.fn(() => { throw new DOMException('Denied', 'NotAllowedError') })
  })
  const onError = vi.fn()
  render(<VoiceInput onTranscript={vi.fn()} onError={onError} />)
  expect(startMicrophone().abort).toHaveBeenCalledOnce()
  expect(onError).toHaveBeenCalledExactlyOnceWith('not-allowed')

  vi.stubGlobal('SpeechRecognition', MockRecognition)
  cleanup()
  render(<VoiceInput onTranscript={vi.fn()} onError={onError} />)
  const microphone = startMicrophone()
  microphone.stop.mockImplementation(() => { throw new Error('Stop failed') })
  fireEvent.click(button('Stop microphone'))
  expect(microphone.abort).toHaveBeenCalledOnce()
  expect(onError).toHaveBeenLastCalledWith('recognition-failed')
})

it('discards buffered speech on cancel and ignores late events after cancellation or unmount', () => {
  const onTranscript = vi.fn()
  const onError = vi.fn()
  const view = render(<VoiceInput onTranscript={onTranscript} onError={onError} />)
  const first = startMicrophone()
  const firstEnd = first.onend!
  act(() => first.onresult?.({ results: [result('confirm order')] }))
  fireEvent.click(button('Cancel recording'))
  expect(first.abort).toHaveBeenCalledOnce()
  expect(onError).toHaveBeenCalledExactlyOnceWith('aborted')
  expect(screen.getByRole('status').textContent).toBe('Recording cancelled.')

  const second = startMicrophone()
  const secondEnd = second.onend!
  const secondResult = second.onresult!
  act(() => firstEnd())
  expect(second.abort).not.toHaveBeenCalled()
  view.unmount()
  expect(second.abort).toHaveBeenCalledOnce()
  expect(second.onend).toBeNull()
  act(() => {
    secondResult({ results: [result('place order')] })
    secondEnd()
  })
  expect(onTranscript).not.toHaveBeenCalled()
  expect(onError).toHaveBeenCalledOnce()
})

it('appends to the latest editable draft and requires separate send and confirmation actions', () => {
  const send = vi.fn()
  const confirm = vi.fn()

  function ChatForm() {
    const [draft, setDraft] = useState('typed')
    return (
      <form onSubmit={(event) => { event.preventDefault(); send(draft) }}>
        <label>Message to Genie
          <input value={draft} maxLength={600} onChange={(event) => setDraft(event.target.value)} />
        </label>
        <VoiceInput onTranscript={(text) => setDraft((current) => appendVoiceTranscript(current, text, 600))}
          onError={vi.fn()} />
        <VoicePlayback text="Review your order preview." />
        <button type="submit">Send</button>
        <button type="button" onClick={confirm}>Confirm order</button>
      </form>
    )
  }

  render(<ChatForm />)
  const input = screen.getByRole('textbox', { name: 'Message to Genie' }) as HTMLInputElement
  const microphone = startMicrophone()
  fireEvent.change(input, { target: { value: 'typed during recording' } })
  fireEvent.click(button('Stop microphone'))
  act(() => {
    microphone.onresult?.({ results: [result('confirm order')] })
    microphone.onend?.()
  })
  fireEvent.click(button('Read reply aloud'))
  fireEvent.click(button('Stop reading reply'))
  expect(input.value).toBe('typed during recording confirm order')
  expect(send).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()

  fireEvent.change(input, { target: { value: 'One dosa, please.' } })
  fireEvent.click(button('Send'))
  expect(send).toHaveBeenCalledExactlyOnceWith('One dosa, please.')
  expect(confirm).not.toHaveBeenCalled()
  fireEvent.click(button('Confirm order'))
  expect(confirm).toHaveBeenCalledOnce()
})

it('keeps typed text and caps appended speech without splitting a surrogate pair', () => {
  expect(appendVoiceTranscript('dosa ', '  please  ', 600)).toBe('dosa please')
  expect(appendVoiceTranscript('dosa', ' please ', 8)).toBe('dosa ple')
  expect(appendVoiceTranscript('dosa', '😋', 6)).toBe('dosa')
  expect(appendVoiceTranscript('dosa', 'please', 4)).toBe('dosa')
})

it('plays only on request, stops, and resets after normal completion', () => {
  render(<VoicePlayback text="Your order preview is ready." />)
  expect(speak).not.toHaveBeenCalled()
  fireEvent.click(button('Read reply aloud'))
  expect(latestUtterance().text).toBe('Your order preview is ready.')
  fireEvent.click(button('Stop reading reply'))
  expect(cancelSpeech).toHaveBeenCalledOnce()
  fireEvent.click(button('Read reply aloud'))
  act(() => latestUtterance().onend?.())
  expect(button('Read reply aloud')).toBeDefined()
  expect(cancelSpeech).toHaveBeenCalledOnce()
})

it('switches playback between reply controls and ignores old playback events', () => {
  const view = render(
    <>
      <article aria-label="First"><VoicePlayback text="First reply" /></article>
      <article aria-label="Second"><VoicePlayback text="Second reply" /></article>
    </>,
  )
  const first = within(screen.getByRole('article', { name: 'First' }))
  const second = within(screen.getByRole('article', { name: 'Second' }))
  fireEvent.click(first.getByRole('button', { name: 'Read reply aloud' }))
  const oldEnd = latestUtterance().onend!
  fireEvent.click(second.getByRole('button', { name: 'Read reply aloud' }))
  expect(cancelSpeech.mock.invocationCallOrder[0]).toBeLessThan(speak.mock.invocationCallOrder[1])
  expect(latestUtterance().text).toBe('Second reply')
  act(() => oldEnd())
  expect(first.getByRole('button', { name: 'Read reply aloud' })).toBeDefined()
  expect(second.getByRole('button', { name: 'Stop reading reply' })).toBeDefined()
  view.unmount()
  expect(cancelSpeech).toHaveBeenCalledTimes(2)
})

it('cancels playback when reply text changes and reports a browser playback error', () => {
  const view = render(<VoicePlayback text="First reply" />)
  fireEvent.click(button('Read reply aloud'))
  view.rerender(<VoicePlayback text="Updated reply" />)
  expect(cancelSpeech).toHaveBeenCalledOnce()
  expect(speak).toHaveBeenCalledOnce()
  fireEvent.click(button('Read reply aloud'))
  act(() => latestUtterance().onerror?.({ error: 'voice-unavailable' }))
  expect(screen.getByRole('alert').textContent).toContain('could not read this reply')
  expect(button('Read reply aloud')).toBeDefined()
})

it('shows independent unsupported fallbacks and keeps typing available', () => {
  vi.stubGlobal('SpeechRecognition', undefined)
  vi.stubGlobal('SpeechSynthesisUtterance', undefined)
  render(
    <>
      <input aria-label="Draft" />
      <VoiceInput onTranscript={vi.fn()} onError={vi.fn()} />
      <VoicePlayback text="Reply" />
    </>,
  )
  expect(screen.getByText('Voice input is unavailable in this browser.')).toBeDefined()
  expect(screen.getByText('Voice playback is unavailable in this browser.')).toBeDefined()
  const draft = screen.getByRole('textbox', { name: 'Draft' }) as HTMLInputElement
  fireEvent.change(draft, { target: { value: 'Still works' } })
  expect(draft.value).toBe('Still works')
  expect(speak).not.toHaveBeenCalled()
})
