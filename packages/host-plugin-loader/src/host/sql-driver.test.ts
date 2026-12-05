import assert from 'node:assert/strict'
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import * as net from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { test } from 'vitest'
import { getSqlDriverPort } from './ports.ts'
import * as sqlDriverPlugin from './sql-driver.ts'
import {
  PG_OID,
  PG_SCHEMA_DDL,
  PgWireConnection,
  PgWireError,
  PostgresSqlDriver,
  SqliteAsyncDriver,
  createConfiguredSqlDriver,
  currentTimestampSql,
  decodePgValue,
  parsePostgresUrl,
  translateSqlForPostgres,
  upsertSql,
} from './sql-driver.ts'

// ============================================================================
// In-process Mock TCP PostgreSQL Wire Protocol v3.0 Server
// ============================================================================

type MockAuthMode = 'trust' | 'cleartext' | 'md5' | 'scram-sha-256'

interface MockPgServerOptions {
  authMode?: MockAuthMode
  expectedUser?: string
  expectedPassword?: string
  queryDelayMs?: number
}

interface MockPgRow {
  id: string
  title: string
  score: number
  active: boolean
  meta: Record<string, unknown>
  raw: Buffer | null
}

function pgMsg(type: string, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length)
  out[0] = type.charCodeAt(0)
  out.writeInt32BE(4 + payload.length, 1)
  if (payload.length > 0) payload.copy(out, 5)
  return out
}

function readyForQuery(status: 'I' | 'T' | 'E'): Buffer {
  return pgMsg('Z', Buffer.from([status.charCodeAt(0)]))
}

function commandComplete(tag: string): Buffer {
  return pgMsg('C', Buffer.concat([Buffer.from(tag, 'utf8'), Buffer.from([0])]))
}

function errorResponse(code: string, message: string): Buffer {
  const parts = [
    Buffer.from('SERROR\0', 'utf8'),
    Buffer.from(`C${code}\0`, 'utf8'),
    Buffer.from(`M${message}\0`, 'utf8'),
    Buffer.from([0]),
  ]
  return pgMsg('E', Buffer.concat(parts))
}

function rowDescription(cols: Array<{ name: string; typeOid: number }>): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)]
  parts[0]!.writeInt16BE(cols.length, 0)
  for (const col of cols) {
    const nameBuf = Buffer.from(col.name, 'utf8')
    const meta = Buffer.alloc(18)
    meta.writeUInt32BE(0, 0)
    meta.writeInt16BE(0, 4)
    meta.writeUInt32BE(col.typeOid, 6)
    meta.writeInt16BE(-1, 10)
    meta.writeInt32BE(-1, 12)
    meta.writeInt16BE(0, 16)
    parts.push(nameBuf, Buffer.from([0]), meta)
  }
  return pgMsg('T', Buffer.concat(parts))
}

function dataRow(values: Array<string | null>): Buffer {
  const parts: Buffer[] = [Buffer.alloc(2)]
  parts[0]!.writeInt16BE(values.length, 0)
  for (const v of values) {
    if (v === null) {
      const len = Buffer.alloc(4)
      len.writeInt32BE(-1, 0)
      parts.push(len)
    } else {
      const buf = Buffer.from(v, 'utf8')
      const len = Buffer.alloc(4)
      len.writeInt32BE(buf.length, 0)
      parts.push(len, buf)
    }
  }
  return pgMsg('D', Buffer.concat(parts))
}

function readCString(buf: Buffer, offset: number): [string, number] {
  const end = buf.indexOf(0, offset)
  if (end < 0) return [buf.toString('utf8', offset), buf.length]
  return [buf.toString('utf8', offset, end), end + 1]
}

function xorBuf(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length)
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i]!
  return out
}

