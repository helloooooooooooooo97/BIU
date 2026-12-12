import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DATA_DIR_NAME, currentRequestWorkspaceId, dataHome } from '@biu/host-runtime/data-paths'
import type { SqlExplainResult, SqlExplainStep } from '@biu/host-runtime/ports'
import { safeWorkspaceDirName } from '@biu/host-storage/shards'

type DatabaseSyncType = import('node:sqlite').DatabaseSync
const nodeRequire = createRequire(import.meta.url)
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType
}

export type { SqlExplainResult, SqlExplainStep }

export const MAX_EXPLAIN_SQL_LENGTH = 4096

const FORBIDDEN_SQL_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'DROP',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'ANALYZE',
  'LOAD_EXTENSION',
  'FTS3_TOKENIZER',
])

const SCAN_RE = /\bSCAN\b/i
const USING_INDEX_RE = /\bUSING\s+(?:COVERING\s+)?INDEX\b/i
const PRIMARY_KEY_RE = /\bPRIMARY\s+KEY\b/i
const CONSTANT_ROW_RE = /\bCONSTANT\s+ROWS?\b/i
const USE_TEMP_BTREE_RE = /\bUSE\s+TEMP\s+B-TREE\b/i
const EVENTSDB_REF_RE = /\beventsdb\s*\./i
const NO_SUCH_TABLE_RE = /no such table:\s*([^\s]+)/i

export class SqlExplainValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SqlExplainValidationError'
  }
}

export class SqlExplainNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SqlExplainNotFoundError'
  }
}

export type PrepareReadOnlyExplainResult =
  | { ok: true; normalizedSql: string; preparedSql: string }
  | { ok: false; error: string }

type SqlTokenKind =
  | 'whitespace'
  | 'word'
  | 'string'
  | 'quoted_ident'
  | 'number'
  | 'placeholder'
  | 'semicolon'
  | 'ellipsis'
  | 'punct'

interface SqlToken {
  kind: SqlTokenKind
  text: string
  upper?: string
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isIdentStart(code: number): boolean {
  return isAsciiAlpha(code) || code === 95 /* _ */
}

function isIdentContinue(code: number): boolean {
  return isAsciiAlpha(code) || isAsciiDigit(code) || code === 95 /* _ */ || code === 36 /* $ */
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  )
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11
}

/**
 * Single-pass O(N) SQL tokenizer that strips block/line comments safely without regex backtracking.
 */
