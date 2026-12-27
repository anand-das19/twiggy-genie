/** Append speech to the current draft within the input's UTF-16 length limit. */
export function appendVoiceTranscript(draft: string, transcript: string, maxLength: number): string {
  const separator = draft && !/\s$/.test(draft) ? ' ' : ''
  const available = maxLength - draft.length - separator.length
  if (available <= 0) return draft

  const addition = transcript.trim().slice(0, available).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
  return addition ? draft + separator + addition : draft
}
