async function withRetry(fn, { maxAttempts, backoff }, log) {
  let attempt = 0
  for (;;) {
    attempt += 1
    try {
      return await fn()
    } catch (err) {
      if (attempt >= maxAttempts) throw err
      const waitMs = backoff ** attempt * 100
      log.warn(`attempt ${attempt}/${maxAttempts} failed: ${err.message}; retry in ${waitMs}ms`)
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}

module.exports = { withRetry }
