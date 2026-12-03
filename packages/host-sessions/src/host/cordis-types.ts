import type { SessionEvent } from '@biu/type-session'
import type { SessionsService } from './index.ts'

declare module 'cordis' {
  interface Context {
    sessions: SessionsService
  }

  interface Events {
    'session/event'(payload: { sessionId: string; event: SessionEvent }): void
  }
}
