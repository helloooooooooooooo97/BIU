/** 代码工厂（code-factory）Web 入口：注册到 BIU 工作台标签页。 */
import { CodeFactoryPanel } from './panel.tsx'

export const name = 'code-factory'
export const inject = ['slots']

export function apply(ctx: {
  slots: {
    place: (
      slot: string,
      Comp: unknown,
      opt: { key: string; props?: () => Record<string, unknown> },
    ) => void
  }
}) {
  ctx.slots.place('workbench-tabs', CodeFactoryPanel, {
    key: 'plugin:code-factory',
    props: () => ({
      tabId: 'plugin:code-factory',
      tabLabel: '代码工厂',
      tabDescription: '极简生产线 Demo：建筑 = Agent 生产车间，源源不断走出的小人 = 真实流转的 BIU Page。',
      pluginId: 'code-factory',
      requiresSession: false,
    }),
  })
}
