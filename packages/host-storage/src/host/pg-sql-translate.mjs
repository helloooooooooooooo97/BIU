/**
 * Self-contained SQLite-to-PostgreSQL SQL dialect & metadata translator shared across
 * `PostgresSqlDriver`, `SqliteReadPool`, and `pg-sync-worker.mjs` (`PgDatabaseSync`).
 */

/**
 * @param {string} ident
 */
export function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`
}

/**
 * @param {string} raw
 */
export function unquoteIdent(raw) {
  const s = String(raw ?? '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('`') && s.endsWith('`'))) {
    return s.slice(1, -1).replace(/""/g, '"')
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  return s
}

/**
 * Parses `CREATE TABLE` definitions in a PostgreSQL DDL string into a table metadata dictionary:
 * `{ columns: string[], pkColumns: string[], hasIdColumn: boolean, hasSerialId: boolean }`.
 * @param {string} ddl
 */
export function parsePgSchemaTableMeta(ddl) {
  /** @type {Map<string, { columns: string[], pkColumns: string[], hasIdColumn: boolean, hasSerialId: boolean }>} */
  const map = new Map()
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[A-Za-z0-9_"]+\.)?([A-Za-z0-9_"]+)\s*\(([\s\S]*?)\)\s*;/gi
  let m
  while ((m = re.exec(ddl)) !== null) {
    const tableName = unquoteIdent(m[1]).toLowerCase()
    const body = m[2]
    const parts = splitTopLevelComma(body)
    /** @type {string[]} */
    const columns = []
    /** @type {string[]} */
    let pkColumns = []
    let hasIdColumn = false
    let hasSerialId = false

    for (const part of parts) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const pkConstraint = /^PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(trimmed)
      if (pkConstraint) {
        pkColumns = pkConstraint[1]
          .split(',')
          .map((c) => unquoteIdent(c.trim()))
          .filter(Boolean)
        continue
      }
      if (/^(?:CONSTRAINT|UNIQUE|CHECK|FOREIGN\s+KEY)\b/i.test(trimmed)) {
        continue
      }
      const colMatch = /^("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(trimmed)
      if (!colMatch) continue
      const colName = unquoteIdent(colMatch[1])
      const colRest = colMatch[2]
      columns.push(colName)
      if (colName.toLowerCase() === 'id') {
        hasIdColumn = true
        if (/\b(?:BIGSERIAL|SERIAL|SMALLSERIAL)\b/i.test(colRest)) {
          hasSerialId = true
        }
      }
      if (/\bPRIMARY\s+KEY\b/i.test(colRest)) {
        pkColumns.push(colName)
      }
    }
    map.set(tableName, { columns, pkColumns, hasIdColumn, hasSerialId })
  }
  return map
}

/**
 * @param {string} text
 * @returns {string[]}
 */
export function splitTopLevelComma(text) {
  /** @type {string[]} */
  const out = []
  let depth = 0
  let start = 0
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") {
        i++
      } else if (ch === "'") {
        inSingle = false
      }
      continue
    }
    if (inDouble) {
      if (ch === '"' && text[i + 1] === '"') {
        i++
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '(') {
      depth++
    } else if (ch === ')') {
      if (depth > 0) depth--
    } else if (ch === ',' && depth === 0) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

/**
 * Tokenizes SQL into `'code'` spans and `'opaque'` spans (single-quoted literals,
 * double-quoted identifiers, dollar-quoted literals, `--` line comments, and
 * nested `/* ... *\/` block comments).
 * @param {string} sql
 * @returns {Array<{ kind: 'code' | 'opaque', text: string }>}
 */
export function tokenizeSql(sql) {
  /** @type {Array<{ kind: 'code' | 'opaque', text: string }>} */
  const tokens = []
  let i = 0
  let codeStart = 0
  const n = sql.length

  const flushCode = (end) => {
    if (end > codeStart) {
      tokens.push({ kind: 'code', text: sql.slice(codeStart, end) })
    }
  }

  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]

    if (ch === "'") {
      flushCode(i)
      const start = i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    if (ch === '"') {
      flushCode(i)
      const start = i++
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    if (ch === '-' && next === '-') {
      flushCode(i)
      const start = i
      i += 2
      while (i < n && sql[i] !== '\n') i++
      if (i < n && sql[i] === '\n') i++
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    if (ch === '/' && next === '*') {
      flushCode(i)
      const start = i
      i += 2
      let depth = 1
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i++
        }
      }
      tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
      codeStart = i
      continue
    }

    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (m) {
        const delim = m[0]
        const endIdx = sql.indexOf(delim, i + delim.length)
        if (endIdx >= 0) {
          flushCode(i)
          const start = i
          i = endIdx + delim.length
          tokens.push({ kind: 'opaque', text: sql.slice(start, i) })
          codeStart = i
          continue
        }
      }
    }

    i++
  }

  flushCode(n)
  return tokens
}

