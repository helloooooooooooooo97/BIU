import type { SessionStoreService } from './index.ts'

declare module 'cordis' {
  interface Context {
    sessionStore: SessionStoreService
  }
}
