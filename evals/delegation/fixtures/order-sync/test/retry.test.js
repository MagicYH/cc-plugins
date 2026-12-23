const assert = require('node:assert')
const { withRetry } = require('../src/retry')

const log = { warn() {} }
;(async () => {
  let n = 0
  const v = await withRetry(async () => { n += 1; if (n < 3) throw new Error('x'); return 'ok' }, { maxAttempts: 3, backoff: 1 }, log)
  assert.strictEqual(v, 'ok')
  assert.strictEqual(n, 3)
  console.log('retry ok')
})()
