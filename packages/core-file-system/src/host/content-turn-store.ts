import { biuSqlitePath } from '@biu/host-storage/data-dir'
import { currentTenantScope } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  createSqlParams,
  executeNativeOrFallback,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import { requireLocalSqliteBridge } from '@biu/host-runtime/sqlite-bridge'
import { diffLineStats } from './line-diff.ts'

export type ContentTurnFile = {
  path: string
  title: string
  before: string
  after: string
}

export type TurnOp = { op: 'create' | 'update' | 'delete'; path: string; title: string }

export type ContentEditSummary = {
  path: string
  title: string
  added: number
  removed: number
  jump_line: number
  kind?: 'content' | 'create' | 'update' | 'delete'
}

export type ContentTurnStoreOpenOptions = {
  maxRows?: number
  maxAgeMs?: number
}

export const MAX_CONTENT_TURN_SESSIONS = 512
export const MAX_CONTENT_TURNS_PER_SESSION = 32
export const MAX_CONTENT_TURN_ROWS = 50_000
export const MAX_CONTENT_TURN_AGE_MS = 30 * 24 * 60 * 60 * 1000

const MAX_TURNS = MAX_CONTENT_TURNS_PER_SESSION
const RETENTION_PRUNE_INTERVAL = 64

function fileRowId(sessionId: string, turn: number, path: string) {
  return `f|${encodeURIComponent(sessionId)}|${turn}|${path}`
}

function fileTurnPrefix(sessionId: string, turn: number) {
  return `f|${encodeURIComponent(sessionId)}|${turn}|`
}

function opRowId(sessionId: string, turn: number, op: TurnOp['op'], path: string) {
  return `o|${encodeURIComponent(sessionId)}|${turn}|${op}|${path}`
}

function opTurnPrefix(sessionId: string, turn: number) {
  return `o|${encodeURIComponent(sessionId)}|${turn}|`
}

function parseTurnFromRowId(id: string): number | null {
  const first = id.indexOf('|')
  if (first < 0) return null
  const second = id.indexOf('|', first + 1)
  if (second < 0) return null
  const third = id.indexOf('|', second + 1)
  if (third < 0) return null
  const turn = Number(id.slice(second + 1, third))
  return Number.isInteger(turn) && turn >= 1 ? turn : null
}

function parseFilePayload(raw: string): ContentTurnFile | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ContentTurnFile> & { kind?: string }
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.kind && parsed.kind !== 'file') return null
    const path = typeof parsed.path === 'string' ? parsed.path : ''
    if (!path) return null
    return {
      path,
      title: typeof parsed.title === 'string' ? parsed.title : path,
      before: typeof parsed.before === 'string' ? parsed.before : '',
      after: typeof parsed.after === 'string' ? parsed.after : '',
    }
  } catch {
    return null
  }
}

function parseOpPayload(raw: string): TurnOp | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TurnOp> & { kind?: string }
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.kind && parsed.kind !== 'op') return null
    if (parsed.op !== 'create' && parsed.op !== 'update' && parsed.op !== 'delete') return null
    const path = typeof parsed.path === 'string' ? parsed.path : ''
    if (!path) return null
    return {
      op: parsed.op,
      path,
      title: typeof parsed.title === 'string' ? parsed.title : path,
    }
  } catch {
    return null
  }
}

export class ContentTurnStore {
  private rootDriver: SqlDriverPort | null = null
  private ownsDriver = false
  private maxRows = MAX_CONTENT_TURN_ROWS
  private maxAgeMs = MAX_CONTENT_TURN_AGE_MS
  private sqlWriteCount = 0

  setSqlDriver(driver: SqlDriverPort | null, options?: ContentTurnStoreOpenOptions & { ownsDriver?: boolean }) {
    this.closeOwnedDriver(driver)
    this.rootDriver = driver
    this.ownsDriver = Boolean(driver && options?.ownsDriver)
    if (options?.maxRows !== undefined) this.maxRows = Math.max(1, options.maxRows)
    if (options?.maxAgeMs !== undefined) this.maxAgeMs = Math.max(1, options.maxAgeMs)
    return this
  }

  hasSqlDriver(): boolean {
    return Boolean(this.rootDriver)
  }

  private closeOwnedDriver(except?: SqlDriverPort | null) {
    if (!this.rootDriver || this.rootDriver === except) return
    const prev = this.rootDriver
    const owned = this.ownsDriver
    this.rootDriver = null
    this.ownsDriver = false
    if (owned) {
      void prev.close().catch(() => undefined)
    }
  }