function tokenizeExplainSql(input: string): { ok: true; tokens: SqlToken[] } | { ok: false; error: string } {
  const len = input.length
  const tokens: SqlToken[] = []
  let i = 0

  const pushSpace = () => {
    if (tokens.length > 0 && tokens[tokens.length - 1]!.kind !== 'whitespace') {
      tokens.push({ kind: 'whitespace', text: ' ' })
    }
  }

  while (i < len) {
    const ch = input.charCodeAt(i)

    // Whitespace
    if (isWhitespace(ch)) {
      i += 1
      while (i < len && isWhitespace(input.charCodeAt(i))) i += 1
      pushSpace()
      continue
    }

    // Block comment: /* ... */
    if (ch === 47 /* / */ && i + 1 < len && input.charCodeAt(i + 1) === 42 /* * */) {
      const closeIdx = input.indexOf('*/', i + 2)
      if (closeIdx === -1) {
        return { ok: false, error: 'Unterminated block comment in SQL query' }
      }
      i = closeIdx + 2
      pushSpace()
      continue
    }

    // Line comment: -- ... \n
    if (ch === 45 /* - */ && i + 1 < len && input.charCodeAt(i + 1) === 45 /* - */) {
      const nlIdx = input.indexOf('\n', i + 2)
      i = nlIdx === -1 ? len : nlIdx + 1
      pushSpace()
      continue
    }

    // Hex blob literal: X'deadbeef' or x'deadbeef'
    if (
      (ch === 88 /* X */ || ch === 120 /* x */) &&
      i + 1 < len &&
      input.charCodeAt(i + 1) === 39 /* ' */
    ) {
      let j = i + 2
      while (j < len && isHexDigit(input.charCodeAt(j))) j += 1
      if (j >= len || input.charCodeAt(j) !== 39 /* ' */) {
        return { ok: false, error: 'Unterminated hex blob literal in SQL query' }
      }
      tokens.push({ kind: 'string', text: input.slice(i, j + 1) })
      i = j + 1
      continue
    }

    // Single-quoted string literal: '...' with '' escape
    if (ch === 39 /* ' */) {
      let j = i + 1
      let closed = false
      while (j < len) {
        if (input.charCodeAt(j) === 39 /* ' */) {
          if (j + 1 < len && input.charCodeAt(j + 1) === 39 /* '' */) {
            j += 2
            continue
          }
          j += 1
          closed = true
          break
        }
        j += 1
      }
      if (!closed) {
        return { ok: false, error: 'Unterminated string literal in SQL query' }
      }
      tokens.push({ kind: 'string', text: input.slice(i, j) })
      i = j
      continue
    }

    // Double-quoted or backtick-quoted identifier: "..." or `...`
    if (ch === 34 /* " */ || ch === 96 /* ` */) {
      const quote = ch
      let j = i + 1
      let closed = false
      let rawInner = ''
      while (j < len) {
        if (input.charCodeAt(j) === quote) {
          if (j + 1 < len && input.charCodeAt(j + 1) === quote) {
            rawInner += String.fromCharCode(quote)
            j += 2
            continue
          }
          j += 1
          closed = true
          break
        }
        rawInner += input[j]!
        j += 1
      }
      if (!closed) {
        return { ok: false, error: 'Unterminated quoted identifier in SQL query' }
      }
      const upperInner = rawInner.trim().toUpperCase()
      if (upperInner === 'LOAD_EXTENSION' || upperInner === 'FTS3_TOKENIZER') {
        return { ok: false, error: `Forbidden SQL function "${upperInner}" is not allowed in read-only EXPLAIN` }
      }
      tokens.push({ kind: 'quoted_ident', text: input.slice(i, j) })
      i = j
      continue
    }

    // Bracket-quoted identifier: [...]
    if (ch === 91 /* [ */) {
      const closeIdx = input.indexOf(']', i + 1)
      if (closeIdx === -1) {
        return { ok: false, error: 'Unterminated bracket identifier in SQL query' }
      }
      const upperInner = input.slice(i + 1, closeIdx).trim().toUpperCase()
      if (upperInner === 'LOAD_EXTENSION' || upperInner === 'FTS3_TOKENIZER') {
        return { ok: false, error: `Forbidden SQL function "${upperInner}" is not allowed in read-only EXPLAIN` }
      }
      tokens.push({ kind: 'quoted_ident', text: input.slice(i, closeIdx + 1) })
      i = closeIdx + 1
      continue
    }

    // Semicolon
    if (ch === 59 /* ; */) {
      tokens.push({ kind: 'semicolon', text: ';' })
      i += 1
      continue
    }

    // Ellipsis `...` vs leading-dot float `.5` vs `.`
    if (ch === 46 /* . */) {
      if (i + 2 < len && input.charCodeAt(i + 1) === 46 && input.charCodeAt(i + 2) === 46) {
        let j = i + 3
        while (j < len && input.charCodeAt(j) === 46) j += 1
        tokens.push({ kind: 'ellipsis', text: '...' })
        i = j
        continue
      }
      if (i + 1 < len && isAsciiDigit(input.charCodeAt(i + 1))) {
        let j = i + 2
        while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1
        if (j < len && (input.charCodeAt(j) === 69 || input.charCodeAt(j) === 101)) {
          let k = j + 1
          if (k < len && (input.charCodeAt(k) === 43 || input.charCodeAt(k) === 45)) k += 1
          if (k < len && isAsciiDigit(input.charCodeAt(k))) {
            j = k + 1
            while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1
          }
        }
        tokens.push({ kind: 'number', text: input.slice(i, j) })
        i = j
        continue
      }
      tokens.push({ kind: 'punct', text: '.' })
      i += 1
      continue
    }

    // Placeholders: ?, ?123
    if (ch === 63 /* ? */) {
      let j = i + 1
      while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1
      tokens.push({ kind: 'placeholder', text: input.slice(i, j) })
      i = j
      continue
    }

    // Placeholders: $1, $2, $param
    if (ch === 36 /* $ */ && i + 1 < len && (isAsciiDigit(input.charCodeAt(i + 1)) || isIdentStart(input.charCodeAt(i + 1)))) {
      let j = i + 1
      while (j < len && isIdentContinue(input.charCodeAt(j))) j += 1
      tokens.push({ kind: 'placeholder', text: input.slice(i, j) })
      i = j
      continue
    }

    // Placeholders: :param or @param (skipping Postgres `::type` double-colon cast)
    if (
      (ch === 58 /* : */ || ch === 64 /* @ */) &&
      !(ch === 58 && i + 1 < len && input.charCodeAt(i + 1) === 58) &&
      !(ch === 58 && i > 0 && input.charCodeAt(i - 1) === 58) &&
      i + 1 < len &&
      isIdentStart(input.charCodeAt(i + 1))
    ) {
      let j = i + 2
      while (j < len && isIdentContinue(input.charCodeAt(j))) j += 1
      tokens.push({ kind: 'placeholder', text: input.slice(i, j) })
      i = j
      continue
    }

    // Numeric literal
    if (isAsciiDigit(ch)) {
      let j = i + 1
      if (ch === 48 /* 0 */ && j < len && (input.charCodeAt(j) === 88 || input.charCodeAt(j) === 120)) {
        j += 1
        while (j < len && isHexDigit(input.charCodeAt(j))) j += 1
      } else {
        while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1
        if (
          j < len &&
          input.charCodeAt(j) === 46 /* . */ &&
          !(j + 1 < len && input.charCodeAt(j + 1) === 46)
        ) {
          j += 1
          while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1
        }
        if (j < len && (input.charCodeAt(j) === 69 || input.charCodeAt(j) === 101)) {
          let k = j + 1
          if (k < len && (input.charCodeAt(k) === 43 || input.charCodeAt(k) === 45)) k += 1
          if (k < len && isAsciiDigit(input.charCodeAt(k))) {
            j = k + 1
            while (j < len && isAsciiDigit(input.charCodeAt(j))) j += 1
          }
        }
      }
      tokens.push({ kind: 'number', text: input.slice(i, j) })
      i = j
      continue
    }

    // Unquoted identifier / keyword
    if (isIdentStart(ch)) {
      let j = i + 1
      while (j < len && isIdentContinue(input.charCodeAt(j))) j += 1
      const text = input.slice(i, j)
      tokens.push({ kind: 'word', text, upper: text.toUpperCase() })
      i = j
      continue
    }

    // Any other punctuation / operator character
    tokens.push({ kind: 'punct', text: input[i]! })
    i += 1
  }

  while (tokens.length > 0 && tokens[tokens.length - 1]!.kind === 'whitespace') {
    tokens.pop()
  }

  return { ok: true, tokens }
}