async function startMockPgServer(opts: MockPgServerOptions = {}) {
  const authMode = opts.authMode ?? 'trust'
  const expectedUser = opts.expectedUser ?? 'biu'
  const expectedPassword = opts.expectedPassword ?? 'secret'
  const queryDelayMs = opts.queryDelayMs ?? 0

  const committed = new Map<string, MockPgRow>()
  const simpleQueries: string[] = []
  const extendedQueries: Array<{ sql: string; params: Array<string | null> }> = []
  let activeConnections = 0
  let peakActiveConnections = 0
  let totalConnections = 0
  let dropNextQuery = false

  const sockets = new Set<net.Socket>()

  const server = net.createServer((socket) => {
    sockets.add(socket)
    totalConnections += 1
    activeConnections += 1
    if (activeConnections > peakActiveConnections) peakActiveConnections = activeConnections

    socket.on('close', () => {
      sockets.delete(socket)
      activeConnections = Math.max(0, activeConnections - 1)
    })

    let buf: Buffer = Buffer.alloc(0)
    let phase: 'startup' | 'auth' | 'ready' = 'startup'
    let txStatus: 'I' | 'T' | 'E' = 'I'
    let txStaging: Map<string, MockPgRow> | null = null
    let startupUser = ''
    let md5Salt = Buffer.alloc(4)
    let scramServerNonce = ''
    let scramSalt = Buffer.alloc(16)
    let scramIterations = 128
    let scramClientFirstBare = ''
    let scramServerFirst = ''

    let parsedSql = ''
    let boundParams: Array<string | null> = []

    const sendStartupOk = () => {
      phase = 'ready'
      const authOk = pgMsg('R', Buffer.alloc(4))
      const paramStatus = pgMsg('S', Buffer.from('server_version\x0016.2\x00', 'utf8'))
      const backendKey = Buffer.alloc(8)
      backendKey.writeInt32BE(1234, 0)
      backendKey.writeInt32BE(5678, 4)
      socket.write(Buffer.concat([authOk, paramStatus, pgMsg('K', backendKey), readyForQuery('I')]))
    }

    const activeStore = () => txStaging ?? committed

    const executeSql = (sql: string, params: Array<string | null>): Buffer[] => {
      const trimmed = sql.trim()
      if (dropNextQuery && !/^SELECT\s+1\b/i.test(trimmed)) {
        dropNextQuery = false
        socket.destroy()
        return []
      }
      if (/^BEGIN\b/i.test(trimmed)) {
        txStatus = 'T'
        txStaging = new Map(committed)
        return [commandComplete('BEGIN')]
      }
      if (/^COMMIT\b/i.test(trimmed)) {
        if (txStaging) {
          committed.clear()
          for (const [k, v] of txStaging) committed.set(k, v)
          txStaging = null
        }
        txStatus = 'I'
        return [commandComplete('COMMIT')]
      }
      if (/^ROLLBACK\b/i.test(trimmed)) {
        txStaging = null
        txStatus = 'I'
        return [commandComplete('ROLLBACK')]
      }
      if (/SELECT\s+fail_error/i.test(trimmed)) {
        if (txStatus === 'T') txStatus = 'E'
        return [errorResponse('42601', 'simulated syntax error')]
      }
      if (/^SELECT\s+1\s+AS\s+ok/i.test(trimmed)) {
        return [
          rowDescription([{ name: 'ok', typeOid: PG_OID.INT4 }]),
          dataRow(['1']),
          commandComplete('SELECT 1'),
        ]
      }
      if (/^SELECT\s+typed_row/i.test(trimmed)) {
        return [
          rowDescription([
            { name: 'flag', typeOid: PG_OID.BOOL },
            { name: 'small', typeOid: PG_OID.INT2 },
            { name: 'int4', typeOid: PG_OID.INT4 },
            { name: 'big', typeOid: PG_OID.INT8 },
            { name: 'ratio', typeOid: PG_OID.FLOAT8 },
            { name: 'payload', typeOid: PG_OID.JSONB },
            { name: 'bin', typeOid: PG_OID.BYTEA },
            { name: 'empty', typeOid: PG_OID.TEXT },
          ]),
          dataRow([
            't',
            '7',
            '42',
            '1764750000123',
            '3.14159',
            '{"nested":[1,true,"ok"]}',
            '\\xdeadbeef',
            null,
          ]),
          commandComplete('SELECT 1'),
        ]
      }
      if (/^INSERT\s+INTO\s+items/i.test(trimmed)) {
        const id = params[0] ?? 'id-0'
        const title = params[1] ?? ''
        const score = Number(params[2] ?? '0')
        const active = params[3] === 'true' || params[3] === '1' || params[3] === 't'
        const meta = params[4] ? (JSON.parse(params[4]) as Record<string, unknown>) : {}
        const raw = params[5] && params[5].startsWith('\\x') ? Buffer.from(params[5].slice(2), 'hex') : null
        const store = activeStore()
        const onConflictIgnore = /ON\s+CONFLICT\s+DO\s+NOTHING/i.test(trimmed)
        if (store.has(id) && onConflictIgnore) {
          return [commandComplete('INSERT 0 0')]
        }
        store.set(id, { id, title, score, active, meta, raw })
        if (/RETURNING\s+id/i.test(trimmed)) {
          return [
            rowDescription([{ name: 'id', typeOid: PG_OID.TEXT }]),
            dataRow([id]),
            commandComplete('INSERT 0 1'),
          ]
        }
        return [commandComplete('INSERT 0 1')]
      }
      if (/^SELECT\s+.*FROM\s+items\s+WHERE\s+id\s*=\s*\$1/i.test(trimmed)) {
        const id = params[0] ?? ''
        const found = activeStore().get(id)
        const cols = [
          { name: 'id', typeOid: PG_OID.TEXT },
          { name: 'title', typeOid: PG_OID.TEXT },
          { name: 'score', typeOid: PG_OID.INT4 },
          { name: 'active', typeOid: PG_OID.BOOL },
          { name: 'meta', typeOid: PG_OID.JSONB },
          { name: 'raw', typeOid: PG_OID.BYTEA },
        ]
        if (!found) {
          return [rowDescription(cols), commandComplete('SELECT 0')]
        }
        return [
          rowDescription(cols),
          dataRow([
            found.id,
            found.title,
            String(found.score),
            found.active ? 't' : 'f',
            JSON.stringify(found.meta),
            found.raw ? `\\x${found.raw.toString('hex')}` : null,
          ]),
          commandComplete('SELECT 1'),
        ]
      }
      if (/^SELECT\s+.*FROM\s+items\b/i.test(trimmed)) {
        const cols = [
          { name: 'id', typeOid: PG_OID.TEXT },
          { name: 'title', typeOid: PG_OID.TEXT },
          { name: 'score', typeOid: PG_OID.INT4 },
        ]
        const rows = [...activeStore().values()].sort((a, b) => a.id.localeCompare(b.id))
        return [
          rowDescription(cols),
          ...rows.map((r) => dataRow([r.id, r.title, String(r.score)])),
          commandComplete(`SELECT ${rows.length}`),
        ]
      }
      if (/^DELETE\s+FROM\s+items\s+WHERE\s+id\s*=\s*\$1/i.test(trimmed)) {
        const id = params[0] ?? ''
        const existed = activeStore().delete(id)
        return [commandComplete(`DELETE ${existed ? 1 : 0}`)]
      }
      // Generic DDL / multi-statement simple query
      return [commandComplete('CREATE TABLE')]
    }

    const handleFrame = async (type: string, payload: Buffer) => {
      if (phase === 'auth' && type === 'p') {
        if (authMode === 'cleartext') {
          const [pw] = readCString(payload, 0)
          if (pw !== expectedPassword) {
            socket.write(errorResponse('28P01', 'password authentication failed'))
            socket.end()
            return
          }
          sendStartupOk()
          return
        }
        if (authMode === 'md5') {
          const [pw] = readCString(payload, 0)
          const inner = createHash('md5').update(`${expectedPassword}${startupUser}`).digest('hex')
          const expected = `md5${createHash('md5').update(Buffer.concat([Buffer.from(inner, 'ascii'), md5Salt])).digest('hex')}`
          if (pw !== expected) {
            socket.write(errorResponse('28P01', 'md5 password authentication failed'))
            socket.end()
            return
          }
          sendStartupOk()
          return
        }
        if (authMode === 'scram-sha-256') {
          if (!scramServerFirst) {
            // SASLInitialResponse
            const [mech, next] = readCString(payload, 0)
            if (mech !== 'SCRAM-SHA-256') {
              socket.write(errorResponse('28000', `unsupported mechanism ${mech}`))
              socket.end()
              return
            }
            const msgLen = payload.readInt32BE(next)
            const clientFirst = payload.subarray(next + 4, next + 4 + msgLen).toString('utf8')
            scramClientFirstBare = clientFirst.replace(/^n,,/, '')
            const cNonce = scramClientFirstBare.split(',').find((p) => p.startsWith('r='))?.slice(2) ?? ''
            scramServerNonce = `${cNonce}${randomBytes(12).toString('base64')}`
            scramSalt = randomBytes(16)
            scramServerFirst = `r=${scramServerNonce},s=${scramSalt.toString('base64')},i=${scramIterations}`
            const body = Buffer.allocUnsafe(4 + Buffer.byteLength(scramServerFirst, 'utf8'))
            body.writeInt32BE(11, 0) // AuthenticationSASLContinue
            Buffer.from(scramServerFirst, 'utf8').copy(body, 4)
            socket.write(pgMsg('R', body))
            return
          }
          // SASLResponse (client-final-message)
          const clientFinal = payload.toString('utf8')
          const proofIdx = clientFinal.lastIndexOf(',p=')
          const clientFinalWithoutProof = clientFinal.slice(0, proofIdx)
          const proofB64 = clientFinal.slice(proofIdx + 3)
          const clientProof = Buffer.from(proofB64, 'base64')

          const saltedPassword = pbkdf2Sync(expectedPassword, scramSalt, scramIterations, 32, 'sha256')
          const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest()
          const storedKey = createHash('sha256').update(clientKey).digest()
          const authMessage = `${scramClientFirstBare},${scramServerFirst},${clientFinalWithoutProof}`
          const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest()
          const recoveredClientKey = xorBuf(clientProof, clientSignature)
          const recoveredStoredKey = createHash('sha256').update(recoveredClientKey).digest()

          if (recoveredStoredKey.length !== storedKey.length || !timingSafeEqual(recoveredStoredKey, storedKey)) {
            socket.write(errorResponse('28P01', 'SCRAM-SHA-256 authentication failed'))
            socket.end()
            return
          }

          const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest()
          const serverSig = createHmac('sha256', serverKey).update(authMessage).digest().toString('base64')
          const serverFinal = `v=${serverSig}`
          const finalBody = Buffer.allocUnsafe(4 + Buffer.byteLength(serverFinal, 'utf8'))
          finalBody.writeInt32BE(12, 0) // AuthenticationSASLFinal
          Buffer.from(serverFinal, 'utf8').copy(finalBody, 4)
          socket.write(pgMsg('R', finalBody))
          sendStartupOk()
          return
        }
      }

      if (type === 'X') {
        socket.end()
        return
      }

      if (type === 'Q') {
        const [sql] = readCString(payload, 0)
        simpleQueries.push(sql)
        if (queryDelayMs > 0) await new Promise((r) => setTimeout(r, queryDelayMs))
        if (socket.destroyed) return
        const frames = executeSql(sql, [])
        if (frames.length > 0 && !socket.destroyed) {
          socket.write(Buffer.concat([...frames, readyForQuery(txStatus)]))
        }
        return
      }

      if (type === 'P') {
        const [, next] = readCString(payload, 0)
        const [sql] = readCString(payload, next)
        parsedSql = sql
        return
      }

      if (type === 'B') {
        let off = 0
        const [, n1] = readCString(payload, off) // portal
        off = n1
        const [, n2] = readCString(payload, off) // stmt
        off = n2
        const fmtCount = payload.readInt16BE(off)
        off += 2
        const fmtCodes: number[] = []
        for (let i = 0; i < fmtCount; i++) {
          fmtCodes.push(payload.readInt16BE(off))
          off += 2
        }
        const paramCount = payload.readInt16BE(off)
        off += 2
        boundParams = []
        for (let i = 0; i < paramCount; i++) {
          const len = payload.readInt32BE(off)
          off += 4
          if (len < 0) {
            boundParams.push(null)
          } else {
            const slice = payload.subarray(off, off + len)
            const fmt = fmtCount === 1 ? fmtCodes[0]! : (fmtCodes[i] ?? 0)
            boundParams.push(fmt === 1 ? `\\x${slice.toString('hex')}` : slice.toString('utf8'))
            off += len
          }
        }
        return
      }

      if (type === 'D' || type === 'E') {
        return
      }

      if (type === 'S') {
        const sql = parsedSql
        const params = [...boundParams]
        extendedQueries.push({ sql, params })
        if (queryDelayMs > 0) await new Promise((r) => setTimeout(r, queryDelayMs))
        if (socket.destroyed) return
        const frames = executeSql(sql, params)
        if (frames.length > 0 && !socket.destroyed) {
          socket.write(Buffer.concat([pgMsg('1', Buffer.alloc(0)), pgMsg('2', Buffer.alloc(0)), ...frames, readyForQuery(txStatus)]))
        }
      }
    }

    let processing = Promise.resolve()

    const pump = () => {
      if (phase === 'startup') {
        if (buf.length < 8) return
        const len = buf.readInt32BE(0)
        if (buf.length < len) return
        const code = buf.readInt32BE(4)
        const packet = buf.subarray(0, len)
        buf = buf.subarray(len)

        // SSLRequest -> respond 'N'
        if (code === 80877103) {
          socket.write(Buffer.from('N', 'ascii'))
          pump()
          return
        }

        // Parse startup params
        let off = 8
        const params: Record<string, string> = {}
        while (off < packet.length - 1) {
          const [k, next] = readCString(packet, off)
          if (!k) break
          const [v, next2] = readCString(packet, next)
          params[k] = v
          off = next2
        }
        startupUser = params.user ?? ''
        if (startupUser !== expectedUser) {
          socket.write(errorResponse('28000', `role "${startupUser}" does not exist`))
          socket.end()
          return
        }

        if (authMode === 'trust') {
          sendStartupOk()
        } else if (authMode === 'cleartext') {
          phase = 'auth'
          const body = Buffer.alloc(4)
          body.writeInt32BE(3, 0)
          socket.write(pgMsg('R', body))
        } else if (authMode === 'md5') {
          phase = 'auth'
          md5Salt = randomBytes(4)
          const body = Buffer.alloc(8)
          body.writeInt32BE(5, 0)
          md5Salt.copy(body, 4)
          socket.write(pgMsg('R', body))
        } else if (authMode === 'scram-sha-256') {
          phase = 'auth'
          const mechs = Buffer.from('SCRAM-SHA-256\0\0', 'ascii')
          const body = Buffer.allocUnsafe(4 + mechs.length)
          body.writeInt32BE(10, 0)
          mechs.copy(body, 4)
          socket.write(pgMsg('R', body))
        }
      }

      while (phase !== 'startup' && buf.length >= 5) {
        const type = String.fromCharCode(buf[0]!)
        const msgLen = buf.readInt32BE(1)
        const total = 1 + msgLen
        if (buf.length < total) break
        const payload = Buffer.from(buf.subarray(5, total))
        buf = buf.subarray(total)
        processing = processing.then(() => handleFrame(type, payload))
      }
    }

    socket.on('data', (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      pump()
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as net.AddressInfo

  return {
    port: addr.port,
    url: (extra = '') =>
      `postgres://${encodeURIComponent(expectedUser)}:${encodeURIComponent(expectedPassword)}@127.0.0.1:${addr.port}/biu_test${extra}`,
    simpleQueries,
    extendedQueries,
    committed,
    stats: () => ({
      activeConnections,
      peakActiveConnections,
      totalConnections,
    }),
    armDropNextQuery: () => {
      dropNextQuery = true
    },
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ============================================================================
// 1. SqliteAsyncDriver Tests
// ============================================================================

test('SqliteAsyncDriver supports CRUD, typed params, transactions, rollback, and healthCheck', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sql-driver-sqlite-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })

  assert.equal(driver.driver, 'sqlite')
  assert.equal(driver.dialect, 'sqlite')
  assert.equal(driver.isDistributed, false)

  const health = await driver.healthCheck()
  assert.equal(health.ok, true)
  assert.equal(health.dialect, 'sqlite')
  assert.ok(health.latencyMs >= 0)

  await driver.execRaw(`
    CREATE TABLE IF NOT EXISTS test_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 0,
      payload BLOB,
      created_at INTEGER NOT NULL
    )
  `)

  const createdAt = new Date('2026-01-01T00:00:00.000Z')
  const ins = await driver.execute(
    'INSERT INTO test_items (id, title, active, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    ['a1', 'Hello', true, Buffer.from([1, 2, 3]), createdAt],
  )
  assert.equal(ins.changes, 1)

  const one = await driver.queryOne<{ id: string; title: string; active: number; created_at: number }>(
    'SELECT id, title, active, created_at FROM test_items WHERE id = ?',
    ['a1'],
  )
  assert.ok(one)
  assert.equal(one.title, 'Hello')
  assert.equal(one.active, 1)
  assert.equal(one.created_at, createdAt.getTime())

  assert.equal(await driver.queryOne('SELECT id FROM test_items WHERE id = ?', ['missing']), null)

  // Commit transaction
  const txResult = await driver.transaction(async (tx) => {
    assert.equal(tx.dialect, 'sqlite')
    await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['tx1', 'Committed', true, 100])
    const found = await tx.queryOne<{ title: string }>('SELECT title FROM test_items WHERE id = ?', ['tx1'])
    return found?.title
  })
  assert.equal(txResult, 'Committed')

  // Rollback transaction on error
  await assert.rejects(
    driver.transaction(async (tx) => {
      await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['tx2', 'RolledBack', false, 200])
      throw new Error('boom rollback')
    }),
    /boom rollback/,
  )
  assert.equal(await driver.queryOne('SELECT id FROM test_items WHERE id = ?', ['tx2']), null)

  // Concurrent async transactions serialize cleanly without SQLite nested-tx failure
  const [r1, r2] = await Promise.all([
    driver.transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 15))
      await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['c1', 'C1', true, 1])
      return 'c1'
    }),
    driver.transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 5))
      await tx.execute('INSERT INTO test_items (id, title, active, created_at) VALUES (?, ?, ?, ?)', ['c2', 'C2', true, 2])
      return 'c2'
    }),
  ])
  assert.deepEqual([r1, r2], ['c1', 'c2'])
  const all = await driver.query<{ id: string }>('SELECT id FROM test_items ORDER BY id')
  assert.deepEqual(
    all.map((r) => r.id),
    ['a1', 'c1', 'c2', 'tx1'],
  )

  await driver.close()
  const afterClose = await driver.healthCheck()
  assert.equal(afterClose.ok, false)
  assert.equal(afterClose.dialect, 'sqlite')
})