  private ensureRootDriver(): SqlDriverPort {
    if (!this.rootDriver) {
      this.rootDriver = requireLocalSqliteBridge('core-file-system:content-turn-store').createDriver({ path: ':memory:' })
      this.ownsDriver = true
    }
    return this.rootDriver
  }

  private driverFor(workspaceId?: string): SqlDriverPort {
    const root = this.ensureRootDriver()
    const ws = String(workspaceId ?? currentTenantScope().workspaceId ?? '').trim()
    return ws && typeof root.forWorkspace === 'function' ? root.forWorkspace(ws) : root
  }

  open(target?: string, options?: ContentTurnStoreOpenOptions) {
    this.sqlWriteCount = 0
    this.maxRows = Math.max(1, options?.maxRows ?? MAX_CONTENT_TURN_ROWS)
    this.maxAgeMs = Math.max(1, options?.maxAgeMs ?? MAX_CONTENT_TURN_AGE_MS)
    const raw = target ?? biuSqlitePath()
    const path = raw === 'sqlite::memory:' ? ':memory:' : raw
    this.setSqlDriver(
      requireLocalSqliteBridge('core-file-system:content-turn-store').createDriver({ path }),
      { ...options, ownsDriver: true },
    )
    return this
  }

  async recordAsync(input: {
    sessionId: string
    turn: number
    path: string
    title: string
    before: string
    after: string
  }): Promise<void> {
    const driver = this.driverFor()
    const sid = input.sessionId.trim()
    const path = input.path.trim()
    if (!sid || !Number.isInteger(input.turn) || input.turn < 1 || !path) return
    const id = fileRowId(sid, input.turn, path)
    const pSel = createSqlParams(driver.dialect)
    const existing = await queryOneNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns WHERE id = ${pSel.add(id)}`,
      pSel.params,
    )
    const prev = existing ? parseFilePayload(existing.payload_json) : null
    const nextFile: ContentTurnFile = {
      path,
      title: input.title || prev?.title || path,
      before: prev?.before ?? input.before,
      after: input.after,
    }
    const workspaceId = currentTenantScope().workspaceId.trim()
    const now = Date.now()
    const pUp = createSqlParams(driver.dialect)
    await executeNativeOrFallback(
      driver,
      `INSERT INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
       VALUES (${pUp.add(id)}, ${pUp.add(sid)}, ${pUp.add(workspaceId)}, ${pUp.add(path)}, ${pUp.add(now)}, ${pUp.add(
         JSON.stringify({ kind: 'file', turn: input.turn, ...nextFile }),
       )})
       ON CONFLICT(id) DO UPDATE SET
         payload_json = EXCLUDED.payload_json,
         workspace_id = CASE WHEN EXCLUDED.workspace_id != '' THEN EXCLUDED.workspace_id ELSE content_turns.workspace_id END`,
      pUp.params,
    )
    await this.trimSessionAsync(driver, sid)
    this.sqlWriteCount += 1
    if (this.sqlWriteCount % RETENTION_PRUNE_INTERVAL === 0) {
      await this.pruneRetentionDriverAsync(driver, now)
    }
  }

  async recordOpAsync(sessionId: string, turn: number, op: TurnOp): Promise<void> {
    const driver = this.driverFor()
    const sid = sessionId.trim()
    const path = op.path.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1 || !path) return
    const id = opRowId(sid, turn, op.op, path)
    const workspaceId = currentTenantScope().workspaceId.trim()
    const now = Date.now()
    const p = createSqlParams(driver.dialect)
    const res = await executeNativeOrFallback(
      driver,
      `INSERT INTO content_turns (id, session_id, workspace_id, target_path, created_at, payload_json)
       VALUES (${p.add(id)}, ${p.add(sid)}, ${p.add(workspaceId)}, ${p.add(path)}, ${p.add(now)}, ${p.add(
         JSON.stringify({ kind: 'op', turn, op: op.op, path, title: op.title }),
       )})
       ON CONFLICT (id) DO NOTHING`,
      p.params,
    )
    if ((Number(res.changes) || 0) > 0) {
      await this.trimSessionAsync(driver, sid)
      this.sqlWriteCount += 1
      if (this.sqlWriteCount % RETENTION_PRUNE_INTERVAL === 0) {
        await this.pruneRetentionDriverAsync(driver, now)
      }
    }
  }

  async listFilesAsync(sessionId: string, turn: number): Promise<ContentTurnFile[]> {
    const driver = this.driverFor()
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return []
    const prefix = fileTurnPrefix(sid, turn)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns
       WHERE session_id = ${p.add(sid)} AND substr(id, 1, ${p.add(prefix.length)}) = ${p.add(prefix)}
       ORDER BY created_at ASC, id ASC`,
      p.params,
    )
    const out: ContentTurnFile[] = []
    for (const row of rows) {
      const file = parseFilePayload(row.payload_json)
      if (file) out.push(file)
    }
    return out
  }

  async listOpsAsync(sessionId: string, turn: number): Promise<TurnOp[]> {
    const driver = this.driverFor()
    const sid = sessionId.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1) return []
    const prefix = opTurnPrefix(sid, turn)
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns
       WHERE session_id = ${p.add(sid)} AND substr(id, 1, ${p.add(prefix.length)}) = ${p.add(prefix)}
       ORDER BY created_at ASC, id ASC`,
      p.params,
    )
    const out: TurnOp[] = []
    for (const row of rows) {
      const op = parseOpPayload(row.payload_json)
      if (op) out.push(op)
    }
    return out
  }

  async summariesAsync(sessionId: string, turn: number): Promise<ContentEditSummary[]> {
    const files = await this.listFilesAsync(sessionId, turn)
    return files
      .map((row) => {
        const stats = diffLineStats(row.before, row.after)
        return {
          path: row.path,
          title: row.title,
          added: stats.added,
          removed: stats.removed,
          jump_line: stats.jump_line,
          kind: 'content' as const,
        }
      })
      .filter((row) => row.added > 0 || row.removed > 0)
  }

  async snapshotAsync(sessionId: string, turn: number, path: string): Promise<ContentTurnFile | null> {
    const driver = this.driverFor()
    const sid = sessionId.trim()
    const targetPath = path.trim()
    if (!sid || !Number.isInteger(turn) || turn < 1 || !targetPath) return null
    const p = createSqlParams(driver.dialect)
    const row = await queryOneNativeOrFallback<{ payload_json: string }>(
      driver,
      `SELECT payload_json FROM content_turns WHERE id = ${p.add(fileRowId(sid, turn, targetPath))}`,
      p.params,
    )
    return row ? parseFilePayload(row.payload_json) : null
  }

  async pruneRetentionAsync(now = Date.now()): Promise<number> {
    return this.pruneRetentionDriverAsync(this.driverFor(), now)
  }

  private async trimSessionAsync(driver: SqlDriverPort, sessionId: string): Promise<void> {
    const p = createSqlParams(driver.dialect)
    const rows = await queryNativeOrFallback<{ id: string }>(
      driver,
      `SELECT id FROM content_turns WHERE session_id = ${p.add(sessionId)}`,
      p.params,
    )
    const byTurn = new Map<number, string[]>()
    for (const row of rows) {
      const turn = parseTurnFromRowId(row.id)
      if (turn == null) continue
      let list = byTurn.get(turn)
      if (!list) {
        list = []
        byTurn.set(turn, list)
      }
      list.push(row.id)
    }
    if (byTurn.size <= MAX_TURNS) return
    const turns = [...byTurn.keys()].sort((a, b) => a - b)
    const dropTurns = turns.slice(0, turns.length - MAX_TURNS)
    const dropIds: string[] = []
    for (const turn of dropTurns) {
      for (const id of byTurn.get(turn) ?? []) dropIds.push(id)
    }
    if (dropIds.length > 0) {
      const pDel = createSqlParams(driver.dialect)
      const inClause = pDel.inList(dropIds)
      await executeNativeOrFallback(driver, `DELETE FROM content_turns WHERE id ${inClause}`, pDel.params)
    }
  }

  private async pruneRetentionDriverAsync(driver: SqlDriverPort, now: number): Promise<number> {
    let removed = 0
    const cutoff = now - this.maxAgeMs
    if (cutoff > 0) {
      const pCut = createSqlParams(driver.dialect)
      const res = await executeNativeOrFallback(
        driver,
        `DELETE FROM content_turns WHERE created_at < ${pCut.add(cutoff)}`,
        pCut.params,
      )
      removed += Number(res.changes) || 0
    }
    const countRow = await queryOneNativeOrFallback<{ cnt?: number }>(
      driver,
      'SELECT COUNT(*) AS cnt FROM content_turns',
    )
    const total = Number(countRow?.cnt ?? 0)
    if (total > this.maxRows) {
      const excess = total - this.maxRows
      const pDel = createSqlParams(driver.dialect)
      const res = await executeNativeOrFallback(
        driver,
        `DELETE FROM content_turns
         WHERE id IN (
           SELECT id FROM content_turns
           ORDER BY created_at ASC, id ASC
           LIMIT ${pDel.add(excess)}
         )`,
        pDel.params,
      )
      removed += Number(res.changes) || 0
    }
    return removed
  }

  dispose() {
    this.closeOwnedDriver()
  }
}
