/**
 * Tiny dependency-free argv parser tailored to the `biu` command surface.
 *
 * - `--flag value`, `--flag=value`, `-x value`
 * - boolean flags (`--json`), repeatable flags (`--tag a --tag b`, `--set k=v`)
 * - optional-value flags (`-p` may be followed by the prompt, or omitted when piping stdin)
 * - `--` ends flag parsing
 */

export type FlagKind = 'boolean' | 'string' | 'repeat' | 'optional'

export interface FlagSpec {
  kind: FlagKind
  alias?: string[]
}

export const FLAG_SPECS: Record<string, FlagSpec> = {
  // global connection flags
  host: { kind: 'string', alias: ['H'] },
  token: { kind: 'string' },
  workspace: { kind: 'string', alias: ['w'] },
  profile: { kind: 'string' },
  json: { kind: 'boolean' },
  help: { kind: 'boolean', alias: ['h'] },
  version: { kind: 'boolean', alias: ['v', 'V'] },
  // data plane
  query: { kind: 'string', alias: ['q'] },
  limit: { kind: 'string', alias: ['n'] },
  offset: { kind: 'string' },
  tag: { kind: 'repeat', alias: ['t'] },
  filter: { kind: 'string' },
  sort: { kind: 'string' },
  dir: { kind: 'string' },
  columns: { kind: 'string' },
  view: { kind: 'string' },
  set: { kind: 'repeat', alias: ['s'] },
  data: { kind: 'string', alias: ['d'] },
  title: { kind: 'string' },
  file: { kind: 'string', alias: ['f'] },
  stdin: { kind: 'boolean' },
  raw: { kind: 'boolean' },
  purge: { kind: 'boolean' },
  scope: { kind: 'string' },
  // agent plane
  print: { kind: 'optional', alias: ['p'] },
  agent: { kind: 'string', alias: ['a'] },
  model: { kind: 'string', alias: ['m'] },
  'output-format': { kind: 'string', alias: ['o'] },
  continue: { kind: 'boolean', alias: ['c'] },
  turns: { kind: 'string' },
  resume: { kind: 'boolean', alias: ['r'] },
  // orchestration (send / spawn)
  wait: { kind: 'boolean' },
  worktree: { kind: 'string' },
  base: { kind: 'string' },
  race: { kind: 'string' },
  cwd: { kind: 'string' },
  'acp-option': { kind: 'repeat' },
  template: { kind: 'string' },
  'depends-on': { kind: 'repeat' },
  'handoff-mode': { kind: 'string' },
  'pipeline-title': { kind: 'string' },
  prompt: { kind: 'string' },
  'send-now': { kind: 'boolean' },
  'max-iterations': { kind: 'string' },
  mode: { kind: 'string' },
  'stop-on-no-change': { kind: 'boolean' },
  // login
  email: { kind: 'string' },
  password: { kind: 'string' },
  // profiles
  auto: { kind: 'boolean' },
  // notify
  body: { kind: 'string' },
  level: { kind: 'string' },
  channel: { kind: 'string' },
  kind: { kind: 'string' },
  href: { kind: 'string' },
  duration: { kind: 'string' },
}

const ALIAS_TO_NAME: Record<string, string> = (() => {
  const map: Record<string, string> = {}
  for (const [name, spec] of Object.entries(FLAG_SPECS)) {
    for (const alias of spec.alias ?? []) map[alias] = name
  }
  return map
})()

export interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean | string[] | undefined>
  /** Flags that were not recognised; reported by the caller. */
  unknown: string[]
}

export class ArgError extends Error {}

function assign(out: ParsedArgs, name: string, value: string | boolean) {
  const spec = FLAG_SPECS[name]!
  if (spec.kind === 'repeat') {
    const prev = out.flags[name]
    const list = Array.isArray(prev) ? prev : []
    list.push(String(value))
    out.flags[name] = list
    return
  }
  out.flags[name] = value
}

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { positionals: [], flags: {}, unknown: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '--') {
      out.positionals.push(...argv.slice(i + 1))
      break
    }
    if (token === '-' || !token.startsWith('-') || /^-\d/.test(token)) {
      out.positionals.push(token)
      continue
    }
    let rawName: string
    let inlineValue: string | undefined
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      rawName = eq >= 0 ? token.slice(2, eq) : token.slice(2)
      inlineValue = eq >= 0 ? token.slice(eq + 1) : undefined
    } else {
      rawName = token.slice(1, 2)
      const rest = token.slice(2)
      inlineValue = rest ? (rest.startsWith('=') ? rest.slice(1) : rest) : undefined
    }
    if (rawName.startsWith('no-') && FLAG_SPECS[rawName.slice(3)]?.kind === 'boolean') {
      out.flags[rawName.slice(3)] = false
      continue
    }
    const name = FLAG_SPECS[rawName] ? rawName : ALIAS_TO_NAME[rawName]
    if (!name) {
      out.unknown.push(token)
      continue
    }
    const spec = FLAG_SPECS[name]!
    if (spec.kind === 'boolean') {
      if (inlineValue !== undefined) {
        out.flags[name] = !/^(0|false|no|off)$/i.test(inlineValue)
      } else {
        out.flags[name] = true
      }
      continue
    }
    if (inlineValue !== undefined) {
      assign(out, name, inlineValue)
      continue
    }
    const next = argv[i + 1]
    if (spec.kind === 'optional') {
      if (next !== undefined && (next === '-' || !next.startsWith('-'))) {
        assign(out, name, next)
        i++
      } else {
        assign(out, name, '')
      }
      continue
    }
    if (next === undefined) throw new ArgError(`flag --${name} requires a value`)
    assign(out, name, next)
    i++
  }
  return out
}

export function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name]
  if (Array.isArray(value)) return value[value.length - 1]
  return typeof value === 'string' ? value : undefined
}

export function flagList(args: ParsedArgs, name: string): string[] {
  const value = args.flags[name]
  if (Array.isArray(value)) return value
  return typeof value === 'string' ? [value] : []
}

export function flagBool(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true
}

export function flagInt(args: ParsedArgs, name: string): number | undefined {
  const raw = flagString(args, name)
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new ArgError(`--${name} expects a non-negative integer, got "${raw}"`)
  return value
}

/** Parse a `--set k=v` value: JSON literals (numbers, booleans, null, objects, arrays) are decoded, the rest stays text. */
export function parseSetValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (/^(true|false|null)$/.test(trimmed) || /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed) || /^[[{"]/.test(trimmed)) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return raw
    }
  }
  return raw
}

export function parseSetPairs(pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0) throw new ArgError(`--set expects key=value, got "${pair}"`)
    out[pair.slice(0, eq).trim()] = parseSetValue(pair.slice(eq + 1))
  }
  return out
}

export function parseJsonObjectFlag(raw: string | undefined, name: string): Record<string, unknown> {
  if (raw === undefined || raw === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ArgError(`--${name} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ArgError(`--${name} must be a JSON object`)
  return parsed as Record<string, unknown>
}
