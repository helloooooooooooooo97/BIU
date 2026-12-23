import {
  currentAccountId,
  currentAutomationCause,
  type AutomationCauseContext,
} from '@biu/host-runtime/data-paths'
import { allocateRecordId, type DbRecord } from '@biu/type-file-system'

export type DatabaseMutationOp = 'create' | 'update' | 'delete' | 'restore'

export type DatabaseMutationEvent = {
  eventId: string
  op: DatabaseMutationOp
  collection: string
  recordId: string
  workspaceId: string
  actorAccountId: string
  actorName: string
  before?: DbRecord
  after?: DbRecord
  changedFields?: string[]
  patch?: Record<string, unknown>
  hard?: boolean
  cause: AutomationCauseContext | null
  at: number
}

export type DatabaseMutationListener = (event: DatabaseMutationEvent) => void | Promise<void>

export class DatabaseMutationEventBus {
  private readonly listeners = new Set<DatabaseMutationListener>()

  on(listener: DatabaseMutationListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  hasListeners(): boolean {
    return this.listeners.size > 0
  }

  emit(
    input: Omit<DatabaseMutationEvent, 'eventId' | 'cause' | 'at' | 'actorAccountId' | 'actorName'> & {
      eventId?: string
      actorAccountId?: string
      actorName?: string
      cause?: AutomationCauseContext | null
      at?: number
    },
  ): DatabaseMutationEvent {
    const event: DatabaseMutationEvent = {
      ...input,
      eventId: input.eventId || allocateRecordId(),
      actorAccountId: input.actorAccountId ?? currentAccountId(),
      actorName: input.actorName ?? '',
      cause: input.cause !== undefined ? input.cause : currentAutomationCause(),
      at: input.at ?? Date.now(),
    }
    if (this.listeners.size === 0) return event
    for (const listener of this.listeners) {
      try {
        const result = listener(event)
        if (result && typeof (result as Promise<void>).catch === 'function') {
          ;(result as Promise<void>).catch(() => undefined)
        }
      } catch {
        /* isolate listener failures from database write callers */
      }
    }
    return event
  }
}
