const fs = require('node:fs')
const path = require('node:path')
const yaml = require('./yaml-lite')

const SECONDS = 1000

function load(file = path.join(__dirname, '..', 'config', 'sync.yaml')) {
  const raw = yaml.parse(fs.readFileSync(file, 'utf8'))
  return {
    upstream: {
      baseUrl: raw.upstream.base_url,
      connectTimeoutMs: raw.upstream.connect_timeout * SECONDS,
      requestTimeoutMs: raw.upstream.request_timeout,
    },
    pollIntervalMs: raw.poll_interval * SECONDS,
    retry: { maxAttempts: raw.retry.max_attempts, backoff: raw.retry.backoff },
    inventory: { baseUrl: raw.inventory.base_url, batchSize: raw.inventory.batch_size },
  }
}

module.exports = { load }
