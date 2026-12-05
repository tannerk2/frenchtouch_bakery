import { randomInt } from 'node:crypto'

// The order API behind /api/* (API Gateway HTTP API, payload format 2.0). Kept free of AWS imports so it
// can be tested with a fake database; index.mjs wires it to DynamoDB.
//
// Public routes (called by the Order page):
//   POST /api/orders               save an order before it is emailed; returns its order number
//   POST /api/orders/email-status  the page reports whether the Web3Forms email went out
// Admin routes (Cognito JWT checked by API Gateway before this code runs):
//   POST /api/admin/orders         list every order, newest first
//   POST /api/admin/orders/status  move an order to new / confirmed / done / cancelled
//
// Logs are JSON and never contain customer details. CloudWatch alarms watch for "email_failed" and
// "daily_limit" events, and for any uncaught error, and email the site owner.

export const STATUSES = ['new', 'confirmed', 'done', 'cancelled']

// No 0/O, 1/I/L or U, so an order number read out over the phone can't be misheard.
const ID_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
const MAX_BODY_BYTES = 32 * 1024

export function newOrderId() {
  let id = 'FT-'
  for (let i = 0; i < 5; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)]
  return id
}

class BadRequest extends Error {}

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
})

function parseBody(event) {
  const raw = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '{}'
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new BadRequest('That request is too large.')
  try {
    const body = JSON.parse(raw)
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error()
    return body
  } catch {
    throw new BadRequest('That request could not be read.')
  }
}

function text(value, label, { max, required = false }) {
  if (value === undefined || value === null) value = ''
  if (typeof value !== 'string') throw new BadRequest(`${label} must be text.`)
  const trimmed = value.trim()
  if (required && !trimmed) throw new BadRequest(`${label} is required.`)
  if (trimmed.length > max) throw new BadRequest(`${label} is too long.`)
  return trimmed
}

function count(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > 999) throw new BadRequest(`${label} must be a whole number from 1 to 999.`)
  return value
}

function list(value, label, max) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new BadRequest(`${label} must be a list.`)
  if (value.length > max) throw new BadRequest(`Too many ${label.toLowerCase()}.`)
  return value
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

// Lines are what the visitor chose, as the Order page described them (names and prices are copied, not
// looked up, so the record shows exactly what the customer saw).
function toLine(value) {
  if (!isObject(value)) throw new BadRequest('Each item must be an object.')
  const flavors = list(value.flavors, 'Flavors', 40).map((flavor) => {
    if (!isObject(flavor)) throw new BadRequest('Each flavor must be an object.')
    return { name: text(flavor.name, 'Flavor', { max: 120, required: true }), quantity: count(flavor.quantity, 'Flavor quantity') }
  })
  return {
    item: text(value.item, 'Item', { max: 120, required: true }),
    option: text(value.option, 'Option', { max: 80 }) || null,
    price: text(value.price, 'Price', { max: 40 }),
    quantity: flavors.length ? flavors.reduce((sum, flavor) => sum + flavor.quantity, 0) : count(value.quantity, 'Quantity'),
    flavors,
  }
}

