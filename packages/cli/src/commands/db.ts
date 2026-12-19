import { readFileSync } from 'node:fs'
import {
  ArgError,
  flagBool,
  flagInt,
  flagList,
  flagString,
  parseJsonObjectFlag,
  parseSetPairs,
} from '../args.ts'
import {
  formatKeyValues,
  formatTable,
  itemId,
  itemLabel,
  normalizeDbPath,
  printJson,
  relativeTime,
  requirePositional,
  type CommandContext,
} from '../context.ts'
import { readAll, writeLine } from '../io.ts'

const DEFAULT_LS_LIMIT = 50

function fieldsFromFlags(ctx: CommandContext): Record<string, unknown> {
  return { ...parseJsonObjectFlag(flagString(ctx.args, 'data'), 'data'), ...parseSetPairs(flagList(ctx.args, 'set')) }
}

function applyTags(target: Record<string, unknown>, tags: string[]) {
  if (!tags.length) return
  const existing = target.tag && typeof target.tag === 'object' && !Array.isArray(target.tag) ? (target.tag as Record<string, unknown>) : {}
  const prevTags = Array.isArray(existing.tags) ? existing.tags.map(String) : []
  target.tag = { ...existing, tags: [...new Set([...prevTags, ...tags])] }
}

async function readBodyInput(ctx: CommandContext, options: { allowSet: boolean }): Promise<string | undefined> {
  const file = flagString(ctx.args, 'file')
  if (options.allowSet) {
    const set = flagList(ctx.args, 'set')
    if (set.length) return set.join('\n')
  }
  if (file !== undefined) {
    if (file === '-') return readAll(ctx.io.stdin)
    return readFileSync(file, 'utf8')
  }
  if (flagBool(ctx.args, 'stdin')) return readAll(ctx.io.stdin)
  return undefined
}

/** `biu ls [path]` → `GET /api/db/list`. */
export async function cmdList(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(ctx.args.positionals[1] ?? '/')
  const filter = parseJsonObjectFlag(flagString(ctx.args, 'filter'), 'filter')
  const tags = flagList(ctx.args, 'tag')
  if (tags.length) filter.tag = tags[0]
  const dirRaw = flagString(ctx.args, 'dir')
  if (dirRaw !== undefined && dirRaw !== 'asc' && dirRaw !== 'desc') throw new ArgError('--dir must be asc or desc')
  const limit = flagInt(ctx.args, 'limit') ?? (path === '/' ? undefined : DEFAULT_LS_LIMIT)
  const res = await ctx.client.dbList(path, {
    q: flagString(ctx.args, 'query'),
    limit,
    offset: flagInt(ctx.args, 'offset'),
    filter,
    sort: flagString(ctx.args, 'sort'),
    dir: dirRaw as 'asc' | 'desc' | undefined,
    columns: flagString(ctx.args, 'columns'),
    viewId: flagString(ctx.args, 'view'),
  })
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, res)
    return 0
  }
  const items = (Array.isArray(res?.items) ? res.items : []).filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object',
  )
  if (!items.length) {
    writeLine(ctx.io.stderr, ctx.pal.dim(`(no records under ${path})`))
    return 0
  }
  const rows = items.map((item) => {
    const id = itemId(item)
    const ref = path === '/' || id.startsWith('/') ? id : `${path}/${id}`
    return [ref, itemLabel(item), relativeTime(item.updatedAt ?? item.updated_at ?? item.createdAt)]
  })
  for (const line of formatTable(rows, ['PATH', 'TITLE', 'UPDATED'], ctx.pal)) writeLine(ctx.io.stdout, line)
  const total = typeof res.total === 'number' ? res.total : items.length
  const offset = flagInt(ctx.args, 'offset') ?? 0
  if (total > items.length) {
    writeLine(
      ctx.io.stderr,
      ctx.pal.dim(`showing ${offset + 1}-${offset + items.length} of ${total} (use --limit/--offset for more)`),
    )
  }
  return 0
}

/** `biu stat <path>` → `GET /api/db/stat`. */
export async function cmdStat(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(ctx.args.positionals[1] ?? '/')
  const res = await ctx.client.dbStat(path)
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, res)
    return 0
  }
  const view: Record<string, unknown> = { ...(res ?? {}) }
  const schema = view.schema
  if (schema && typeof schema === 'object') {
    const fields = (schema as { fields?: unknown }).fields
    const names = Array.isArray(fields)
      ? fields.map((field) => (field && typeof field === 'object' ? String((field as { name?: unknown; key?: unknown }).name ?? (field as { key?: unknown }).key ?? '') : String(field)))
      : fields && typeof fields === 'object'
        ? Object.keys(fields)
        : []
    view.schema = names.length ? `${names.length} fields: ${names.join(', ')}` : schema
  }
  for (const line of formatKeyValues(view, ctx.pal, 160)) writeLine(ctx.io.stdout, line)
  return 0
}

