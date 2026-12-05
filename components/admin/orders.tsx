'use client'

import { useCallback, useEffect, useState } from 'react'
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito'
import { CircleAlert, Mail, Phone, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { postJson, type OrderStatus, type StoredOrder } from '@/lib/orders-api'
import { cn } from '@/lib/utils'

// Admin calls carry the signed-in admin's Cognito access token; API Gateway rejects anything else.
// Only the token is needed (refreshed when it expires), not the AWS credentials fetchAuthSession() also
// fetches for photo uploads, so a hiccup there can't stop orders from loading.
async function authHeaders() {
  const tokens = await cognitoUserPoolsTokenProvider.getTokens()
  const token = tokens?.accessToken?.toString()
  if (!token) throw new Error('Your sign-in has expired. Please sign out and sign in again.')
  return { authorization: `Bearer ${token}` }
}

const REFRESH_MS = 2 * 60 * 1000

export type OrdersState = {
  orders: StoredOrder[] | null
  error: string | null
  loading: boolean
  refresh: () => void
  update: (order: StoredOrder) => void
}

// Loaded when the admin opens, refreshed every few minutes and whenever the tab comes back into view,
// so the "New" count on the Orders tab stays current.
export function useOrders(): OrdersState {
  const [orders, setOrders] = useState<StoredOrder[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const result = await postJson<{ orders: StoredOrder[] }>('/api/admin/orders', {}, await authHeaders())
      setOrders(result.orders)
      setError(null)
    } catch (caught) {
      console.error('Loading orders failed:', caught)
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh()
    const onVisible = () => document.visibilityState === 'visible' && refresh()
    const timer = window.setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  const update = useCallback(
    (order: StoredOrder) => setOrders((list) => list?.map((entry) => (entry.ref === order.ref ? order : entry)) ?? list),
    [],
  )

  return { orders, error, loading, refresh, update }
}

const OPEN: OrderStatus[] = ['new', 'confirmed']

export const newOrderCount = (orders: StoredOrder[] | null) => orders?.filter((order) => order.status === 'new').length ?? 0

const STATUS_LABEL: Record<OrderStatus, string> = { new: 'New', confirmed: 'Confirmed', done: 'Done', cancelled: 'Cancelled' }
const STATUS_CLASS: Record<OrderStatus, string> = {
  new: 'bg-blush text-foreground',
  confirmed: 'bg-sage/50 text-foreground',
  done: 'bg-muted text-muted-foreground',
  cancelled: 'bg-muted text-muted-foreground line-through',
}

const pickupFormat = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' })
const receivedFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const formatPickup = (isoDate: string) => pickupFormat.format(new Date(`${isoDate}T00:00:00Z`))

export function OrdersPanel({ state }: { state: OrdersState }) {
  const { orders, error, loading, refresh, update } = state
  const [view, setView] = useState<'open' | 'closed'>('open')

  const open = (orders ?? [])
    .filter((order) => OPEN.includes(order.status))
    // Soonest pickup first: that's what needs baking next.
    .sort((a, b) => a.pickupDate.localeCompare(b.pickupDate) || a.createdAt.localeCompare(b.createdAt))
  const closed = (orders ?? []).filter((order) => !OPEN.includes(order.status))
  const shown = view === 'open' ? open : closed

  return (
    <section aria-labelledby="orders-title" className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="orders-title" className="text-3xl font-semibold">
          Orders
        </h2>
        <Button variant="outline" size="sm" className="text-base" onClick={refresh} disabled={loading}>
          <RefreshCw className={cn(loading && 'animate-spin')} aria-hidden="true" />
          {loading ? 'Checking…' : 'Check for new orders'}
        </Button>
      </div>

      <p className="text-base text-muted-foreground">
        Every order from the website is saved here, even if its email ends up in junk or doesn’t arrive. Mark each one
        confirmed once you’ve replied to the customer, and done once it’s picked up.
      </p>

      <div role="tablist" aria-label="Which orders" className="flex gap-2">
        {(
          [
            ['open', `To do (${open.length})`],
            ['closed', `Done & cancelled (${closed.length})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={view === key}
            onClick={() => setView(key)}
            className={cn(
              'rounded-full border px-4 py-2 text-base transition-colors',
              view === key ? 'border-rouge bg-blush font-semibold' : 'border-border bg-card hover:bg-muted',
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {error ? (
        <p role="alert" className="rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-base leading-relaxed">
          Orders couldn’t be loaded ({error}). Check your internet connection and tap “Check for new orders”.
        </p>
      ) : null}
      {orders === null && !error ? <p className="text-lg text-muted-foreground">Loading orders…</p> : null}
      {orders !== null && shown.length === 0 ? (
        <p className="rounded-2xl bg-muted/60 px-5 py-4 text-base">
          {view === 'open' ? 'No orders to do right now.' : 'Nothing here yet.'}
        </p>
      ) : null}

      <ul className="flex flex-col gap-4">
        {shown.map((order) => (
          <OrderCard key={order.ref} order={order} onUpdated={update} />
        ))}
      </ul>
    </section>
  )
}

function OrderCard({ order, onUpdated }: { order: StoredOrder; onUpdated: (order: StoredOrder) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function setStatus(status: OrderStatus) {
    if (status === 'cancelled' && !window.confirm(`Cancel order ${order.id} from ${order.name}?`)) return
    setBusy(true)
    setError(null)
    try {
      const result = await postJson<{ order: StoredOrder }>('/api/admin/orders/status', { ref: order.ref, status }, await authHeaders())
      onUpdated(result.order)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  const reply = `mailto:${order.email}?subject=${encodeURIComponent(`Your French Touch Bakery order ${order.id}`)}&body=${encodeURIComponent(
    `Bonjour ${order.name.split(' ')[0]},\n\n`,
  )}`
  const next: { status: OrderStatus; label: string } | null =
    order.status === 'new'
      ? { status: 'confirmed', label: 'Mark confirmed' }
      : order.status === 'confirmed'
        ? { status: 'done', label: 'Mark done (picked up)' }
        : null
  const back: { status: OrderStatus; label: string } =
    order.status === 'done'
      ? { status: 'confirmed', label: 'Move back to To do' }
      : order.status === 'cancelled'
        ? { status: 'new', label: 'Restore order' }
        : { status: 'cancelled', label: 'Cancel order' }

  return (
    <li className="flex flex-col gap-4 rounded-3xl border border-border bg-card p-5 md:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <p className="text-sm text-muted-foreground">Pickup</p>
          <p className="text-2xl font-semibold leading-tight">{formatPickup(order.pickupDate)}</p>
        </div>
        <div className="flex flex-col items-end gap-1 text-right">
          <span className={cn('rounded-full px-3 py-1 text-sm font-semibold', STATUS_CLASS[order.status])}>
            {STATUS_LABEL[order.status]}
          </span>
          <span className="text-sm text-muted-foreground">
            {order.id} · received {receivedFormat.format(new Date(order.createdAt))}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <p className="text-lg font-semibold">{order.name}</p>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-base">
          <a href={reply} className="inline-flex items-center gap-1.5 underline underline-offset-4">
            <Mail className="size-4" aria-hidden="true" />
            {order.email}
          </a>
          {order.phone ? (
            <a href={`tel:${order.phone.replace(/[^\d+]/g, '')}`} className="inline-flex items-center gap-1.5 underline underline-offset-4">
              <Phone className="size-4" aria-hidden="true" />
              {order.phone}
            </a>
          ) : null}
        </div>
      </div>

      {order.lines.length ? (
        <ul className="flex flex-col gap-2 rounded-2xl bg-muted/50 px-4 py-3">
          {order.lines.map((line, index) => (
            <li key={index} className="flex flex-col">
              <span className="text-base font-semibold">
                {line.option ? `${line.item}, ${line.option}` : line.item}
                {line.price ? <span className="font-normal italic text-muted-foreground"> ({line.price})</span> : null}
              </span>
              {line.flavors.length ? (
                <span className="text-base">
                  {line.flavors.map((flavor) => `${flavor.quantity} × ${flavor.name}`).join(', ')}
                </span>
              ) : (
                <span className="text-base">Quantity: {line.quantity}</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {order.notes ? (
        <p className="whitespace-pre-line text-base leading-relaxed">
          <span className="font-semibold">Notes: </span>
          {order.notes}
        </p>
      ) : null}

      {order.emailStatus === 'failed' ? (
        <p className="flex items-start gap-2 text-sm text-muted-foreground">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          The email for this order didn’t send, so it’s only here.
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-base text-destructive">
          Couldn’t update this order ({error}). Please try again.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        {next ? (
          <Button size="lg" className="rounded-full text-base" disabled={busy} onClick={() => setStatus(next.status)}>
            {next.label}
          </Button>
        ) : null}
        <button
          type="button"
          disabled={busy}
          onClick={() => setStatus(back.status)}
          className="text-base text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:opacity-60"
        >
          {back.label}
        </button>
      </div>
    </li>
  )
}