// ============================================================================
// 2. SQL Translation & Helpers Tests
// ============================================================================

test('translateSqlForPostgres rewrites placeholders, INSERT OR IGNORE, BEGIN IMMEDIATE, and eventsdb while preserving literals & comments', () => {
  // Placeholders + single quotes + escaped quotes + comments + dollar quotes
  const complex = `
    SELECT * FROM eventsdb.events
    WHERE note = 'what? ''really?'' eventsdb.fake'
      AND label = "col?name"
      AND body = $$dollar ? eventsdb.raw$$
      -- line comment with ? and eventsdb.ignored
      AND session_id = ?
      /* block /* nested ? */ comment ? eventsdb.nope */
      AND seq > ?
  `
  const translated = translateSqlForPostgres(complex)
  assert.ok(translated.includes('FROM events.events'))
  assert.ok(translated.includes("'what? ''really?'' eventsdb.fake'"))
  assert.ok(translated.includes('"col?name"'))
  assert.ok(translated.includes('$$dollar ? eventsdb.raw$$'))
  assert.ok(translated.includes('-- line comment with ? and eventsdb.ignored'))
  assert.ok(translated.includes('/* block /* nested ? */ comment ? eventsdb.nope */'))
  assert.ok(translated.includes('AND session_id = $1'))
  assert.ok(translated.includes('AND seq > $2'))
  assert.ok(!translated.includes('$3'))

  // INSERT OR IGNORE -> ON CONFLICT DO NOTHING
  assert.equal(
    translateSqlForPostgres('INSERT OR IGNORE INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)'),
    'INSERT INTO content_refs (collection, record_id, name, source) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
  )

  // INSERT OR IGNORE with RETURNING
  assert.equal(
    translateSqlForPostgres('INSERT OR IGNORE INTO items (id, title) VALUES (?, ?) RETURNING id'),
    'INSERT INTO items (id, title) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
  )

  // INSERT OR IGNORE with existing ON CONFLICT does not duplicate
  assert.equal(
    translateSqlForPostgres('INSERT OR IGNORE INTO items (id) VALUES (?) ON CONFLICT (id) DO NOTHING'),
    'INSERT INTO items (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
  )

  // BEGIN IMMEDIATE -> BEGIN
  assert.equal(translateSqlForPostgres('BEGIN IMMEDIATE;'), 'BEGIN;')
  assert.equal(translateSqlForPostgres('BEGIN EXCLUSIVE'), 'BEGIN')

  // Do not corrupt identifiers ending in eventsdb
  assert.equal(translateSqlForPostgres('SELECT * FROM my_eventsdb.items WHERE id = ?'), 'SELECT * FROM my_eventsdb.items WHERE id = $1')

  // Helpers
  assert.equal(
    upsertSql({ table: 'pages', columns: ['id', 'title'], conflictColumns: ['id'], dialect: 'postgres' }),
    'INSERT INTO pages (id, title) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title',
  )
  assert.equal(
    upsertSql({ table: 'content_refs', columns: ['id', 'name'], conflictColumns: ['id', 'name'], dialect: 'sqlite' }),
    'INSERT INTO content_refs (id, name) VALUES (?, ?) ON CONFLICT (id, name) DO NOTHING',
  )
  assert.ok(currentTimestampSql('postgres').includes('EXTRACT(EPOCH FROM NOW())'))
  assert.ok(currentTimestampSql('sqlite').includes('unixepoch'))
})

