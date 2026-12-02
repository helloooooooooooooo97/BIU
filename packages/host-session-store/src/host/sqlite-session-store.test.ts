import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@biu/type-session'
import { ensureSqliteSessionStore } from './sqlite-session-store.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('SqliteSessionStore.loadEvent fetches a single event by (sessionId, seq)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-event-'))
  dirs.push(dir)
  const store = await ensureSqliteSessionStore(join(dir, 'biu.sqlite'), join(dir, 'events.sqlite'))
  try {
    await store.save({
      id: 'sess-1',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 1, ts: 1000, type: 'user/message', text: 'first', kind: 'wake' },
        { seq: 2, ts: 2000, type: 'assistant/message', text: 'second' },
        { seq: 3, ts: 3000, type: 'user/message', text: 'third', kind: 'wake' },
      ],
    })

    const ev2 = await store.loadEvent('sess-1', 2)
    assert.deepEqual(ev2, { seq: 2, ts: 2000, type: 'assistant/message', text: 'second' })

    assert.equal(await store.loadEvent('sess-1', 99), undefined)
    assert.equal(await store.loadEvent('missing-session', 1), undefined)
  } finally {
    store.close()
  }
})
