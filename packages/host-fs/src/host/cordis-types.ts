import type { FsService } from './index.ts'

declare module 'cordis' {
  interface Context {
    fs: FsService
  }

  interface Events {
    'fs/read'(path: string): void
    'fs/write'(path: string): void
    'fs/list'(path: string): void
  }
}