test('parsePostgresUrl parses postgres:// and postgresql:// URLs with sslmode and encoded credentials', () => {
  const parsed = parsePostgresUrl('postgresql://admin%40org:p%3Ass%2Fword@db.example.com:5433/biu_prod?sslmode=require&application_name=biu-api')
  assert.equal(parsed.host, 'db.example.com')
  assert.equal(parsed.port, 5433)
  assert.equal(parsed.user, 'admin@org')
  assert.equal(parsed.password, 'p:ss/word')
  assert.equal(parsed.database, 'biu_prod')
  assert.equal(parsed.sslmode, 'require')
  assert.equal(parsed.applicationName, 'biu-api')

  const defaults = parsePostgresUrl('postgres://localhost')
  assert.equal(defaults.host, 'localhost')
  assert.equal(defaults.port, 5432)
  assert.equal(defaults.user, 'postgres')
  assert.equal(defaults.database, 'postgres')
  assert.equal(defaults.sslmode, 'disable')
})

test('PG_SCHEMA_DDL mirrors BIU core tables and events schema idempotently', () => {
  const requiredTables = [
    'CREATE SCHEMA IF NOT EXISTS events',
    'CREATE TABLE IF NOT EXISTS events.events',
    'CREATE TABLE IF NOT EXISTS accounts',
    'CREATE TABLE IF NOT EXISTS workspaces',
    'CREATE TABLE IF NOT EXISTS workspace_members',
    'CREATE TABLE IF NOT EXISTS auth_sessions',
    'CREATE TABLE IF NOT EXISTS resource_policies',
    'CREATE TABLE IF NOT EXISTS record_grants',
    'CREATE TABLE IF NOT EXISTS resource_activations',
    'CREATE TABLE IF NOT EXISTS agents',
    'CREATE TABLE IF NOT EXISTS pages',
    'CREATE TABLE IF NOT EXISTS editor_content',
    'CREATE TABLE IF NOT EXISTS attachments',
    'CREATE TABLE IF NOT EXISTS content_refs',
    'CREATE TABLE IF NOT EXISTS channels',
    'CREATE TABLE IF NOT EXISTS channel_messages',
    'CREATE TABLE IF NOT EXISTS channel_members',
    'CREATE TABLE IF NOT EXISTS notices',
    'CREATE TABLE IF NOT EXISTS content_turns',
    'CREATE TABLE IF NOT EXISTS session_execution_leases',
  ]
  for (const snippet of requiredTables) {
    assert.ok(PG_SCHEMA_DDL.includes(snippet), `PG_SCHEMA_DDL missing: ${snippet}`)
  }
})

