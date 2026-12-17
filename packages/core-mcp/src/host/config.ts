import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getMcpEnvConfig } from '@biu/host-runtime'
import { dataHome } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { dataPath } from '@biu/host-storage/data-dir'

export function writeFileAtomicSync(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore cleanup errors */
    }
    throw error
  }
}

export async function writeFileAtomicAsync(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    try {
      await rm(tmp, { force: true })
    } catch {
      /* ignore cleanup errors */
    }
    throw error
  }
}

export type McpTransportKind = 'stdio' | 'http' | 'sse'

/** 工具选择：allow 非空时只允许这些，deny 始终禁用。两者都认 `*` 通配。 */
export type McpToolFilter = {
  allow: string[]
  deny: string[]
}

export type McpServerConfig = {
  id: string
  transport: McpTransportKind
  /** stdio */
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  /** http / sse */
  url: string
  headers: Record<string, string>
  enabled: boolean
  tools: McpToolFilter
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export function mcpConfigPath(cwd = dataHome()) {
  return getMcpEnvConfig().configPath || dataPath(cwd, 'mcp.json')
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(asRecord(value))) {
    if (item == null || typeof item === 'object') continue
    out[key] = String(item)
  }
  return out
}

function asNameList(value: unknown): string[] {
  const listed = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  return [...new Set(listed.map((item) => String(item).trim()).filter(Boolean))]
}

/** 未声明 transport 时按 url / command 推断，与 Cursor、Claude Desktop 的写法一致。 */
function inferTransport(raw: Record<string, unknown>): McpTransportKind {
  const declared = String(raw.transport ?? raw.type ?? '').trim().toLowerCase()
  if (declared === 'stdio') return 'stdio'
  if (declared === 'sse') return 'sse'
  if (declared === 'http' || declared === 'streamable-http' || declared === 'streamablehttp') return 'http'
  if (String(raw.url ?? '').trim()) return declared === 'sse' ? 'sse' : 'http'
  return 'stdio'
}

export function normalizeToolFilter(value: unknown): McpToolFilter {
  const raw = asRecord(value)
  // 数组简写等价于 allow 列表：tools: ["read_file"]
  if (Array.isArray(value)) return { allow: asNameList(value), deny: [] }
  return {
    allow: asNameList(raw.allow ?? raw.enabled ?? raw.include),
    deny: asNameList(raw.deny ?? raw.disabled ?? raw.exclude),
  }
}

export function normalizeServerConfig(id: string, value: unknown): McpServerConfig | null {
  const wanted = String(id ?? '').trim()
  if (!ID_PATTERN.test(wanted)) return null
  const raw = asRecord(value)
  const transport = inferTransport(raw)
  const command = String(raw.command ?? '').trim()
  const url = String(raw.url ?? raw.endpoint ?? '').trim()
  // command / url 允许为空：界面上新建的行先落地，字段慢慢填，填齐了再连。
  return {
    id: wanted,
    transport,
    command,
    args: Array.isArray(raw.args) ? raw.args.map((item) => String(item)) : [],
    env: asStringMap(raw.env),
    cwd: String(raw.cwd ?? '').trim(),
    url,
    headers: asStringMap(raw.headers),
    // 只有显式 false / disabled:true 才算关；缺省是开，跟外部配置文件的直觉一致。
    enabled: raw.enabled === undefined ? raw.disabled !== true : raw.enabled !== false,
    tools: normalizeToolFilter(raw.tools),
  }
}

/** 还不能连的草稿：stdio 缺命令，远端缺地址。空串表示配置已齐。 */
export function incompleteReason(config: McpServerConfig) {
  if (config.transport === 'stdio') {
    return config.command ? '' : '还没填命令（command），填好后启用'
  }
  return /^https?:\/\//i.test(config.url) ? '' : '还没填地址（url），需要 http(s) 开头'
}

/** 键值对不能按逗号切：token 里就可能带逗号。数组直接用，字符串按行读。 */
function asPairList(value: unknown): string[] {
  const listed = Array.isArray(value) ? value : typeof value === 'string' ? value.split('\n') : []
  return listed.map((item) => String(item).trim()).filter(Boolean)
}

