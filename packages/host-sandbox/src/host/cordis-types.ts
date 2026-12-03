import type { SandboxService } from './index.ts'

declare module 'cordis' {
  interface Context {
    sandbox: SandboxService
  }

  interface Events {
    'sandbox/wrap'(payload: { argv: string[]; cwd: string }): void
  }
}
