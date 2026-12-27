import { parseJson } from './chats.ts'
import { reason } from './http.ts'
import { IMAGE_EXTS, kind, splitExt } from './images.ts'
import { getAll, USER_AGENT, type Download } from './pixiv.ts'

// Downloads a Reddit post's images (a single image, a gallery, or images inline in a text post)
// through the post's .json view. Reddit blocks logged-out requests from scripts ("blocked by
// network security") and hides NSFW posts from them, so this sends the reddit_session cookie of
// the user's account.

// The post id in a Reddit link ("https://www.reddit.com/r/pics/comments/1urq4lt/some_title/",
// "https://redd.it/1urq4lt") or on its own ("1urq4lt"). Share links ("/r/pics/s/AbC123") carry
// no id; `download` follows them first.
export function postId(link: string): string | null {
  link = link.trim()
  if (/^[a-z\d]{5,10}$/i.test(link)) return link.toLowerCase()
  const id = /redd\.it\/([a-z\d]+)/i.exec(link) ?? (link.includes('reddit.com') ? /\/comments\/([a-z\d]+)/i.exec(link) : null)
  return id?.[1].toLowerCase() ?? null
}

export const isShareLink = (link: string) => link.includes('reddit.com/') && link.includes('/s/')

// The value for the Cookie header from what the user pasted: the bare reddit_session value, or a
// whole cookie string ("reddit_session=...; token_v2=..."), sent as it is. Null when empty.
export function cookie(session: string): string | null {
  const s = session.trim().replace(/^Cookie:/, '').trim()
  return !s ? null : s.includes('=') ? s : `reddit_session=${s}`
}

// The original-size i.redd.it URL of a media_metadata entry; none for videos and failed uploads.
function mediaUrl(meta: any, id: string): string[] {
  const ext = /^image\/(jpe?g|png|gif|webp)$/.exec(meta?.m)?.[1].replace('jpeg', 'jpg')
  return ext && (meta.status ?? 'valid') === 'valid' ? [`https://i.redd.it/${id}.${ext}`] : []
}

const extOf = (url: string) => splitExt(url.split(/[?#]/)[0]).ext.toLowerCase()

// The image URLs of a post from its .json response, in the post's order.
export function imageUrls(body: string, loggedIn: boolean): string[] {
  const json = parseJson(body)
  if (!json)
    throw new Error(
      loggedIn
        ? "Reddit didn't return the post. Check that the session in Settings → Reddit hasn't expired (log in again and paste a new one)."
        : 'Reddit blocks downloads without a login. Add your Reddit session in Settings → Reddit.'
    )
  let post = json[0]?.data?.children?.[0]?.data
  if (!post) throw new Error(json.message ? `Reddit answered: ${json.message}` : "Reddit didn't return the post (the link may be wrong)")
  // A crosspost's images are on the original post.
  post = post.crosspost_parent_list?.[0] ?? post
  const meta = post.media_metadata ?? {}
  // Images inline in a text post are ordered by where they appear in its text.
  const place = (id: string) => (String(post.selftext ?? '').indexOf(id) + 1 || Infinity)
  const ids: string[] = post.gallery_data?.items?.map((i: any) => i.media_id) ?? Object.keys(meta).sort((a, b) => (place(a) < place(b) ? -1 : 1))
  const urls = ids.flatMap((id) => mediaUrl(meta[id], id))
  if (urls.length) return urls
  const url = post.url_overridden_by_dest ?? post.url ?? ''
  if (IMAGE_EXTS.includes(extOf(url))) return [url]
  if (post.is_video === true) throw new Error('This is a Reddit video post; only images can be downloaded.')
  const { domain } = post
  if (domain && !domain.startsWith('self.') && !domain.includes('redd')) throw new Error(`This post links to ${domain}, which isn't a Reddit-hosted image.`)
  throw new Error('This post has no images.')
}

async function get(url: string, seconds: number, headers: Record<string, string>) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(seconds * 1000) })
    return { status: res.status, statusText: res.statusText, ok: res.ok, url: res.url, body: Buffer.from(await res.arrayBuffer()) }
  } catch (e) {
    throw new Error(`Could not reach Reddit (${reason(e)})`)
  }
}

export async function download(link: string, session: string): Promise<Download> {
  const login = cookie(session)
  const auth: Record<string, string> = login ? { cookie: login } : {}
  let id = postId(link)
  if (!id && !isShareLink(link)) throw new Error("That isn't a Reddit post link, like https://www.reddit.com/r/pics/comments/1urq4lt/")
  id ??= postId((await get(link.trim(), 30, auth)).url)
  if (!id) throw new Error("Couldn't follow that Reddit share link; open it in the browser and copy the post's full link instead")
  const { status, body } = await get(`https://www.reddit.com/comments/${id}.json?raw_json=1`, 60, { ...auth, accept: 'application/json' })
  const post = body.toString()
  if (status === 404 && !post.startsWith('[')) throw new Error('Reddit has no post with that link (it may have been deleted)')
  const urls = imageUrls(post, !!login)
  const width = Math.max(String(urls.length).length, 2)
  const files = urls.map((url, i) => ({ url, name: `${id}_${String(i + 1).padStart(width, '0')}.${extOf(url) || 'jpg'}` }))
  return getAll(id, files, async (url) => {
    // i.redd.it answers browsers asking for HTML with a page around the image, so ask for the image.
    const res = await get(url, 120, { accept: 'image/*' })
    if (!res.ok) throw new Error(`Reddit answered ${res.status} ${res.statusText}`)
    if (!kind(res.body)) throw new Error("Reddit didn't send an image")
    return res.body
  })
}
