// Writes the update files of a release. Usage: node update-files.ts <installers folder> <previous update files folder>
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { updateFiles } from './release.ts'

const [installers, previous] = process.argv.slice(2)
const read = (dir: string, ending: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.endsWith(ending))
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  )

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const files = updateFiles(version, new Date().toISOString(), read(installers, '.sig'), read(previous, '.json'))
for (const [name, text] of Object.entries(files)) writeFileSync(join(installers, name), text)