function isWordLikeKind(kind: SqlTokenKind): boolean {
  return kind === 'word' || kind === 'number' || kind === 'placeholder'
}

/**
 * Validates and prepares a SQL query or normalized `SqlProfiler` fingerprint for safe
 * read-only `EXPLAIN QUERY PLAN` execution.
 */
export function prepareReadOnlyExplainSql(rawSql: string): PrepareReadOnlyExplainResult {
  if (typeof rawSql !== 'string') {
    return { ok: false, error: 'SQL query must be a string' }
  }
  if (rawSql.length > MAX_EXPLAIN_SQL_LENGTH) {
    return {
      ok: false,
      error: `SQL query exceeds maximum length of ${MAX_EXPLAIN_SQL_LENGTH} characters`,
    }
  }
  if (!rawSql.trim()) {
    return { ok: false, error: 'SQL query is required' }
  }

  const lexed = tokenizeExplainSql(rawSql)
  if (!lexed.ok) return lexed

  const tokens = lexed.tokens
  // Trim optional single trailing semicolon (plus any trailing whitespace after removing it)
  if (tokens.length > 0 && tokens[tokens.length - 1]!.kind === 'semicolon') {
    tokens.pop()
    while (tokens.length > 0 && tokens[tokens.length - 1]!.kind === 'whitespace') {
      tokens.pop()
    }
  }

  if (tokens.length === 0) {
    return { ok: false, error: 'SQL query is required' }
  }

  // Collect indices of non-whitespace tokens for structural & keyword validation
  const sigIndices: number[] = []
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!
    if (tok.kind === 'whitespace') continue
    if (tok.kind === 'semicolon') {
      return { ok: false, error: 'Multi-statement SQL queries are not allowed' }
    }
    sigIndices.push(idx)
  }

  if (sigIndices.length === 0) {
    return { ok: false, error: 'SQL query is required' }
  }

  const firstTok = tokens[sigIndices[0]!]!
  if (firstTok.kind !== 'word' || (firstTok.upper !== 'SELECT' && firstTok.upper !== 'WITH')) {
    return { ok: false, error: 'Only read-only SELECT or WITH ... SELECT queries are allowed' }
  }

  let hasSelect = firstTok.upper === 'SELECT'
  for (const tokenIdx of sigIndices) {
    const tok = tokens[tokenIdx]!
    if (tok.kind !== 'word') continue
    if (tok.upper === 'SELECT') hasSelect = true
    if (tok.upper && FORBIDDEN_SQL_KEYWORDS.has(tok.upper)) {
      return {
        ok: false,
        error: `Forbidden SQL keyword "${tok.upper}" is not allowed in read-only EXPLAIN`,
      }
    }
  }

  if (!hasSelect) {
    return { ok: false, error: 'WITH query must contain a SELECT statement' }
  }

  // Detect `IN (?,...)` / `IN ($1,...)` / `IN (:id,...)` collapsed fingerprint lists
  // Map from `(` token index -> closing `)` token index so preparedSql hydrates `(?,...)` -> `(NULL)`.
  const inListOpenToClose = new Map<number, number>()
  const allowedEllipsisIndices = new Set<number>()

  for (let s = 0; s < sigIndices.length; s += 1) {
    const inTok = tokens[sigIndices[s]!]!
    if (inTok.kind !== 'word' || inTok.upper !== 'IN') continue
    if (s + 4 >= sigIndices.length) continue
    const openParenIdx = sigIndices[s + 1]!
    if (tokens[openParenIdx]!.kind !== 'punct' || tokens[openParenIdx]!.text !== '(') continue

    // Scan comma-separated items ending with `, ... )`
    let cursor = s + 2
    let itemCount = 0
    let matchedEllipsisSigPos = -1
    let closeParenSigPos = -1

    while (cursor < sigIndices.length) {
      const itemTok = tokens[sigIndices[cursor]!]!
      if (itemTok.kind === 'ellipsis' && itemCount >= 1) {
        if (
          cursor + 1 < sigIndices.length &&
          tokens[sigIndices[cursor + 1]!]!.kind === 'punct' &&
          tokens[sigIndices[cursor + 1]!]!.text === ')'
        ) {
          matchedEllipsisSigPos = cursor
          closeParenSigPos = cursor + 1
        }
        break
      }
      if (
        itemTok.kind !== 'placeholder' &&
        itemTok.kind !== 'number' &&
        itemTok.kind !== 'string'
      ) {
        break
      }
      itemCount += 1
      cursor += 1
      if (cursor >= sigIndices.length) break
      const sepTok = tokens[sigIndices[cursor]!]!
      if (sepTok.kind !== 'punct' || sepTok.text !== ',') break
      cursor += 1
    }

    if (matchedEllipsisSigPos !== -1 && closeParenSigPos !== -1) {
      const ellipsisTokenIdx = sigIndices[matchedEllipsisSigPos]!
      const closeParenTokenIdx = sigIndices[closeParenSigPos]!
      inListOpenToClose.set(openParenIdx, closeParenTokenIdx)
      allowedEllipsisIndices.add(ellipsisTokenIdx)
      s = closeParenSigPos
    }
  }

  // Reject any remaining `...` truncation markers outside string literals
  for (const tokenIdx of sigIndices) {
    if (tokens[tokenIdx]!.kind === 'ellipsis' && !allowedEllipsisIndices.has(tokenIdx)) {
      return {
        ok: false,
        error: 'SQL fingerprint is truncated and cannot be explained directly',
      }
    }
  }

  // Reconstruct normalizedSql (preserving placeholders/IN-list fingerprint)
  let normalizedSql = ''
  for (let idx = 0; idx < tokens.length; idx += 1) {
    normalizedSql += tokens[idx]!.text
  }

  // Reconstruct preparedSql (hydrating IN (?,...) -> IN (NULL) and placeholders -> NULL)
  let preparedSql = ''
  let prevPreparedKind: SqlTokenKind | null = null
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const closeParenIdx = inListOpenToClose.get(idx)
    if (closeParenIdx !== undefined) {
      preparedSql += '(NULL)'
      prevPreparedKind = 'punct'
      idx = closeParenIdx
      continue
    }
    const tok = tokens[idx]!
    if (tok.kind === 'placeholder') {
      if (prevPreparedKind && isWordLikeKind(prevPreparedKind)) {
        preparedSql += ' '
      }
      preparedSql += 'NULL'
      prevPreparedKind = 'word'
      const nextTok = tokens[idx + 1]
      if (nextTok && isWordLikeKind(nextTok.kind)) {
        preparedSql += ' '
        prevPreparedKind = 'whitespace'
      }
      continue
    }
    preparedSql += tok.text
    prevPreparedKind = tok.kind
  }

  return {
    ok: true,
    normalizedSql,
    preparedSql,
  }
}

