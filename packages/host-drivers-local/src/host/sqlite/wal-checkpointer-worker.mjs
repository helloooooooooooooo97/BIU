import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

const data = workerData ?? {}
const dbPath = data.dbPath
const mode = data.mode

function run() {
  if (!dbPath || (mode !== 'PASSIVE' && mode !== 'TRUNCATE')) {
    throw new Error(`wal-checkpointer-worker: invalid arguments (${String(dbPath)}, ${String(mode)})`)
  }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() ?? {}
    parentPort?.postMessage({ ok: true, mode, row })
  } finally {
    try {
      db.close()
    } catch {
      /* ignore close errors */
    }
  }
}

try {
  run()
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  })
}
