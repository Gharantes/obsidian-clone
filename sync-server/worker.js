// The sync service: versioned documents and bytes named by their hash, kept apart for each app, for
// one owner's devices. It knows nothing about what the apps store. See README.md.
//
// In the bucket:
//   apps/<app>/docs/<id>        a document; its version is the object's etag
//   apps/<app>/blobs/<id>/<sha256>   bytes belonging to that document, which never change
//   apps/<app>/blobs/<sha256>   the same from before they were kept by document; only read and deleted
//   devices/<sha256 of key>     { id, name } of a device allowed in; the key itself isn't kept

const APP = /^[a-z0-9-]{1,32}$/
const ID = /^[A-Za-z0-9_-]{1,64}$/
const SHA256 = /^[0-9a-f]{64}$/

const json = (value, status = 200) => Response.json(value, { status })
const fail = (status, error) => json({ error }, status)
const done = () => new Response(null, { status: 204 })

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('')
const sha256 = async (text) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))

// Every object under a prefix; a listing comes in pages.
async function list(bucket, prefix, options) {
  const objects = []
  let cursor
  do {
    const page = await bucket.list({ ...options, prefix, cursor })
    objects.push(...page.objects)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return objects
}

async function remove(bucket, objects) {
  // R2 deletes at most 1000 at a time.
  for (let i = 0; i < objects.length; i += 1000) await bucket.delete(objects.slice(i, i + 1000).map((o) => o.key))
  return done()
}

// The bucket path of the device making the request, or null when its key isn't known.
async function deviceOf(request, bucket) {
  const key = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
  if (!key) return null
  const path = `devices/${await sha256(key)}`
  return (await bucket.head(path)) && path
}

const readDevices = async (bucket) =>
  (await Promise.all((await list(bucket, 'devices/')).map(async ({ key: path }) => {
    const device = await bucket.get(path)
    return device && { path, ...(await device.json()) } // null: removed meanwhile
  }))).filter(Boolean)

async function devices(request, bucket, me, id) {
  const { method } = request
  if (!id && method === 'GET') {
    const all = await readDevices(bucket)
    return json({ devices: all.map(({ path, id, name }) => ({ id, name, current: path === me })) })
  }
  if (!id && method === 'POST') {
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
    const device = { id: crypto.randomUUID(), name: 'New device' }
    await bucket.put(`devices/${await sha256(key)}`, JSON.stringify(device))
    return json({ id: device.id, key }, 201)
  }
  if (id === 'me' && method === 'PUT') {
    const { name } = (await request.json().catch(() => null)) ?? {}
    if (typeof name !== 'string' || !name.trim() || name.length > 40) return fail(400, 'A device name has 1 to 40 characters')
    const device = await bucket.get(me)
    if (!device) return fail(401, 'Unknown access key')
    await bucket.put(me, JSON.stringify({ ...(await device.json()), name: name.trim() }), { onlyIf: { etagMatches: device.etag } })
    return done()
  }
  if (id && method === 'DELETE') {
    const device = (await readDevices(bucket)).find((d) => d.id === id)
    if (!device) return fail(404, 'No such device')
    await bucket.delete(device.path)
    return done()
  }
  return fail(405, 'Not allowed')
}

async function docs(request, bucket, prefix, id) {
  const { method } = request
  if (id === undefined) {
    if (method !== 'GET') return fail(405, 'Not allowed')
    const all = await list(bucket, prefix)
    return json({ docs: Object.fromEntries(all.map((o) => [o.key.slice(prefix.length), o.etag])) })
  }
  if (method === 'GET') {
    const doc = await bucket.get(prefix + id)
    return doc ? new Response(doc.body, { headers: { etag: doc.httpEtag, 'content-type': 'application/json' } }) : fail(404, 'No such document')
  }
  if (method === 'PUT') {
    const base = /^"([^"]+)"$/.exec(request.headers.get('if-match') ?? '')?.[1]
    if (!base && request.headers.get('if-none-match') !== '*') return fail(428, 'Say which version this replaces')
    // Checked by the bucket as it writes, so two devices can't both replace the same version.
    const doc = await bucket.put(prefix + id, request.body ?? '', { onlyIf: base ? { etagMatches: base } : { etagDoesNotMatch: '*' } })
    return doc ? json({ version: doc.etag }) : fail(412, 'The document changed')
  }
  return fail(405, 'Not allowed')
}

async function blobs(request, bucket, root, id, hash) {
  const { method } = request
  // The ones from before they were kept by document: those directly under the root.
  if (id === undefined) return method === 'DELETE' ? remove(bucket, await list(bucket, root, { delimiter: '/' })) : fail(405, 'Not allowed')
  const prefix = `${root}${id}/`
  if (hash === undefined) {
    if (method === 'GET') return json({ blobs: (await list(bucket, prefix)).map((o) => o.key.slice(prefix.length)) })
    return method === 'DELETE' ? remove(bucket, await list(bucket, prefix)) : fail(405, 'Not allowed')
  }
  if (method === 'GET') {
    const blob = (await bucket.get(prefix + hash)) ?? (await bucket.get(root + hash))
    return blob ? new Response(blob.body, { headers: { 'content-type': 'application/octet-stream' } }) : fail(404, 'No such blob')
  }
  if (method === 'PUT') {
    try {
      await bucket.put(prefix + hash, request.body ?? '', { sha256: hash })
    } catch (e) {
      if (/checksum|sha-?256|10037/i.test(String(e))) return fail(400, "The bytes don't match their hash")
      throw e
    }
    return done()
  }
  return fail(405, 'Not allowed')
}

export default {
  async fetch(request, { BUCKET }) {
    const [, version, app, kind, name, ...rest] = new URL(request.url).pathname.split('/')
    if (version !== 'v1' || !app) return fail(404, 'Not found')
    const me = await deviceOf(request, BUCKET)
    if (!me) return fail(401, 'Unknown access key')
    if (app === 'devices') return name === undefined ? devices(request, BUCKET, me, kind) : fail(404, 'Not found')
    if (!APP.test(app) || rest.length > (kind === 'blobs' ? 1 : 0)) return fail(400, 'Invalid name')
    if (kind === 'docs') return name === undefined || ID.test(name) ? docs(request, BUCKET, `apps/${app}/docs/`, name) : fail(400, 'Invalid name')
    if (kind === 'blobs') {
      const [hash] = rest
      const valid = (name === undefined || ID.test(name)) && (hash === undefined || SHA256.test(hash))
      return valid ? blobs(request, BUCKET, `apps/${app}/blobs/`, name, hash) : fail(400, 'Invalid name')
    }
    return fail(404, 'Not found')
  }
}