/**
 * Classifies a single `EXPLAIN QUERY PLAN` step detail string into scan/index/temp-btree flags.
 */
export function classifyExplainDetail(
  detail: string,
): Pick<SqlExplainStep, 'isFullScan' | 'usesIndex' | 'usesTempBTree'> {
  const usesIndex = USING_INDEX_RE.test(detail) || PRIMARY_KEY_RE.test(detail)
  const isFullScan =
    SCAN_RE.test(detail) &&
    !USING_INDEX_RE.test(detail) &&
    !PRIMARY_KEY_RE.test(detail) &&
    !CONSTANT_ROW_RE.test(detail)
  const usesTempBTree = USE_TEMP_BTREE_RE.test(detail)
  return {
    isFullScan,
    usesIndex,
    usesTempBTree,
  }
}

interface ResolvedExplainSqlitePaths {
  primaryPath: string
  fallbackBiuPath?: string
  eventsPath?: string
}

function resolveExplainSqlitePaths(workspaceId?: string): ResolvedExplainSqlitePaths {
  const baseDir = join(dataHome(), DATA_DIR_NAME)
  const rootBiuPath = join(baseDir, 'biu.sqlite')
  const rootEventsPath = join(baseDir, 'events.sqlite')
  const hasRootBiu = existsSync(rootBiuPath)
  const hasRootEvents = existsSync(rootEventsPath)

  const cleanWsId = String(workspaceId ?? currentRequestWorkspaceId() ?? '').trim()
  if (cleanWsId) {
    const safeWsId = safeWorkspaceDirName(cleanWsId)
    const wsDir = join(baseDir, 'workspaces', safeWsId)
    const wsBiuPath = join(wsDir, 'biu.sqlite')
    const wsEventsPath = join(wsDir, 'events.sqlite')
    const hasWsBiu = existsSync(wsBiuPath)
    const hasWsEvents = existsSync(wsEventsPath)
    const eventsPath = hasWsEvents ? wsEventsPath : hasRootEvents ? rootEventsPath : undefined

    if (hasWsBiu) {
      return {
        primaryPath: wsBiuPath,
        ...(hasRootBiu && resolve(wsBiuPath) !== resolve(rootBiuPath)
          ? { fallbackBiuPath: rootBiuPath }
          : {}),
        ...(eventsPath ? { eventsPath } : {}),
      }
    }
    if (hasRootBiu) {
      return {
        primaryPath: rootBiuPath,
        ...(eventsPath ? { eventsPath } : {}),
      }
    }
    if (hasWsEvents) {
      return { primaryPath: wsEventsPath }
    }
  } else {
    if (hasRootBiu) {
      return {
        primaryPath: rootBiuPath,
        ...(hasRootEvents ? { eventsPath: rootEventsPath } : {}),
      }
    }
    if (hasRootEvents) {
      return { primaryPath: rootEventsPath }
    }
  }

  throw new SqlExplainNotFoundError('SQLite database is not initialized yet')
}