// ============================================================================
// 3. In-Process Mock TCP PostgreSQL v3 Wire Server Tests
// ============================================================================

test('PostgresSqlDriver authenticates via Cleartext, runs schema init once, decodes PG types, and handles transactions & rollback', async () => {
  const server = await startMockPgServer({ authMode: 'cleartext', expectedUser: 'biu', expectedPassword: 'pg-clear-password' })
  const driver = new PostgresSqlDriver(server.url('?sslmode=prefer'), { maxConnections: 4 })

  try {
    assert.equal(driver.driver, 'postgres')
    assert.equal(driver.dialect, 'postgres')
    assert.equal(driver.isDistributed, true)

    const health = await driver.healthCheck()
    assert.equal(health.ok, true)
    assert.equal(health.dialect, 'postgres')

    // Parameterized insert (SQLite `?` automatically translated to `$1..$6`, INSERT OR IGNORE -> ON CONFLICT DO NOTHING)
    const ins1 = await driver.execute(
      'INSERT OR IGNORE INTO items (id, title, score, active, meta, raw) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      ['item-1', 'Alpha', 99, true, { tag: 'v1' }, Buffer.from('hello')],
    )
    assert.equal(ins1.changes, 1)
    assert.equal(ins1.lastInsertRowid, 'item-1')

    // Schema DDL ran automatically once on first connect
    const schemaRuns = server.simpleQueries.filter((q) => q.includes('CREATE SCHEMA IF NOT EXISTS events'))
    assert.equal(schemaRuns.length, 1)

    // Duplicate INSERT OR IGNORE returns 0 changes
    const dup = await driver.execute(
      'INSERT OR IGNORE INTO items (id, title, score, active, meta, raw) VALUES (?, ?, ?, ?, ?, ?)',
      ['item-1', 'Duplicate', 1, false, {}, null],
    )
    assert.equal(dup.changes, 0)

    // Read back with full type decoding
    const row = await driver.queryOne<{
      id: string
      title: string
      score: number
      active: boolean
      meta: Record<string, unknown>
      raw: Buffer | null
    }>('SELECT * FROM items WHERE id = ?', ['item-1'])
    assert.ok(row)
    assert.equal(row.id, 'item-1')
    assert.equal(row.title, 'Alpha')
    assert.equal(row.score, 99)
    assert.equal(row.active, true)
    assert.deepEqual(row.meta, { tag: 'v1' })
    assert.equal(row.raw?.toString('utf8'), 'hello')

    // Verify all PostgreSQL wire OID decoders (bool, int2, int4, int8, float8, jsonb, bytea, null)
    const typed = await driver.queryOne<{
      flag: boolean
      small: number
      int4: number
      big: number
      ratio: number
      payload: { nested: unknown[] }
      bin: Buffer
      empty: null
    }>('SELECT typed_row')
    assert.ok(typed)
    assert.equal(typed.flag, true)
    assert.equal(typed.small, 7)
    assert.equal(typed.int4, 42)
    assert.equal(typed.big, 1764750000123)
    assert.equal(typed.ratio, 3.14159)
    assert.deepEqual(typed.payload, { nested: [1, true, 'ok'] })
    assert.equal(typed.bin.toString('hex'), 'deadbeef')
    assert.equal(typed.empty, null)

    // Transaction commit
    await driver.transaction(async (tx) => {
      assert.equal(tx.dialect, 'postgres')
      await tx.execute('INSERT INTO items (id, title, score, active, meta, raw) VALUES (?, ?, ?, ?, ?, ?)', [
        'item-2',
        'InTx',
        10,
        true,
        {},
        null,
      ])
    })
    assert.ok(await driver.queryOne('SELECT * FROM items WHERE id = ?', ['item-2']))

    // Transaction rollback on failure
    await assert.rejects(
      driver.transaction(async (tx) => {
        await tx.execute('INSERT INTO items (id, title, score, active, meta, raw) VALUES (?, ?, ?, ?, ?, ?)', [
          'item-rollback',
          'ShouldDisappear',
          0,
          false,
          {},
          null,
        ])
        throw new Error('abort pg tx')
      }),
      /abort pg tx/,
    )
    assert.equal(await driver.queryOne('SELECT * FROM items WHERE id = ?', ['item-rollback']), null)

    // SQL error does not poison connection or pool
    await assert.rejects(driver.query('SELECT fail_error'), (err: unknown) => {
      assert.ok(err instanceof PgWireError)
      assert.equal(err.code, '42601')
      return true
    })
    const stillHealthy = await driver.healthCheck()
    assert.equal(stillHealthy.ok, true)
  } finally {
    await driver.close()
    await server.close()
  }
})

