import type { FsService } from './fs/index.ts'
import type { SandboxService } from './sandbox/index.ts'
import type { SubprocessService } from './subprocess/index.ts'
import type { ShellService } from './subprocess/shell.ts'
import type { JobsService } from './subprocess/jobs.ts'

declare module 'cordis' {
  interface Context {
    fs: FsService
    sandbox: SandboxService
    subprocess: SubprocessService
    shell: ShellService
    jobs: JobsService
  }

  interface Events {
    'fs/read'(path: string): void
    'fs/write'(path: string): void
    'fs/list'(path: string): void
    'sandbox/wrap'(payload: { argv: string[]; cwd: string }): void
  }
}
