import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import * as net from 'node:net'
import * as tls from 'node:tls'

export type PgSslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full'

export interface PgConnectionConfig {
  host: string
  port: number
  user: string
  password: string
  database: string
  sslmode: PgSslMode
  applicationName: string
  connectTimeoutMs: number
}

export interface PgFieldInfo {
  name: string
  tableOid: number
  columnAttr: number
  typeOid: number
  typeSize: number
  typeMod: number
  formatCode: number
}

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[]
  fields: PgFieldInfo[]
  rowCount: number
  command: string
}

export interface PgErrorFields {
  severity?: string
  code?: string
  message: string
  detail?: string
  hint?: string
  position?: string
  table?: string
  constraint?: string
}

export class PgWireError extends Error {
  readonly code?: string
  readonly severity?: string
  readonly detail?: string
  readonly hint?: string
  readonly position?: string
  readonly table?: string
  readonly constraint?: string

  constructor(fields: PgErrorFields) {
    super(fields.message || 'PostgreSQL error')
    this.name = 'PgWireError'
    this.code = fields.code
    this.severity = fields.severity
    this.detail = fields.detail
    this.hint = fields.hint
    this.position = fields.position
    this.table = fields.table
    this.constraint = fields.constraint
  }
}

const PG_PROTOCOL_V3 = 196608 // 3.0 -> (3 << 16) | 0
const PG_SSL_REQUEST_CODE = 80877103 // (1234 << 16) | 5679

// Standard PostgreSQL built-in OIDs
export const PG_OID = {
  BOOL: 16,
  BYTEA: 17,
  INT8: 20,
  INT2: 21,
  INT4: 23,
  TEXT: 25,
  OID: 26,
  JSON: 114,
  FLOAT4: 700,
  FLOAT8: 701,
  VARCHAR: 1043,
  NUMERIC: 1700,
  UUID: 2950,
  JSONB: 3802,
} as const

function parseSslMode(raw: string | null, sslFlag: string | null): PgSslMode {
  const mode = (raw ?? '').trim().toLowerCase()
  if (mode === 'disable' || mode === 'prefer' || mode === 'require' || mode === 'verify-ca' || mode === 'verify-full') {
    return mode
  }
  const flag = (sslFlag ?? '').trim().toLowerCase()
  if (flag === 'true' || flag === '1') return 'require'
  if (flag === 'false' || flag === '0') return 'disable'
  return 'disable'
}

