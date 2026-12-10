// @vitest-environment node
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import {
  createRollingFileLogger,
  installElectronCrashHandlers,
  type CrashHandlerAppLike,
  type CrashHandlerProcessLike,
  type CrashLogRecord,
} from './crash-logger.ts'

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function parseJsonLines(filePath: string): CrashLogRecord[] {
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CrashLogRecord)
}

test('createRollingFileLogger writes structured JSONL entries and rotates within maxBytes and maxFiles bounds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-electron-log-'))
  cleanup.push(dir)
  const logDir = join(dir, 'logs')

  const logger = createRollingFileLogger({
    logDir,
    fileName: 'electron.log',
    maxBytes: 220,
    maxFiles: 3,
  })

  for (let i = 1; i <= 12; i += 1) {
    logger.info('boot-step', `step-${i}-${'x'.repeat(60)}`, { seq: i })
  }

  assert.equal(existsSync(logger.filePath), true)
  assert.equal(existsSync(`${logger.filePath}.1`), true)
  assert.equal(existsSync(`${logger.filePath}.2`), true)
  assert.equal(existsSync(`${logger.filePath}.3`), false, 'archives beyond maxFiles must be pruned')

  const allFiles = readdirSync(logDir).sort()
  assert.deepEqual(allFiles, ['electron.log', 'electron.log.1', 'electron.log.2'])

  const currentEntries = parseJsonLines(logger.filePath)
  const prevEntries = parseJsonLines(`${logger.filePath}.1`)
  const oldestEntries = parseJsonLines(`${logger.filePath}.2`)

  assert.ok(currentEntries.length >= 1)
  assert.equal(currentEntries[currentEntries.length - 1]?.meta?.seq, 12)
  assert.ok(prevEntries.length >= 1)
  assert.ok(oldestEntries.length >= 1)
  assert.ok(
    Number(currentEntries[0]!.meta!.seq) > Number(prevEntries[prevEntries.length - 1]!.meta!.seq),
    'current log must hold newer entries than .1 archive',
  )
  assert.ok(
    Number(prevEntries[0]!.meta!.seq) > Number(oldestEntries[oldestEntries.length - 1]!.meta!.seq),
    '.1 archive must hold newer entries than .2 archive',
  )
})

test('createRollingFileLogger supports maxFiles=1 truncation and never throws on I/O or serialization errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-electron-log-edge-'))
  cleanup.push(dir)

  // maxFiles=1 truncates in place without creating .1 archives
  const singleDir = join(dir, 'single')
  const single = createRollingFileLogger({
    logDir: singleDir,
    fileName: 'only.log',
    maxBytes: 150,
    maxFiles: 1,
  })
  single.warn('evt', 'first-' + 'a'.repeat(80))
  single.warn('evt', 'second-' + 'b'.repeat(80))
  assert.deepEqual(readdirSync(singleDir), ['only.log'])
  const singleEntries = parseJsonLines(single.filePath)
  assert.equal(singleEntries.length, 1)
  assert.match(singleEntries[0]!.message, /^second-/)

  // Circular meta & BigInt serialize safely
  const circular: Record<string, unknown> = { count: 42n }
  circular.self = circular
  assert.doesNotThrow(() => single.info('circular', 'ok', circular))

  // Unwritable logDir (a regular file occupying logDir path) never throws
  const blockingFile = join(dir, 'not-a-directory')
  await writeFile(blockingFile, 'occupied', 'utf8')
  const broken = createRollingFileLogger({ logDir: blockingFile })
  assert.doesNotThrow(() => broken.error('io-fail', 'must not throw'))
})

test('installElectronCrashHandlers records uncaughtException, unhandledRejection, render-process-gone, and child-process-gone and detaches cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-electron-crash-'))
  cleanup.push(dir)
  const logger = createRollingFileLogger({ logDir: dir, fileName: 'crash.log' })

  const fakeApp = new EventEmitter()
  const fakeProcess = new EventEmitter()

  const uninstall = installElectronCrashHandlers({
    app: fakeApp as unknown as CrashHandlerAppLike,
    logger,
    processRef: fakeProcess as unknown as CrashHandlerProcessLike,
  })

  const boom = new Error('main process exploded')
  fakeProcess.emit('uncaughtException', boom, 'uncaughtException')
  fakeProcess.emit('unhandledRejection', new Error('async rejection boom'))
  fakeApp.emit(
    'render-process-gone',
    {},
    { getURL: () => 'http://127.0.0.1:3141/workspace' },
    { reason: 'crashed', exitCode: 139 },
  )
  fakeApp.emit('child-process-gone', {}, {
    type: 'GPU',
    reason: 'oom',
    exitCode: 9,
    serviceName: 'gpu-service',
    name: 'gpu-helper',
  })

  const records = parseJsonLines(logger.filePath)
  assert.equal(records.length, 4)

  assert.equal(records[0]?.level, 'error')
  assert.equal(records[0]?.event, 'uncaughtException')
  assert.equal(records[0]?.message, 'main process exploded')
  assert.equal(records[0]?.meta?.origin, 'uncaughtException')
  assert.equal(typeof records[0]?.meta?.stack, 'string')

  assert.equal(records[1]?.level, 'error')
  assert.equal(records[1]?.event, 'unhandledRejection')
  assert.equal(records[1]?.message, 'async rejection boom')
  assert.equal(typeof records[1]?.meta?.stack, 'string')

  assert.equal(records[2]?.level, 'error')
  assert.equal(records[2]?.event, 'render-process-gone')
  assert.equal(records[2]?.meta?.reason, 'crashed')
  assert.equal(records[2]?.meta?.exitCode, 139)
  assert.equal(records[2]?.meta?.url, 'http://127.0.0.1:3141/workspace')

  assert.equal(records[3]?.level, 'error')
  assert.equal(records[3]?.event, 'child-process-gone')
  assert.equal(records[3]?.meta?.type, 'GPU')
  assert.equal(records[3]?.meta?.reason, 'oom')
  assert.equal(records[3]?.meta?.exitCode, 9)
  assert.equal(records[3]?.meta?.serviceName, 'gpu-service')
  assert.equal(records[3]?.meta?.name, 'gpu-helper')

  // After uninstall, listeners are removed and no further records are written
  uninstall()
  assert.equal(fakeProcess.listenerCount('uncaughtException'), 0)
  assert.equal(fakeProcess.listenerCount('unhandledRejection'), 0)
  assert.equal(fakeApp.listenerCount('render-process-gone'), 0)
  assert.equal(fakeApp.listenerCount('child-process-gone'), 0)
})
