import React, { Component, memo, type ReactNode } from 'react'
import { getLocale } from '@biu/public-i18n'
import { useT } from '@biu/public-i18n/react'
import { BoundedMap } from '@biu/web-client/cache'
import type { FieldType } from '@biu/type-file-system'
import { hasForbiddenModuleSyntax, stripReactImports, transpileSandboxJsx } from '@biu/web-sandbox/compile'
import { savedViewRecordPath } from '../paths.ts'
import { FS_NAMESPACE, fsT } from './locales/index.ts'
import {
  activeColumnSandboxItem,
  defaultColumnSandboxCode,
  normalizeColumnViews,
  resolveColumnSandboxItems,
  type ColumnSandboxItem,
  type ColumnSandboxProps,
  type ColumnViewConfig,
} from './column-sandbox-model.ts'

export {
  activeColumnSandboxItem,
  defaultColumnSandboxCode,
  normalizeColumnViews,
  resolveColumnSandboxItems,
  type ColumnSandboxItem,
  type ColumnSandboxProps,
  type ColumnViewConfig,
}

type CompiledSandbox =
  | { ok: true; Component: React.ComponentType<ColumnSandboxProps> }
  | { ok: false; error: string }

const COMPILE_CACHE_MAX = 80
const COMPILE_CACHE = new BoundedMap<string, CompiledSandbox>(COMPILE_CACHE_MAX)

export function compileColumnSandbox(source: string): CompiledSandbox {
  const text = String(source ?? '').trim()
  if (!text) return { ok: false, error: fsT('sandbox.column.error.empty') }
  const cacheKey = `${getLocale()}\0${text}`
  const cached = COMPILE_CACHE.get(cacheKey)
  if (cached) return cached

  const save = (res: CompiledSandbox) => {
    COMPILE_CACHE.set(cacheKey, res)
    return res
  }

  if (hasForbiddenModuleSyntax(text, false)) {
    return save({ ok: false, error: fsT('sandbox.column.error.forbiddenImport') })
  }
  try {
    const stripped = stripReactImports(text)
      .replace(/export\s+default\s+function\s+([A-Za-z0-9_$]*)\s*\(/g, 'const __Cell = function $1(')
      .replace(/export\s+default\s+/g, 'const __Cell = ')
    if (hasForbiddenModuleSyntax(stripped, true)) {
      return save({ ok: false, error: fsT('sandbox.column.error.forbiddenImport') })
    }
    const js = transpileSandboxJsx(stripped, 'column-sandbox.tsx')
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const factory = new Function(
      'React',
      'useState',
      'useMemo',
      'useEffect',
      'useRef',
      `${js}\nreturn typeof __Cell !== 'undefined' ? __Cell : (typeof Cell !== 'undefined' ? Cell : (typeof App !== 'undefined' ? App : null));`,
    )
    const Comp = factory(React, React.useState, React.useMemo, React.useEffect, React.useRef)
    if (typeof Comp !== 'function') {
      return save({
        ok: false,
        error: fsT('sandbox.column.error.missingExport', {
          signature: 'export default function Cell({ value, row })',
        }),
      })
    }
    return save({ ok: true, Component: Comp as React.ComponentType<ColumnSandboxProps> })
  } catch (err) {
    return save({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

class SandboxCellBoundary extends Component<
  { code: string; errorLabel: string; children: ReactNode },
  { error: string | null }
> {
  state = { error: null as string | null }

  static getDerivedStateFromError(error: Error) {
    return { error: error.message || fsT('sandbox.column.error.render') }
  }

  componentDidUpdate(prevProps: { code: string }) {
    if (prevProps.code !== this.props.code && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return (
        <span className="fsdb-col-sandbox-err" title={this.state.error}>
          {this.props.errorLabel}
        </span>
      )
    }
    return this.props.children
  }
}

export const ColumnSandboxCell = memo(function ColumnSandboxCell({
  code,
  value,
  row,
  columnKey,
  label,
  kind,
}: ColumnSandboxProps & { code: string }) {
  const t = useT(FS_NAMESPACE)
  const compiled = compileColumnSandbox(code)
  if (!compiled.ok) {
    return (
      <span className="fsdb-col-sandbox-err" title={compiled.error}>
        {t('sandbox.column.syntaxError')}
      </span>
    )
  }
  const Comp = compiled.Component
  return (
    <SandboxCellBoundary code={code} errorLabel={t('sandbox.column.viewError')}>
      <Comp value={value} row={row} columnKey={columnKey} label={label} kind={kind} />
    </SandboxCellBoundary>
  )
})

export function askAgentEditColumnSandbox(opts: {
  collectionPath: string
  viewId: string | null
  viewName?: string
  columnKey: string
  columnLabel: string
  kind: FieldType
  sandbox: ColumnSandboxItem
  tagPackId?: string
  tagFieldKey?: string
}) {
  const tagPath = opts.tagPackId ? `/tags/${opts.tagPackId}` : ''
  const viewPath = opts.viewId ? savedViewRecordPath(opts.collectionPath, opts.viewId) : ''
  const targetHint = tagPath && opts.tagFieldKey
    ? fsT('sandbox.column.askAgent.tagTarget', {
        tagPath,
        tagFieldKey: opts.tagFieldKey,
        sandboxId: opts.sandbox.id,
        sandboxName: opts.sandbox.name,
      })
    : viewPath
      ? fsT('sandbox.column.askAgent.viewTarget', {
          viewPath,
          columnKey: opts.columnKey,
          sandboxId: opts.sandbox.id,
          sandboxName: opts.sandbox.name,
        })
      : fsT('sandbox.column.askAgent.fallbackTarget', {
          columnLabel: opts.columnLabel,
          columnKey: opts.columnKey,
          sandboxName: opts.sandbox.name,
        })
  const draft = fsT('sandbox.column.askAgent.draft', {
    columnLabel: opts.columnLabel,
    kind: opts.kind,
    sandboxName: opts.sandbox.name,
    targetHint,
    signature: 'export default function Cell({ value, row, columnKey, label, kind })',
    code: opts.sandbox.code,
  })
  void import('@biu/core-pick/web').then((mod) => {
    mod.getPick()?.attach(
      [
        {
          kind: 'record',
          id: opts.tagPackId ?? opts.viewId ?? opts.columnKey,
          path: tagPath || viewPath || opts.collectionPath,
          label: `${opts.columnLabel} · ${opts.sandbox.name}`,
          title: opts.viewName ? `${opts.viewName} / ${opts.columnLabel}` : opts.columnLabel,
          route: typeof window === 'undefined' ? '' : window.location.pathname,
        },
      ],
      { text: draft },
    )
  })
}
