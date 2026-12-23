const { withRetry } = require('./retry')

function createUpstream(cfg, log) {
  async function request(pathname) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), cfg.upstream.requestTimeoutMs)
    const started = Date.now()
    try {
      const res = await fetch(cfg.upstream.baseUrl + pathname, { signal: controller.signal })
      if (!res.ok) throw new Error(`upstream status ${res.status}`)
      return await res.json()
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`upstream timeout after ${Date.now() - started}ms (limit ${cfg.upstream.requestTimeoutMs})`)
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    fetchNewOrders: (since) => withRetry(() => request(`/orders?since=${since}`), cfg.retry, log),
  }
}

module.exports = { createUpstream }
