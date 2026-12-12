import { useState } from 'react'
import { ensureStyleTag } from '@biu/biu-ui/style-tag'
import { useT } from '@biu/public-i18n/react'
import { explainSqlQuery } from './api.ts'
import { DIAGNOSTICS_I18N_NS, ensureDiagnosticsLocales } from './locales/index.ts'
import type { SqlExplainResult } from './types.ts'

ensureDiagnosticsLocales()

const SQL_HIGHLIGHT_STYLE_ID = 'biu-diag-sql-highlight-style'
const SQL_HIGHLIGHT_CSS = `
.biu-sql-hl{font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;line-height:1.5;word-break:break-word;white-space:pre-wrap;color:var(--biu-color-text)}
.biu-sql-kw{color:var(--biu-color-emphasis,#2563eb);font-weight:600}
.biu-sql-fn{color:var(--biu-color-ink-purple,#8b5cf6);font-weight:500}
.biu-sql-ph{color:var(--biu-color-warning,#d97706);font-weight:600}
.biu-sql-str{color:var(--biu-color-ok,#16a34a)}
.biu-sql-num{color:var(--biu-color-ink-blue,#0284c7)}
.biu-sql-op{color:var(--biu-color-text-subtle)}
.biu-sql-plan-box{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:8px;border:var(--biu-stroke-width) solid var(--biu-color-border);background:var(--biu-color-bg)}
.biu-sql-plan-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.biu-sql-plan-steps{display:flex;flex-direction:column;gap:4px}
.biu-sql-plan-step{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px;padding:4px 6px;border-radius:6px;background:var(--biu-color-bg-subtle)}
`

export type SqlTokenKind = 'kw' | 'fn' | 'ph' | 'str' | 'num' | 'op' | 'plain'

export interface SqlToken {
  kind: SqlTokenKind
  text: string
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'ON',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'GLOB', 'MATCH', 'BETWEEN', 'EXISTS',
  'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'ASC', 'DESC', 'DISTINCT', 'AS',
  'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'REPLACE', 'IGNORE', 'CONFLICT',
  'DO', 'NOTHING', 'RETURNING', 'WITH', 'RECURSIVE', 'UNION', 'ALL', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'CREATE', 'TABLE', 'INDEX', 'IF', 'PRIMARY', 'KEY', 'BEGIN',
  'COMMIT', 'ROLLBACK', 'IMMEDIATE', 'EXCLUSIVE', 'DEFERRED', 'EXPLAIN', 'QUERY', 'PLAN',
])

const SQL_FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'IFNULL', 'NULLIF', 'JSON_EXTRACT',
  'JSON_EACH', 'LOWER', 'UPPER', 'LENGTH', 'SUBSTR', 'TRIM', 'CAST', 'UNIXEPOCH', 'STRFTIME',
])

const TOKEN_RE =
  /(\/\*[\s\S]*?\*\/|--[^\n]*|'(?:''|[^'])*'|\(\?,\.\.\.\)|\(\.\.\.\)|\$\d+|\?|:[A-Za-z_][A-Za-z0-9_]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b|[(),;=<>!+-]+|\s+)/g

export function tokenizeSqlForDisplay(sql: string): SqlToken[] {
  const raw = String(sql ?? '')
  if (!raw) return []
  const out: SqlToken[] = []
  let lastIndex = 0
  TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_RE.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      out.push({ kind: 'plain', text: raw.slice(lastIndex, match.index) })
    }
    const text = match[0]
    lastIndex = match.index + text.length
    if (/^\s+$/.test(text)) {
      out.push({ kind: 'plain', text })
    } else if (text.startsWith("'") || text.startsWith('/*') || text.startsWith('--')) {
      out.push({ kind: 'str', text })
    } else if (text === '?' || text === '(?,...)' || text === '(...)' || text.startsWith('$') || text.startsWith(':')) {
      out.push({ kind: 'ph', text })
    } else if (/^\d/.test(text)) {
      out.push({ kind: 'num', text })
    } else if (/^[A-Za-z_]/.test(text)) {
      const upper = text.toUpperCase()
      const rest = raw.slice(lastIndex).trimStart()
      if (SQL_KEYWORDS.has(upper)) {
        out.push({ kind: 'kw', text })
      } else if (SQL_FUNCTIONS.has(upper) || rest.startsWith('(')) {
        out.push({ kind: 'fn', text })
      } else {
        out.push({ kind: 'plain', text })
      }
    } else {
      out.push({ kind: 'op', text })
    }
  }
  if (lastIndex < raw.length) {
    out.push({ kind: 'plain', text: raw.slice(lastIndex) })
  }
  return out
}

