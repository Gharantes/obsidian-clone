import assert from 'node:assert/strict'
import { test } from 'node:test'
import { kind } from './images.ts'
import { artworkId, cookie, download, fileName, pageUrls } from './pixiv.ts'

test('reads artwork ids', () => {
  for (const [link, id] of [
    ['https://www.pixiv.net/en/artworks/141886602', '141886602'],
    ['https://www.pixiv.net/artworks/141886602#manga', '141886602'],
    ['pixiv.net/en/artworks/141886602?foo=1', '141886602'],
    ['https://www.pixiv.net/member_illust.php?mode=medium&illust_id=123', '123'],
    [' 141886602 ', '141886602'],
    ['https://www.pixiv.net/en/users/123', null],
    ['https://example.com/artworks/1', null],
    ['', null]
  ] as const)
    assert.equal(artworkId(link), id, link)
})

test('builds the cookie', () => {
  assert.equal(cookie('abc_123'), 'PHPSESSID=abc_123')
  assert.equal(cookie(' PHPSESSID=abc_123 '), 'PHPSESSID=abc_123')
  assert.equal(cookie('first=1; PHPSESSID=abc_123; other=2'), 'PHPSESSID=abc_123')
  assert.equal(cookie('  '), null)
})

test('reads pages', () => {
  const at = 'https://i.pximg.net/img-original/img/2026/01/01/00/00/00/141886602'
  const urls = pageUrls(JSON.stringify({ error: false, message: '', body: [{ urls: { original: `${at}_p0.png` } }, { urls: { original: `${at}_p1.jpg` } }] }), false)
  assert.deepEqual(urls.map(fileName), ['141886602_p0.png', '141886602_p1.jpg'])
  assert.throws(() => pageUrls('{"error":true,"message":"Work has been deleted or the ID does not exist.","body":[]}', false), /^Error: Work has been deleted or the ID does not exist\.$/)
  assert.throws(() => pageUrls('{"error":false,"body":[]}', false), /Settings → pixiv/)
  const hidden = '{"error":true,"message":"","body":[]}'
  assert.throws(() => pageUrls(hidden, false), /add your pixiv session/, 'logged out, R-18 works come back like this')
  assert.throws(() => pageUrls(hidden, true), /hasn't expired/)
  assert.throws(() => pageUrls('<html>', false))
})

// Talks to pixiv: PIXIV=1 npm test. PIXIV_SESSION is the PHPSESSID of an account with R-18 viewing on.
test('downloads artworks', { skip: !process.env.PIXIV }, async () => {
  for (const [id, session] of [['149419985', ''], ...(process.env.PIXIV_SESSION ? [['141886602', process.env.PIXIV_SESSION]] : [])]) {
    const { images, failed } = await download(id, session)
    assert.deepEqual(failed, [])
    assert.ok(images.length && images.every((i) => i.name.startsWith(`${id}_p`) && kind(i.data)))
  }
  await assert.rejects(download('141886602', ''), /Settings → pixiv/)
})
