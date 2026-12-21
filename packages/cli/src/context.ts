import { ArgError, flagString, type ParsedArgs } from './args.ts'
import { BiuClient } from './client.ts'
import { resolveConfig, type ResolvedConfig } from './config.ts'
import { palette, writeLine, type CliIO, type Palette } from './io.ts'

export interface CommandContext {
  io: CliIO
  args: ParsedArgs
  config: ResolvedConfig
  client: BiuClient
  pal: Palette
}

export function createContext(io: CliIO, args: ParsedArgs): CommandContext {
  const config = resolveConfig(
    {
      host: flagString(args, 'host'),
      token: flagString(args, 'token'),
      workspace: flagString(args, 'workspace'),
      profile: flagString(args, 'profile'),
    },
    io.env,
    io.homeDir,
  )
  return { io, args, config, client: BiuClient.fromConfig(config), pal: palette(io) }
}

export function printJson(io: CliIO, value: unknown) {
  writeLine(io.stdout, JSON.stringify(value, null, 2))
}

export function requirePositional(args: ParsedArgs, index: number, label: string): string {
  const value = args.positionals[index]
  if (value === undefined || value === '') throw new ArgError(`missing <${label}>`)
  return value
}

/** Accept `pages/abc`, `/pages/abc` and `biu://pages/abc` alike. */
export function normalizeDbPath(raw: string): string {
  let value = raw.trim()
  if (value.startsWith('biu://')) value = value.slice('biu://'.length)
  if (!value.startsWith('/')) value = `/${value}`
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}

function inlineValue(value: unknown, max = 120): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max - 1)}…` : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.every((item) => typeof item !== 'object' || item === null)) {
    return inlineValue(value.join(', '), max)
  }
  return inlineValue(JSON.stringify(value), max)
}

/** Human `key: value` rendering for one record-like object. */
export function formatKeyValues(record: Record<string, unknown>, pal: Palette, max = 120): string[] {
  const entries = Object.entries(record).filter(([, value]) => value !== undefined && value !== null && value !== '')
  const width = Math.min(24, Math.max(0, ...entries.map(([key]) => key.length)))
  return entries.map(([key, value]) => `${pal.dim(key.padEnd(width))}  ${inlineValue(value, max)}`)
}

export function itemLabel(item: Record<string, unknown>): string {
  for (const key of ['title', 'name', 'label', 'text', 'summary']) {
    const value = item[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function itemId(item: Record<string, unknown>): string {
  for (const key of ['id', 'path', 'key']) {
    const value = item[key]
    if (typeof value === 'string' || typeof value === 'number') return String(value)
  }
  return ''
}

export function formatTable(rows: string[][], header: string[], pal: Palette): string[] {
  const widths = header.map((cell, col) => Math.min(48, Math.max(cell.length, ...rows.map((row) => (row[col] ?? '').length))))
  const fmt = (row: string[]) =>
    row
      .map((cell, col) => {
        const width = widths[col]!
        const text = cell.length > width ? `${cell.slice(0, width - 1)}…` : cell
        return col === row.length - 1 ? text : text.padEnd(width)
      })
      .join('  ')
      .trimEnd()
  return [pal.dim(fmt(header)), ...rows.map(fmt)]
}

export function relativeTime(ts: unknown, now = Date.now()): string {
  const value = typeof ts === 'number' ? ts : typeof ts === 'string' ? Date.parse(ts) : NaN
  if (!Number.isFinite(value) || value <= 0) return ''
  const diff = Math.max(0, now - value)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/** Actionable auth guidance for 401 responses, profiles, and doctor output. */
export function authFailureHint(config: ResolvedConfig): string {
  if (config.token) {
    return `token for ${config.host} was rejected (401) — run \`biu login --host ${config.host} --email <you>\` to refresh it (or check --token / BIU_TOKEN)`
  }
  if (config.sources.host === 'desktop-runtime') {
    return `detected running BIU desktop app at ${config.host}, which provides the host URL only (no session token for security). Run \`biu login --host ${config.host} --email <you>\` (or \`--token -\`), or open a terminal inside BIU where BIU_TOKEN is injected automatically`
  }
  return `run \`biu login --host ${config.host} --email <you>\` or pass --token`
}
