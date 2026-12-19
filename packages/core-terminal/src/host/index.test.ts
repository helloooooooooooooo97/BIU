import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { IPty } from 'node-pty'
import { TerminalPtyPool, type PtySpawnFn } from './pty-pool.ts'

class MockPty implements IPty {
  pid: number
  cols: number
  rows: number
  process = 'mock-shell'
  handleFlowControl = false
  writes: string[] = []
  killed = false
  private dataListeners = new Set<(data: string) => void>()
  private exitListeners = new Set<(e: { exitCode: number; signal?: number }) => void>()

  constructor(pid: number, cols: number, rows: number) {
    this.pid = pid
    this.cols = cols
    this.rows = rows
  }

  onData = (listener: (data: string) => void) => {
    this.dataListeners.add(listener)
    return { dispose: () => this.dataListeners.delete(listener) }
  }

  onExit = (listener: (e: { exitCode: number; signal?: number }) => void) => {
    this.exitListeners.add(listener)
    return { dispose: () => this.exitListeners.delete(listener) }
  }

  write(data: string): void {
    this.writes.push(data)
  }

  resize(columns: number, rows: number): void {
    this.cols = columns
    this.rows = rows
  }

  clear(): void {}

  kill(): void {
    this.killed = true
  }

  pause(): void {}
  resume(): void {}

  emitData(data: string): void {
    for (const fn of this.dataListeners) fn(data)
  }

  emitExit(exitCode: number, signal?: number): void {
    for (const fn of this.exitListeners) fn({ exitCode, signal })
  }
}

function createMockSpawn() {
  const created: MockPty[] = []
  let pidSeq = 1000
  const spawnFn: PtySpawnFn = (_file, _args, options) => {
    const pty = new MockPty(++pidSeq, options.cols ?? 80, options.rows ?? 24)
    created.push(pty)
    return pty
  }
  return { created, spawnFn }
}

describe('TerminalPtyPool', () => {
  test('creates, reuses, replays output, resizes, renames with lock, and destroys sessions', () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, maxReplayBytes: 64 })

    const session = pool.createOrGet({ id: 'pane-1', cols: 120, rows: 36 })
    assert.equal(session.id, 'pane-1')
    assert.equal(session.cols, 120)
    assert.equal(session.rows, 36)
    assert.equal(session.titleLocked, false)
    assert.equal(created.length, 1)

    // Reusing existing id does not spawn a duplicate PTY
    const reused = pool.createOrGet({ id: 'pane-1', cols: 90, rows: 28 })
    assert.equal(reused.pid, session.pid)
    assert.equal(created.length, 1)
    assert.equal(created[0].cols, 90)
    assert.equal(created[0].rows, 28)

    // OSC title updates when unlocked
    const events: string[] = []
    const attached = pool.attach('pane-1', (ev) => {
      if (ev.type === 'title') events.push(`title:${ev.title}`)
      if (ev.type === 'output') events.push(`out:${ev.data}`)
    })
    assert.ok(attached)

    created[0].emitData('\x1b]0;~/project\x07hello ')
    assert.equal(pool.get('pane-1')?.title, '~/project')
    assert.ok(events.includes('title:~/project'))

    // Manual rename locks title against subsequent OSC sequences
    const renamed = pool.rename('pane-1', 'My Build Shell', true)
    assert.equal(renamed?.title, 'My Build Shell')
    assert.equal(renamed?.titleLocked, true)

    created[0].emitData('\x1b]2;zsh\x07world')
    assert.equal(pool.get('pane-1')?.title, 'My Build Shell')

    // New subscriber receives buffered replay
    const secondAttach = pool.attach('pane-1', () => {})
    assert.ok(secondAttach?.replay.includes('hello '))
    assert.ok(secondAttach?.replay.includes('world'))
    attached.detach()
    secondAttach?.detach()

    // Input writes through to PTY
    assert.equal(pool.write('pane-1', 'ls\r'), true)
    assert.deepEqual(created[0].writes, ['ls\r'])

    // Destroy kills PTY and removes from pool
    assert.equal(pool.destroy('pane-1'), true)
    assert.equal(created[0].killed, true)
    assert.equal(pool.get('pane-1'), null)
  })

  test('runs initialCommand once shell is ready and restarts cleanly', async () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, initialCommandDelayMs: 60 })

    const createdSession = pool.createOrGet({
      id: 'cli-1',
      cliId: 'agy',
      initialCommand: 'agy',
    })
    assert.equal(createdSession.title, 'Antigravity CLI')
    assert.equal(createdSession.titleLocked, true)
    assert.equal(createdSession.cliId, 'agy')

    await new Promise((r) => setTimeout(r, 90))
    assert.deepEqual(created[0].writes, ['agy\r'])

    // Restart replaces underlying PTY process while preserving title & listeners
    const outputs: string[] = []
    pool.attach('cli-1', (ev) => {
      if (ev.type === 'output') outputs.push(ev.data)
    })
    const restarted = pool.restart('cli-1', { initialCommand: 'gemini' })
    assert.ok(restarted)
    assert.equal(created[0].killed, true)
    assert.equal(created.length, 2)
    assert.notEqual(restarted.pid, createdSession.pid)
    assert.equal(restarted.title, 'Antigravity CLI')

    created[1].emitData('restarted>')
    assert.deepEqual(outputs, ['restarted>'])

    await new Promise((r) => setTimeout(r, 90))
    assert.deepEqual(created[1].writes, ['gemini\r'])
    pool.destroyAll()
  })

  test('evicts oldest detached session when maxSessions is reached', () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, maxSessions: 2 })

    pool.createOrGet({ id: 't1' })
    pool.createOrGet({ id: 't2' })
    const keepT1 = pool.attach('t1', () => {})
    // t1 is attached, t2 is detached => t2 should be evicted when t3 arrives
    pool.createOrGet({ id: 't3' })

    assert.ok(pool.get('t1'))
    assert.equal(pool.get('t2'), null)
    assert.ok(pool.get('t3'))
    assert.equal(created[1].killed, true)
    keepT1?.detach()
    pool.destroyAll()
  })

  test('spawns a real local PTY process and echoes output', async () => {
    const pool = new TerminalPtyPool({ initialCommandDelayMs: 60 })
    const session = pool.createOrGet({
      id: 'real-smoke',
      cols: 80,
      rows: 24,
      initialCommand: 'echo CORE_TERMINAL_PTY_OK && exit',
    })
    assert.ok(session.pid > 0)

    let output = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`PTY timed out. Output so far: ${output}`)), 8000)
      const attached = pool.attach('real-smoke', (ev) => {
        if (ev.type === 'output') {
          output += ev.data
          if (output.includes('CORE_TERMINAL_PTY_OK')) {
            clearTimeout(timer)
            attached?.detach()
            resolve()
          }
        } else if (ev.type === 'exit') {
          clearTimeout(timer)
          attached?.detach()
          resolve()
        }
      })
      if (attached?.replay) {
        output += attached.replay
        if (output.includes('CORE_TERMINAL_PTY_OK')) {
          clearTimeout(timer)
          attached.detach()
          resolve()
        }
      }
    })

    assert.ok(output.includes('CORE_TERMINAL_PTY_OK'), `expected marker in output, got: ${output}`)
    pool.destroyAll()
  })
})
