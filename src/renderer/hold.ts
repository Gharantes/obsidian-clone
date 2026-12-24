// Lets calls to the backend be held: while they are, all but the `except` ones wait, and go on in
// order once released. If the page reloads first they're never made, so nothing the old page still
// had to save can land on what the new one shows.
export function holdable(send: (cmd: string, ...rest: any[]) => Promise<any>) {
  let held: Promise<void> | null = null
  let except: string[] = []
  return {
    invoke<T>(cmd: string, ...rest: any[]): Promise<T> {
      // Sent at once when not held: the page may be going away.
      return held && !except.includes(cmd) ? held.then(() => send(cmd, ...rest)) : send(cmd, ...rest)
    },
    // Returns what releases them.
    hold(...allowed: string[]): () => void {
      except = allowed
      let release!: () => void
      held = new Promise((done) => (release = done))
      return () => ((held = null), release())
    }
  }
}
