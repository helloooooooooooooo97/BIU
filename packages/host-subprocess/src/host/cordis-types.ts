import type { SubprocessService } from './index.ts'
import type { ShellService } from './shell.ts'
import type { JobsService } from './jobs.ts'

declare module 'cordis' {
  interface Context {
    subprocess: SubprocessService
    shell: ShellService
    jobs: JobsService
  }
}
