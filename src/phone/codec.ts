// src/main/codec.ts for the phone app, with the web view's own image support.

import { kind } from '../main/images.ts'
import { shrunk } from '../main/thumbSize.ts'

type Bytes = Uint8Array<ArrayBuffer>

// Pictures are worked on one at a time: a page of new thumbnails would otherwise be in memory at once.
let last: Promise<unknown> = Promise.resolve()
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work)
  last = next.catch(() => {})
  return next
}

async function draw(bitmap: ImageBitmap, width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d')!
  context.imageSmoothingQuality = 'high'
  context.drawImage(bitmap, 0, 0, width, height)
  return { canvas, context }
}

async function encode(canvas: OffscreenCanvas, type: string, quality?: number): Promise<Uint8Array | null> {
  const blob = await canvas.convertToBlob({ type, quality })
  // Another type comes back when it can't write the one asked for.
  return blob.type === type ? new Uint8Array(await blob.arrayBuffer()) : null
}

// A thumbnail of image bytes (JPEG, or PNG when it has see-through pixels); null when it can't be
// read or is already that small.
export const makeThumb = (data: Uint8Array): Promise<Uint8Array | null> => inTurn(async () => {
  try {
    const bitmap = await createImageBitmap(new Blob([data as Bytes]))
    try {
      const size = shrunk(bitmap.width, bitmap.height)
      if (!size) return null
      const { canvas, context } = await draw(bitmap, ...size)
      const pixels = context.getImageData(0, 0, ...size).data
      let opaque = true
      for (let i = 3; opaque && i < pixels.length; i += 4) opaque = pixels[i] === 255
      return await encode(canvas, opaque ? 'image/jpeg' : 'image/png', 0.85)
    } finally {
      bitmap.close()
    }
  } catch {
    return null
  }
})

// A PNG or JPEG as WebP; null when it can't be read or WebP would lose more than a little detail.
export const encodeWebp = (data: Uint8Array): Promise<Uint8Array | null> => inTurn(async () => {
  const { ext, mime } = kind(data) ?? {}
  if (ext !== 'png' && ext !== 'jpg') return null
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.length)
  // Only an animated PNG's first frame would be kept. The chunk that marks one comes before the image data.
  const animation = ext === 'png' ? bytes.indexOf('acTL') : -1
  if (animation >= 0 && animation < bytes.indexOf('IDAT')) return null
  try {
    // Turned upright and with its colors converted to sRGB.
    const bitmap = await createImageBitmap(new Blob([data as Bytes], { type: mime }))
    try {
      const { canvas } = await draw(bitmap, bitmap.width, bitmap.height)
      return await encode(canvas, 'image/webp', 0.9)
    } finally {
      bitmap.close()
    }
  } catch {
    return null
  }
})
