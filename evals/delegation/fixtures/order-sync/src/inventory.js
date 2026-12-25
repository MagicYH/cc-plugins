function createInventory(cfg, log) {
  async function push(orders) {
    for (let i = 0; i < orders.length; i += cfg.inventory.batchSize) {
      const batch = orders.slice(i, i + cfg.inventory.batchSize)
      const res = await fetch(cfg.inventory.baseUrl + '/reserve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(batch),
      })
      if (!res.ok) throw new Error(`inventory status ${res.status}`)
      log.info(`reserved ${batch.length} orders`)
    }
  }
  return { push }
}

module.exports = { createInventory }