function toPickupDate(value, now) {
  const date = text(value, 'Pickup date', { max: 10, required: true })
  const parsed = new Date(`${date}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BadRequest('Pickup date must be a date.')
  }
  // The page enforces 48 hours' notice in the customer's time zone; here only reject dates clearly in the past
  // or absurdly far ahead, allowing for time zones.
  const day = 24 * 60 * 60 * 1000
  if (parsed.getTime() < now.getTime() - 2 * day || parsed.getTime() > now.getTime() + 400 * day) {
    throw new BadRequest('Pickup date is out of range.')
  }
  return date
}

export function toOrderInput(body, now) {
  const email = text(body.email, 'Email', { max: 254, required: true })
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequest('Email must be an email address.')
  const lines = list(body.lines, 'Items', 40).map(toLine)
  const notes = text(body.notes, 'Notes', { max: 4000 })
  if (!lines.length && !notes) throw new BadRequest('An order needs at least one item or a note.')
  return {
    name: text(body.name, 'Name', { max: 100, required: true }),
    email,
    phone: text(body.phone, 'Phone', { max: 40 }),
    pickupDate: toPickupDate(body.pickupDate, now),
    notes,
    lines,
  }
}

// Strips the storage keys; `ref` is what the page and admin send back to refer to an order.
export const toPublicOrder = ({ pk: _pk, sk, ...order }) => ({ ...order, ref: sk })

export function createHandler({ db, now = () => new Date(), dailyLimit = 60, log = (entry) => console.log(JSON.stringify(entry)) }) {
  async function createOrder(event) {
    const body = parseBody(event)
    // Honeypot: a hidden checkbox people never see. Bots that tick it are turned away.
    if (body.botcheck) throw new BadRequest('That request could not be accepted.')
    const at = now()
    const input = toOrderInput(body, at)
    const day = at.toISOString().slice(0, 10)
    if (!(await db.countOrder(day, dailyLimit))) {
      log({ event: 'daily_limit', day, limit: dailyLimit })
      return json(429, { message: 'The bakery has received an unusual number of orders today. Please email your order instead.' })
    }
    const createdAt = at.toISOString()
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = newOrderId()
      const order = {
        pk: 'ORDER',
        sk: `${createdAt}#${id}`,
        id,
        createdAt,
        status: 'new',
        statusChangedAt: createdAt,
        emailStatus: 'pending',
        ...input,
      }
      if (await db.putOrder(order)) {
        log({ event: 'order_saved', id, lines: input.lines.length })
        return json(201, { id, ref: order.sk })
      }
    }
    throw new Error('Could not find an unused order number')
  }

  async function reportEmail(event) {
    const body = parseBody(event)
    const ref = text(body.ref, 'Order reference', { max: 80, required: true })
    if (typeof body.ok !== 'boolean') throw new BadRequest('ok must be true or false.')
    const detail = text(typeof body.detail === 'string' ? body.detail.slice(0, 300) : '', 'Detail', { max: 300 })
    const emailStatus = body.ok ? 'sent' : 'failed'
    // Only the first report counts, so a replayed request can't flip an order's status.
    const updated = await db.setEmailStatus(ref, emailStatus, detail)
    if (updated) {
      const id = ref.split('#')[1]
      log(body.ok ? { event: 'email_sent', id } : { event: 'email_failed', id, detail })
    }
    return json(200, { ok: true })
  }

  async function listOrders() {
    const orders = await db.listOrders()
    return json(200, { orders: orders.map(toPublicOrder) })
  }

  async function setStatus(event) {
    const body = parseBody(event)
    const ref = text(body.ref, 'Order reference', { max: 80, required: true })
    if (!STATUSES.includes(body.status)) throw new BadRequest(`Status must be one of ${STATUSES.join(', ')}.`)
    const order = await db.setStatus(ref, body.status, now().toISOString())
    if (!order) throw new BadRequest('That order no longer exists.')
    log({ event: 'status_changed', id: order.id, status: body.status })
    return json(200, { order: toPublicOrder(order) })
  }

  const routes = {
    'POST /api/orders': createOrder,
    'POST /api/orders/email-status': reportEmail,
    'POST /api/admin/orders': listOrders,
    'POST /api/admin/orders/status': setStatus,
  }

  // Avoid answering 403/404 here: CloudFront swaps those for the site's 404 page.
  return async function handler(event) {
    const route = routes[event.routeKey]
    if (!route) return json(400, { message: 'Unknown route.' })
    try {
      return await route(event)
    } catch (error) {
      if (error instanceof BadRequest) return json(400, { message: error.message })
      // Uncaught errors fail the invocation, which the Lambda error alarm reports.
      throw error
    }
  }
}
