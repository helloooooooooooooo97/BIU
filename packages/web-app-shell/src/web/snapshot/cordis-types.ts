import type { SnapshotService } from './index.ts'

declare module 'cordis' {
  interface Context {
    snapshot: SnapshotService
  }
}
