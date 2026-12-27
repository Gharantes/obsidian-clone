import assert from 'node:assert/strict'
import { test } from 'node:test'
import { kind } from './images.ts'
import { cookie, download, imageUrls, isShareLink, postId } from './reddit.ts'

test('reads post ids', () => {
  for (const [link, id] of [
    ['https://www.reddit.com/r/pics/comments/1urq4lt/some_title/', '1urq4lt'],
    ['https://old.reddit.com/r/pics/comments/1urq4lt', '1urq4lt'],
    ['reddit.com/comments/1urq4lt/?utm_source=share', '1urq4lt'],
    ['https://redd.it/1urq4lt', '1urq4lt'],
    [' 1urq4lt ', '1urq4lt'],
    ['https://www.reddit.com/r/pics/s/AbC123', null],
    ['https://www.reddit.com/r/pics/', null],
    ['https://example.com/comments/1urq4lt', null],
    ['', null]
  ] as const)
    assert.equal(postId(link), id, link)
  assert.ok(isShareLink('https://www.reddit.com/r/pics/s/AbC123'))
})

test('builds the cookie', () => {
  assert.equal(cookie('eyJhbGc.x'), 'reddit_session=eyJhbGc.x')
  assert.equal(cookie(' reddit_session=abc; token_v2=def '), 'reddit_session=abc; token_v2=def')
  assert.equal(cookie('Cookie: a=1'), 'a=1')
  assert.equal(cookie('  '), null)
})

const urls = (post: unknown) => imageUrls(JSON.stringify([{ kind: 'Listing', data: { children: [{ kind: 't3', data: post }] } }, { kind: 'Listing', data: { children: [] } }]), true)

test('reads galleries in order', () => {
  const post = {
    is_gallery: true,
    gallery_data: { items: [{ media_id: 'bbb', id: 1 }, { media_id: 'aaa', id: 2 }, { media_id: 'vid', id: 3 }] },
    media_metadata: { aaa: { status: 'valid', e: 'Image', m: 'image/png' }, bbb: { status: 'valid', e: 'Image', m: 'image/jpg' }, vid: { status: 'valid', e: 'RedditVideo' } }
  }
  assert.deepEqual(urls(post), ['https://i.redd.it/bbb.jpg', 'https://i.redd.it/aaa.png'])
})

test('reads inline images in text order', () => {
  const post = { selftext: 'first ![img](zzz) then ![img](aaa)', media_metadata: { aaa: { status: 'valid', m: 'image/gif' }, zzz: { status: 'valid', m: 'image/webp' } } }
  assert.deepEqual(urls(post), ['https://i.redd.it/zzz.webp', 'https://i.redd.it/aaa.gif'])
})

test('reads single images and crossposts', () => {
  assert.deepEqual(urls({ url_overridden_by_dest: 'https://i.redd.it/abc.jpeg', domain: 'i.redd.it' }), ['https://i.redd.it/abc.jpeg'])
  assert.deepEqual(urls({ url: 'https://www.reddit.com/r/a/comments/x/', crosspost_parent_list: [{ url: 'https://i.redd.it/orig.png' }] }), ['https://i.redd.it/orig.png'])
})

test('explains posts without images', () => {
  assert.throws(() => urls({ is_video: true, domain: 'v.redd.it' }), /video/)
  assert.throws(() => urls({ url: 'https://youtube.com/watch?v=1', domain: 'youtube.com' }), /youtube\.com/)
  assert.throws(() => urls({ domain: 'self.pics', selftext: 'hi' }), /no images/)
  assert.throws(() => imageUrls('<body>blocked by network security</body>', false), /Settings → Reddit/)
  assert.throws(() => imageUrls('<html>', true), /expired/)
})

// Talks to Reddit: REDDIT_POST=<link> REDDIT_SESSION=... npm test
test('downloads a post', { skip: !process.env.REDDIT_POST }, async () => {
  const { images, failed } = await download(process.env.REDDIT_POST!, process.env.REDDIT_SESSION ?? '')
  assert.deepEqual(failed, [])
  assert.ok(images.length && images.every((i) => kind(i.data)))
})