test('PostgresSqlDriver supports SASL SCRAM-SHA-256 and MD5 auth and rejects invalid password', async () => {
  // SCRAM-SHA-256
  const scramServer = await startMockPgServer({ authMode: 'scram-sha-256', expectedUser: 'biu', expectedPassword: 'scram-password-!@#' })
  const scramDriver = new PostgresSqlDriver(scramServer.url(), { autoEnsureSchema: false })
  const badScramDriver = new PostgresSqlDriver(
    `postgres://biu:wrong-password@127.0.0.1:${scramServer.port}/biu_test`,
    { autoEnsureSchema: false },
  )
  try {
    const ok = await scramDriver.queryOne<{ ok: number }>('SELECT 1 AS ok')
    assert.equal(ok?.ok, 1)

    await assert.rejects(badScramDriver.query('SELECT 1 AS ok'), /SCRAM-SHA-256 authentication failed|28P01/)
  } finally {
    await scramDriver.close()
    await badScramDriver.close()
    await scramServer.close()
  }

  // MD5
  const md5Server = await startMockPgServer({ authMode: 'md5', expectedUser: 'biu', expectedPassword: 'md5-password' })
  const md5Driver = new PostgresSqlDriver(md5Server.url(), { autoEnsureSchema: false })
  try {
    const ok = await md5Driver.queryOne<{ ok: number }>('SELECT 1 AS ok')
    assert.equal(ok?.ok, 1)
  } finally {
    await md5Driver.close()
    await md5Server.close()
  }
})

