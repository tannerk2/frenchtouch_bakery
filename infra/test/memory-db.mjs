// An in-memory stand-in for the DynamoDB adapter in functions/orders/index.mjs, for tests.
export function memoryDb() {
  const orders = new Map()
  const counts = new Map()
  return {
    orders,
    async countOrder(day, limit) {
      const current = counts.get(day) ?? 0
      if (current >= limit) return false
      counts.set(day, current + 1)
      return true
    },
    async putOrder(order) {
      if (orders.has(order.sk)) return false
      orders.set(order.sk, structuredClone(order))
      return true
    },
    async setEmailStatus(ref, emailStatus, emailDetail) {
      const order = orders.get(ref)
      if (!order || order.emailStatus !== 'pending') return false
      Object.assign(order, { emailStatus, emailDetail })
      return true
    },
    async listOrders() {
      return [...orders.values()].sort((a, b) => (a.sk < b.sk ? 1 : -1)).map((order) => structuredClone(order))
    },
    async setStatus(ref, status, at) {
      const order = orders.get(ref)
      if (!order) return null
      Object.assign(order, { status, statusChangedAt: at })
      return structuredClone(order)
    },
  }
}
