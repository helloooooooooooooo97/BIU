import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { SQLITE_DESKTOP_ONLY_ERROR } from './env.ts'
import {
  WorkspaceShardLruCache,
  getLocalSqliteBridge,
  registerLocalSqliteBridge,
  requireLocalSqliteBridge,
  type LocalSqliteBridge,
} from './sqlite-bridge.ts'

const savedBridge = getLocalSqliteBridge()

afterEach(() => {
  registerLocalSqliteBridge(savedBridge)
})

test('requireLocalSqliteBridge throws SQLITE_DESKTOP_ONLY_ERROR when unregistered', () => {
  registerLocalSqliteBridge(null)
  assert.equal(getLocalSqliteBridge(), null)
  assert.throws(
    () => requireLocalSqliteBridge('testCaller'),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.ok(err.message.includes('testCaller'))
      assert.ok(err.message.includes(SQLITE_DESKTOP_ONLY_ERROR))
      assert.ok(err.message.includes('local SQLite bridge is not loaded'))
      return true
    },
  )
})

test('registerLocalSqliteBridge stores and retrieves bridge instance', () => {
  const fake = { createChannelsSql: 'SELECT 1' } as unknown as LocalSqliteBridge
  registerLocalSqliteBridge(fake)
  assert.equal(getLocalSqliteBridge(), fake)
  assert.equal(requireLocalSqliteBridge('testCaller'), fake)
})

test('WorkspaceShardLruCache evicts least-recently-used entry and triggers onEvict', () => {
  const evicted: string[] = []
  const cache = new WorkspaceShardLruCache<string>(
    (_val, key) => evicted.push(key),
    () => 2,
  )
  cache.getOrCreate('a', () => 'val-a')
  cache.getOrCreate('b', () => 'val-b')
  assert.equal(cache.get('a'), 'val-a')
  cache.getOrCreate('c', () => 'val-c')
  assert.deepEqual(evicted, ['b'])
  assert.equal(cache.size, 2)
  assert.equal(cache.delete('a'), true)
  assert.deepEqual(evicted, ['b', 'a'])
  cache.clear()
  assert.deepEqual(evicted, ['b', 'a', 'c'])
  assert.equal(cache.size, 0)
})
