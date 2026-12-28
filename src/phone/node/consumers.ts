import { Buffer } from 'buffer'

export async function buffer(chunks: AsyncIterable<Uint8Array>) {
  const all = []
  for await (const chunk of chunks) all.push(chunk)
  return Buffer.concat(all)
}

export const text = async (chunks: AsyncIterable<Uint8Array>) => new TextDecoder().decode(await buffer(chunks))
