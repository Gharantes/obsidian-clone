// Serves the books' images and videos at /image/<book id>%2F<path>, asking the backend for them
// through the shell page (shell.ts).

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()))

self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url)
  if (url.origin === location.origin && url.pathname.startsWith('/image/')) ev.respondWith(image(url, ev.request.headers.get('range')))
})

async function image(url, range) {
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const shell = pages.find((c) => c.frameType === 'top-level')
  if (!shell) return new Response(null, { status: 503 })
  const { port1, port2 } = new MessageChannel()
  const answer = new Promise((resolve) => (port1.onmessage = ({ data }) => resolve(data)))
  shell.postMessage({ image: decodeURIComponent(url.pathname.slice('/image/'.length)), small: url.search === '?thumb', range }, [port2])
  const { status, headers, body } = await answer
  return new Response(body, { status, headers })
}