export function parsePostgresUrl(rawUrl: string): PgConnectionConfig {
  const trimmed = rawUrl.trim()
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    throw new Error(`Invalid PostgreSQL URL protocol: expected postgres:// or postgresql://`)
  }
  const parsed = new URL(trimmed)
  const rawHost = parsed.hostname || '127.0.0.1'
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PostgreSQL port: ${parsed.port}`)
  }
  const user = parsed.username ? decodeURIComponent(parsed.username) : 'postgres'
  const password = parsed.password ? decodeURIComponent(parsed.password) : ''
  const rawPath = parsed.pathname.replace(/^\/+/, '')
  const database = rawPath ? decodeURIComponent(rawPath) : user || 'postgres'
  const sslmode = parseSslMode(parsed.searchParams.get('sslmode'), parsed.searchParams.get('ssl'))
  const applicationName = parsed.searchParams.get('application_name')?.trim() || 'biu'
  const timeoutSecRaw = parsed.searchParams.get('connect_timeout')
  const timeoutSec = timeoutSecRaw ? Number(timeoutSecRaw) : Number.NaN
  const connectTimeoutMs = Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.round(timeoutSec * 1000) : 10_000

  return {
    host,
    port,
    user,
    password,
    database,
    sslmode,
    applicationName,
    connectTimeoutMs,
  }
}

function buildFrontendMessage(type: string, payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + payload.length)
  out[0] = type.charCodeAt(0)
  out.writeInt32BE(4 + payload.length, 1)
  if (payload.length > 0) payload.copy(out, 5)
  return out
}

function buildStartupMessage(params: Record<string, string>): Buffer {
  const parts: Buffer[] = []
  for (const [k, v] of Object.entries(params)) {
    parts.push(Buffer.from(k, 'utf8'), Buffer.from([0]), Buffer.from(v, 'utf8'), Buffer.from([0]))
  }
  parts.push(Buffer.from([0]))
  const body = Buffer.concat(parts)
  const out = Buffer.allocUnsafe(8 + body.length)
  out.writeInt32BE(8 + body.length, 0)
  out.writeInt32BE(PG_PROTOCOL_V3, 4)
  body.copy(out, 8)
  return out
}

function buildSslRequestMessage(): Buffer {
  const buf = Buffer.allocUnsafe(8)
  buf.writeInt32BE(8, 0)
  buf.writeInt32BE(PG_SSL_REQUEST_CODE, 4)
  return buf
}

function buildParseMessage(sql: string, stmtName = ''): Buffer {
  const nameBuf = Buffer.from(stmtName, 'utf8')
  const sqlBuf = Buffer.from(sql, 'utf8')
  const payload = Buffer.allocUnsafe(nameBuf.length + 1 + sqlBuf.length + 1 + 2)
  let off = 0
  nameBuf.copy(payload, off)
  off += nameBuf.length
  payload[off++] = 0
  sqlBuf.copy(payload, off)
  off += sqlBuf.length
  payload[off++] = 0
  payload.writeInt16BE(0, off) // let PostgreSQL infer parameter OIDs
  return buildFrontendMessage('P', payload)
}

function encodeParamText(value: unknown): Buffer | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return Buffer.from(String(value), 'utf8')
    return Buffer.from(String(value), 'utf8')
  }
  if (typeof value === 'bigint') return Buffer.from(value.toString(), 'utf8')
  if (typeof value === 'boolean') return Buffer.from(value ? 'true' : 'false', 'utf8')
  if (Buffer.isBuffer(value)) {
    return Buffer.from(`\\x${value.toString('hex')}`, 'ascii')
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(`\\x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`, 'ascii')
  }
  if (value instanceof Date) return Buffer.from(value.toISOString(), 'utf8')
  return Buffer.from(JSON.stringify(value), 'utf8')
}

function buildBindMessage(params: readonly unknown[], portalName = '', stmtName = ''): Buffer {
  const portalBuf = Buffer.from(portalName, 'utf8')
  const stmtBuf = Buffer.from(stmtName, 'utf8')
  const encodedParams = params.map(encodeParamText)

  let size = portalBuf.length + 1 + stmtBuf.length + 1 + 2 + 2 + 2
  for (const p of encodedParams) {
    size += 4 + (p ? p.length : 0)
  }

  const payload = Buffer.allocUnsafe(size)
  let off = 0
  portalBuf.copy(payload, off)
  off += portalBuf.length
  payload[off++] = 0
  stmtBuf.copy(payload, off)
  off += stmtBuf.length
  payload[off++] = 0
  payload.writeInt16BE(0, off) // 0 parameter format codes => all text
  off += 2
  payload.writeInt16BE(encodedParams.length, off)
  off += 2
  for (const p of encodedParams) {
    if (p === null) {
      payload.writeInt32BE(-1, off)
      off += 4
    } else {
      payload.writeInt32BE(p.length, off)
      off += 4
      p.copy(payload, off)
      off += p.length
    }
  }
  payload.writeInt16BE(0, off) // 0 result column format codes => all text
  return buildFrontendMessage('B', payload)
}

function buildDescribePortalMessage(portalName = ''): Buffer {
  const nameBuf = Buffer.from(portalName, 'utf8')
  const payload = Buffer.allocUnsafe(1 + nameBuf.length + 1)
  payload[0] = 'P'.charCodeAt(0)
  nameBuf.copy(payload, 1)
  payload[1 + nameBuf.length] = 0
  return buildFrontendMessage('D', payload)
}

function buildExecuteMessage(portalName = '', maxRows = 0): Buffer {
  const nameBuf = Buffer.from(portalName, 'utf8')
  const payload = Buffer.allocUnsafe(nameBuf.length + 1 + 4)
  nameBuf.copy(payload, 0)
  payload[nameBuf.length] = 0
  payload.writeInt32BE(maxRows, nameBuf.length + 1)
  return buildFrontendMessage('E', payload)
}

const SYNC_MESSAGE = buildFrontendMessage('S', Buffer.alloc(0))
const TERMINATE_MESSAGE = buildFrontendMessage('X', Buffer.alloc(0))

function readCString(buf: Buffer, offset: number): [string, number] {
  const end = buf.indexOf(0, offset)
  if (end < 0) return [buf.toString('utf8', offset), buf.length]
  return [buf.toString('utf8', offset, end), end + 1]
}

function parseErrorFields(payload: Buffer): PgErrorFields {
  let off = 0
  const fields: PgErrorFields = { message: 'PostgreSQL error' }
  while (off < payload.length) {
    const code = payload[off++]
    if (code === 0) break
    const [val, next] = readCString(payload, off)
    off = next
    const tag = String.fromCharCode(code)
    if (tag === 'S' || tag === 'V') fields.severity = val
    else if (tag === 'C') fields.code = val
    else if (tag === 'M') fields.message = val
    else if (tag === 'D') fields.detail = val
    else if (tag === 'H') fields.hint = val
    else if (tag === 'P') fields.position = val
    else if (tag === 't') fields.table = val
    else if (tag === 'n') fields.constraint = val
  }
  return fields
}

function parseRowDescription(payload: Buffer): PgFieldInfo[] {
  const count = payload.readInt16BE(0)
  let off = 2
  const fields: PgFieldInfo[] = []
  for (let i = 0; i < count; i++) {
    const [name, next] = readCString(payload, off)
    off = next
    const tableOid = payload.readUInt32BE(off)
    const columnAttr = payload.readInt16BE(off + 4)
    const typeOid = payload.readUInt32BE(off + 6)
    const typeSize = payload.readInt16BE(off + 10)
    const typeMod = payload.readInt32BE(off + 12)
    const formatCode = payload.readInt16BE(off + 16)
    off += 18
    fields.push({ name, tableOid, columnAttr, typeOid, typeSize, typeMod, formatCode })
  }
  return fields
}

export function decodePgValue(raw: Buffer, typeOid: number, formatCode = 0): unknown {
  if (formatCode === 1) {
    // Binary format fallback
    return Buffer.from(raw)
  }
  const text = raw.toString('utf8')
  switch (typeOid) {
    case PG_OID.BOOL:
      return text === 't' || text === 'true' || text === '1'
    case PG_OID.INT2:
    case PG_OID.INT4:
    case PG_OID.OID:
      return Number.parseInt(text, 10)
    case PG_OID.INT8: {
      const asNum = Number(text)
      if (Number.isSafeInteger(asNum)) return asNum
      return text
    }
    case PG_OID.FLOAT4:
    case PG_OID.FLOAT8:
    case PG_OID.NUMERIC:
      return Number.parseFloat(text)
    case PG_OID.JSON:
    case PG_OID.JSONB:
      try {
        return JSON.parse(text)
      } catch {
        return text
      }
    case PG_OID.BYTEA:
      if (text.startsWith('\\x') || text.startsWith('\\X')) {
        return Buffer.from(text.slice(2), 'hex')
      }
      return Buffer.from(text, 'utf8')
    default:
      return text
  }
}

function parseDataRow(payload: Buffer, fields: PgFieldInfo[]): Record<string, unknown> {
  const count = payload.readInt16BE(0)
  let off = 2
  const row: Record<string, unknown> = {}
  for (let i = 0; i < count; i++) {
    const len = payload.readInt32BE(off)
    off += 4
    const field = fields[i]
    const colName = field?.name ?? `col_${i}`
    if (len < 0) {
      row[colName] = null
    } else {
      const slice = payload.subarray(off, off + len)
      off += len
      row[colName] = decodePgValue(slice, field?.typeOid ?? PG_OID.TEXT, field?.formatCode ?? 0)
    }
  }
  return row
}

function parseCommandComplete(tag: string): { command: string; rowCount: number } {
  const trimmed = tag.trim()
  if (!trimmed) return { command: '', rowCount: 0 }
  const parts = trimmed.split(/\s+/)
  const command = parts[0] ?? ''
  const last = parts[parts.length - 1]
  if (parts.length >= 2 && last && /^\d+$/.test(last)) {
    return { command, rowCount: Number.parseInt(last, 10) }
  }
  return { command, rowCount: 0 }
}

function computeMd5Password(user: string, password: string, salt: Buffer): string {
  const inner = createHash('md5').update(`${password}${user}`, 'utf8').digest('hex')
  const outer = createHash('md5')
    .update(Buffer.concat([Buffer.from(inner, 'ascii'), salt]))
    .digest('hex')
  return `md5${outer}`
}

function xorBuffers(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length)
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i]! ^ b[i]!
  }
  return out
}

interface ScramState {
  clientNonce: string
  clientFirstBare: string
  expectedServerSig?: Buffer
}

function parseScramAttributes(text: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const part of text.split(',')) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      attrs[part.slice(0, eq)] = part.slice(eq + 1)
    }
  }
  return attrs
}

interface WireFrame {
  type: string
  payload: Buffer
}

/**
 * Single PostgreSQL Wire Protocol v3.0 TCP/TLS connection.
 */
export class PgWireConnection {
  private socket: net.Socket | tls.TLSSocket
  private buffer: Buffer = Buffer.alloc(0)
  private frameQueue: WireFrame[] = []
  private frameWaiter: {
    resolve: (frame: WireFrame) => void
    reject: (error: Error) => void
  } | null = null
  private fatalError: Error | null = null
  private busy = false
  private _closed = false
  private _txStatus: 'I' | 'T' | 'E' = 'I'

  readonly serverParameters = new Map<string, string>()

  private constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket
    this.attachSocketListeners(socket)
  }

  get closed(): boolean {
    return this._closed
  }

  get txStatus(): 'I' | 'T' | 'E' {
    return this._txStatus
  }

  static async connect(config: PgConnectionConfig): Promise<PgWireConnection> {
    const rawSocket = await PgWireConnection.openTcp(config.host, config.port, config.connectTimeoutMs)
    let activeSocket: net.Socket | tls.TLSSocket = rawSocket

    if (config.sslmode !== 'disable') {
      const accepted = await PgWireConnection.negotiateSsl(rawSocket, config.connectTimeoutMs)
      if (accepted) {
        activeSocket = await PgWireConnection.upgradeTls(rawSocket, config)
      } else if (config.sslmode !== 'prefer') {
        rawSocket.destroy()
        throw new Error(`PostgreSQL server does not support SSL (sslmode=${config.sslmode})`)
      }
    }

    const conn = new PgWireConnection(activeSocket)
    try {
      await conn.performStartup(config)
      return conn
    } catch (error) {
      conn.close()
      throw error
    }
  }

  private static openTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port })
      socket.setNoDelay(true)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error(`PostgreSQL connect timeout after ${timeoutMs}ms (${host}:${port})`))
      }, timeoutMs)
      timer.unref?.()

      const cleanup = () => {
        clearTimeout(timer)
        socket.removeListener('connect', onConnect)
        socket.removeListener('error', onError)
      }
      const onConnect = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve(socket)
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        socket.destroy()
        reject(err)
      }
      socket.once('connect', onConnect)
      socket.once('error', onError)
    })
  }

  private static negotiateSsl(socket: net.Socket, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`PostgreSQL SSL negotiation timeout after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()

      const cleanup = () => {
        clearTimeout(timer)
        socket.removeListener('data', onData)
        socket.removeListener('error', onError)
        socket.removeListener('close', onClose)
      }
      const onData = (chunk: Buffer) => {
        if (settled || chunk.length === 0) return
        settled = true
        cleanup()
        const code = String.fromCharCode(chunk[0]!)
        if (chunk.length > 1) {
          socket.unshift(chunk.subarray(1))
        }
        resolve(code === 'S')
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('PostgreSQL connection closed during SSL negotiation'))
      }
      socket.on('data', onData)
      socket.once('error', onError)
      socket.once('close', onClose)
      socket.write(buildSslRequestMessage())
    })
  }

  private static upgradeTls(socket: net.Socket, config: PgConnectionConfig): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const rejectUnauthorized = config.sslmode === 'verify-ca' || config.sslmode === 'verify-full'
      const tlsSocket = tls.connect({
        socket,
        servername: net.isIP(config.host) ? undefined : config.host,
        rejectUnauthorized,
      })
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        tlsSocket.destroy()
        reject(new Error(`PostgreSQL TLS handshake timeout after ${config.connectTimeoutMs}ms`))
      }, config.connectTimeoutMs)
      timer.unref?.()

      const cleanup = () => {
        clearTimeout(timer)
        tlsSocket.removeListener('secureConnect', onSecure)
        tlsSocket.removeListener('error', onError)
      }
      const onSecure = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve(tlsSocket)
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        tlsSocket.destroy()
        reject(err)
      }
      tlsSocket.once('secureConnect', onSecure)
      tlsSocket.once('error', onError)
    })
  }

  private attachSocketListeners(socket: net.Socket | tls.TLSSocket) {
    socket.on('data', (chunk: Buffer) => {
      this.onData(chunk)
    })
    socket.on('error', (err: Error) => {
      this.failConnection(err)
    })
    socket.on('close', () => {
      this.failConnection(new Error('PostgreSQL connection closed'))
    })
  }

  private failConnection(err: Error) {
    this._closed = true
    if (!this.fatalError) this.fatalError = err
    const waiter = this.frameWaiter
    this.frameWaiter = null
    if (waiter) waiter.reject(this.fatalError)
  }

  private onData(chunk: Buffer) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 5) {
      const type = String.fromCharCode(this.buffer[0]!)
      const msgLen = this.buffer.readInt32BE(1)
      if (msgLen < 4) {
        this.failConnection(new Error(`Invalid PostgreSQL wire frame length: ${msgLen}`))
        return
      }
      const totalLen = 1 + msgLen
      if (this.buffer.length < totalLen) break
      const payload = Buffer.from(this.buffer.subarray(5, totalLen))
      this.buffer = this.buffer.subarray(totalLen)
      const frame: WireFrame = { type, payload }
      if (this.frameWaiter) {
        const waiter = this.frameWaiter
        this.frameWaiter = null
        waiter.resolve(frame)
      } else {
        this.frameQueue.push(frame)
      }
    }
  }

  private nextFrame(): Promise<WireFrame> {
    if (this.frameQueue.length > 0) {
      return Promise.resolve(this.frameQueue.shift()!)
    }
    if (this.fatalError) {
      return Promise.reject(this.fatalError)
    }
    return new Promise<WireFrame>((resolve, reject) => {
      this.frameWaiter = { resolve, reject }
    })
  }

  private writeRaw(data: Buffer): void {
    if (this._closed || this.socket.destroyed) {
      throw this.fatalError ?? new Error('PostgreSQL connection is closed')
    }
    this.socket.write(data)
  }

  private async performStartup(config: PgConnectionConfig): Promise<void> {
    const startup = buildStartupMessage({
      user: config.user,
      database: config.database,
      client_encoding: 'UTF8',
      application_name: config.applicationName,
    })
    this.writeRaw(startup)

    let scram: ScramState | null = null

    while (true) {
      const frame = await this.nextFrame()
      if (frame.type === 'R') {
        const authType = frame.payload.readInt32BE(0)
        if (authType === 0) {
          // AuthenticationOk
          continue
        }
        if (authType === 3) {
          // CleartextPassword
          const pw = Buffer.concat([Buffer.from(config.password, 'utf8'), Buffer.from([0])])
          this.writeRaw(buildFrontendMessage('p', pw))
          continue
        }
        if (authType === 5) {
          // MD5Password
          const salt = frame.payload.subarray(4, 8)
          const hash = computeMd5Password(config.user, config.password, salt)
          const pw = Buffer.concat([Buffer.from(hash, 'ascii'), Buffer.from([0])])
          this.writeRaw(buildFrontendMessage('p', pw))
          continue
        }
        if (authType === 10) {
          // AuthenticationSASL
          const mechanisms: string[] = []
          let off = 4
          while (off < frame.payload.length) {
            const [mech, next] = readCString(frame.payload, off)
            off = next
            if (!mech) break
            mechanisms.push(mech)
          }
          if (!mechanisms.includes('SCRAM-SHA-256')) {
            throw new Error(`Unsupported PostgreSQL SASL mechanisms: ${mechanisms.join(', ')}`)
          }
          const clientNonce = randomBytes(18).toString('base64')
          const clientFirstBare = `n=,r=${clientNonce}`
          const clientFirstMessage = `n,,${clientFirstBare}`
          scram = { clientNonce, clientFirstBare }

          const mechBuf = Buffer.from('SCRAM-SHA-256\0', 'ascii')
          const msgBuf = Buffer.from(clientFirstMessage, 'utf8')
          const payload = Buffer.allocUnsafe(mechBuf.length + 4 + msgBuf.length)
          mechBuf.copy(payload, 0)
          payload.writeInt32BE(msgBuf.length, mechBuf.length)
          msgBuf.copy(payload, mechBuf.length + 4)
          this.writeRaw(buildFrontendMessage('p', payload))
          continue
        }
        if (authType === 11) {
          // AuthenticationSASLContinue
          if (!scram) throw new Error('Unexpected PostgreSQL SASLContinue without initial SASL state')
          const serverFirst = frame.payload.subarray(4).toString('utf8')
          const attrs = parseScramAttributes(serverFirst)
          const serverNonce = attrs.r ?? ''
          const saltB64 = attrs.s ?? ''
          const iterations = Number.parseInt(attrs.i ?? '0', 10)
          if (!serverNonce.startsWith(scram.clientNonce) || !saltB64 || !Number.isInteger(iterations) || iterations < 1) {
            throw new Error('Invalid PostgreSQL SCRAM-SHA-256 server-first-message')
          }
          const salt = Buffer.from(saltB64, 'base64')
          const saltedPassword = pbkdf2Sync(config.password, salt, iterations, 32, 'sha256')
          const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest()
          const storedKey = createHash('sha256').update(clientKey).digest()
          const clientFinalWithoutProof = `c=biws,r=${serverNonce}`
          const authMessage = `${scram.clientFirstBare},${serverFirst},${clientFinalWithoutProof}`
          const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest()
          const clientProof = xorBuffers(clientKey, clientSignature)
          const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest()
          scram.expectedServerSig = createHmac('sha256', serverKey).update(authMessage).digest()

          const clientFinal = `${clientFinalWithoutProof},p=${clientProof.toString('base64')}`
          this.writeRaw(buildFrontendMessage('p', Buffer.from(clientFinal, 'utf8')))
          continue
        }
        if (authType === 12) {
          // AuthenticationSASLFinal
          if (!scram?.expectedServerSig) {
            throw new Error('Unexpected PostgreSQL SASLFinal without SCRAM state')
          }
          const serverFinal = frame.payload.subarray(4).toString('utf8')
          const attrs = parseScramAttributes(serverFinal)
          const actualSig = Buffer.from(attrs.v ?? '', 'base64')
          if (
            actualSig.length !== scram.expectedServerSig.length ||
            !timingSafeEqual(actualSig, scram.expectedServerSig)
          ) {
            throw new Error('PostgreSQL SCRAM-SHA-256 server signature verification failed')
          }
          continue
        }
        throw new Error(`Unsupported PostgreSQL authentication type: ${authType}`)
      }
      if (frame.type === 'S') {
        const [k, next] = readCString(frame.payload, 0)
        const [v] = readCString(frame.payload, next)
        this.serverParameters.set(k, v)
        continue
      }
      if (frame.type === 'K' || frame.type === 'N') {
        continue
      }
      if (frame.type === 'E') {
        throw new PgWireError(parseErrorFields(frame.payload))
      }
      if (frame.type === 'Z') {
        this._txStatus = (String.fromCharCode(frame.payload[0] ?? 73) as 'I' | 'T' | 'E') || 'I'
        return
      }
    }
  }

  async simpleQuery<T = Record<string, unknown>>(sql: string): Promise<PgQueryResult<T>> {
    if (this.busy) throw new Error('PostgreSQL connection is busy with another query')
    this.busy = true
    try {
      const payload = Buffer.concat([Buffer.from(sql, 'utf8'), Buffer.from([0])])
      this.writeRaw(buildFrontendMessage('Q', payload))
      return await this.collectQueryResponse<T>()
    } finally {
      this.busy = false
    }
  }

  async extendedQuery<T = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<T>> {
    if (this.busy) throw new Error('PostgreSQL connection is busy with another query')
    this.busy = true
    try {
      const wire = Buffer.concat([
        buildParseMessage(sql),
        buildBindMessage(params),
        buildDescribePortalMessage(),
        buildExecuteMessage(),
        SYNC_MESSAGE,
      ])
      this.writeRaw(wire)
      return await this.collectQueryResponse<T>()
    } finally {
      this.busy = false
    }
  }

  private async collectQueryResponse<T>(): Promise<PgQueryResult<T>> {
    let fields: PgFieldInfo[] = []
    const rows: T[] = []
    let command = ''
    let rowCount = 0
    let queryError: PgWireError | null = null

    while (true) {
      const frame = await this.nextFrame()
      switch (frame.type) {
        case '1': // ParseComplete
        case '2': // BindComplete
        case '3': // CloseComplete
        case 'n': // NoData
        case 'I': // EmptyQueryResponse
        case 'N': // NoticeResponse
        case 'A': // NotificationResponse
          break
        case 'S': {
          const [k, next] = readCString(frame.payload, 0)
          const [v] = readCString(frame.payload, next)
          this.serverParameters.set(k, v)
          break
        }
        case 'T':
          fields = parseRowDescription(frame.payload)
          break
        case 'D':
          rows.push(parseDataRow(frame.payload, fields) as T)
          break
        case 'C': {
          const [tag] = readCString(frame.payload, 0)
          const parsed = parseCommandComplete(tag)
          command = parsed.command
          rowCount = parsed.rowCount
          break
        }
        case 'E':
          if (!queryError) {
            queryError = new PgWireError(parseErrorFields(frame.payload))
          }
          break
        case 'Z':
          this._txStatus = (String.fromCharCode(frame.payload[0] ?? 73) as 'I' | 'T' | 'E') || 'I'
          if (queryError) throw queryError
          return { rows, fields, rowCount, command }
        default:
          break
      }
    }
  }

  close(): void {
    if (this._closed) return
    this._closed = true
    try {
      if (!this.socket.destroyed) {
        this.socket.write(TERMINATE_MESSAGE)
        this.socket.end()
      }
    } catch {
      /* ignore write errors during shutdown */
    }
    this.socket.destroy()
    const waiter = this.frameWaiter
    this.frameWaiter = null
    if (waiter) {
      waiter.reject(this.fatalError ?? new Error('PostgreSQL connection closed'))
    }
  }
}

