import { emitAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { PAGE_VIEW_EVENT } from './editor-view-state.ts'

const folded = new BoundedMap<string, Set<string>>(128)

function bump() {
  emitAppEvent(PAGE_VIEW_EVENT)
}

registerWorkspaceCache('editor-source-mode-folded', () => {
  folded.clear()
  bump()
})

export function pageOutlineFolded(recordId: string) {
  return folded.get(String(recordId ?? '')) ?? new Set<string>()
}

export function togglePageOutlineFold(recordId: string, blockId: string) {
  const id = String(recordId ?? '').trim()
  const block = String(blockId ?? '').trim()
  if (!id || !block) return
  const next = new Set(pageOutlineFolded(id))
  if (next.has(block)) next.delete(block)
  else next.add(block)
  folded.set(id, next)
  bump()
}