function splitPairs(value: unknown, separator: string) {
  const out: Record<string, string> = {}
  for (const item of asPairList(value)) {
    const cut = item.indexOf(separator)
    if (cut <= 0) continue
    const key = item.slice(0, cut).trim()
    if (key) out[key] = item.slice(cut + separator.length).trim()
  }
  return out
}

/** env / headers 在表格里是字符串列表：env 用 KEY=VALUE，headers 用 Name: Value。 */
export function envToList(env: Record<string, string>) {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`)
}

export function listToEnv(value: unknown) {
  return splitPairs(value, '=')
}

export function headersToList(headers: Record<string, string>) {
  return Object.entries(headers).map(([key, value]) => `${key}: ${value}`)
}

export function listToHeaders(value: unknown) {
  return splitPairs(value, ':')
}

/** 认 `mcpServers`（Cursor / Claude Desktop）与顶层 `servers` 两种写法。 */
export function parseMcpConfig(raw: unknown): McpServerConfig[] {
  const root = asRecord(raw)
  const bag = asRecord(root.mcpServers ?? root.servers ?? root)
  const out: McpServerConfig[] = []
  for (const [id, value] of Object.entries(bag)) {
    const config = normalizeServerConfig(id, value)
    if (config) out.push(config)
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** 回写保持 mcpServers 结构，便于用户手写或粘到其它客户端。 */
export function serializeMcpConfig(servers: readonly McpServerConfig[]) {
  const bag: Record<string, unknown> = {}
  for (const server of [...servers].sort((a, b) => a.id.localeCompare(b.id))) {
    const row: Record<string, unknown> = {}
    if (server.transport === 'stdio') {
      row.command = server.command
      if (server.args.length) row.args = server.args
      if (Object.keys(server.env).length) row.env = server.env
      if (server.cwd) row.cwd = server.cwd
    } else {
      row.type = server.transport
      row.url = server.url
      if (Object.keys(server.headers).length) row.headers = server.headers
    }
    if (!server.enabled) row.enabled = false
    if (server.tools.allow.length || server.tools.deny.length) {
      row.tools = {
        ...(server.tools.allow.length ? { allow: server.tools.allow } : {}),
        ...(server.tools.deny.length ? { deny: server.tools.deny } : {}),
      }
    }
    bag[server.id] = row
  }
  return { mcpServers: bag }
}

export function readMcpConfig(path = mcpConfigPath()): McpServerConfig[] {
  if (!getRuntimeCapabilities().allowLocalDiskState) return []
  try {
    return parseMcpConfig(JSON.parse(readFileSync(path, 'utf8')) as unknown)
  } catch {
    return []
  }
}

export async function readMcpConfigAsync(path = mcpConfigPath()): Promise<McpServerConfig[]> {
  if (!getRuntimeCapabilities().allowLocalDiskState) return []
  try {
    return parseMcpConfig(JSON.parse(await readFile(path, 'utf8')) as unknown)
  } catch {
    return []
  }
}

export function writeMcpConfig(servers: readonly McpServerConfig[], path = mcpConfigPath()) {
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    throw new Error('Local mcp.json disk persistence is forbidden in cloud mode; use SqlDriverPort')
  }
  writeFileAtomicSync(path, `${JSON.stringify(serializeMcpConfig(servers), null, 2)}\n`)
}

export async function writeMcpConfigAsync(servers: readonly McpServerConfig[], path = mcpConfigPath()): Promise<void> {
  if (!getRuntimeCapabilities().allowLocalDiskState) {
    throw new Error('Local mcp.json disk persistence is forbidden in cloud mode; use SqlDriverPort')
  }
  await writeFileAtomicAsync(path, `${JSON.stringify(serializeMcpConfig(servers), null, 2)}\n`)
}

function matches(pattern: string, name: string) {
  if (pattern === '*') return true
  if (!pattern.includes('*')) return pattern === name
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (char) => (char === '*' ? '\u0000' : `\\${char}`))
  return new RegExp(`^${escaped.split('\u0000').join('.*')}$`).test(name)
}

/** 工具选择的唯一判定：deny 优先，allow 非空则白名单。 */
export function toolAllowed(filter: McpToolFilter, name: string) {
  if (filter.deny.some((pattern) => matches(pattern, name))) return false
  if (!filter.allow.length) return true
  return filter.allow.some((pattern) => matches(pattern, name))
}