/**
 * Splits tokenized SQL on `;` while keeping semicolons inside `CREATE TRIGGER ... BEGIN ... END;` intact.
 * @param {Array<{ kind: 'code' | 'opaque', text: string }>} tokens
 */
export function splitStatements(tokens) {
  /** @type {Array<Array<{ kind: 'code' | 'opaque', text: string }>>} */
  const statements = []
  /** @type {Array<{ kind: 'code' | 'opaque', text: string }>} */
  let current = []
  let inTriggerBody = false

  const currentCodePrefix = () =>
    current
      .filter((t) => t.kind === 'code')
      .map((t) => t.text)
      .join(' ')

  for (const tok of tokens) {
    if (tok.kind === 'opaque') {
      current.push(tok)
      continue
    }
    const parts = tok.text.split(';')
    for (let idx = 0; idx < parts.length; idx++) {
      const part = parts[idx]
      if (part.length > 0) {
        current.push({ kind: 'code', text: part })
      }
      if (idx < parts.length - 1) {
        const codeSoFar = currentCodePrefix()
        if (!inTriggerBody && /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(codeSoFar) && /\bBEGIN\b/i.test(codeSoFar) && !/\bEND\s*$/i.test(codeSoFar)) {
          inTriggerBody = true
        }
        if (inTriggerBody) {
          current.push({ kind: 'code', text: ';' })
          if (/\bEND\s*$/i.test(part)) {
            inTriggerBody = false
            statements.push(current)
            current = []
          }
        } else {
          current.push({ kind: 'code', text: ';' })
          statements.push(current)
          current = []
        }
      }
    }
  }
  if (current.length > 0) statements.push(current)
  return statements
}

const PG_SQLITE_MASTER_SUBQUERY = `(SELECT 'table'::text AS type, tablename::text AS name, tablename::text AS tbl_name, 0::bigint AS rootpage, ('CREATE TABLE ' || tablename)::text AS sql FROM pg_catalog.pg_tables WHERE schemaname = current_schema() AND tablename NOT IN ('pages_fts', 'channel_messages_fts', 'biu_schema_meta') UNION ALL SELECT 'index'::text AS type, indexname::text AS name, tablename::text AS tbl_name, 0::bigint AS rootpage, indexdef::text AS sql FROM pg_catalog.pg_indexes WHERE schemaname = current_schema() UNION ALL SELECT 'trigger'::text AS type, tg.tgname::text AS name, cls.relname::text AS tbl_name, 0::bigint AS rootpage, NULL::text AS sql FROM pg_catalog.pg_trigger tg INNER JOIN pg_catalog.pg_class cls ON cls.oid = tg.tgrelid INNER JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace WHERE ns.nspname = current_schema() AND NOT tg.tgisinternal)`

const SQL_CLAUSE_KEYWORDS = new Set([
  'WHERE',
  'ORDER',
  'GROUP',
  'LIMIT',
  'OFFSET',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'JOIN',
  'ON',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'HAVING',
  'WINDOW',
  'RETURNING',
])

/**
 * Checks whether a single statement is a SQLite-only FTS5 / VACUUM / trigger statement
 * that must be safely no-oped in PostgreSQL.
 * @param {string} codeOnly
 * @param {string} fullStmt
 */
