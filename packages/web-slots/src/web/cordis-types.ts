import type { SlotsService } from './index.ts'
import type { ProjectViewService } from './project-view.ts'
import type { AppModulesService } from './app-modules.ts'

declare module 'cordis' {
  interface Context {
    slots: SlotsService
    projectView: ProjectViewService
    appModules: AppModulesService
  }
}
