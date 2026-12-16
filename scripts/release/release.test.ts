import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setVersion, summarize, updateFiles, versionProblem, type Job } from './release.ts'

test('only versions above the highest released one are allowed', () => {
  const used = ['0.9.0', '0.10.0', '0.2.0']
  assert.equal(versionProblem('0.10.1', used), null)
  assert.equal(versionProblem('1.0.0', used), null)
  assert.equal(versionProblem('0.1.0', []), null)
  assert.match(versionProblem('0.2.0', used)!, /already released/)
  assert.match(versionProblem('0.9.5', used)!, /higher than 0\.10\.0/)
  for (const bad of ['', '1', '1.2', 'v1.2.3', '1.2.3-beta', '01.2.3', '1.2.3; ls']) {
    assert.match(versionProblem(bad, used)!, /three numbers/, bad)
  }
})

test('the version changes only where it belongs', () => {
  assert.equal(
    setVersion('tauri.conf.json', '{\n  "version": "0.0.8",\n  "x": { "version": "1.0.0" }\n}', '0.1.0'),
    '{\n  "version": "0.1.0",\n  "x": { "version": "1.0.0" }\n}',
  )
  assert.equal(
    setVersion('Cargo.toml', '[package]\nname = "app"\nversion = "0.0.8"\n\n[dependencies]\nzip = { version = "9.0.5" }\n', '0.1.0'),
    '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nzip = { version = "9.0.5" }\n',
  )
  assert.equal(
    setVersion('Cargo.lock', 'name = "a"\nversion = "1.0.0"\n\nname = "obsidian-clone"\nversion = "0.0.8"\n', '0.1.0'),
    'name = "a"\nversion = "1.0.0"\n\nname = "obsidian-clone"\nversion = "0.1.0"\n',
  )
  assert.throws(() => setVersion('Cargo.toml', '[dependencies]\nversion = "1.0.0"\n', '0.1.0'), /Cargo\.toml/)
})

test('progress follows the GitHub jobs', () => {
  const step = (name: string, status: string, conclusion: string | null = null) => ({ name, status, conclusion })
  const builds = ['Build linux', 'Build windows']
  assert.equal(summarize([], builds).value, 0)

  const jobs: Job[] = [
    { name: 'Build linux', status: 'completed', conclusion: 'success', steps: [] },
    {
      name: 'Build windows',
      status: 'in_progress',
      conclusion: null,
      steps: [step('Test', 'completed', 'success'), step('Package', 'in_progress')],
    },
  ]
  const half = summarize(jobs, builds)
  assert.ok(Math.abs(half.value - 0.675) < 1e-9)
  assert.deepEqual(half.rows.map((r) => r.detail), ['Done', 'Step 2 of 2: Package', 'Waiting'])

  const failed: Job = {
    name: 'Build linux',
    status: 'completed',
    conclusion: 'failure',
    steps: [step('Test', 'completed', 'failure')],
  }
  assert.deepEqual(summarize([failed], ['Build linux']).rows[0], {
    name: 'Build linux',
    state: 'failed',
    detail: 'Failed at: Test',
  })
})

const LINUX = { 'app_0.1.0_amd64.AppImage.sig': 'linux-sig' }
const WINDOWS = { 'app_0.1.0_x64_en-US.msi.sig': 'msi-sig', 'app_0.1.0_x64-setup.exe.sig': 'exe-sig' }
const url = (file: string) => `https://github.com/Gharantes/obsidian-clone/releases/download/v0.1.0/${file}`

test('each system gets its own update file', () => {
  const files = updateFiles('0.1.0', '2026-01-01T00:00:00Z', { ...LINUX, ...WINDOWS }, {})
  assert.deepEqual(Object.keys(files).sort(), ['latest-linux.json', 'latest-windows.json', 'latest.json'])
  assert.equal(files['latest.json'], files['latest-windows.json'])
  assert.deepEqual(JSON.parse(files['latest-linux.json']), {
    version: '0.1.0',
    notes: '',
    pub_date: '2026-01-01T00:00:00Z',
    platforms: { 'linux-x86_64': { signature: 'linux-sig', url: url('app_0.1.0_amd64.AppImage') } },
  })
  const msi = { signature: 'msi-sig', url: url('app_0.1.0_x64_en-US.msi') }
  assert.deepEqual(JSON.parse(files['latest-windows.json']).platforms, {
    'windows-x86_64': msi,
    'windows-x86_64-msi': msi,
    'windows-x86_64-nsis': { signature: 'exe-sig', url: url('app_0.1.0_x64-setup.exe') },
  })
})

test('a release for one system keeps the update file of the other', () => {
  const previous = { 'latest.json': 'old', 'latest-linux.json': 'linux', 'latest-windows.json': 'windows' }

  const linux = updateFiles('0.1.0', '', LINUX, previous)
  assert.equal(linux['latest-windows.json'], 'windows')
  assert.equal(linux['latest.json'], 'windows')
  assert.equal(JSON.parse(linux['latest-linux.json']).version, '0.1.0')

  const windows = updateFiles('0.1.0', '', WINDOWS, previous)
  assert.equal(windows['latest-linux.json'], 'linux')
  assert.equal(JSON.parse(windows['latest.json']).version, '0.1.0')
})

test('releases from before the split only have latest.json, for Windows', () => {
  assert.equal(updateFiles('0.1.0', '', LINUX, { 'latest.json': 'old' })['latest-windows.json'], 'old')
  assert.equal('latest-linux.json' in updateFiles('0.1.0', '', WINDOWS, { 'latest.json': 'old' }), false)
})

test('a release that would break updates is refused', () => {
  assert.throws(() => updateFiles('0.1.0', '', {}, { 'latest.json': 'old' }), /signature/)
  assert.throws(() => updateFiles('0.1.0', '', { 'app_0.1.0_x64-setup.exe.sig': 's' }, {}), /\.msi/)
  assert.throws(() => updateFiles('0.1.0', '', LINUX, {}), /Windows/)
})
