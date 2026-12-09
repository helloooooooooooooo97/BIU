import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const SKILLS_I18N_NS = 'skills'

export function registerSkillsI18n(): void {
  if (!isNamespaceLoaded(SKILLS_I18N_NS, 'zh-CN')) {
    registerMessages(SKILLS_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(SKILLS_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerSkillsI18n()

export const tSkills = createTranslator(SKILLS_I18N_NS)