export interface PgWirePoolOptions {
  connectionString: string
  maxConnections?: number
  idleTimeoutMs?: number
  acquireTimeoutMs?: number
  connectTimeoutMs?: number
}

interface IdleEntry {
  conn: PgWireConnection
  timer?: ReturnType<typeof setTimeout>
}

interface Waiter {
  resolve: (conn: PgWireConnection) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export interface PgWirePoolStats {
  total: number
  active: number
  idle: number
  waiting: number
  max: number
}

/**
 * Bounded connection pool over `PgWireConnection` with idle eviction,
 * bounded wait queue with timeout, and graceful drain on `close()`.
 */
export class PgWirePool {
  readonly config: PgConnectionConfig
  readonly maxConnections: number
  private readonly idleTimeoutMs: number
  private readonly acquireTimeoutMs: number

  private idle: IdleEntry[] = []
  private activeCount = 0
  private waiters: Waiter[] = []
  private closed = false
  private drainResolvers: Array<() => void> = []

  constructor(opts: PgWirePoolOptions) {
    this.config = parsePostgresUrl(opts.connectionString)
    if (opts.connectTimeoutMs !== undefined && opts.connectTimeoutMs > 0) {
      this.config.connectTimeoutMs = opts.connectTimeoutMs
    }
    const maxRaw = opts.maxConnections ?? 16
    this.maxConnections = Math.max(1, Math.floor(Number.isFinite(maxRaw) ? maxRaw : 16))
    this.idleTimeoutMs = Math.max(0, opts.idleTimeoutMs ?? 30_000)
    this.acquireTimeoutMs = Math.max(100, opts.acquireTimeoutMs ?? 15_000)
  }

