/** 压缩点：真正改窗口前缀的事件（system/compact 以及旧独立工具名 / db_action 的 tool/call）。 */

export function sessionCompactSummaryText(event: {
  type?: string
  text?: string
  name?: string
  arguments?: string
  partial?: boolean
}): string {
  if (event.type === 'system/compact') {
    return String(event.text ?? '').trim()
  }
  if (event.type !== 'tool/call' || event.partial) return ''
  const name = event.name || ''
  if (name === 'context_clear') return ''
  try {
    const args = JSON.parse(event.arguments || '{}') as Record<string, unknown>
    if (name === 'db_action') {
      if (String(args.action ?? '') === 'clear') return ''
      const nested =
        args.args && typeof args.args === 'object' && !Array.isArray(args.args)
          ? (args.args as Record<string, unknown>)
          : {}
      return String(nested.text ?? args.text ?? '').trim()
    }
    return String(args.text ?? '').trim()
  } catch {
    return ''
  }
}

function isSessionsDbAction(args: Record<string, unknown>): boolean {
  const path = String(args.path ?? args.collection ?? '')
  return (
    path === 'sessions' ||
    path === 'agents' ||
    path === '/sessions' ||
    path === '/agents' ||
    path.includes('/sessions/') ||
    path.includes('/agents/')
  )
}

export function isSessionCompactPoint(event: {
  type?: string
  text?: string
  name?: string
  arguments?: string
  partial?: boolean
}): boolean {
  if (event.type === 'system/compact') return true
  if (event.type !== 'tool/call' || event.partial) return false
  const name = event.name || ''
  if (name === 'context_compact_submit' || name === 'context_clear') return true
  if (name === 'session_compact') return sessionCompactSummaryText(event).length > 0
  if (name !== 'db_action') return false
  try {
    const args = JSON.parse(event.arguments || '{}') as Record<string, unknown>
    if (!isSessionsDbAction(args)) return false
    const action = String(args.action ?? '')
    if (action === 'clear') return true
    if (action === 'compact') return sessionCompactSummaryText(event).length > 0
    return false
  } catch {
    return false
  }
}
