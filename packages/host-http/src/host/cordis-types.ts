import type { HttpService } from './index.ts'

declare module 'cordis' {
  interface Context {
    http: HttpService
  }

  interface Events {
    'http/ready'(info: { port: number }): void
    'http/share-ready'(info: { port: number }): void
  }
}