export function SqlHighlightedCode({ sql, testId }: { sql: string; testId?: string }) {
  ensureStyleTag(SQL_HIGHLIGHT_STYLE_ID, SQL_HIGHLIGHT_CSS)
  const tokens = tokenizeSqlForDisplay(sql)
  return (
    <code className="biu-sql-hl" data-testid={testId}>
      {tokens.map((tok, idx) =>
        tok.kind === 'plain' ? (
          <span key={idx}>{tok.text}</span>
        ) : (
          <span key={idx} className={`biu-sql-${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
    </code>
  )
}

export function SqlExplainPlanBox({
  sql,
  workspaceId,
  testId = 'diag-sql-explain-box',
}: {
  sql: string
  workspaceId?: string
  testId?: string
}) {
  ensureStyleTag(SQL_HIGHLIGHT_STYLE_ID, SQL_HIGHLIGHT_CSS)
  const t = useT(DIAGNOSTICS_I18N_NS)
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<SqlExplainResult | null>(null)
  const [error, setError] = useState('')
  const [explainedSql, setExplainedSql] = useState('')

  const activeResult = explainedSql === sql ? result : null
  const activeError = explainedSql === sql ? error : ''

  const handleExplain = async () => {
    setLoading(true)
    setError('')
    setExplainedSql(sql)
    const res = await explainSqlQuery(sql, workspaceId)
    if (res.ok) {
      setResult(res.data)
    } else {
      setResult(null)
      setError(res.error)
    }
    setLoading(false)
  }

  const depthMap = new Map<number, number>()
  if (activeResult) {
    for (const step of activeResult.steps) {
      const parentDepth = step.parent ? (depthMap.get(step.parent) ?? 0) + 1 : 0
      depthMap.set(step.id, parentDepth)
    }
  }

  return (
    <div className="biu-sql-plan-box" data-testid={testId}>
      <div className="biu-sql-plan-head">
        <span className="biu-diag-muted">{t('sqlPlan.title')}</span>
        <div className="biu-diag-controls">
          {activeResult ? (
            activeResult.summary.hasFullScan ? (
              <span className="biu-diag-tag is-warn" data-testid="diag-sql-plan-scan-badge">
                {t('sqlPlan.fullScanWarn')}
              </span>
            ) : (
              <span className="biu-diag-tag is-ok" data-testid="diag-sql-plan-index-badge">
                {t('sqlPlan.indexOk', { count: activeResult.summary.indexCount })}
              </span>
            )
          ) : null}
          <button
            type="button"
            className="biu-diag-btn"
            data-testid="diag-sql-explain-btn"
            disabled={loading || !sql.trim()}
            onClick={() => void handleExplain()}
          >
            {loading ? t('sqlPlan.running') : t('sqlPlan.runBtn')}
          </button>
        </div>
      </div>

      {activeError ? (
        <div className="biu-diag-muted" style={{ color: 'var(--biu-color-danger)' }} data-testid="diag-sql-plan-error">
          {activeError}
        </div>
      ) : null}

      {activeResult ? (
        <div className="biu-sql-plan-steps" data-testid="diag-sql-plan-steps">
          {activeResult.steps.map((step) => {
            const depth = depthMap.get(step.id) ?? 0
            return (
              <div
                key={step.id}
                className="biu-sql-plan-step"
                style={{ paddingLeft: `${6 + depth * 14}px` }}
                data-testid={`diag-sql-plan-step-${step.id}`}
              >
                {step.isFullScan ? (
                  <span className="biu-diag-tag is-danger">SCAN</span>
                ) : step.usesIndex ? (
                  <span className="biu-diag-tag is-ok">INDEX</span>
                ) : (
                  <span className="biu-diag-tag">PLAN</span>
                )}
                {step.usesTempBTree ? <span className="biu-diag-tag is-warn">TEMP B-TREE</span> : null}
                <span>{step.detail}</span>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
