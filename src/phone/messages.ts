import type { Served } from '../main/serve.ts'

// Between the shell page and the backend worker.
export type ToWorker =
  | { invoke: number; command: string; args: unknown }
  | { native: string | ArrayBuffer }
  | { picked: File[] }
  // An image request from the service worker, answered with a Served on the port that comes with it.
  | { image: string; small: boolean; range: string | null }
  // The app came back to the front.
  | { shown: true }

export type FromWorker =
  | { ready: true }
  | { failed: string }
  | { reply: number; result: { value: unknown } | { error: string } }
  | { event: string; payload: unknown }
  | { native: string | ArrayBuffer }
  | { pick: { accept: string; multiple: boolean } }
  | { reload: true }
