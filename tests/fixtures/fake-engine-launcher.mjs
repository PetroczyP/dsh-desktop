// A stand-in for an engine launcher such as `claude-local models`, for the
// packaged smoke tests: it starts the engine in the background, waits until
// it answers, and exits — leaving the engine running, as a launcher does.
//
// Every run is recorded in `launches.log`, which is how a test knows whether
// the app ran it, and how often. A file named `fail` in the state directory
// makes the next run fail the way a real launcher does: a log line marked as
// an error, and a non-zero exit.
//
// Usage: node fake-engine-launcher.mjs <port> <state directory>

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { request } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [port, state] = process.argv.slice(2)
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), 'fake-engine.mjs')

appendFileSync(join(state, 'launches.log'), `${new Date().toISOString()}\n`)
console.log('[fake] [INFO] preflight: checking host...')

if (existsSync(join(state, 'fail'))) {
  console.error('[fake] [ERROR] memory budget exceeded: need ~66 GB, 12 GB free')
  process.exit(1)
}

spawn(process.execPath, [ENGINE, port, state], { detached: true, stdio: 'ignore' }).unref()

/** Whether the engine answers yet. */
const healthy = () =>
  new Promise((resolve) => {
    const ask = request({ host: '127.0.0.1', port: Number(port), path: '/health', timeout: 500 }, (response) => {
      response.resume()
      resolve(response.statusCode === 200)
    })
    ask.on('error', () => resolve(false))
    ask.on('timeout', () => {
      ask.destroy()
      resolve(false)
    })
    ask.end()
  })

for (let attempt = 0; attempt < 100; attempt += 1) {
  if (await healthy()) {
    console.log('[fake] [INFO] engine healthy')
    process.exit(0)
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
}
console.error('[fake] [ERROR] engine did not become healthy')
process.exit(1)
