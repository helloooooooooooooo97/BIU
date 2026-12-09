import { createTranslator, isNamespaceLoaded, registerMessages, registerNamespace } from '@biu/public-i18n'
import { zhCN } from './zh-CN.ts'

export const MCP_I18N_NS = 'mcp'

export function registerMcpI18n(): void {
  if (!isNamespaceLoaded(MCP_I18N_NS, 'zh-CN')) {
    registerMessages(MCP_I18N_NS, 'zh-CN', zhCN)
  }
  registerNamespace(MCP_I18N_NS, {
    'en-US': () => import('./en-US.ts'),
  })
}

registerMcpI18n()

export const tMcp = createTranslator(MCP_I18N_NS)
