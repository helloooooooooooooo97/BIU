import type { SessionViewService } from './index.ts'

declare module 'cordis' {
  interface Context {
    sessionView: SessionViewService
  }
}