function isSqliteNoopStatement(codeOnly, fullStmt) {
  const trimmed = codeOnly.trim()
  if (!trimmed) return false
  if (/^VACUUM\b/i.test(trimmed)) return true
  if (/^CREATE\s+VIRTUAL\s+TABLE\b/i.test(trimmed) && /\bUSING\s+fts5\b/i.test(trimmed)) return true
  if (/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(trimmed) && /\b(?:pages_fts|channel_messages_fts)\b/i.test(fullStmt)) {
    return true
  }
  if (/^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?[A-Za-z0-9_."]+\s*$/i.test(trimmed)) return true
  if (
    /^(?:DROP\s+TABLE|INSERT\s+(?:OR\s+\w+\s+)?INTO|DELETE\s+FROM|UPDATE)\b/i.test(trimmed) &&
    /\b(?:pages_fts|channel_messages_fts)\b/i.test(trimmed)
  ) {
    return true
  }
  return false
}

/**
 * Converts a SQLite JSON path like `'$.foo.bar'` or `'$.items[0].name'` into a PostgreSQL
 * `#>>` text array literal `'{foo,bar}'` or `'{items,0,name}'`.
 * @param {string} rawLiteral
 * @returns {string | null}
 */
function sqliteJsonPathToPgArrayLiteral(rawLiteral) {
  const s = rawLiteral.trim()
  if (!s.startsWith("'") || !s.endsWith("'")) return null
  const path = s.slice(1, -1).replace(/''/g, "'")
  if (!path.startsWith('$')) return null
  let rest = path.slice(1)
  /** @type {string[]} */
  const segments = []
  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      rest = rest.slice(1)
      const m = /^([^.[\]]+)/.exec(rest)
      if (!m) break
      segments.push(m[1])
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('[')) {
      const end = rest.indexOf(']')
      if (end < 0) break
      const inner = rest.slice(1, end).trim()
      segments.push(unquoteIdent(inner))
      rest = rest.slice(end + 1)
    } else {
      segments.push(rest)
      break
    }
  }
  const escaped = segments.map((seg) => {
    if (/[,{}"\\\s]/.test(seg) || seg.length === 0) {
      return `"${seg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    }
    return seg
  })
  return `'{${escaped.join(',')}}'`
}

/**
 * Rewrites multi-argument SQLite scalar `MAX(a, b, ...)` -> `GREATEST(a, b, ...)`
 * and `MIN(a, b, ...)` -> `LEAST(a, b, ...)` while leaving 1-argument aggregates untouched.
 * @param {string} sql
 */
function rewriteScalarMinMax(sql) {
  const re = /\b(MAX|MIN)\s*\(/gi
  let match
  let cursor = 0
  let out = ''
  while ((match = re.exec(sql)) !== null) {
    if (isOffsetInsideOpaque(sql, match.index)) continue
    const openParen = match.index + match[0].length - 1
    const closeParen = findMatchingParen(sql, openParen)
    if (closeParen < 0) continue
    const inner = sql.slice(openParen + 1, closeParen)
    const args = splitTopLevelComma(inner)
    if (args.length < 2) continue
    const fnName = match[1].toUpperCase() === 'MAX' ? 'GREATEST' : 'LEAST'
    const rewrittenArgs = args.map((a) => rewriteScalarMinMax(a.trim())).join(', ')
    out += sql.slice(cursor, match.index) + `${fnName}(${rewrittenArgs})`
    cursor = closeParen + 1
    re.lastIndex = cursor
  }
  if (cursor === 0) return sql
  return out + sql.slice(cursor)
}

/**
 * Rewrites `json_extract(expr, '$.foo.bar')` -> `((NULLIF((expr)::text, ''))::jsonb #>> '{foo,bar}')`
 * respecting quotes and nested parentheses.
 * @param {string} sql
 */
function rewriteJsonExtract(sql) {
  const re = /\bjson_extract\s*\(/gi
  let match
  let cursor = 0
  let out = ''

  while ((match = re.exec(sql)) !== null) {
    // Ensure match is not inside a string literal or identifier by checking tokenize prefix if needed
    if (isOffsetInsideOpaque(sql, match.index)) {
      continue
    }
    const openParenIdx = match.index + match[0].length - 1
    const closeParenIdx = findMatchingParen(sql, openParenIdx)
    if (closeParenIdx < 0) continue

    const inner = sql.slice(openParenIdx + 1, closeParenIdx)
    const args = splitTopLevelComma(inner)
    if (args.length !== 2) continue

    const expr = rewriteJsonExtract(args[0].trim())
    const pgArray = sqliteJsonPathToPgArrayLiteral(args[1].trim())
    if (!pgArray) continue

    out += sql.slice(cursor, match.index)
    out += `((NULLIF((${expr})::text, ''))::jsonb #>> ${pgArray})`
    cursor = closeParenIdx + 1
    re.lastIndex = cursor
  }

  if (cursor === 0) return sql
  return out + sql.slice(cursor)
}

/**
 * Rewrites `json_each(expr)` in both `SELECT value FROM json_each(expr)` and
 * `FROM json_each(expr) [AS] alias` contexts.
 * @param {string} sql
 */
function rewriteJsonEach(sql) {
  // 1. Subquery pattern: SELECT value FROM json_each(...) [WHERE/closing paren/etc without table alias]
  let current = sql.replace(
    /\bSELECT\s+value\s+FROM\s+json_each\s*\(([^()]+)\)(?!\s+(?:AS\s+)?(?!(?:WHERE|ORDER|GROUP|LIMIT|OFFSET|UNION|EXCEPT|INTERSECT|HAVING)\b)[A-Za-z_"][A-Za-z0-9_"]*\s*(?:\.|ON\b|INNER\b|CROSS\b|LEFT\b|JOIN\b|WHERE\b))/gi,
    (_m, arg) => `SELECT jsonb_array_elements_text((${arg.trim()})::jsonb) AS value`,
  )

  // 2. Table function in FROM / JOIN with optional alias: json_each(arg) [AS] alias
  const re = /\bjson_each\s*\(/gi
  let match
  let cursor = 0
  let out = ''
  while ((match = re.exec(current)) !== null) {
    if (isOffsetInsideOpaque(current, match.index)) continue
    const openParen = match.index + match[0].length - 1
    const closeParen = findMatchingParen(current, openParen)
    if (closeParen < 0) continue
    const arg = current.slice(openParen + 1, closeParen).trim()
    const after = current.slice(closeParen + 1)
    let alias = '_je'
    let consumedAfter = 0
    const asMatch = /^\s+AS\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(after)
    if (asMatch) {
      alias = asMatch[1]
      consumedAfter = asMatch[0].length
    } else {
      const bareMatch = /^\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(after)
      if (bareMatch && !SQL_CLAUSE_KEYWORDS.has(bareMatch[1].toUpperCase())) {
        alias = bareMatch[1]
        consumedAfter = bareMatch[0].length
      }
    }
    out += current.slice(cursor, match.index)
    out += `jsonb_array_elements_text((${arg})::jsonb) AS ${alias}(value)`
    cursor = closeParen + 1 + consumedAfter
    re.lastIndex = cursor
  }
  if (cursor > 0) {
    current = out + current.slice(cursor)
  }
  return current
}

/**
 * Rewrites SQLite `CROSS JOIN <target> [alias] ON ...` into PostgreSQL `INNER JOIN <target> [alias] ON ...`.
 * @param {string} sql
 */
function rewriteCrossJoinOn(sql) {
  const re = /\bCROSS\s+JOIN\b/gi
  let match
  let cursor = 0
  let out = ''
  while ((match = re.exec(sql)) !== null) {
    if (isOffsetInsideOpaque(sql, match.index)) continue
    const afterJoinIdx = match.index + match[0].length
    const rest = sql.slice(afterJoinIdx)
    // Skip whitespace + table/subquery/function target + optional column-list/alias, then check if ON follows
    let idx = 0
    while (idx < rest.length && /\s/.test(rest[idx])) idx++
    // Target may be `(subquery)` or `schema.table` or `func(...)`
    if (rest[idx] === '(') {
      const close = findMatchingParen(rest, idx)
      if (close < 0) continue
      idx = close + 1
    } else {
      const idMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+")(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+"))?/.exec(
        rest.slice(idx),
      )
      if (!idMatch) continue
      idx += idMatch[0].length
      if (rest[idx] === '(') {
        const close = findMatchingParen(rest, idx)
        if (close >= 0) idx = close + 1
      }
    }
    // Optional `AS alias(cols)` or `alias`
    const aliasMatch = /^\s+(?:AS\s+)?(?!(?:ON|WHERE|INNER|LEFT|RIGHT|FULL|CROSS|JOIN|ORDER|GROUP|LIMIT)\b)(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+")(?:\s*\([^)]*\))?/i.exec(
      rest.slice(idx),
    )
    if (aliasMatch) {
      idx += aliasMatch[0].length
    }
    if (/^\s+ON\b/i.test(rest.slice(idx))) {
      out += sql.slice(cursor, match.index) + 'INNER JOIN'
      cursor = afterJoinIdx
      re.lastIndex = cursor
    }
  }
  if (cursor === 0) return sql
  return out + sql.slice(cursor)
}

/**
 * Rewrites `<expr> COLLATE NOCASE` -> `lower(<expr>)` (and lowercases comparison RHS if present).
 * @param {string} sql
 */
function rewriteCollateNocase(sql) {
  let current = sql
  for (let guard = 0; guard < 32; guard++) {
    const re = /\s+COLLATE\s+NOCASE\b/gi
    let match
    let replaced = false
    while ((match = re.exec(current)) !== null) {
      if (isOffsetInsideOpaque(current, match.index)) continue
      const lhsEnd = match.index
      const lhsStart = findPrecedingExprStart(current, lhsEnd)
      if (lhsStart < 0 || lhsStart >= lhsEnd) continue
      const lhs = current.slice(lhsStart, lhsEnd)
      let afterIdx = match.index + match[0].length
      const after = current.slice(afterIdx)
      const cmpMatch = /^(\s*(?:=|!=|<>|<=|>=|<|>)\s*)(\$[0-9]+|'[^']*(?:''[^']*)*')/.exec(after)
      if (cmpMatch) {
        const opPart = cmpMatch[1]
        const rhsPart = cmpMatch[2]
        afterIdx += cmpMatch[0].length
        current = `${current.slice(0, lhsStart)}lower(${lhs})${opPart}lower(${rhsPart})${current.slice(afterIdx)}`
      } else {
        current = `${current.slice(0, lhsStart)}lower(${lhs})${current.slice(afterIdx)}`
      }
      replaced = true
      break
    }
    if (!replaced) break
  }
  return current
}

/**
 * @param {string} sql
 * @param {number} endIdx
 */
function findPrecedingExprStart(sql, endIdx) {
  let i = endIdx - 1
  while (i >= 0 && /\s/.test(sql[i])) i--
  if (i < 0) return -1

  if (sql[i] === ')') {
    let depth = 1
    i--
    let inSingle = false
    let inDouble = false
    while (i >= 0 && depth > 0) {
      const ch = sql[i]
      if (inSingle) {
        if (ch === "'" && sql[i - 1] === "'") {
          i -= 2
          continue
        }
        if (ch === "'") inSingle = false
        i--
        continue
      }
      if (inDouble) {
        if (ch === '"' && sql[i - 1] === '"') {
          i -= 2
          continue
        }
        if (ch === '"') inDouble = false
        i--
        continue
      }
      if (ch === "'") inSingle = true
      else if (ch === '"') inDouble = true
      else if (ch === ')') depth++
      else if (ch === '(') depth--
      i--
    }
    if (depth !== 0) return -1
    // Include preceding function identifier if present (e.g., COALESCE(...))
    let fnEnd = i + 1
    let j = i
    while (j >= 0 && /\s/.test(sql[j])) j--
    if (j >= 0 && /[A-Za-z0-9_.]/.test(sql[j])) {
      while (j >= 0 && /[A-Za-z0-9_.]/.test(sql[j])) j--
      const candidate = sql.slice(j + 1, i + 1).trim().toUpperCase()
      if (
        candidate &&
        !['WHERE', 'AND', 'OR', 'NOT', 'ON', 'SELECT', 'BY', 'WHEN', 'THEN', 'ELSE', 'IN'].includes(candidate)
      ) {
        fnEnd = j + 1
      }
    }
    return fnEnd
  }

  // Quoted or bare column/qualified identifier
  const prefix = sql.slice(0, i + 1)
  const idMatch = /((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))?)$/.exec(prefix)
  if (!idMatch) return -1
  return prefix.length - idMatch[1].length
}

/**
 * @param {string} sql
 * @param {number} openIdx
 */
function findMatchingParen(sql, openIdx) {
  let depth = 0
  let inSingle = false
  let inDouble = false
  for (let i = openIdx; i < sql.length; i++) {
    const ch = sql[i]
    if (inSingle) {
      if (ch === "'" && sql[i + 1] === "'") i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"' && sql[i + 1] === '"') i++
      else if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * @param {string} sql
 * @param {number} targetOffset
 */
function isOffsetInsideOpaque(sql, targetOffset) {
  const toks = tokenizeSql(sql)
  let pos = 0
  for (const tok of toks) {
    const nextPos = pos + tok.text.length
    if (targetOffset >= pos && targetOffset < nextPos) {
      return tok.kind === 'opaque'
    }
    pos = nextPos
  }
  return false
}

/**
 * Rewrites `INSERT OR REPLACE INTO [schema.]table [(cols)] VALUES ...` into PostgreSQL
 * `INSERT INTO [schema.]table (cols) VALUES ... ON CONFLICT (pk) DO UPDATE SET ...`.
 * @param {string} stmtSql
 * @param {Map<string, { columns: string[], pkColumns: string[] }>} [tableMeta]
 */
function rewriteInsertOrReplace(stmtSql, tableMeta) {
  const headerRe = /^(\s*)INSERT\s+OR\s+REPLACE\s+INTO\s+((?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))(\s*)/i
  const m = headerRe.exec(stmtSql)
  if (!m) return stmtSql

  const leadingWs = m[1]
  const rawTableRef = m[2]
  const afterTableIdx = m[0].length
  const bareTable = unquoteIdent(rawTableRef.includes('.') ? rawTableRef.split('.').pop() : rawTableRef).toLowerCase()
  const meta = tableMeta?.get(bareTable)
  const pkCols = meta?.pkColumns ?? []

  let rest = stmtSql.slice(afterTableIdx)
  /** @type {string[]} */
  let insertCols = []
  let explicitColsRaw = ''

  if (rest.startsWith('(')) {
    const closeIdx = findMatchingParen(rest, 0)
    if (closeIdx > 0) {
      explicitColsRaw = rest.slice(0, closeIdx + 1)
      insertCols = splitTopLevelComma(rest.slice(1, closeIdx))
        .map((c) => c.trim())
        .filter(Boolean)
      rest = rest.slice(closeIdx + 1)
    }
  } else if (meta?.columns?.length) {
    insertCols = [...meta.columns]
    explicitColsRaw = `(${insertCols.join(', ')}) `
  }

  if (pkCols.length === 0) {
    // Fallback if PK unknown
    return `${leadingWs}INSERT INTO ${rawTableRef}${m[3]}${explicitColsRaw}${rest}`
  }

  const pkLowerSet = new Set(pkCols.map((c) => unquoteIdent(c).toLowerCase()))
  const updateCols = insertCols.filter((c) => !pkLowerSet.has(unquoteIdent(c).toLowerCase()))
  const conflictTarget = pkCols.join(', ')
  const conflictAction =
    updateCols.length > 0
      ? `ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updateCols
          .map((col) => {
            const clean = col.trim()
            return `${clean} = EXCLUDED.${clean}`
          })
          .join(', ')}`
      : `ON CONFLICT (${conflictTarget}) DO NOTHING`

  const baseBody = `${leadingWs}INSERT INTO ${rawTableRef}${explicitColsRaw ? ` ${explicitColsRaw.trim()}` : ''} ${rest.trimStart()}`
  return injectOnConflictClause(baseBody, conflictAction)
}

/**
 * Injects an `ON CONFLICT ...` clause before any top-level `RETURNING` clause or before trailing whitespace.
 * @param {string} stmtSql
 * @param {string} onConflictSql
 */
function injectOnConflictClause(stmtSql, onConflictSql) {
  const toks = tokenizeSql(stmtSql)
  for (let idx = toks.length - 1; idx >= 0; idx--) {
    const tok = toks[idx]
    if (tok.kind !== 'code') continue
    if (/\bON\s+CONFLICT\b/i.test(tok.text)) {
      return stmtSql
    }
    const m = /\bRETURNING\b/i.exec(tok.text)
    if (m) {
      const before = tok.text.slice(0, m.index).replace(/\s+$/, '')
      const after = tok.text.slice(m.index)
      tok.text = `${before} ${onConflictSql} ${after}`
      return toks.map((t) => t.text).join('')
    }
  }
  const trailingWsMatch = /(\s*)$/.exec(stmtSql)
  const ws = trailingWsMatch ? trailingWsMatch[1] : ''
  const body = stmtSql.slice(0, stmtSql.length - ws.length)
  return `${body} ${onConflictSql}${ws}`
}

/**
 * Translates SQLite-flavored SQL into PostgreSQL-compatible SQL.
 * @param {string} sql
 * @param {{
 *   eventsSchema?: string,
 *   tableMeta?: Map<string, { columns: string[], pkColumns: string[] }>
 * }} [opts]
 * @returns {string}
 */
export function translateSql(sql, opts) {
  const eventsSchema = opts?.eventsSchema || 'events'
  const qEventsSchema = eventsSchema === 'events' ? 'events' : quoteIdent(eventsSchema)
  const tableMeta = opts?.tableMeta

  const tokens = tokenizeSql(sql)
  const statements = splitStatements(tokens)
  let paramIndex = 0

  const rewrittenStatements = statements.map((stmtTokens) => {
    const working = stmtTokens.map((tok) => ({ ...tok }))
    let trailingSemi = false
    if (
      working.length > 0 &&
      working[working.length - 1].kind === 'code' &&
      working[working.length - 1].text === ';'
    ) {
      trailingSemi = true
      working.pop()
    }

    const codeOnly = working
      .filter((t) => t.kind === 'code')
      .map((t) => t.text)
      .join(' ')
    const fullBefore = working.map((t) => t.text).join('')

    if (isSqliteNoopStatement(codeOnly, fullBefore)) {
      return trailingSemi ? 'SELECT 1 WHERE FALSE;' : 'SELECT 1 WHERE FALSE'
    }

    const isDdlTableOrAlter = /^\s*(?:CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE|ALTER\s+TABLE)\b/i.test(codeOnly)
    let hasInsertOrIgnore = false
    let hasOnConflict = false

    for (let tIdx = 0; tIdx < working.length; tIdx++) {
      const tok = working[tIdx]
      if (tok.kind !== 'code') continue
      let text = tok.text

      // 1. Positional ? placeholders -> $1, $2, ... FIRST so parameter order never shifts
      let withParams = ''
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '?') {
          paramIndex += 1
          withParams += `$${paramIndex}`
        } else {
          withParams += text[i]
        }
      }
      text = withParams

      // 2. Transaction & conflict verbs
      text = text.replace(/\bBEGIN\s+(?:IMMEDIATE|EXCLUSIVE|DEFERRED)(?:\s+TRANSACTION)?\b/gi, 'BEGIN')
      text = text.replace(/\bUPDATE\s+OR\s+IGNORE\b/gi, 'UPDATE')

      // 3. Schema prefixes: eventsdb. -> <eventsSchema>. and temp. -> pg_temp.
      text = text.replace(/(^|[^A-Za-z0-9_$])eventsdb\./gi, `$1${qEventsSchema}.`)
      text = text.replace(/(^|[^A-Za-z0-9_$])temp\./gi, '$1pg_temp.')

      // 4. SQLite attached-DB index DDL: CREATE [UNIQUE] INDEX [IF NOT EXISTS] schema.idx ON tbl -> CREATE ... INDEX idx ON schema.tbl
      text = text.replace(
        /\bCREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)/gi,
        (_m, uniq, ine, sch, idxName, tblName) =>
          `CREATE ${uniq ?? ''}INDEX ${ine ?? ''}${idxName} ON ${sch}.${tblName}`,
      )

      // 5. Strip WITHOUT ROWID
      text = text.replace(/\s*\bWITHOUT\s+ROWID\b/gi, '')

      // 6. DDL SQLite column types -> PostgreSQL 64-bit / binary native types
      if (isDdlTableOrAlter) {
        text = text.replace(/\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi, 'BIGSERIAL PRIMARY KEY')
        text = text.replace(/\s+\bAUTOINCREMENT\b/gi, '')
        text = text.replace(/\bBLOB\b/gi, 'BYTEA')
        text = text.replace(/\bINTEGER\b/gi, 'BIGINT')
        text = text.replace(/\bREAL\b/gi, 'DOUBLE PRECISION')
      }

      // 7. CAST(x AS INTEGER) -> CAST(x AS BIGINT)
      text = text.replace(/\bAS\s+INTEGER\b/gi, 'AS BIGINT')

      // 8. SQLite scalar helpers & implicit rowid pseudocolumn:
      //    - instr -> strpos, sqlite_version(), total_changes(), pragma_data_version
      //    - ORDER BY [alias.]rowid ASC|DESC -> [alias.]ctid ASC|DESC
      //    - scalar/aggregate [alias.]rowid (e.g. MAX(rowid), SUM(rowid % ...)) -> monotonic 64-bit tuple offset from ctid
      text = text.replace(/\binstr\s*\(/gi, 'strpos(')
      text = text.replace(/\bsqlite_version\s*\(\s*\)/gi, "'3.45.0'::text")
      text = text.replace(/\btotal_changes\s*\(\s*\)/gi, '0')
      text = text.replace(
        /(^|[^A-Za-z0-9_$.])pragma_data_version\b/gi,
        '$1(SELECT 0 AS data_version) AS pragma_data_version',
      )
      if (/\browid\b/i.test(text) && !isDdlTableOrAlter) {
        text = text.replace(
          /((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?\browid\b(\s+(?:ASC|DESC)\b)/gi,
          (_m, qual, dir) => `${qual ?? ''}ctid${dir}`,
        )
        text = text.replace(
          /(\bAS\s+\browid\b)|((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?\browid\b/gi,
          (full, asAlias, qual) => {
            if (asAlias) return full
            const ctidRef = `${qual ?? ''}ctid`
            return `((( (${ctidRef})::text::point )[0]::bigint * 65536) + ( (${ctidRef})::text::point )[1]::bigint)`
          },
        )
      }

      // 9. sqlite_master catalog view emulation
      if (/\bsqlite_master\b/i.test(text)) {
        text = text.replace(/(^|[^A-Za-z0-9_$.])sqlite_master\b/gi, (full, pre, offset) => {
          const after = text.slice(offset + full.length)
          const hasExplicitAlias =
            /^\s+AS\s+[A-Za-z_"]/i.test(after) ||
            (/^\s+([A-Za-z_][A-Za-z0-9_]*)\b/.test(after) &&
              !SQL_CLAUSE_KEYWORDS.has(/^\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(after)[1].toUpperCase()))
          return hasExplicitAlias ? `${pre}${PG_SQLITE_MASTER_SUBQUERY}` : `${pre}${PG_SQLITE_MASTER_SUBQUERY} AS sqlite_master`
        })
      }

      // 10. INSERT OR IGNORE INTO -> INSERT INTO
      if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(text)) {
        hasInsertOrIgnore = true
        text = text.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT INTO')
      }
      if (/\bON\s+CONFLICT\b/i.test(text)) {
        hasOnConflict = true
      }

      tok.text = text
    }

    let joined = working.map((t) => t.text).join('')

    // Multi-token structural rewrites (safe against opaque literals)
    if (/\b(?:MAX|MIN)\s*\(/i.test(joined)) {
      joined = rewriteScalarMinMax(joined)
    }
    if (/\bjson_extract\s*\(/i.test(joined)) {
      joined = rewriteJsonExtract(joined)
    }
    if (/\bjson_each\s*\(/i.test(joined)) {
      joined = rewriteJsonEach(joined)
    }
    if (/\bCROSS\s+JOIN\b/i.test(joined)) {
      joined = rewriteCrossJoinOn(joined)
    }
    if (/\bCOLLATE\s+NOCASE\b/i.test(joined)) {
      joined = rewriteCollateNocase(joined)
    }
    if (/^\s*INSERT\s+OR\s+REPLACE\s+INTO\b/i.test(joined)) {
      joined = rewriteInsertOrReplace(joined, tableMeta)
    } else if (hasInsertOrIgnore && !hasOnConflict) {
      joined = injectOnConflictClause(joined, 'ON CONFLICT DO NOTHING')
    }

    return trailingSemi ? `${joined};` : joined
  })

  return rewrittenStatements.join('')
}

/**
 * Parses a single SQLite `PRAGMA`, `ATTACH DATABASE`, or `DETACH DATABASE` statement
 * so it can be emulated natively against PostgreSQL catalogs/session metadata.
 * @param {string} rawSql
 */
export function parseSqliteControlCommand(rawSql) {
  const trimmed = String(rawSql ?? '').trim().replace(/;+\s*$/, '').trim()
  if (!trimmed) return null

  // ATTACH DATABASE '<path>' AS <alias>
  const attachMatch = /^ATTACH\s+(?:DATABASE\s+)?('(?:[^']|'')*'|"[^"]+"|\S+)\s+AS\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(
    trimmed,
  )
  if (attachMatch) {
    return {
      kind: 'attach',
      filePath: unquoteIdent(attachMatch[1]),
      alias: unquoteIdent(attachMatch[2]),
    }
  }

  // DETACH [DATABASE] <alias>
  const detachMatch = /^DETACH\s+(?:DATABASE\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)$/i.exec(trimmed)
  if (detachMatch) {
    return {
      kind: 'detach',
      alias: unquoteIdent(detachMatch[1]),
    }
  }

  if (!/^PRAGMA\b/i.test(trimmed)) return null

  const rest = trimmed.slice('PRAGMA'.length).trim()
  // Optional `<schema>.` prefix
  let schema = ''
  let body = rest
  const schemaPrefix = /^("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.([\s\S]+)$/.exec(rest)
  if (schemaPrefix) {
    schema = unquoteIdent(schemaPrefix[1])
    body = schemaPrefix[2].trim()
  }

  // PRAGMA name(arg)
  const callMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(body)
  if (callMatch) {
    return {
      kind: 'pragma',
      schema,
      name: callMatch[1].toLowerCase(),
      arg: unquoteIdent(callMatch[2].trim()),
      assignValue: undefined,
    }
  }

  // PRAGMA name = value
  const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(body)
  if (assignMatch) {
    return {
      kind: 'pragma',
      schema,
      name: assignMatch[1].toLowerCase(),
      arg: undefined,
      assignValue: unquoteIdent(assignMatch[2].trim()),
    }
  }

  // PRAGMA name
  const bareMatch = /^([A-Za-z_][A-Za-z0-9_]*)$/.exec(body)
  if (bareMatch) {
    return {
      kind: 'pragma',
      schema,
      name: bareMatch[1].toLowerCase(),
      arg: undefined,
      assignValue: undefined,
    }
  }

  return {
    kind: 'pragma',
    schema,
    name: 'noop',
    arg: undefined,
    assignValue: undefined,
  }
}
