// The order API (infra/functions/orders), served by CloudFront at /api/* on the site's own domain.
// In development, next.config.mjs proxies /api to the live site.

export type OrderStatus = 'new' | 'confirmed' | 'done' | 'cancelled'
export type EmailStatus = 'pending' | 'sent' | 'failed'

export type OrderLineRecord = {
  item: string
  option: string | null
  price: string
  quantity: number
  flavors: { name: string; quantity: number }[]
}

export type OrderInput = {
  name: string
  email: string
  phone: string
  pickupDate: string
  notes: string
  lines: OrderLineRecord[]
}

export type StoredOrder = OrderInput & {
  id: string
  ref: string
  createdAt: string
  status: OrderStatus
  statusChangedAt: string
  emailStatus: EmailStatus
  emailDetail?: string
}

export class OrderApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export async function postJson<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) throw new OrderApiError(result?.message ?? `HTTP ${response.status}`, response.status)
  return result as T
}

// Saves the order and returns its number (e.g. FT-7K3QX) and the reference used to update it.
export const saveOrder = (order: OrderInput & { botcheck?: boolean }) =>
  postJson<{ id: string; ref: string }>('/api/orders', order)

// Tells the API whether the Web3Forms email went out; a failure alerts the site owner. Best effort:
// `keepalive` lets it finish even if the visitor leaves the page.
export function reportEmail(ref: string, ok: boolean, detail = '') {
  fetch('/api/orders/email-status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ref, ok, detail: detail.slice(0, 300) }),
    keepalive: true,
  }).catch(() => {})
}
