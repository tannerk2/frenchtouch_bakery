'use client'

import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { CircleAlert, CircleCheck, Mail, X } from 'lucide-react'
import { EMAIL, PHONE_DISPLAY, PHONE_HREF } from '@/components/bakery/social'
import { ContentLoading } from '@/components/bakery/content-loading'
import { OrderNotice } from '@/components/bakery/food-disclaimer'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { saveOrder, reportEmail, type OrderInput, type OrderLineRecord } from '@/lib/orders-api'
import { cn } from '@/lib/utils'
import { useOrder, useOrderLines, type OrderLine } from './order-provider'
import { QuantityStepper } from './quantity-stepper'

const fieldClass = 'h-12 rounded-xl bg-background text-base'

// Password-manager extensions (LastPass, 1Password) inject icon elements next to inputs
// before React hydrates, causing hydration mismatches. These flags tell them to skip the fields.
const ignorePasswordManagers = { 'data-lpignore': 'true', 'data-1p-ignore': 'true' } as const

// Web3Forms emails each submission to the address the key was created with. The key is public by design.
// Field names are sent as-is and become the labels in that email; `email` is used as the Reply-To.
const WEB3FORMS_KEY = process.env.NEXT_PUBLIC_WEB3FORMS_KEY

// Orders need 48 hours' notice. The earliest pickup day is the day that notice runs out; Agathe arranges
// the time when she confirms.
const NOTICE_HOURS = 48

const earliestPickupDate = () => new Date(Date.now() + NOTICE_HOURS * 60 * 60 * 1000).toLocaleDateString('en-CA')

const formatDay = (isoDate: string, year: boolean) =>
  new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...(year ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T00:00:00Z`))

// The date picker's min isn't enforced by every phone browser, so the rule is also checked here.
function checkPickupDate(input: HTMLInputElement) {
  const earliest = earliestPickupDate()
  input.setCustomValidity(
    input.value && input.value < earliest
      ? `Please choose ${formatDay(earliest, false)} or later. Orders need at least 48 hours' notice.`
      : '',
  )
}

function describeLine({ item, quantity, flavors, option }: OrderLine) {
  const chosen = flavors.filter((flavor) => flavor.quantity > 0)
  const name = option ? `${item.name}, ${option}` : item.name
  return chosen.length
    ? `${name} (${item.price}): ${chosen.map((flavor) => `${flavor.quantity} × ${flavor.name}`).join(', ')}`
    : `${quantity} × ${name} (${item.price})`
}

function toLineRecord({ item, quantity, flavors, option }: OrderLine): OrderLineRecord {
  const chosen = flavors.filter((flavor) => flavor.quantity > 0)
  return {
    item: item.name,
    option,
    price: item.price,
    quantity: chosen.length ? chosen.reduce((sum, flavor) => sum + flavor.quantity, 0) : quantity,
    flavors: chosen,
  }
}

