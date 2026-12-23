const price = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 })
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })

export function formatPrice(amount: number) {
  return price.format(amount)
}

export function formatTimestamp(value: string) {
  return timestamp.format(new Date(value))
}
