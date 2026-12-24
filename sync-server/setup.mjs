// Puts the sync service on your Cloudflare account and prints a key for your first device. Safe to
// run again: it updates the service and adds another key, which is also how to get back in when
// every key is lost.
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const BUCKET = 'personal-sync'
const cwd = fileURLToPath(new URL('.', import.meta.url))
const cli = fileURLToPath(new URL('node_modules/wrangler/bin/wrangler.js', import.meta.url))

function wrangler(args, options = {}) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit', encoding: 'utf8', ...options })
  if (r.error) throw r.error
  return r
}
function must(what, r) {
  if (r.status === 0) return
  if (r.stderr) console.error(r.stderr)
  console.error(`\n${what} failed. Fix the problem above and run this again.`)
  process.exit(1)
}

// An API token is a login already.
if (!process.env.CLOUDFLARE_API_TOKEN) must('Logging in', wrangler(['login']))

const made = wrangler(['r2', 'bucket', 'create', BUCKET], { stdio: ['inherit', 'pipe', 'pipe'] })
if (made.status !== 0 && !/already exists|10004/.test(made.stdout + made.stderr)) {
  console.error(made.stdout)
  must('Creating the storage (is R2 turned on in the Cloudflare dashboard?)', made)
}

must('Publishing the service', wrangler(['deploy']))

// The service stores only the key's hash, as worker.js does for keys it makes itself.
const key = randomBytes(32).toString('base64url')
const path = `${BUCKET}/devices/${createHash('sha256').update(key).digest('hex')}`
const device = JSON.stringify({ id: randomUUID(), name: 'New device' })
must('Adding the key', wrangler(['r2', 'object', 'put', path, '--remote', '--pipe'], { input: device, stdio: ['pipe', 'inherit', 'inherit'] }))

console.log(`
Done. In the app, open Settings → Sync and paste:

  Address     the https://….workers.dev address printed above
  Access key  ${key}

The key is shown only this once. Add your other devices from Settings → Sync in the app.`)