// The whole order as plain text, for the "Email my order" fallback.
function orderEmailLink({ order, summary }: Omit<SentOrder, 'id'>) {
  const body = [
    'Bonjour Agathe, the order form on the website didn’t work, so here is my order request:',
    '',
    ...(summary.length ? summary : ['(see notes)']),
    '',
    `Desired pickup date: ${order.pickupDate ? formatDay(order.pickupDate, true) : ''}`,
    `Name: ${order.name}`,
    `Email: ${order.email}`,
    ...(order.phone ? [`Phone: ${order.phone}`] : []),
    ...(order.notes ? ['', `Notes: ${order.notes}`] : []),
  ].join('\n')
  const subject = `Order request from ${order.name || 'the website'}`
  return `mailto:${EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
}

type SentOrder = { id: string | null; order: OrderInput; summary: string[] }

export function OrderForm() {
  const { clear } = useOrder()
  const lines = useOrderLines()
  const [submitting, setSubmitting] = useState(false)
  // What was sent, shown in place of the form until the visitor starts a new order.
  const [sent, setSent] = useState<SentOrder | null>(null)
  // Set when neither the save nor the email worked: the order stays on the page with a way to email it.
  const [failure, setFailure] = useState<Omit<SentOrder, 'id'> | null>(null)
  // Flavor errors only show after a send attempt, not while the visitor is still choosing.
  const [showFlavorErrors, setShowFlavorErrors] = useState(false)
  // Set after mount: the page is pre-built, so a date computed during the build would be stale.
  const [minDate, setMinDate] = useState<string>()

  useEffect(() => {
    setMinDate(earliestPickupDate())
  }, [])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const missingFlavors = lines?.filter((line) => line.needsFlavor || line.needsOption || line.belowMinimum) ?? []
    if (missingFlavors.length) {
      setShowFlavorErrors(true)
      document.getElementById(lineId(missingFlavors[0]))?.focus()
      return
    }
    // Re-checked on send in case the page has been open long enough for the earliest date to move.
    const dateInput = form.elements.namedItem('pickupDate') as HTMLInputElement
    checkPickupDate(dateInput)
    if (!dateInput.reportValidity()) return
    const fields = new FormData(form)
    const field = (name: string) => String(fields.get(name) ?? '').trim()
    const order: OrderInput = {
      name: field('name'),
      email: field('email'),
      phone: field('phone'),
      pickupDate: field('pickupDate'),
      notes: field('notes'),
      lines: (lines ?? []).map(toLineRecord),
    }
    const summary = lines?.length ? lines.map(describeLine) : []
    const botcheck = Boolean(fields.get('botcheck'))

    setSubmitting(true)
    setFailure(null)

    // 1. Save the order, so it is never lost even if the email doesn't arrive (Agathe sees it in the admin).
    let saved: { id: string; ref: string } | null = null
    try {
      saved = await saveOrder({ ...order, botcheck })
    } catch (error) {
      console.error('Saving the order failed:', error)
    }

    // 2. Email it to Agathe through Web3Forms, built in the order she should read it. The subject must keep
    // starting with "New order request from": her Gmail filter keeps these out of spam by that subject.
    const data = new FormData()
    data.append('access_key', WEB3FORMS_KEY ?? '')
    data.append('subject', `New order request from ${order.name || 'the website'}${saved ? ` (${saved.id})` : ''}`)
    data.append('from_name', 'French Touch Bakery website')
    if (botcheck) data.append('botcheck', 'on')
    data.append('Order number', saved ? saved.id : 'Not saved in the admin. This email is the only copy of this order.')
    data.append('name', order.name)
    data.append('email', order.email)
    data.append('Order', summary.length ? summary.join('\n') : 'Nothing picked from the menu (see notes)')
    data.append('Desired pickup date', order.pickupDate ? formatDay(order.pickupDate, true) : '')
    data.append('Phone', order.phone)
    data.append('Notes', order.notes)

    let emailed = false
    let emailError = ''
    try {
      if (!WEB3FORMS_KEY) throw new Error('NEXT_PUBLIC_WEB3FORMS_KEY is not set')
      const response = await fetch('https://api.web3forms.com/submit', { method: 'POST', body: data })
      const result = await response.json().catch(() => null)
      if (!result?.success) throw new Error(result?.message ?? result?.body?.message ?? `HTTP ${response.status}`)
      emailed = true
    } catch (error) {
      emailError = error instanceof Error ? error.message : String(error)
      console.error('Emailing the order failed:', error)
    }
    // A saved order whose email failed alerts the site owner, who can let Agathe know.
    if (saved) reportEmail(saved.ref, emailed, emailError)

    setSubmitting(false)
    if (saved || emailed) {
      form.reset()
      clear()
      setSent({ id: saved?.id ?? null, order, summary })
      window.scrollTo({ top: 0 })
    } else {
      setFailure({ order, summary })
    }
  }

  if (sent) return <OrderSent sent={sent} onNewOrder={() => setSent(null)} />

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-8 rounded-3xl border border-border bg-card p-6 md:p-8">
      {/* Honeypot: hidden from people; Web3Forms rejects submissions where a bot ticked it. */}
      <input type="checkbox" name="botcheck" className="hidden" tabIndex={-1} autoComplete="off" />

      <fieldset className="flex flex-col gap-4">
        <legend className="mb-4 text-2xl font-semibold">What you&apos;d like</legend>
        {lines === null ? <ContentLoading className="min-h-24" /> : null}
        {lines?.length === 0 ? (
          <p className="rounded-2xl bg-muted/60 px-5 py-4 text-base leading-relaxed">
            Nothing added yet.{' '}
            <Link href="/menu" className="font-semibold underline underline-offset-4">
              Browse the menu
            </Link>{' '}
            and tap <strong>Add to order</strong>, or describe what you&apos;d like in the notes below.
          </p>
        ) : null}
        {lines?.length ? (
          <>
            <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl border border-border">
              {lines.map((line) => (
                <OrderLineRow key={line.item.id} line={line} showErrors={showFlavorErrors} />
              ))}
            </ul>
            <Link href="/menu" className="self-start text-base font-semibold underline underline-offset-4">
              + Add more from the menu
            </Link>
          </>
        ) : null}
      </fieldset>

      <div className="flex flex-col gap-2">
        <Label htmlFor="pickup-date" className="text-base">
          Desired pickup date
        </Label>
        <Input
          {...ignorePasswordManagers}
          id="pickup-date"
          name="pickupDate"
          type="date"
          required
          min={minDate}
          onChange={(event: ChangeEvent<HTMLInputElement>) => checkPickupDate(event.currentTarget)}
          aria-describedby="pickup-date-hint"
          className={`${fieldClass} sm:max-w-xs`}
        />
        <p id="pickup-date-hint" className="text-sm text-muted-foreground">
          Orders need at least 48 hours&apos; notice{minDate ? `, so the earliest date is ${formatDay(minDate, false)}` : ''}.
          Need it sooner? Call or text {PHONE_DISPLAY}.
        </p>
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <Label htmlFor="name" className="text-base">Name</Label>
          <Input {...ignorePasswordManagers} id="name" name="name" required autoComplete="name" className={fieldClass} />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="email" className="text-base">Email</Label>
          <Input {...ignorePasswordManagers} id="email" name="email" type="email" required autoComplete="email" className={fieldClass} />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="phone" className="text-base">
            Phone <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input {...ignorePasswordManagers} id="phone" name="phone" type="tel" autoComplete="tel" className={fieldClass} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="notes" className="text-base">
          Notes{' '}
          {lines?.length ? <span className="font-normal text-muted-foreground">(optional)</span> : null}
        </Label>
        <Textarea
          {...ignorePasswordManagers}
          id="notes"
          name="notes"
          required={!lines?.length}
          rows={4}
          placeholder="Sizes, number of guests, allergies…"
          className="rounded-xl bg-background text-base"
        />
      </div>

      <div className="flex flex-col gap-3">
        {/* Shown right before sending so every customer sees it at the point of sale. */}
        <OrderNotice className="text-foreground" />
        {failure ? <OrderFailed failure={failure} /> : null}
        <button
          type="submit"
          disabled={submitting}
          className="inline-flex h-12 items-center justify-center rounded-full bg-primary px-8 text-lg font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {submitting ? 'Sending…' : failure ? 'Try sending again' : 'Send my order request'}
        </button>
        <p className="text-center text-sm text-muted-foreground">
          Nothing is charged online. Agathe will confirm your order, total and pickup time by email or text.
        </p>
      </div>
    </form>
  )
}

const lineId = (line: OrderLine) => `order-line-${line.item.id}`

function OrderLineRow({ line, showErrors }: { line: OrderLine; showErrors: boolean }) {
  const { remove, setQuantity, setFlavorQuantity, setOption } = useOrder()
  const { item, quantity, flavors } = line
  const hintId = `${lineId(line)}-hint`
  const showError = showErrors && line.needsFlavor
  const showOptionError = showErrors && line.needsOption
  const showMinimumError = showErrors && line.belowMinimum
  // e.g. "tartlets" when an option is chosen, otherwise the item, e.g. "madeleines".
  const unit = (line.option ?? item.name).toLowerCase()

  return (
    <li
      id={lineId(line)}
      tabIndex={-1}
      aria-describedby={flavors.length ? hintId : undefined}
      className={cn('flex scroll-mt-28 flex-col gap-3 p-4 outline-none', (showError || showOptionError || showMinimumError) && 'bg-destructive/5')}
    >
      <div className="flex items-start gap-4">
        <div className="relative size-16 shrink-0 overflow-hidden rounded-xl bg-muted">
          <Image src={item.image} alt="" fill sizes="64px" className="object-cover" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <p className="text-lg font-semibold leading-snug">{item.name}</p>
          <p className="text-base italic text-muted-foreground">{item.price}</p>
        </div>
        <button
          type="button"
          onClick={() => remove(item.id)}
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" aria-hidden="true" />
          <span className="sr-only">Remove {item.name}</span>
        </button>
      </div>

      {/* Full width on phones so flavor names don't wrap; lined up under the name on wider screens. */}
      <div className="flex flex-col gap-3 sm:pl-20">
        {item.options.length ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm text-muted-foreground">Choose one:</legend>
            <div className="flex flex-wrap gap-2">
              {item.options.map(({ name: option }) => (
                <label
                  key={option}
                  className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-base transition-colors has-checked:border-rouge has-checked:bg-blush has-checked:font-semibold has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring"
                >
                  <input
                    type="radio"
                    name={`option-${item.id}`}
                    value={option}
                    checked={line.option === option}
                    onChange={() => setOption(item.id, option)}
                    className="size-4 accent-rouge"
                  />
                  {option}
                </label>
              ))}
            </div>
            {showOptionError ? (
              <p role="alert" className="text-sm font-semibold text-destructive">
                Please choose one: {item.options.map((option) => option.name).join(' or ')}.
              </p>
            ) : null}
          </fieldset>
        ) : null}
        {flavors.length ? (
          <>
            <p
              id={hintId}
              role={showError ? 'alert' : undefined}
              className={cn('text-sm', showError ? 'font-semibold text-destructive' : 'text-muted-foreground')}
            >
              {showError ? 'Please choose at least one flavor.' : 'Choose your flavors and how many of each.'}
            </p>
            <ul className="flex flex-col gap-2">
              {flavors.map((flavor) => (
                <li key={flavor.name} className="flex items-center justify-between gap-3">
                  <span className={cn('min-w-0 text-base', flavor.quantity > 0 && 'font-semibold')}>{flavor.name}</span>
                  <QuantityStepper
                    label={`${flavor.name} (${item.name})`}
                    value={flavor.quantity}
                    min={0}
                    snapTo={line.minimum}
                    onChange={(next) => setFlavorQuantity(item.id, flavor.name, next)}
                  />
                </li>
              ))}
            </ul>
          </>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <span className="text-base text-muted-foreground">Quantity</span>
            <QuantityStepper label={item.name} value={quantity} min={1} onChange={(next) => setQuantity(item.id, next)} />
          </div>
        )}
        {/* Minimums only show while they apply (e.g. Tartlets chosen, not Tart). With flavors, each chosen
            flavor must reach the minimum on its own. */}
        {line.minimum > 0 && flavors.length ? (
          <p
            role={showMinimumError ? 'alert' : 'status'}
            className={cn('text-sm font-semibold', showMinimumError ? 'text-destructive' : 'text-rouge')}
          >
            {line.shortFlavors.length
              ? `At least ${line.minimum} ${unit} per flavor: ${line.shortFlavors
                  .map((name) => `${name} has ${flavors.find((f) => f.name === name)?.quantity}`)
                  .join(', ')}.`
              : `${unit[0].toUpperCase()}${unit.slice(1)} come in at least ${line.minimum} per flavor.`}
          </p>
        ) : null}
        {line.minimum > 0 && !flavors.length && line.belowMinimum ? (
          <p
            role={showMinimumError ? 'alert' : 'status'}
            className={cn('text-sm font-semibold', showMinimumError ? 'text-destructive' : 'text-rouge')}
          >
            Minimum {line.minimum} {unit} per order (you have {line.count}).
          </p>
        ) : null}
      </div>
    </li>
  )
}

// Shown in place of the form once the order is saved or emailed. It stays until the visitor starts a new
// order, so they can read their order number and what they asked for (or take a screenshot).
function OrderSent({ sent, onNewOrder }: { sent: SentOrder; onNewOrder: () => void }) {
  const { id, order, summary } = sent
  const firstName = order.name.split(' ')[0]
  return (
    <section
      aria-labelledby="order-sent-title"
      className="flex flex-col gap-6 rounded-3xl border border-border bg-card p-6 md:p-8"
    >
      <div className="flex flex-col gap-2">
        <h2
          id="order-sent-title"
          tabIndex={-1}
          ref={(heading) => heading?.focus()}
          className="flex items-center gap-3 text-3xl font-semibold outline-none"
        >
          <CircleCheck className="size-8 shrink-0 text-rouge" aria-hidden="true" />
          Merci{firstName ? `, ${firstName}` : ''}!
        </h2>
        <p className="text-lg leading-relaxed">Your order request has been sent to Agathe.</p>
      </div>

      {id ? (
        <p className="self-start rounded-2xl bg-blush/50 px-5 py-3 text-lg">
          Order number <strong className="font-semibold tracking-wide">{id}</strong>
        </p>
      ) : null}

      <div className="flex flex-col gap-3 rounded-2xl border border-border px-5 py-4">
        <h3 className="text-base font-semibold text-muted-foreground">What you asked for</h3>
        {summary.length ? (
          <ul className="flex flex-col gap-1.5 text-base leading-relaxed">
            {summary.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        {order.notes ? <p className="whitespace-pre-line text-base leading-relaxed">Notes: {order.notes}</p> : null}
        <p className="text-base">
          Desired pickup: <strong className="font-semibold">{formatDay(order.pickupDate, true)}</strong>
        </p>
      </div>

      <p className="text-base leading-relaxed">
        Agathe will reply to <strong className="font-semibold">{order.email}</strong> within a day or two to confirm
        your order, total and pickup time. Nothing is charged online. Haven&apos;t heard back? Check your spam folder,
        or email{' '}
        <a href={`mailto:${EMAIL}`} className="font-semibold underline underline-offset-4">
          {EMAIL}
        </a>
        {id ? ` with your order number ${id}` : ''}.
      </p>

      <button
        type="button"
        onClick={onNewOrder}
        className="inline-flex h-12 items-center justify-center self-start rounded-full border border-border px-6 text-base font-semibold hover:bg-muted"
      >
        Start a new order
      </button>
    </section>
  )
}

// Shown when neither the save nor the email worked. Nothing is lost: the order stays on the page, and the
// button opens the visitor's email app with the whole order written out to Agathe.
function OrderFailed({ failure }: { failure: Omit<SentOrder, 'id'> }) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 px-4 py-4 text-base leading-relaxed"
    >
      <p className="flex items-center gap-2 text-lg font-semibold text-destructive">
        <CircleAlert className="size-5 shrink-0" aria-hidden="true" />
        Your order didn’t go through
      </p>
      <p>
        Nothing was sent, but your order is still here. Tap below to email it to Agathe from your own email app; it’s
        already written out for you. Or try sending again in a moment.
      </p>
      <a
        href={orderEmailLink(failure)}
        className="inline-flex h-12 items-center justify-center gap-2 self-start rounded-full bg-primary px-6 text-base font-semibold text-primary-foreground hover:opacity-90"
      >
        <Mail className="size-5" aria-hidden="true" />
        Email my order to Agathe
      </a>
      <p className="text-sm text-muted-foreground">
        If your email app doesn’t open, write to <span className="font-semibold text-foreground">{EMAIL}</span>, or
        call or text{' '}
        <a href={PHONE_HREF} className="font-semibold whitespace-nowrap text-foreground underline underline-offset-4">
          {PHONE_DISPLAY}
        </a>
        .
      </p>
    </div>
  )
}
