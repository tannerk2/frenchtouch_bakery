import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHandler, newOrderId } from '../functions/orders/app.mjs'
import { memoryDb } from './memory-db.mjs'

const NOW = new Date('2026-12-05T18:00:00Z')

const validOrder = {
  name: 'Claire Dubois',
  email: 'claire@example.com',
  phone: '208-555-0100',
  pickupDate: '2026-12-09',
  notes: 'Birthday, no nuts please',
  lines: [
    {
      item: 'Tarts & Tartlets',
      option: 'Tartlets',
      price: '$40',
      flavors: [
        { name: 'Lemon Meringue', quantity: 6 },
        { name: 'Chocolate & Hazelnut', quantity: 6 },
      ],
    },
    { item: 'Brioche', price: '$12', quantity: 2, flavors: [] },
  ],
}

function setup(options = {}) {
  const db = memoryDb()
  const logs = []
  const handler = createHandler({ db, now: () => NOW, log: (entry) => logs.push(entry), ...options })
  const call = async (routeKey, body, raw) => {
    const response = await handler({ routeKey, body: raw ?? JSON.stringify(body) })
    return { status: response.statusCode, body: JSON.parse(response.body) }
  }
  return { db, logs, call }
}

test('order numbers are FT- plus five unambiguous characters', () => {
  for (let i = 0; i < 200; i++) assert.match(newOrderId(), /^FT-[2-9A-HJKMNP-TV-Z]{5}$/)
})

test('saves an order and returns its number', async () => {
  const { db, logs, call } = setup()
  const { status, body } = await call('POST /api/orders', validOrder)
  assert.equal(status, 201)
  assert.match(body.id, /^FT-/)
  const saved = db.orders.get(body.ref)
  assert.equal(saved.status, 'new')
  assert.equal(saved.emailStatus, 'pending')
  assert.equal(saved.name, 'Claire Dubois')
  assert.equal(saved.lines[0].quantity, 12, 'flavored lines total their flavors')
  assert.equal(saved.lines[1].option, null)
  assert.deepEqual(logs, [{ event: 'order_saved', id: body.id, lines: 2 }])
  assert.ok(!JSON.stringify(logs).includes('claire'), 'logs never contain customer details')
})

test('rejects bad input with a 400 and a readable message', async () => {
  const { db, call } = setup()
  const cases = [
    [{ ...validOrder, email: 'not-an-email' }, /Email/],
    [{ ...validOrder, name: '  ' }, /Name is required/],
    [{ ...validOrder, pickupDate: '2026-02-30' }, /Pickup date/],
    [{ ...validOrder, pickupDate: '2025-01-01' }, /out of range/],
    [{ ...validOrder, lines: [], notes: '' }, /at least one item or a note/],
    [{ ...validOrder, lines: [{ item: 'Brioche', quantity: 0, flavors: [] }] }, /Quantity/],
    [{ ...validOrder, lines: [{ item: 'Tarts', flavors: [{ name: 'Lemon', quantity: 2.5 }] }] }, /Flavor quantity/],
    [{ ...validOrder, notes: 'x'.repeat(4001) }, /Notes is too long/],
    [{ ...validOrder, botcheck: true }, /could not be accepted/],
  ]
  for (const [order, message] of cases) {
    const { status, body } = await call('POST /api/orders', order)
    assert.equal(status, 400, JSON.stringify(order).slice(0, 80))
    assert.match(body.message, message)
  }
  assert.equal((await call('POST /api/orders', null, '{oops')).status, 400)
  assert.equal((await call('POST /api/orders', null, JSON.stringify({ ...validOrder, notes: 'x'.repeat(40000) }))).status, 400)
  assert.equal(db.orders.size, 0)
})

test('a note alone is a valid order', async () => {
  const { call } = setup()
  assert.equal((await call('POST /api/orders', { ...validOrder, lines: [] })).status, 201)
})

test('caps orders per day and logs it for the alarm', async () => {
  const { logs, call } = setup({ dailyLimit: 2 })
  assert.equal((await call('POST /api/orders', validOrder)).status, 201)
  assert.equal((await call('POST /api/orders', validOrder)).status, 201)
  const third = await call('POST /api/orders', validOrder)
  assert.equal(third.status, 429)
  assert.match(third.body.message, /email your order/)
  assert.deepEqual(logs.at(-1), { event: 'daily_limit', day: '2026-12-05', limit: 2 })
})

test('records the email result once, and logs failures for the alarm', async () => {
  const { db, logs, call } = setup()
  const { body } = await call('POST /api/orders', validOrder)
  assert.equal((await call('POST /api/orders/email-status', { ref: body.ref, ok: false, detail: 'HTTP 500' })).status, 200)
  assert.deepEqual(logs.at(-1), { event: 'email_failed', id: body.id, detail: 'HTTP 500' })
  // A later report can't overwrite the first.
  await call('POST /api/orders/email-status', { ref: body.ref, ok: true })
  assert.equal(db.orders.get(body.ref).emailStatus, 'failed')
  assert.equal(logs.length, 2)
  // Unknown orders are ignored quietly.
  assert.equal((await call('POST /api/orders/email-status', { ref: 'nope', ok: true })).status, 200)
  assert.equal((await call('POST /api/orders/email-status', { ref: body.ref, ok: 'yes' })).status, 400)
})

test('admin lists orders newest first and changes their status', async () => {
  let clock = NOW
  const db = memoryDb()
  const handler = createHandler({ db, now: () => clock, log: () => {} })
  const call = async (routeKey, body) => {
    const response = await handler({ routeKey, body: JSON.stringify(body) })
    return { status: response.statusCode, body: JSON.parse(response.body) }
  }
  const first = (await call('POST /api/orders', validOrder)).body
  clock = new Date(NOW.getTime() + 60_000)
  const second = (await call('POST /api/orders', { ...validOrder, name: 'Marc' })).body

  const { body: listed } = await call('POST /api/admin/orders', {})
  assert.deepEqual(listed.orders.map((order) => order.id), [second.id, first.id])
  assert.equal(listed.orders[0].ref, second.ref)
  assert.equal(listed.orders[0].pk, undefined)

  const { status, body } = await call('POST /api/admin/orders/status', { ref: first.ref, status: 'confirmed' })
  assert.equal(status, 200)
  assert.equal(body.order.status, 'confirmed')
  assert.equal(body.order.statusChangedAt, clock.toISOString())
  assert.equal((await call('POST /api/admin/orders/status', { ref: first.ref, status: 'shipped' })).status, 400)
  assert.equal((await call('POST /api/admin/orders/status', { ref: 'missing', status: 'done' })).status, 400)
})

test('unknown routes get a 400, and unexpected errors fail loudly', async () => {
  const { call } = setup()
  assert.equal((await call('GET /api/orders', {})).status, 400)
  const broken = createHandler({ db: { countOrder: async () => { throw new Error('DynamoDB down') } }, log: () => {} })
  await assert.rejects(broken({ routeKey: 'POST /api/orders', body: JSON.stringify(validOrder) }), /DynamoDB down/)
})
