type SessionListEntry = {
  id: string
  title?: string
  mascot?: { shape: string; color: string; eye?: number }
}

export type InlineEditSessionViewLike = {
  get?: () => { sessionId?: string | null; sessions?: SessionListEntry[] }
  subscribe?: (fn: () => void) => () => void
}

let boundCtx: { get?: (key: string) => unknown } | null = null

export function bindInlineEditSessionView(ctx: { get?: (key: string) => unknown } | null) {
  boundCtx = ctx
}

export function getInlineEditSessionView(): InlineEditSessionViewLike | undefined {
  try {
    return boundCtx?.get?.('sessionView') as InlineEditSessionViewLike | undefined
  } catch {
    return undefined
  }
}