  stats(): PgWirePoolStats {
    return {
      total: this.activeCount + this.idle.length,
      active: this.activeCount,
      idle: this.idle.length,
      waiting: this.waiters.length,
      max: this.maxConnections,
    }
  }

  private removeIdleEntry(entry: IdleEntry) {
    const idx = this.idle.indexOf(entry)
    if (idx >= 0) this.idle.splice(idx, 1)
    if (entry.timer) clearTimeout(entry.timer)
  }

  private takeLiveIdle(): PgWireConnection | null {
    while (this.idle.length > 0) {
      const entry = this.idle.pop()!
      if (entry.timer) clearTimeout(entry.timer)
      if (!entry.conn.closed && entry.conn.txStatus === 'I') {
        return entry.conn
      }
      entry.conn.close()
    }
    return null
  }

  private checkDrained() {
    if (this.closed && this.activeCount === 0 && this.drainResolvers.length > 0) {
      const resolvers = this.drainResolvers.splice(0, this.drainResolvers.length)
      for (const fn of resolvers) fn()
    }
  }

  private openAndDispatchWaiter(): void {
    if (this.closed || this.waiters.length === 0) return
    if (this.activeCount + this.idle.length >= this.maxConnections) return
    const waiter = this.waiters.shift()!
    if (waiter.timer) clearTimeout(waiter.timer)
    this.activeCount += 1
    PgWireConnection.connect(this.config).then(
      (conn) => {
        if (this.closed) {
          conn.close()
          this.activeCount -= 1
          this.checkDrained()
          waiter.reject(new Error('PostgreSQL pool is closed'))
          return
        }
        waiter.resolve(conn)
      },
      (err) => {
        this.activeCount -= 1
        this.checkDrained()
        waiter.reject(err instanceof Error ? err : new Error(String(err)))
        this.openAndDispatchWaiter()
      },
    )
  }

