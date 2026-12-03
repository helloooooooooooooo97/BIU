import type { HubService } from './index.ts'

declare module 'cordis' {
  interface Context {
    hub: HubService
  }

  interface Events {
    'hub/change'(): void
  }
}
