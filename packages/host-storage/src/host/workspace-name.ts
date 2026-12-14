import { createHash } from 'node:crypto'
export { WorkspaceShardLruCache, maxOpenWorkspaceShards } from '@biu/host-runtime/sqlite-bridge'

export const WORKSPACES_DIR_NAME = 'workspaces'

/**
 * 将任意 workspaceId 规范化为安全的单段目录名（防路径穿越且无碰撞）。
 * 常规安全 ID（如 `ws_abc123`）直接原样保留，可读性最好。
 */
export function safeWorkspaceDirName(workspaceId: string): string {
  const trimmed = String(workspaceId ?? '').trim()
  if (!trimmed) throw new Error('workspaceId is required for workspace shard path')
  if (/^[a-zA-Z0-9._-]+$/.test(trimmed) && trimmed !== '.' && trimmed !== '..' && !trimmed.includes('..')) {
    return trimmed
  }
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/\.+/g, '_').slice(0, 48) || 'ws'
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  return `${sanitized}_${hash}`
}
