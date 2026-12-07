import type { RealtimeBusPort, BlobStorePort } from './ports.ts'

declare module 'cordis' {
  interface Context {
    realtime: RealtimeBusPort
    blob: BlobStorePort
  }
}
