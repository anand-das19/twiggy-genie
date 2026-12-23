export function startDeadline(milliseconds: number, message: string) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException(message, 'TimeoutError')), milliseconds)
  return { signal: controller.signal, stop: () => clearTimeout(timer) }
}

export function waitFor<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).then(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}