  async acquire(): Promise<PgWireConnection> {
    if (this.closed) {
      throw new Error('PostgreSQL pool is closed')
    }

    const reused = this.takeLiveIdle()
    if (reused) {
      this.activeCount += 1
      return reused
    }

    if (this.activeCount + this.idle.length < this.maxConnections) {
      this.activeCount += 1
      try {
        const conn = await PgWireConnection.connect(this.config)
        if (this.closed) {
          conn.close()
          this.activeCount -= 1
          this.checkDrained()
          throw new Error('PostgreSQL pool is closed')
        }
        return conn
      } catch (error) {
        this.activeCount -= 1
        this.checkDrained()
        this.openAndDispatchWaiter()
        throw error
      }
    }

    return new Promise<PgWireConnection>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      waiter.timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error(`PostgreSQL pool acquire timeout after ${this.acquireTimeoutMs}ms (max=${this.maxConnections})`))
      }, this.acquireTimeoutMs)
      waiter.timer.unref?.()
      this.waiters.push(waiter)
    })
  }

  release(conn: PgWireConnection, destroy = false): void {
    const unusable = destroy || this.closed || conn.closed || conn.txStatus !== 'I'
    if (unusable) {
      conn.close()
      this.activeCount = Math.max(0, this.activeCount - 1)
      this.checkDrained()
      this.openAndDispatchWaiter()
      return
    }

    if (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      if (waiter.timer) clearTimeout(waiter.timer)
      // activeCount stays the same as ownership transfers directly
      waiter.resolve(conn)
      return
    }

    this.activeCount = Math.max(0, this.activeCount - 1)
    const entry: IdleEntry = { conn }
    if (this.idleTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        this.removeIdleEntry(entry)
        conn.close()
      }, this.idleTimeoutMs)
      entry.timer.unref?.()
    }
    this.idle.push(entry)
    this.checkDrained()
  }

  async withConnection<T>(fn: (conn: PgWireConnection) => Promise<T>): Promise<T> {
    const conn = await this.acquire()
    let destroy = false
    try {
      return await fn(conn)
    } catch (error) {
      if (conn.closed || conn.txStatus !== 'I') destroy = true
      throw error
    } finally {
      this.release(conn, destroy)
    }
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<T>> {
    return this.withConnection((conn) =>
      params && params.length > 0 ? conn.extendedQuery<T>(sql, params) : conn.extendedQuery<T>(sql, []),
    )
  }

  async simpleQuery<T = Record<string, unknown>>(sql: string): Promise<PgQueryResult<T>> {
    return this.withConnection((conn) => conn.simpleQuery<T>(sql))
  }

  async close(drainTimeoutMs = 5_000): Promise<void> {
    if (this.closed) return
    this.closed = true

    // Reject all queued waiters immediately
    const pendingWaiters = this.waiters.splice(0, this.waiters.length)
    for (const waiter of pendingWaiters) {
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.reject(new Error('PostgreSQL pool is closing'))
    }

    // Close all idle connections
    const idleEntries = this.idle.splice(0, this.idle.length)
    for (const entry of idleEntries) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.conn.close()
    }

    // Wait gracefully for active connections to finish and release
    if (this.activeCount > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolve()
        }, drainTimeoutMs)
        timer.unref?.()
        this.drainResolvers.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
}
