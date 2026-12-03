import type { SkillsService } from './index.ts'

declare module 'cordis' {
  interface Context {
    skills: SkillsService
  }
}
