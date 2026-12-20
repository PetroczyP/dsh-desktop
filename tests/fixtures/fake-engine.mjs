// A stand-in for a local model engine, for the packaged smoke tests.
//
// Answers `GET /health` with 200, which is all the app asks an engine. It
// records its pid so a test can stop it — which is how the test plays "the
// engine went away while the app was running".
//
// Usage: node fake-engine.mjs <port> <state directory>

import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [port, state] = process.argv.slice(2)

const server = createServer((request, response) => {
  response.statusCode = request.url === '/health' ? 200 : 404
  response.setHeader('content-type', 'application/json')
  response.end('{"status":"ok"}')
})

server.listen(Number(port), '127.0.0.1', () => {
  writeFileSync(join(state, 'engine.pid'), String(process.pid))
})

process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  // Open keep-alive sockets would hold `close` back; the port has to be free
  // the moment the test says the engine is gone.
  server.closeAllConnections()
})