test('PostgresSqlDriver enforces bounded pool concurrency, handles wait queue, and recovers from dropped sockets', async () => {
  const server = await startMockPgServer({ authMode: 'trust', queryDelayMs: 25 })
  const driver = new PostgresSqlDriver(server.url(), {
    maxConnections: 2,
    acquireTimeoutMs: 5_000,
    autoEnsureSchema: false,
  })

  try {
    // Launch 6 concurrent queries against pool max=2
    const results = await Promise.all(
      Array.from({ length: 6 }, () => driver.queryOne<{ ok: number }>('SELECT 1 AS ok')),
    )
    assert.equal(results.length, 6)
    assert.ok(results.every((r) => r?.ok === 1))
    assert.ok(server.stats().peakActiveConnections <= 2, `peak connections exceeded pool max: ${server.stats().peakActiveConnections}`)

    // Recover cleanly after an abrupt connection drop mid-query
    server.armDropNextQuery()
    await assert.rejects(driver.query('SELECT * FROM items'), /closed/i)
    const recovered = await driver.queryOne<{ ok: number }>('SELECT 1 AS ok')
    assert.equal(recovered?.ok, 1)
    assert.equal(driver.poolStats().active, 0)
  } finally {
    await driver.close()
    await server.close()
  }
})

// ============================================================================
// 4. Auto-Switching Factory & Cordis Service Integration Tests
// ============================================================================