function runReadOnlyExplainOnDb(
  dbPath: string,
  preparedSql: string,
  eventsPath?: string,
): Array<{ id?: unknown; parent?: unknown; detail?: unknown }> {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    if (
      eventsPath &&
      resolve(eventsPath) !== resolve(dbPath) &&
      EVENTSDB_REF_RE.test(preparedSql) &&
      existsSync(eventsPath)
    ) {
      const readOnlyEventsUri = `${pathToFileURL(resolve(eventsPath)).href}?mode=ro`
      const quotedUri = `'${readOnlyEventsUri.replace(/'/g, "''")}'`
      db.exec(`ATTACH DATABASE ${quotedUri} AS eventsdb`)
    }
    return db.prepare(`EXPLAIN QUERY PLAN ${preparedSql}`).all() as Array<{
      id?: unknown
      parent?: unknown
      detail?: unknown
    }>
  } finally {
    try {
      db.close()
    } catch {
      /* ignore close errors */
    }
  }
}

/**
 * Runs a strictly read-only `EXPLAIN QUERY PLAN` against the workspace (or root) SQLite database.
 * Uses `new DatabaseSync(dbPath, { readOnly: true })` closed in `finally`, guaranteeing at the OS
 * and SQLite C-engine level that zero mutations can ever occur.
 */
