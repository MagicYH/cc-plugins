const { load } = require('./config')
const { createUpstream } = require('./upstream')
const { createInventory } = require('./inventory')
const log = require('./log')

async function tick(state, upstream, inventory) {
  const orders = await upstream.fetchNewOrders(state.since)
  if (orders.length > 0) {
    await inventory.push(orders)
    state.since = orders[orders.length - 1].createdAt
  }
  log.info(`sync ok: ${orders.length} orders`)
}

async function main() {
  const cfg = load()
  const upstream = createUpstream(cfg, log)
  const inventory = createInventory(cfg, log)
  const state = { since: 0 }
  log.info(`order-sync started, poll every ${cfg.pollIntervalMs}ms`)
  for (;;) {
    try {
      await tick(state, upstream, inventory)
    } catch (err) {
      log.error(`sync failed: ${err.message}`)
    }
    await new Promise((r) => setTimeout(r, cfg.pollIntervalMs))
  }
}

if (require.main === module) main()
module.exports = { tick }