/** `biu read <path>` → `GET /api/db/read`. */
export async function cmdRead(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(requirePositional(ctx.args, 1, 'path'))
  const res = await ctx.client.dbRead(path)
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, res)
    return 0
  }
  const value = res?.value
  if (res?.kind === 'record' && value && typeof value === 'object' && !Array.isArray(value)) {
    writeLine(ctx.io.stdout, ctx.pal.bold(path))
    for (const line of formatKeyValues(value as Record<string, unknown>, ctx.pal, 200)) writeLine(ctx.io.stdout, line)
    return 0
  }
  printJson(ctx.io, res)
  return 0
}

/** `biu content <path>` reads (`GET /api/db/content`) or overwrites (`POST /api/db/content`) the Markdown body. */
export async function cmdContent(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(requirePositional(ctx.args, 1, 'path'))
  const body = await readBodyInput(ctx, { allowSet: true })
  if (body !== undefined) {
    const res = await ctx.client.dbWriteContent(path, body)
    if (flagBool(ctx.args, 'json')) {
      printJson(ctx.io, res)
    } else {
      const version = typeof res?.version === 'number' ? ` (v${res.version})` : ''
      writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} wrote ${body.length} chars to ${path}${version}`)
    }
    return 0
  }
  const res = await ctx.client.dbContent(path)
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, res)
    return 0
  }
  const value = res?.value
  if (typeof value === 'string') {
    if (flagBool(ctx.args, 'raw') || value.endsWith('\n') || value === '') ctx.io.stdout.write(value)
    else ctx.io.stdout.write(`${value}\n`)
    return 0
  }
  printJson(ctx.io, value ?? res)
  return 0
}

/** `biu create <collection>` → `POST /api/db/create` with a single record. */
export async function cmdCreate(ctx: CommandContext): Promise<number> {
  const collection = normalizeDbPath(requirePositional(ctx.args, 1, 'collection'))
  if (collection.split('/').filter(Boolean).length !== 1) throw new ArgError('create expects a collection path like /pages')
  const record = fieldsFromFlags(ctx)
  const title = flagString(ctx.args, 'title')
  if (title !== undefined) record.title = title
  const body = await readBodyInput(ctx, { allowSet: false })
  if (body !== undefined) record.content = body
  applyTags(record, flagList(ctx.args, 'tag'))
  const res = await ctx.client.dbCreate(collection, [record])
  if (flagBool(ctx.args, 'json')) {
    printJson(ctx.io, res)
    return 0
  }
  const ids = Array.isArray(res?.ids) ? res.ids.map(String) : typeof res?.id === 'string' ? [res.id] : []
  if (!ids.length) {
    printJson(ctx.io, res)
    return 0
  }
  for (const id of ids) writeLine(ctx.io.stdout, id.startsWith('/') ? id : `${collection}/${id}`)
  return 0
}

/** `biu update <path>` → `POST /api/db/update` (`content` carries the field patch). */
export async function cmdUpdate(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(requirePositional(ctx.args, 1, 'path'))
  const patch = fieldsFromFlags(ctx)
  const title = flagString(ctx.args, 'title')
  if (title !== undefined) patch.title = title
  applyTags(patch, flagList(ctx.args, 'tag'))
  if (!Object.keys(patch).length) throw new ArgError('nothing to update: pass --set k=v, --tag, --title or --data <json>')
  const res = await ctx.client.dbUpdate(path, patch)
  if (flagBool(ctx.args, 'json')) printJson(ctx.io, res)
  else writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} updated ${path}`)
  return 0
}

/** `biu delete <path>` (alias `rm`) → `POST /api/db/delete`. */
export async function cmdDelete(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(requirePositional(ctx.args, 1, 'path'))
  const res = await ctx.client.dbDelete(path, { purge: flagBool(ctx.args, 'purge') })
  if (flagBool(ctx.args, 'json')) printJson(ctx.io, res)
  else writeLine(ctx.io.stdout, `${ctx.pal.green('✓')} ${flagBool(ctx.args, 'purge') ? 'purged' : 'deleted'} ${path}`)
  return 0
}

/** `biu action <path> <action>` → `POST /api/db/action`. */
export async function cmdAction(ctx: CommandContext): Promise<number> {
  const path = normalizeDbPath(requirePositional(ctx.args, 1, 'path'))
  const action = requirePositional(ctx.args, 2, 'action')
  const res = await ctx.client.dbAction(path, action, fieldsFromFlags(ctx))
  if (!flagBool(ctx.args, 'json') && typeof res === 'string') writeLine(ctx.io.stdout, res)
  else printJson(ctx.io, res)
  return 0
}