export function executeSqliteExplainPlan(sql: string, workspaceId?: string): SqlExplainResult {
  const prepared = prepareReadOnlyExplainSql(sql)
  if (!prepared.ok) {
    throw new SqlExplainValidationError(prepared.error)
  }

  const paths = resolveExplainSqlitePaths(workspaceId)
  let rawRows: Array<{ id?: unknown; parent?: unknown; detail?: unknown }>

  try {
    rawRows = runReadOnlyExplainOnDb(paths.primaryPath, prepared.preparedSql, paths.eventsPath)
  } catch (primaryErr) {
    const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
    const missingTableMatch = NO_SUCH_TABLE_RE.exec(primaryMsg)
    let recoveredRows: Array<{ id?: unknown; parent?: unknown; detail?: unknown }> | null = null

    if (missingTableMatch) {
      const missingTable = (missingTableMatch[1] ?? '').replace(/^["`[]|["`\]]$/g, '').toLowerCase()
      if (
        paths.eventsPath &&
        resolve(paths.eventsPath) !== resolve(paths.primaryPath) &&
        (missingTable === 'events' || missingTable === 'main.events')
      ) {
        try {
          recoveredRows = runReadOnlyExplainOnDb(paths.eventsPath, prepared.preparedSql)
        } catch {
          recoveredRows = null
        }
      }
      if (!recoveredRows && paths.fallbackBiuPath) {
        try {
          recoveredRows = runReadOnlyExplainOnDb(
            paths.fallbackBiuPath,
            prepared.preparedSql,
            paths.eventsPath,
          )
        } catch {
          recoveredRows = null
        }
      }
    }

    if (!recoveredRows) {
      throw new SqlExplainValidationError(primaryMsg)
    }
    rawRows = recoveredRows
  }

  const steps: SqlExplainStep[] = rawRows.map((row, index) => {
    const id = typeof row.id === 'number' && Number.isFinite(row.id) ? row.id : index
    const parent = typeof row.parent === 'number' && Number.isFinite(row.parent) ? row.parent : 0
    const detail = String(row.detail ?? '')
    return {
      id,
      parent,
      detail,
      ...classifyExplainDetail(detail),
    }
  })

  return {
    normalizedSql: prepared.normalizedSql,
    preparedSql: prepared.preparedSql,
    steps,
    summary: {
      hasFullScan: steps.some((step) => step.isFullScan),
      hasTempBTree: steps.some((step) => step.usesTempBTree),
      indexCount: steps.filter((step) => step.usesIndex).length,
    },
  }
}
