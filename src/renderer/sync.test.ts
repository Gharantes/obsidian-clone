import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SyncStatus } from './api.ts'
import { statusText } from './sync.ts'

const status = (s: Partial<SyncStatus>): SyncStatus => ({ connected: true, running: false, done: 0, total: 0, lastSynced: null, error: null, waiting: [], ...s })

test('says how syncing is going', () => {
  assert.equal(statusText(status({ connected: false })), '')
  assert.equal(statusText(status({})), 'Not synced yet')
  assert.equal(statusText(status({ running: true })), 'Syncing…')
  assert.equal(statusText(status({ running: true, done: 12, total: 48, error: 'old' })), 'Syncing 12 of 48')
  assert.equal(statusText(status({ error: 'No connection', lastSynced: 1 })), 'No connection')
  assert.equal(statusText(status({ lastSynced: 1 })), 'Synced')
})
