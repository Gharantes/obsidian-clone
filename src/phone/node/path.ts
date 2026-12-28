export const join = (...parts: string[]) => parts.filter(Boolean).join('/')
export const dirname = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))
