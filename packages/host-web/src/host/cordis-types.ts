import type { WebService } from './index.ts'

declare module 'cordis' {
  interface Context {
    web: WebService
  }
}
