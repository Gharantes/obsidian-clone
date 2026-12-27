import { parseJson } from './chats.ts'
import { reason } from './http.ts'
import type { File } from './images.ts'

// Downloads a pixiv artwork's images through the JSON endpoint pixiv's own site uses. Image
// requests need pixiv's Referer (i.pximg.net answers 403 without it), which is why this runs here
// and not in the window. R-18 works need the PHPSESSID cookie of an account that has R-18
// viewing turned on.

// pixiv and Reddit turn away clients that don't look like a browser.
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

// The artwork id in a pixiv link ("https://www.pixiv.net/en/artworks/141886602",
// "member_illust.php?illust_id=141886602") or on its own ("141886602").
export function artworkId(link: string): string | null {
  link = link.trim()
  if (/^\d+$/.test(link)) return link
  return link.includes('pixiv.net') ? (/(?:\/artworks\/|illust_id=)(\d+)/.exec(link)?.[1] ?? null) : null
}

// The value for the Cookie header from what the user pasted: the bare PHPSESSID value, or
// "PHPSESSID=..." (with or without other cookies around it). Null when empty.
export function cookie(session: string): string | null {
  const value = /(?:^|;)\s*PHPSESSID=([^;]*)/.exec(session)?.[1] ?? session
  return value.trim() ? `PHPSESSID=${value.trim()}` : null
}

// The original-size image URLs from a /ajax/illust/<id>/pages response, in page order.
export function pageUrls(body: string, loggedIn: boolean): string[] {
  const json = parseJson(body)
  if (!json) throw new Error('pixiv did not return JSON (the link may be wrong, or pixiv changed its site)')
  // A missing work comes with a message; an R-18 one, when pixiv won't show it, with an empty one.
  if (json.error === true && json.message) throw new Error(json.message)
  const urls = (Array.isArray(json.body) ? json.body : []).map((p: any) => p?.urls?.original).filter((u: unknown) => typeof u === 'string')
  if (urls.length) return urls
  throw new Error(
    loggedIn
      ? "pixiv returned no images. If this is an R-18 work, check that R-18 viewing is turned on for your pixiv account and that the session in Settings → pixiv hasn't expired."
      : 'pixiv returned no images. If this is an R-18 work, add your pixiv session in Settings → pixiv.'
  )
}

// The file name an image URL ends in ("141886602_p0.png").
export const fileName = (url: string) => url.split('/').at(-1)!.split('?')[0]

async function get(url: string, cookie: string | null): Promise<Buffer> {
  let res, body
  try {
    res = await fetch(url, { headers: { referer: 'https://www.pixiv.net/', 'user-agent': USER_AGENT, ...(cookie && { cookie }) }, signal: AbortSignal.timeout(120_000) })
    body = Buffer.from(await res.arrayBuffer())
  } catch (e) {
    throw new Error(`Could not reach pixiv (${reason(e)})`)
  }
  // The pages endpoint reports errors as JSON with an error status; pageUrls reads them.
  if (!res.ok && !(url.includes('/ajax/') && body.toString('latin1', 0, 1) === '{')) throw new Error(`pixiv answered ${res.status} ${res.statusText}`)
  return body
}

// `failed` says which images didn't download and why.
export type Download = { id: string; images: File[]; failed: string[] }

// Gets each file with `get`, one after another.
export async function getAll(id: string, files: { name: string; url: string }[], get: (url: string) => Promise<Uint8Array>): Promise<Download> {
  const all: Download = { id, images: [], failed: [] }
  for (const { name, url } of files) {
    try {
      all.images.push({ name, data: await get(url) })
    } catch (e) {
      all.failed.push(`"${name}": ${(e as Error).message}`)
    }
  }
  return all
}

export async function download(link: string, session: string): Promise<Download> {
  const id = artworkId(link)
  if (!id) throw new Error("That isn't a pixiv artwork link, like https://www.pixiv.net/en/artworks/141886602")
  const login = cookie(session)
  const urls = pageUrls((await get(`https://www.pixiv.net/ajax/illust/${id}/pages?lang=en`, login)).toString(), !!login)
  return getAll(id, urls.map((url) => ({ name: fileName(url), url })), (url) => get(url, login))
}