test('createConfiguredSqlDriver auto-selects PostgresSqlDriver for BIU_DATABASE_URL=postgres:// and SqliteAsyncDriver by default', async () => {
  const server = await startMockPgServer({ authMode: 'scram-sha-256', expectedUser: 'biu', expectedPassword: 'auto-pw' })
  const tmpDir = mkdtempSync(join(tmpdir(), 'sql-driver-auto-'))

  const defaultDriver = createConfiguredSqlDriver({
    env: {},
    sqlitePath: join(tmpDir, 'default.sqlite'),
  })
  const pgDriver = createConfiguredSqlDriver({
    env: {
      BIU_DATABASE_URL: server.url(),
      BIU_PG_POOL_MAX: '4',
    },
  })
  const pgDriver2 = createConfiguredSqlDriver({
    env: {
      BIU_DATABASE_URL: server.url().replace(/^postgres:\/\//, 'postgresql://'),
    },
  })

  try {
    assert.equal(defaultDriver.driver, 'sqlite')
    assert.equal(defaultDriver.dialect, 'sqlite')
    assert.equal(defaultDriver.isDistributed, false)
    assert.equal((await defaultDriver.healthCheck()).ok, true)

    assert.equal(pgDriver.driver, 'postgres')
    assert.equal(pgDriver.dialect, 'postgres')
    assert.equal(pgDriver.isDistributed, true)
    assert.equal((await pgDriver.healthCheck()).ok, true)

    assert.equal(pgDriver2.driver, 'postgres')
    assert.equal(pgDriver2.dialect, 'postgres')
    assert.equal(pgDriver2.isDistributed, true)
  } finally {
    await defaultDriver.close()
    await pgDriver.close()
    await pgDriver2.close()
    await server.close()
  }
})

test('driver-sql Cordis plugin provides ctx.sqlDriver via getSqlDriverPort and closes cleanly on dispose', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sql-driver-cordis-'))
  const ctx = new Context()
  const fork = ctx.plugin(sqlDriverPlugin, { env: {}, sqlitePath: join(tmpDir, 'cordis.sqlite') })
  await fork

  const port = getSqlDriverPort(ctx)
  assert.ok(port, 'getSqlDriverPort(ctx) should return registered SqlDriverPort')
  assert.equal(port.driver, 'sqlite')
  assert.equal(ctx.sqlDriver.dialect, 'sqlite')
  const hc = await port.healthCheck()
  assert.equal(hc.ok, true)

  await fork.dispose()
  const afterDispose = await port.healthCheck()
  assert.equal(afterDispose.ok, false)
})

test('PgWireConnection supports sslmode=require rejection, direct queries, serverParameters, and decodePgValue', async () => {
  const server = await startMockPgServer({ authMode: 'trust', expectedUser: 'biu' })
  try {
    // sslmode=require must fail when server declines SSL ('N')
    await assert.rejects(
      PgWireConnection.connect(parsePostgresUrl(server.url('?sslmode=require'))),
      /does not support SSL \(sslmode=require\)/,
    )

    // sslmode=prefer falls back cleanly to non-SSL and captures serverParameters
    const conn = await PgWireConnection.connect(parsePostgresUrl(server.url('?sslmode=prefer')))
    try {
      assert.equal(conn.closed, false)
      assert.equal(conn.txStatus, 'I')
      assert.equal(conn.serverParameters.get('server_version'), '16.2')

      const res = await conn.extendedQuery<{ ok: number }>('SELECT 1 AS ok', [])
      assert.equal(res.rows[0]?.ok, 1)
      assert.equal(res.fields[0]?.name, 'ok')
      assert.equal(res.fields[0]?.typeOid, PG_OID.INT4)
    } finally {
      conn.close()
      assert.equal(conn.closed, true)
    }

    // Backwards-compatible decodePgValue helper
    assert.equal(decodePgValue(Buffer.from('t'), PG_OID.BOOL), true)
    assert.equal(decodePgValue(Buffer.from('1764750000123'), PG_OID.INT8), 1764750000123)
    assert.equal(decodePgValue(Buffer.from('99999999999999999999'), PG_OID.INT8), '99999999999999999999')
    assert.deepEqual(decodePgValue(Buffer.from('{"a":1}'), PG_OID.JSONB), { a: 1 })
    assert.equal((decodePgValue(Buffer.from('\\xdeadbeef'), PG_OID.BYTEA) as Buffer).toString('hex'), 'deadbeef')
  } finally {
    await server.close()
  }
})
